"""Serve the evex-6-luna safetensors package on a separate loopback port.

The package is data only. The repository's model.py and episode_prompt.py define
the runtime; package model.py is distributed for public use but never executed here.
"""

import argparse
import hashlib
import json
import os
import re
import sys
import threading
from http.server import ThreadingHTTPServer
from pathlib import Path

import sentencepiece as spm
import torch
from safetensors.torch import load_file

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src" / "mimic"))
from http_guard import GuardedHandler, bind_error  # noqa: E402
sys.path.insert(0, str(ROOT / "scripts" / "llm"))
from episode_prompt import build_prompt, fit_prompt, response_text  # noqa: E402
from model import Config, MicroLM  # noqa: E402


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_package(directory, expected_params=None):
    directory = Path(directory)
    manifest = json.loads((directory / "manifest.json").read_text())
    files = manifest.get("files")
    essential = {"model.safetensors", "config.json", "tok.model", "model.py", "episode_prompt.py"}
    if not isinstance(files, dict) or not essential.issubset(files):
        raise ValueError("package manifest incomplete")
    for name, entry in files.items():
        if not isinstance(name, str) or Path(name).name != name or not isinstance(entry, dict):
            raise ValueError("package manifest invalid")
        path = directory / name
        if entry.get("bytes") != path.stat().st_size or entry.get("sha256") != sha256(path):
            raise ValueError(f"package manifest hash mismatch: {name}")
    for name in ("model.py", "episode_prompt.py"):
        if sha256(directory / name) != sha256(ROOT / "scripts" / "llm" / name):
            raise ValueError(f"package runtime mismatch: {name}")
    config = json.loads((directory / "config.json").read_text())
    if config.get("corpus_format") != "episode":
        raise ValueError("evex-6-luna requires corpus_format=episode")
    token_hash = config.get("tokenizer_sha256")
    if not isinstance(token_hash, str) or not re.fullmatch(r"[0-9a-f]{64}", token_hash):
        raise ValueError("package lacks tokenizer_sha256")
    token_path = directory / "tok.model"
    if sha256(token_path) != token_hash:
        raise ValueError("package tokenizer hash mismatch")
    tokenizer = spm.SentencePieceProcessor(model_file=str(token_path))
    if tokenizer.vocab_size() != config.get("vocab_size"):
        raise ValueError("package tokenizer vocabulary/config mismatch")
    required = ("<|body|>", "<|conv|>", "<|end|>", "<|re|>", "<|cx|>", "<|s0|>")
    if any(tokenizer.piece_to_id(piece) == tokenizer.unk_id() for piece in required):
        raise ValueError("package tokenizer is not episode-compatible")
    if any(tokenizer.piece_to_id(f"<|s{i}|>") == tokenizer.unk_id() for i in range(147)):
        raise ValueError("package tokenizer lacks 147 named speakers")
    if any(tokenizer.piece_to_id(f"<|c{i}|>") == tokenizer.unk_id() for i in range(16)):
        raise ValueError("package tokenizer lacks 16 named channels")
    if tokenizer.piece_to_id("<|s147|>") != tokenizer.unk_id() or tokenizer.piece_to_id("<|c16|>") != tokenizer.unk_id():
        raise ValueError("package tokenizer has unexpected named speaker/channel count")
    if expected_params is not None:
        expected = {"vocab_size": 24576, "context": 1024, "n_layers": 12,
                    "d_model": 640, "ffn_dim": 1792, "n_heads": 10,
                    "n_kv_heads": 2, "ple": True, "d_ple": 64, "qk_norm": True}
        if any(config.get(key) != value for key, value in expected.items()):
            raise ValueError("production architecture differs from evex-6-luna")
    fields = Config.__dataclass_fields__
    absent = [name for name in fields if name not in config]
    if absent:
        raise ValueError(f"package config incomplete: {absent}")
    cfg = Config(**{name: config[name] for name in fields})
    cfg.dropout = cfg.attn_dropout = 0.0
    weights = load_file(str(directory / "model.safetensors"), device="cpu")
    if "head.weight" in weights:
        raise ValueError("untied head.weight in package")
    if "embed.weight" not in weights:
        raise ValueError("package missing embed.weight")
    if any(value.is_floating_point() and not torch.isfinite(value).all().item()
           for value in weights.values()):
        raise ValueError("package contains non-finite model weights")
    weights["head.weight"] = weights["embed.weight"]
    model = MicroLM(cfg)
    model.load_state_dict(weights, strict=True)
    model.eval()
    if model.head.weight is not model.embed.weight:
        raise ValueError("model lost tied embeddings")
    if config.get("params") != model.parameter_count():
        raise ValueError("package parameter count mismatch")
    if expected_params is not None and model.parameter_count() != expected_params:
        raise ValueError("package is not the 89,179,328-parameter evex-6-luna architecture")
    return tokenizer, cfg, model, config


def valid_episode(value):
    if not isinstance(value, dict) or not isinstance(value.get("turns"), list):
        raise ValueError("episode object with turns is required")
    turns = value["turns"]
    if len(turns) > 15:
        raise ValueError("episode has more than 15 context turns")
    identifiers = set()
    role = re.compile(r"<\|(?:s\d+|[a-hz])\|>")
    channel = re.compile(r"<\|(?:c(?:[0-9]|1[0-5])|cx)\|>")
    if not isinstance(value.get("channel"), str) or not channel.fullmatch(value["channel"]):
        raise ValueError("invalid episode channel")
    if not isinstance(value.get("target"), str) or not role.fullmatch(value["target"]):
        raise ValueError("invalid episode target")
    for turn in turns:
        if not isinstance(turn, dict) or not isinstance(turn.get("id"), str) or not turn["id"]:
            raise ValueError("invalid episode turn id")
        if turn["id"] in identifiers:
            raise ValueError("duplicate episode turn id")
        identifiers.add(turn["id"])
        if not isinstance(turn.get("speaker"), str) or not role.fullmatch(turn["speaker"]):
            raise ValueError("invalid episode speaker")
        if not isinstance(turn.get("text"), str):
            raise ValueError("invalid episode body")
        if turn.get("reply_to") is not None and not isinstance(turn["reply_to"], str):
            raise ValueError("invalid episode reply reference")
    if value.get("reply_to") is not None and not isinstance(value["reply_to"], str):
        raise ValueError("invalid target reply reference")
    return turns


def prompt_fields(episode):
    def speaker(piece):
        match = re.fullmatch(r"<\|s(\d+)\|>", piece)
        return int(match.group(1)) if match else piece[2:-2]

    turns = [{**turn, "speaker": speaker(turn["speaker"])} for turn in episode["turns"]]
    return turns, speaker(episode["target"]), episode["channel"][3:-2]


def make_handler(tokenizer, cfg, model, config, token, max_new_cap):
    end_id = tokenizer.piece_to_id("<|end|>")
    structural = ["<|conv|>", "<|body|>", "<|re|>", "<|cx|>"]
    structural += [f"<|c{i}|>" for i in range(16)]
    structural += [f"<|s{i}|>" for i in range(147)]
    structural += [f"<|{x}|>" for x in "abcdefghz"]
    normalized = ["<file>", "<url>", "<mention>", "<channel>", "<time>", "<code>", "</code>"]
    ban = sorted({tokenizer.piece_to_id(piece) for piece in structural + normalized
                  if tokenizer.piece_to_id(piece) != tokenizer.unk_id()})
    info = {"model": "evex-6-luna", "format": "episode", "protocol": "episode-v1",
            "roles": [f"<|{c}|>" for c in "abcdefgh"], "overflow": "<|z|>",
            "speakers": [f"<|s{i}|>" for i in range(147)],
            "channels": [f"<|c{i}|>" for i in range(16)], "channel_overflow": "<|cx|>",
            "quality": None, "params": model.parameter_count(),
            "epoch": config.get("trained_epoch"), "val_loss": config.get("val_loss")}
    lock = threading.Lock()

    class Handler(GuardedHandler):
        pass

    Handler.token = token

    def get(self):
        if not self._authorized():
            return
        self._send(200, info) if self.path == "/health" else self._send(404, {"error": "not found"})

    def post(self):
        if not self._authorized():
            return
        if self.path != "/generate":
            self._send(404, {"error": "not found"}, close=True)
            return
        payload = self._read_json()
        if payload is None:
            return
        try:
            episode = payload.get("episode")
            turns = valid_episode(episode)
            for piece in [episode["channel"], episode["target"], *[t["speaker"] for t in turns]]:
                if tokenizer.piece_to_id(piece) == tokenizer.unk_id():
                    raise ValueError("episode token absent from tokenizer")
            max_new = int(payload.get("max_new_tokens", 160))
            min_new = int(payload.get("min_new_tokens", 2))
            top_k = int(payload.get("top_k", 40))
            temp = float(payload.get("temperature", 0.9))
            if not 1 <= max_new <= max_new_cap or not 0 <= min_new <= max_new or not 1 <= top_k <= cfg.vocab_size or not 0 < temp <= 3:
                raise ValueError("invalid generation limits")
            prompt_turns, target, channel = prompt_fields(episode)
            full = build_prompt(tokenizer, prompt_turns, target, channel=channel,
                                reply_to=episode.get("reply_to"), fmt="episode")
            if payload.get("prompt") != full:
                raise ValueError("episode prompt mismatch")
            prompt, ids, selected = fit_prompt(tokenizer, prompt_turns, target,
                                       channel=channel, reply_to=episode.get("reply_to"),
                                       fmt="episode", max_turns=15, context=cfg.context, reserve=max_new)
            with lock:
                output = model.generate(torch.tensor([ids], dtype=torch.long), max_new_tokens=max_new,
                                        temperature=temp, top_k=top_k, stop_id=end_id,
                                        ban_ids=ban, min_new_tokens=min_new)
            completion = response_text(tokenizer, output[0].tolist(), len(ids), end_id)
            self._send(200, {"text": prompt + completion, "completion": completion,
                             "truncated_turns": len(turns) - len(selected), **info})
        except (ValueError, TypeError, KeyError) as error:
            self._send(400, {"error": str(error)})
        except Exception as error:  # noqa: BLE001
            self._send(500, {"error": str(error)})

    Handler.do_GET = get
    Handler.do_POST = post
    return Handler


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8780)
    parser.add_argument("--threads", type=int, default=3)
    parser.add_argument("--max-new-cap", type=int, default=160)
    args = parser.parse_args()
    token = os.environ.get("MIMIC_SERVER_TOKEN") or None
    problem = bind_error(args.host, token)
    if problem:
        raise SystemExit(problem)
    torch.set_num_threads(args.threads)
    torch.set_grad_enabled(False)
    tokenizer, cfg, model, config = load_package(args.model, expected_params=89_179_328)
    handler = make_handler(tokenizer, cfg, model, config, token, args.max_new_cap)
    print(f"evex-6-luna {model.parameter_count():,} params / {args.host}:{args.port}", flush=True)
    ThreadingHTTPServer((args.host, args.port), handler).serve_forever()


if __name__ == "__main__":
    main()
