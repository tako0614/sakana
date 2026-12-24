"""Small, isolated package and HTTP check for the episode serving contract."""

import hashlib
import http.client
import importlib.util
import json
import sys
import tempfile
import threading
import shutil
from dataclasses import asdict
from http.server import ThreadingHTTPServer
from pathlib import Path

from safetensors.torch import save_file
import torch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("mimic_luna_server", ROOT / "laws/society/vex-bot/mimic/server-6-luna.py")
server_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(server_module)
from model import Config, MicroLM  # noqa: E402
from episode_prompt import build_prompt, fit_prompt  # noqa: E402

token_file = ROOT / "corpus-v14-evex6-clean/tok.model"
if not token_file.exists():
    raise SystemExit("episode tokenizer fixture is missing")

with tempfile.TemporaryDirectory(prefix="sakana-mimic-v6-check-") as temp:
    package = Path(temp)
    (package / "tok.model").write_bytes(token_file.read_bytes())
    for name in ("model.py", "episode_prompt.py"):
        shutil.copy(ROOT / "scripts" / "llm" / name, package / name)
    cfg = Config(vocab_size=24576, n_layers=1, d_model=40, n_heads=5, n_kv_heads=1,
                 ffn_dim=64, context=128, dropout=0.0, ple=False, qk_norm=False)
    model = MicroLM(cfg)
    state = {key: value.contiguous() for key, value in model.state_dict().items() if key != "head.weight"}
    save_file(state, str(package / "model.safetensors"))
    config = {**asdict(cfg), "corpus_format": "episode", "params": model.parameter_count(),
              "tokenizer_sha256": hashlib.sha256(token_file.read_bytes()).hexdigest()}
    (package / "config.json").write_text(json.dumps(config))

    def write_manifest():
        names = ("model.safetensors", "config.json", "tok.model", "model.py", "episode_prompt.py")
        (package / "manifest.json").write_text(json.dumps({"files": {
            name: {"sha256": hashlib.sha256((package / name).read_bytes()).hexdigest(),
                   "bytes": (package / name).stat().st_size} for name in names
        }}))

    write_manifest()

    sp, loaded_cfg, loaded_model, loaded_config = server_module.load_package(package)
    assert loaded_cfg.context == 128 and loaded_model.head.weight is loaded_model.embed.weight
    poisoned = dict(state)
    poisoned["embed.weight"] = state["embed.weight"].clone()
    poisoned["embed.weight"][0, 0] = torch.nan
    save_file(poisoned, str(package / "model.safetensors"))
    write_manifest()
    try:
        server_module.load_package(package)
    except ValueError as error:
        assert "non-finite" in str(error)
    else:
        raise AssertionError("non-finite weights were accepted")
    save_file(state, str(package / "model.safetensors"))
    (package / "episode_prompt.py").write_text("# altered runtime\n")
    write_manifest()
    try:
        server_module.load_package(package)
    except ValueError as error:
        assert "runtime mismatch" in str(error)
    else:
        raise AssertionError("mismatched runtime was accepted")
    shutil.copy(ROOT / "scripts/llm/episode_prompt.py", package / "episode_prompt.py")
    write_manifest()
    config["tokenizer_sha256"] = "0" * 64
    (package / "config.json").write_text(json.dumps(config))
    write_manifest()
    try:
        server_module.load_package(package)
    except ValueError as error:
        assert "tokenizer hash mismatch" in str(error)
    else:
        raise AssertionError("mismatched tokenizer was accepted")
    config["tokenizer_sha256"] = loaded_config["tokenizer_sha256"]
    (package / "config.json").write_text(json.dumps(config))
    write_manifest()

    turns = [{"id": "old", "speaker": "<|a|>", "text": "昔の話", "reply_to": None},
             {"id": "new", "speaker": "<|s0|>", "text": "今日はどう？", "reply_to": "old"}]
    expected = "<|c0|><|conv|>m0 <|a|><|body|>昔の話m1 <|s0|><|re|>m0<|body|>今日はどう？<|s0|><|re|>m1<|body|>"
    episode = {"turns": turns, "channel": "<|c0|>", "target": "<|s0|>", "reply_to": "new"}
    prompt_turns, target, channel = server_module.prompt_fields(episode)
    assert build_prompt(sp, prompt_turns, target, channel=channel, reply_to="new", fmt="episode") == expected
    prompt, ids, selected = fit_prompt(sp, prompt_turns, target, channel=channel, reply_to="new",
                                       fmt="episode", context=128, reserve=1)
    assert prompt == expected and selected == prompt_turns and ids
    long_turns = [{"id": "too-long", "speaker": "a", "text": "昔" * 200, "reply_to": None},
                  {"id": "recent", "speaker": 0, "text": "今日", "reply_to": "too-long"}]
    shortened, short_ids, kept = fit_prompt(sp, long_turns, 0, channel="0", reply_to="recent",
                                             fmt="episode", context=128, reserve=1)
    assert [turn["id"] for turn in kept] == ["recent"]
    assert shortened == "<|c0|><|conv|>m0 <|s0|><|re|>unknown<|body|>今日<|s0|><|re|>m0<|body|>"
    assert len(short_ids) < 128

    handler = server_module.make_handler(sp, loaded_cfg, loaded_model, loaded_config, None, 8)
    http_server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    worker = threading.Thread(target=http_server.serve_forever, daemon=True)
    worker.start()

    def request(method, path, body=None):
        connection = http.client.HTTPConnection("127.0.0.1", http_server.server_address[1], timeout=30)
        payload = json.dumps(body).encode() if body is not None else None
        connection.request(method, path, body=payload, headers={"content-type": "application/json"})
        response = connection.getresponse()
        value = response.status, json.loads(response.read())
        connection.close()
        return value

    try:
        code, health = request("GET", "/health")
        assert code == 200 and health["protocol"] == "episode-v1" and health["format"] == "episode"
        assert health["model"] == "evex-6-luna"
        payload = {"episode": episode, "prompt": expected, "max_new_tokens": 1, "min_new_tokens": 0,
                   "top_k": 1, "temperature": 0.9}
        code, result = request("POST", "/generate", {**payload, "prompt": "legacy prompt"})
        assert code == 400 and "prompt mismatch" in result["error"]
        code, result = request("POST", "/generate", payload)
        assert code == 200, result
        assert result["format"] == "episode" and isinstance(result["completion"], str)
        assert result["text"].startswith(expected) and result["truncated_turns"] == 0
    finally:
        http_server.shutdown()
        worker.join(timeout=5)

print("evex-6-luna serving ok (strict package/tokenizer, episode prompt, HTTP generation)")
