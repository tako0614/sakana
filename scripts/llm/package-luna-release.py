#!/usr/bin/env python3
"""Create a minimal, deterministic, privacy-conscious Evex-6-Luna release."""

import argparse
import dataclasses
import hashlib
import importlib.util
import json
import math
import shutil
from numbers import Real
from pathlib import Path

import torch
from safetensors.torch import save_file
import sentencepiece as spm


SAMPLE = r'''"""Minimal Evex-6-Luna inference CLI.

Input is a JSON array of turns, for example:
  [{"id":"a","speaker":"anonymous","text":"やあ"}]
Use --persona-rank N to select a public speaker rank. No names or user IDs are
included in this package. Turn speaker values may be "anonymous" or an available
anonymous role (a-h/z); the reply target is selected by numeric persona rank.
reply_to fields refer to turn IDs.
"""
import argparse, hashlib, json
from pathlib import Path
import sentencepiece as spm
import torch
from model import Config, MicroLM
from episode_prompt import fit_prompt, response_text, speaker_token

def main():
    p = argparse.ArgumentParser()
    p.add_argument("--turns", default="[]", help="JSON array of prior turns")
    p.add_argument("--persona-rank", default="0", help="public rank, or anonymous")
    p.add_argument("--reply-to", help="prior turn ID to reply to")
    p.add_argument("--channel", default="0")
    p.add_argument("--max-new", type=int, default=100)
    p.add_argument("--temperature", type=float, default=0.9)
    p.add_argument("--top-k", type=int, default=40)
    p.add_argument("--min-new", type=int, default=2)
    p.add_argument("--seed", type=int, default=0)
    p.add_argument("--device", default="cpu")
    a = p.parse_args()
    root = Path(__file__).resolve().parent
    cfgdata = json.loads((root / "config.json").read_text())
    actual_tokenizer_sha = hashlib.sha256((root / "tok.model").read_bytes()).hexdigest()
    if actual_tokenizer_sha != cfgdata.get("tokenizer_sha256"):
        raise SystemExit("tokenizer SHA-256 mismatch")
    sp = spm.SentencePieceProcessor(model_file=str(root / "tok.model"))
    if cfgdata.get("corpus_format") != "episode" or cfgdata.get("vocab_size") != sp.get_piece_size():
        raise SystemExit("package tokenizer/config mismatch")
    cfg = Config(**{k: cfgdata[k] for k in Config.__dataclass_fields__ if k in cfgdata})
    if cfg.vocab_size != sp.get_piece_size(): raise SystemExit("tokenizer vocabulary mismatch")
    model = MicroLM(cfg)
    from safetensors.torch import load_file
    state = load_file(str(root / "model.safetensors"), device="cpu")
    state["head.weight"] = state["embed.weight"]
    model.load_state_dict(state, strict=True)
    model.to(a.device).eval()
    turns = json.loads(a.turns)
    if not isinstance(turns, list): raise SystemExit("--turns must be a JSON array")
    for i, turn in enumerate(turns):
        turn.setdefault("id", str(i))
        turn.setdefault("text", "")
        if turn.get("speaker") == "anonymous": turn["speaker"] = "a"
    target = a.persona_rank
    if target == "anonymous": target = "a"
    elif target.isdigit(): target = int(target)
    speaker_token(sp, target)
    prompt, ids, _ = fit_prompt(sp, turns, target, channel=a.channel,
                                reply_to=a.reply_to, fmt="episode",
                                context=cfg.context, reserve=a.max_new)
    structural = ["<|conv|>", "<|body|>", "<|re|>", "<|cx|>"]
    structural += [f"<|c{i}|>" for i in range(16)]
    structural += [f"<|s{i}|>" for i in range(147)]
    structural += [f"<|{x}|>" for x in "abcdefghz"]
    normalized = ["<file>", "<url>", "<mention>", "<channel>", "<time>", "<code>", "</code>"]
    ban_ids = sorted({sp.piece_to_id(piece) for piece in structural + normalized
                      if sp.piece_to_id(piece) != sp.unk_id()})
    torch.manual_seed(a.seed)
    got = model.generate(torch.tensor([ids], dtype=torch.long, device=a.device),
                         max_new_tokens=a.max_new, temperature=a.temperature,
                         top_k=a.top_k, stop_id=sp.piece_to_id("<|end|>"),
                         ban_ids=ban_ids, min_new_tokens=a.min_new)
    print(response_text(sp, got[0].tolist(), len(ids), sp.piece_to_id("<|end|>")))

if __name__ == "__main__": main()
'''


def sha256(path):
    h = hashlib.sha256()
    with Path(path).open("rb") as f:
        for block in iter(lambda: f.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def finite(value, where="checkpoint"):
    if isinstance(value, torch.Tensor):
        if value.is_floating_point() and not torch.isfinite(value).all().item():
            raise ValueError(f"non-finite tensor in {where}")
    elif isinstance(value, dict):
        for key, item in value.items(): finite(item, f"{where}.{key}")
    elif isinstance(value, (tuple, list)):
        for i, item in enumerate(value): finite(item, f"{where}[{i}]")
    elif isinstance(value, float) and not math.isfinite(value):
        raise ValueError(f"non-finite value in {where}")


def load_model_module(path):
    spec = importlib.util.spec_from_file_location("luna_release_model", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def extract_tokenizer_hash(blob, tok_path):
    candidates = [blob.get("tokenizer_sha256"),
                  (blob.get("resume") or {}).get("run_id", {}).get("data", {}).get("tokenizer")]
    candidates = [x for x in candidates if x]
    if not candidates:
        raise ValueError("checkpoint has no tokenizer SHA-256 identity")
    actual = sha256(tok_path)
    if any(x != actual for x in candidates):
        raise ValueError("checkpoint/tokenizer SHA-256 mismatch")
    return actual


def package(checkpoint, tokenizer_dir, out, runtime_dir, metadata_path=None, artifact_stage=None):
    checkpoint, tokenizer_dir, out = map(Path, (checkpoint, tokenizer_dir, out))
    runtime_dir = Path(runtime_dir) if runtime_dir else Path(__file__).parent
    tok = tokenizer_dir / "tok.model"
    if not tok.is_file(): raise ValueError(f"missing tokenizer: {tok}")
    model_src, prompt_src = runtime_dir / "model.py", runtime_dir / "episode_prompt.py"
    if not model_src.is_file() or not prompt_src.is_file():
        raise ValueError("runtime-dir must contain model.py and episode_prompt.py")
    # Training checkpoints include numpy RNG state in addition to tensors, so
    # weights_only=True rejects the trusted local training artifact. Only the
    # validated model state is ever written to the public package.
    blob = torch.load(checkpoint, map_location="cpu", weights_only=False)
    if not isinstance(blob, dict) or not isinstance(blob.get("config"), dict) or not isinstance(blob.get("model"), dict):
        raise ValueError("checkpoint must contain config and model mappings")
    epoch = blob.get("epoch")
    if isinstance(epoch, bool) or not isinstance(epoch, Real) or not math.isfinite(float(epoch)) or epoch < 0:
        raise ValueError("checkpoint epoch must be a finite nonnegative number")
    metrics = {}
    for key in ("train_loss", "val_loss"):
        value = blob.get(key)
        if value is not None:
            if isinstance(value, bool) or not isinstance(value, Real) or not math.isfinite(float(value)):
                raise ValueError(f"checkpoint {key} must be finite numeric or null")
        metrics[key] = value
    val_scope = blob.get("val_scope")
    if val_scope is not None and not isinstance(val_scope, str):
        raise ValueError("checkpoint val_scope must be a string or null")
    module = load_model_module(model_src)
    run_id = (blob.get("resume") or {}).get("run_id") or {}
    saved_model_sha = (run_id.get("code") or {}).get("model")
    if saved_model_sha and saved_model_sha != sha256(model_src):
        raise ValueError("runtime model.py SHA-256 differs from checkpoint run identity")
    known = set(module.Config.__dataclass_fields__)
    unknown = sorted(set(blob["config"]) - known)
    if unknown: raise ValueError(f"unknown Config keys: {unknown}")
    cfg = module.Config(**blob["config"])
    model = module.MicroLM(cfg)
    finite(blob["model"], "model")
    if ("embed.weight" not in blob["model"] or "head.weight" not in blob["model"] or
            not torch.equal(blob["model"]["embed.weight"], blob["model"]["head.weight"])):
        raise ValueError("checkpoint tied head.weight must exactly equal embed.weight")
    model.load_state_dict(blob["model"], strict=True)
    tokenizer_sha = extract_tokenizer_hash(blob, tok)
    processor = spm.SentencePieceProcessor(model_file=str(tok))
    if cfg.vocab_size != processor.get_piece_size():
        raise ValueError("checkpoint/tokenizer vocabulary mismatch")
    for required in ("<|body|>", "<|conv|>", "<|end|>"):
        if processor.piece_to_id(required) == processor.unk_id():
            raise ValueError(f"episode tokenizer missing required token: {required}")
    metadata = json.loads(Path(metadata_path).read_text(encoding="utf-8")) if metadata_path else {}
    derived_stages = [x for x in (blob.get("artifact_stage"), (run_id.get("args") or {}).get("stage_id"))
                      if x is not None and str(x).strip()]
    if len({str(x).strip() for x in derived_stages}) > 1:
        raise ValueError(f"conflicting checkpoint stage metadata: {derived_stages}")
    derived_stage = str(derived_stages[0]).strip() if derived_stages else None
    explicit_stages = [x for x in (metadata.get("artifact_stage"), artifact_stage)
                       if x is not None and str(x).strip()]
    if len({str(x).strip() for x in explicit_stages}) > 1:
        raise ValueError(f"conflicting explicit artifact stages: {explicit_stages}")
    explicit_stage = str(explicit_stages[0]).strip() if explicit_stages else None
    if derived_stage and explicit_stage and derived_stage != explicit_stage:
        raise ValueError("explicit artifact stage conflicts with checkpoint run identity")
    resolved_stage = derived_stage or explicit_stage
    if not resolved_stage:
        raise ValueError("checkpoint stage is absent; pass explicit --artifact-stage")
    # Export only validated model weights, omitting the tied output alias.
    state = model.state_dict()
    tensors = {k: v.detach().cpu().contiguous().clone() for k, v in state.items()
               if k != "head.weight"}
    if "embed.weight" not in tensors: raise ValueError("tied embedding weight missing")
    if out.exists() and any(out.iterdir()): raise ValueError(f"refusing to overwrite non-empty output: {out}")
    out.mkdir(parents=True, exist_ok=True)
    save_file(tensors, str(out / "model.safetensors"), metadata={"format": "pt"})
    shutil.copyfile(tok, out / "tok.model")
    shutil.copyfile(model_src, out / "model.py")
    shutil.copyfile(prompt_src, out / "episode_prompt.py")
    (out / "sample.py").write_text(SAMPLE, encoding="utf-8")
    (out / "requirements.txt").write_text("torch>=2.1\nsafetensors>=0.4\nsentencepiece>=0.1.99\n", encoding="utf-8")
    cfg_json = dataclasses.asdict(cfg)
    cfg_json.update(architecture="Evex-6-Luna decoder-only transformer",
                    artifact_stage=resolved_stage,
                    corpus_format="episode", tokenizer_sha256=tokenizer_sha,
                    tie_word_embeddings=True,
                    params=model.parameter_count(), trained_epoch=epoch,
                    train_loss=metrics["train_loss"], val_loss=metrics["val_loss"],
                    val_scope=val_scope)
    cfg_json["persona_ranks"] = []
    rank = 0
    while processor.piece_to_id(f"<|s{rank}|>") != processor.unk_id():
        cfg_json["persona_ranks"].append(rank)
        rank += 1
    cfg_json["anonymous_role"] = "a"
    (out / "config.json").write_text(json.dumps(cfg_json, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    card = ["# Evex-6-Luna", "", "実験段階の初回リリースです。Evex-3.5より優れているという評価結果はありません。",
            "短い会話向けのscratch実験モデルです。重み・tokenizer・推論コードを含み、raw会話ログ、optimizer状態、話者対応表、channel IDは含みません。", "",
            "## 使い方", "", "```sh", "pip install -r requirements.txt",
            "python sample.py --turns '[{\"id\":\"u1\",\"speaker\":\"a\",\"text\":\"今日は何してた？\"}]' --persona-rank 0 --reply-to u1 --channel x",
            "```", "", "`persona_ranks`は匿名の公開順位だけを示します。名前やユーザーIDとの対応表はありません。",
            "", "## Artifact-derived configuration", "",
            f"- Parameters: {cfg_json['params']:,}",
            f"- Architecture: {cfg_json['architecture']}",
            f"- Stage: {cfg_json['artifact_stage']}",
            f"- Training epoch: {cfg_json['trained_epoch']}",
            f"- Validation loss: {cfg_json['val_loss']}",
            f"- Validation scope: {cfg_json['val_scope']}",
            f"- Context: {cfg.context}; vocabulary: {cfg.vocab_size}",
            "",
            "## Evaluation", "", str(metadata.get("summary", "評価サマリーはまだ提供されていません。")), ""]
    if metadata.get("evaluation") is not None:
        card.extend(["```json", json.dumps(metadata["evaluation"], ensure_ascii=False, indent=2, sort_keys=True), "```", ""])
    if metadata.get("rl_summary"):
        card.extend(["## RL", "", str(metadata["rl_summary"]), ""])
    (out / "README.md").write_text("\n".join(card), encoding="utf-8")
    files = {}
    for p in sorted(out.iterdir(), key=lambda p: p.name):
        if p.is_file(): files[p.name] = {"sha256": sha256(p), "bytes": p.stat().st_size}
    manifest = {"model_name": "evex-6-luna", "experimental": True,
                "source_checkpoint_sha256": sha256(checkpoint), "tokenizer_sha256": tokenizer_sha,
                "config": {k: cfg_json[k] for k in ("params", "n_layers", "d_model", "n_heads", "n_kv_heads", "ffn_dim", "context", "vocab_size", "artifact_stage")},
                "files": files}
    (out / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return manifest


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("checkpoint", type=Path)
    p.add_argument("tokenizer_dir", type=Path, help="directory containing tok.model")
    p.add_argument("out", type=Path)
    p.add_argument("--runtime-dir", type=Path, help="frozen directory with model.py and episode_prompt.py")
    p.add_argument("--metadata", type=Path, help="JSON with optional summary/evaluation fields")
    p.add_argument("--artifact-stage", help="explicit artifact stage when checkpoint metadata is absent")
    a = p.parse_args()
    manifest = package(a.checkpoint, a.tokenizer_dir, a.out, a.runtime_dir, a.metadata, a.artifact_stage)
    print(json.dumps({"output": str(a.out), "files": len(manifest["files"]), "params": manifest["config"]["params"]}, sort_keys=True))


if __name__ == "__main__":
    try: main()
    except (ValueError, OSError, RuntimeError) as exc: raise SystemExit(str(exc))
