"""Build a private Kaggle input/kernel package from a verified local corpus.

No Kaggle or Hugging Face request is made. Fill kaggle-launch-config.template.json
with the actual corpus path, account quota readback and owned repo IDs first.
"""

import argparse
import base64
import datetime as dt
import hashlib
import json
import math
import re
import shutil
import subprocess
import sys
import tempfile
import zlib
from pathlib import Path

import numpy as np
import sentencepiece as spm


ROOT = Path(__file__).resolve().parents[2]
GENERATOR = ROOT / "scripts/llm/make-kaggle-notebook.py"
GENERATED_RUNNER = ROOT / "dist/evex-3-run.py"
CONTROLLER_SOURCE = ROOT / "scripts/llm/kaggle-stage-controller.py"
REPO_ID = re.compile(r"^[A-Za-z0-9_-]+/[A-Za-z0-9][A-Za-z0-9_.-]*$")
FILE_NAME = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")
EXTRA_NPY = re.compile(
    r"^(?:pretrain|train|reacted|val)\.(?:u16|keep|keep-mask\.u8|windows)\.npy$"
)
TRAIN_NAME = {"pretrain": "pretrain", "finetune": "train",
              "reacted": "reacted", "control": "train"}
CONTEXT = {"69M": 1024, "89M-PLE": 1024, "69M-fallback": 1024, "19M": 1024,
           "30M": 1024, "45M": 1024, "19M-c2048": 2048}


def fail(message):
    raise SystemExit(message)


def required(config, key):
    value = config.get(key)
    if not isinstance(value, str) or not value.strip():
        fail(f"{key} は実際の値を指定する")
    if any(marker in value.lower() for marker in ("placeholder", "example", "your-")):
        fail(f"{key} に placeholder は使えない")
    return value.strip()


def positive(config, key):
    value = config.get(key)
    if (isinstance(value, bool) or not isinstance(value, (int, float)) or
            not math.isfinite(value) or value <= 0):
        fail(f"{key} は正の数にする")
    return value


def nonnegative(config, key):
    value = config.get(key)
    if (isinstance(value, bool) or not isinstance(value, (int, float)) or
            not math.isfinite(value) or value < 0):
        fail(f"{key} は有限の 0 以上の数にする")
    return value


def optional_artifact(config, kind):
    repo, path, revision = (config.get(f"{kind}_{part}") for part in
                            ("repo", "path", "revision"))
    if bool(repo) != bool(path) or (revision and not repo):
        fail(f"{kind}_repo/path は両方、revision はそれらと一緒に指定する")
    if not repo:
        return {}
    if not REPO_ID.fullmatch(repo) or not isinstance(path, str) or not path.endswith(".pt"):
        fail(f"{kind} の repo/path が不正")
    if path.startswith("/") or ".." in Path(path).parts:
        fail(f"{kind}_path は repo 内相対パスにする")
    prefix = f"EVEX_{kind.upper()}"
    result = {f"{prefix}_REPO": repo, f"{prefix}_PATH": path}
    if revision:
        result[f"{prefix}_REVISION"] = revision
    return result


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(8 * 1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def load_arrays(source, stage, train_mask, val_mask, min_train_tokens, context):
    train_file = source / f"{TRAIN_NAME[stage]}.u16.npy"
    val_file = source / "val.u16.npy"
    train_windows_file = source / f"{TRAIN_NAME[stage]}.windows.npy"
    val_windows_file = source / "val.windows.npy"
    files = [source / "tok.model", train_file, val_file,
             source / train_mask, source / val_mask,
             train_windows_file, val_windows_file]
    for path in files:
        if not path.is_file() or path.stat().st_size == 0:
            fail(f"入力artifactが未完成: {path}")
    train = np.load(train_file, mmap_mode="r", allow_pickle=False)
    val = np.load(val_file, mmap_mode="r", allow_pickle=False)
    train_keep = np.load(source / train_mask, mmap_mode="r", allow_pickle=False)
    val_keep = np.load(source / val_mask, mmap_mode="r", allow_pickle=False)
    if train.ndim != 1 or val.ndim != 1 or train.dtype != np.uint16 or val.dtype != np.uint16:
        fail("token cache は 1D uint16 .npy にする")
    if len(train) < min_train_tokens or len(val) < 1:
        fail("token cache の長さが不足。実データのartifactを指定する")
    if train_keep.ndim != 1 or val_keep.ndim != 1 or len(train_keep) != len(train) or len(val_keep) != len(val):
        fail("train/val keep mask の長さが token cache と一致しない")
    if not np.issubdtype(train_keep.dtype, np.bool_) and not np.issubdtype(train_keep.dtype, np.integer):
        fail("train keep mask は bool/int 配列にする")
    if not np.issubdtype(val_keep.dtype, np.bool_) and not np.issubdtype(val_keep.dtype, np.integer):
        fail("val keep mask は bool/int 配列にする")
    train_window_count = 0
    for path, size in ((train_windows_file, len(train)), (val_windows_file, len(val))):
        windows = np.load(path, mmap_mode="r", allow_pickle=False)
        if (windows.ndim != 2 or windows.shape[1] != 2 or len(windows) == 0 or
                windows.dtype != np.int64 or
                np.any(windows[:, 0] < 0) or np.any(windows[:, 1] < 2) or
                np.any(windows[:, 1] > context + 1) or
                np.any(windows[:, 0] > size - windows[:, 1])):
            fail(f"window index が不正: {path}")
        if path == train_windows_file:
            train_window_count = len(windows)
    return files, len(train), len(val), train_window_count


def extra_corpus_files(source, names, selected):
    if not isinstance(names, list):
        fail("extra_corpus_files はファイル名の配列にする")
    seen = {path.name for path in selected}
    extras = []
    for name in names:
        if not isinstance(name, str) or not EXTRA_NPY.fullmatch(name):
            fail(f"extra_corpus_files は許可された corpus_dir 直下の .npy 名だけ: {name!r}")
        if name in seen:
            continue
        path = source / name
        if path.is_symlink() or not path.is_file() or path.stat().st_size == 0:
            fail(f"extra_corpus_files の入力artifactが未完成: {path}")
        seen.add(name)
        extras.append(path)
    return extras


def notebook(dataset_id, settings, hashes, *, embedded_runner=None,
             controller_source=None, controller_plan=None):
    runner_setup = ""
    run_target = "root / 'run.py'"
    if embedded_runner is not None:
        digest = hashlib.sha256(embedded_runner).hexdigest()
        payload = base64.b64encode(zlib.compress(embedded_runner, level=9)).decode("ascii")
        runner_setup = (
            "import base64, zlib\n"
            f"embedded_runner_sha256 = {digest!r}\n"
            f"embedded_runner_payload = {payload!r}\n"
            "embedded_runner_bytes = zlib.decompress(base64.b64decode(embedded_runner_payload, validate=True))\n"
            "if hashlib.sha256(embedded_runner_bytes).hexdigest() != embedded_runner_sha256:\n"
            "    raise RuntimeError('notebook 同梱 runner の hash が一致しない')\n"
            "runner_path = Path('/kaggle/working') / ('evex-runner-' + embedded_runner_sha256[:16] + '.py')\n"
            "if runner_path.exists():\n"
            "    if hashlib.sha256(runner_path.read_bytes()).hexdigest() != embedded_runner_sha256:\n"
            "        raise RuntimeError('既存の notebook runner と hash が違う')\n"
            "else:\n"
            "    with runner_path.open('xb') as stream: stream.write(embedded_runner_bytes)\n"
            "if hashlib.sha256(runner_path.read_bytes()).hexdigest() != embedded_runner_sha256:\n"
            "    raise RuntimeError('書き出した notebook runner の hash が違う')\n"
            "print('dataset run.py sha256=', expected_hashes['run.py'],\n"
            "      '実行する notebook runner sha256=', embedded_runner_sha256, flush=True)\n"
        )
        run_target = "runner_path"
    if controller_source is not None:
        if embedded_runner is None or not isinstance(controller_plan, dict):
            fail("controller notebook には同梱 runner と plan が必要")
        controller_hash = hashlib.sha256(controller_source).hexdigest()
        controller_payload = base64.b64encode(zlib.compress(controller_source, level=9)).decode("ascii")
        plan_json = json.dumps(controller_plan, ensure_ascii=False, sort_keys=True)
        runner_setup += (
            f"controller_sha256 = {controller_hash!r}\n"
            f"controller_payload = {controller_payload!r}\n"
            "controller_bytes = zlib.decompress(base64.b64decode(controller_payload, validate=True))\n"
            "if hashlib.sha256(controller_bytes).hexdigest() != controller_sha256:\n"
            "    raise RuntimeError('notebook 同梱 controller の hash が一致しない')\n"
            "controller_path = Path('/kaggle/working') / ('evex-controller-' + controller_sha256[:16] + '.py')\n"
            "if controller_path.exists():\n"
            "    if hashlib.sha256(controller_path.read_bytes()).hexdigest() != controller_sha256:\n"
            "        raise RuntimeError('既存の notebook controller と hash が違う')\n"
            "else:\n"
            "    with controller_path.open('xb') as stream: stream.write(controller_bytes)\n"
            "if hashlib.sha256(controller_path.read_bytes()).hexdigest() != controller_sha256:\n"
            "    raise RuntimeError('書き出した notebook controller の hash が違う')\n"
            "os.environ['EVEX_EMBEDDED_RUNNER_PATH'] = str(runner_path)\n"
            f"os.environ['EVEX_CONTROLLER_PLAN'] = {plan_json!r}\n"
            "print('実行する notebook controller sha256=', controller_sha256, flush=True)\n"
        )
        run_target = "controller_path"
    setup = (
        "import hashlib, json, os, runpy\n"
        "from pathlib import Path\n"
        "input_base = Path('/kaggle/input').resolve()\n"
        f"expected_hashes = {hashes!r}\n"
        "candidate_roots = sorted({p.parent.resolve() for p in input_base.rglob('runner-config.json')})\n"
        "valid_roots = []\n"
        "for candidate in candidate_roots:\n"
        "    if not candidate.is_relative_to(input_base) or not (candidate / 'run.py').is_file():\n"
        "        continue\n"
        "    try:\n"
        "        config = json.loads((candidate / 'runner-config.json').read_text(encoding='utf8'))\n"
        f"        if not isinstance(config, dict) or config.get('EVEX_DATASET_REPO') != {dataset_id!r}:\n"
        "            continue\n"
        "        for name, expected in expected_hashes.items():\n"
        "            digest = hashlib.sha256()\n"
        "            with (candidate / name).open('rb') as stream:\n"
        "                for chunk in iter(lambda: stream.read(8 * 1024 * 1024), b''):\n"
        "                    digest.update(chunk)\n"
        "            if digest.hexdigest() != expected:\n"
        "                break\n"
        "        else:\n"
        "            valid_roots.append(candidate)\n"
        "    except (OSError, UnicodeError, ValueError):\n"
        "        continue\n"
        "if len(valid_roots) != 1:\n"
        "    found = ', '.join(str(p) for p in candidate_roots) or '(なし)'\n"
        "    raise RuntimeError(f'private input dataset を一意に検証できない。候補: {found}')\n"
        "root = valid_roots[0]\n"
        f"overrides = { {key: str(value) for key, value in settings.items()}!r}\n"
        "os.environ.update(overrides)\n"
        "os.environ['EVEX_USE_NOTEBOOK_CONFIG'] = '1'\n"
        "if os.environ['EVEX_PERSIST_MODE'] == 'hf_private':\n"
        "    from kaggle_secrets import UserSecretsClient\n"
        "    os.environ['HF_TOKEN'] = UserSecretsClient().get_secret('HF_TOKEN')\n"
        "os.environ['EVEX_INPUT_ROOT'] = str(root)\n"
        "os.environ['PYTHONUNBUFFERED'] = '1'\n"
        + runner_setup +
        "import torch\n"
        "print('torch=', torch.__version__, 'cuda=', torch.version.cuda, "
        "'gpu_count=', torch.cuda.device_count(), "
        "'gpu_names=', [torch.cuda.get_device_name(i) for i in range(torch.cuda.device_count())], flush=True)\n"
        "os.chdir('/kaggle/working')\n"
        "try:\n"
        f"    runpy.run_path(str({run_target}), run_name='__main__')\n"
        "except SystemExit as stopped:\n"
        "    if stopped.code not in (None, 0): raise\n"
    )
    return {
        "cells": [
            {"cell_type": "markdown", "metadata": {},
             "source": "# Evex-6-Luna private GPU run\n非公開入力・GPU残量・checkpoint保存先を確認して実行。kaggle_output方式ではHF secretは不要。"},
            {"cell_type": "code", "metadata": {}, "execution_count": None, "outputs": [],
             "source": ("%pip install -q sentencepiece==0.2.1 'huggingface_hub>=1,<2'\n"
                        if settings["EVEX_PERSIST_MODE"] == "hf_private"
                        else "%pip install -q sentencepiece==0.2.1\n")},
            {"cell_type": "code", "metadata": {}, "execution_count": None, "outputs": [],
             "source": setup},
        ],
        "metadata": {"kernelspec": {"display_name": "Python 3", "language": "python", "name": "python3"},
                     "language_info": {"name": "python"}},
        "nbformat": 4, "nbformat_minor": 5,
    }


def build_reuse_package(config, destination, settings, files, *, dataset_id, kernel_id,
                        stage, phase, shape, train_tokens, val_tokens, train_windows,
                        vocab, remaining, checked, reserve, max_hours):
    manifest_path = Path(required(config, "reuse_dataset_manifest")).expanduser().resolve()
    if not manifest_path.is_file() or not (manifest_path.parent / "dataset").is_dir():
        fail("再利用する既存 dataset package の manifest/dataset が無い")
    old = json.loads(manifest_path.read_text(encoding="utf8"))
    old_files = old.get("files_sha256")
    if old.get("dataset_id") != dataset_id or not isinstance(old_files, dict):
        fail("再利用 dataset の ID または manifest が一致しない")
    expected_names = {path.name for path in files} | {"run.py"}
    if set(old_files) != expected_names:
        fail("再利用 dataset の入力ファイル一覧が設定と一致しない")
    for path in files:
        if sha256(path) != old_files[path.name]:
            fail(f"再利用 dataset の入力 hash が違う: {path.name}")
    old_dataset = manifest_path.parent / "dataset"
    for name, expected in old_files.items():
        if not (old_dataset / name).is_file() or sha256(old_dataset / name) != expected:
            fail(f"既存 dataset package の hash が違う: {name}")
    old_config = json.loads((old_dataset / "runner-config.json").read_text(encoding="utf8"))
    if old_config.get("EVEX_DATASET_REPO") != dataset_id:
        fail("既存 dataset の runner-config.json の ID が違う")
    embedded_runner = GENERATED_RUNNER.read_bytes()
    embedded_hash = hashlib.sha256(embedded_runner).hexdigest()
    if embedded_hash == old_files["run.py"]:
        fail("再利用 runner が既存 dataset の runner と同一。override は不要")
    controller_source = None
    controller_plan = None
    if config.get("controller_mode") is not None:
        if (config["controller_mode"] != "pt_sft" or stage != "pretrain" or
                phase != "training" or shape != "89M-PLE" or
                settings["EVEX_PERSIST_MODE"] != "kaggle_output"):
            fail("pt_sft controller は 89M-PLE の Kaggle Output PT training 専用")
        sft_epochs = positive(config, "sft_total_epochs")
        sft_batch = positive(config, "sft_batch")
        pt_limit = nonnegative(config, "pt_max_hours")
        exit_minutes = nonnegative(config, "exit_reserve_minutes")
        min_sft_minutes = positive(config, "min_sft_start_minutes")
        if (int(sft_epochs) != 3 or int(sft_batch) != sft_batch or
                int(config["total_epochs"]) != 3 or pt_limit > 7.5 or
                (max_hours > 0 and exit_minutes >= max_hours * 60) or
                (max_hours == 0 and exit_minutes != 0) or min_sft_minutes >= 60):
            fail("PT/SFT controller の epoch/batch/時間設定が不正")
        previous_root = config.get("resume_output_root")
        previous_sha = config.get("resume_manifest_sha256")
        if bool(previous_root) != bool(previous_sha):
            fail("previous Output root と manifest SHA は両方指定する")
        if previous_root and (not isinstance(previous_root, str) or
                              not previous_root.startswith("/kaggle/input/") or
                              ".." in Path(previous_root).parts or
                              not isinstance(previous_sha, str) or
                              not re.fullmatch(r"[0-9a-f]{64}", previous_sha)):
            fail("previous Output の path/hash が不正")
        identity = {
            "dataset_id": dataset_id, "runner_sha256": embedded_hash,
            "shape": shape, "pt_epochs": 3, "sft_epochs": 3,
            "pt_batch": settings["EVEX_BATCH"], "sft_batch": int(sft_batch),
            "base_settings": {key: value for key, value in settings.items()
                              if key not in ("EVEX_MAX_HOURS", "EVEX_BENCH_ONLY",
                                             "EVEX_BENCH_CONFIRMED")},
        }
        identity_hash = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
        controller_plan = {
            **identity, "identity_sha256": identity_hash,
            "base_settings": settings,
            "runner_sha256": embedded_hash,
            "ft_lr": settings["EVEX_FT_LR"],
            "pt_max_hours": pt_limit, "session_max_hours": max_hours,
            "exit_reserve_minutes": exit_minutes,
            "min_sft_start_minutes": min_sft_minutes,
            "resume_output_root": previous_root,
            "resume_manifest_sha256": previous_sha,
        }
        controller_source = CONTROLLER_SOURCE.read_bytes()
    with tempfile.TemporaryDirectory(prefix=".kaggle-reuse-", dir=destination.parent) as tmp:
        package = Path(tmp)
        kernel = package / "kernel"
        kernel.mkdir()
        (package / "runner-embedded.py").write_bytes(embedded_runner)
        if controller_source is not None:
            (package / "controller-embedded.py").write_bytes(controller_source)
        (kernel / "train.ipynb").write_text(json.dumps(
            notebook(dataset_id, settings, old_files, embedded_runner=embedded_runner,
                     controller_source=controller_source, controller_plan=controller_plan),
            ensure_ascii=False, indent=2) + "\n")
        (kernel / "kernel-metadata.json").write_text(json.dumps({
            "id": kernel_id, "title": kernel_id.split("/", 1)[1].replace("-", " "),
            "code_file": "train.ipynb", "language": "python", "kernel_type": "notebook",
            "is_private": True, "enable_gpu": True, "enable_internet": True,
            "machine_shape": "NvidiaTeslaT4", "dataset_sources": [dataset_id],
            "competition_sources": [], "kernel_sources": [], "model_sources": [],
        }, indent=2) + "\n")
        (package / "manifest.json").write_text(json.dumps({
            "dataset_id": dataset_id, "kernel_id": kernel_id,
            "stage": stage, "phase": phase, "shape": shape,
            "persist_mode": settings["EVEX_PERSIST_MODE"],
            "train_tokens": train_tokens, "val_tokens": val_tokens,
            "train_windows": train_windows, "vocab": vocab,
            "quota_remaining_hours": remaining, "quota_checked_at_utc": checked,
            "reserve_hours": reserve, "max_hours": max_hours,
            "dataset_reuse": True,
            "existing_dataset_manifest_sha256": sha256(manifest_path),
            "existing_dataset_files_sha256": old_files,
            "dataset_run_py_sha256": old_files["run.py"],
            "executed_runner": "notebook_embedded",
            "executed_runner_sha256": embedded_hash,
            "controller_sha256": (hashlib.sha256(controller_source).hexdigest()
                                  if controller_source is not None else None),
            "controller_plan": controller_plan,
            "notebook_sha256": sha256(kernel / "train.ipynb"),
            "runner_settings": settings,
        }, indent=2) + "\n")
        package.rename(destination)
    print(f"prepared {destination} (existing private dataset + embedded runner notebook; no upload)")
    return destination


def build(config, destination, *, now=None):
    dataset_id = required(config, "dataset_id")
    kernel_id = required(config, "kernel_id")
    persist_mode = required(config, "persist_mode")
    if config.get("controller_mode") and not config.get("reuse_dataset_manifest"):
        fail("controller notebook は既存 private dataset の reuse_dataset_manifest が必要")
    if persist_mode not in ("hf_private", "kaggle_output"):
        fail("persist_mode は hf_private または kaggle_output")
    push_repo = required(config, "hf_checkpoint_repo") if persist_mode == "hf_private" else ""
    for label, value in (("dataset_id", dataset_id), ("kernel_id", kernel_id)):
        if not REPO_ID.fullmatch(value):
            fail(f"{label} は owner/slug にする")
    if push_repo and not REPO_ID.fullmatch(push_repo):
        fail("hf_checkpoint_repo は owner/slug にする")
    source = Path(required(config, "corpus_dir")).expanduser().resolve()
    if not source.is_dir():
        fail(f"corpus_dir が存在しない: {source}")
    corpus_name = required(config, "corpus_name")
    if not FILE_NAME.fullmatch(corpus_name):
        fail("corpus_name は単一の安全なディレクトリ名にする")
    stage = required(config, "stage")
    if stage not in TRAIN_NAME:
        fail("stage は pretrain/finetune/reacted/control")
    shape = required(config, "shape")
    if shape not in ("69M", "89M-PLE", "69M-fallback", "19M", "30M", "45M", "19M-c2048"):
        fail("shape が runner の対応候補に無い")
    phase = required(config, "phase")
    if phase not in ("benchmark", "training"):
        fail("phase は benchmark または training")
    epochs = positive(config, "total_epochs")
    if int(epochs) != epochs:
        fail("total_epochs は整数にする")
    remaining = positive(config, "quota_remaining_hours")
    reserve = nonnegative(config, "reserve_hours")
    max_hours = nonnegative(config, "max_hours")
    if phase == "benchmark" and max_hours == 0:
        fail("benchmark の max_hours は 0 超にする")
    if max_hours > (1 if phase == "benchmark" else 10.5):
        fail("benchmark は最大1時間、training session は最大10.5時間にする")
    if remaining < max_hours + reserve:
        fail("Kaggle 残枠が session 上限と reserve に足りない")
    checked = required(config, "quota_checked_at_utc")
    try:
        checked_at = dt.datetime.fromisoformat(checked.replace("Z", "+00:00"))
    except ValueError:
        fail("quota_checked_at_utc は ISO 8601 UTC にする")
    now = now or dt.datetime.now(dt.timezone.utc)
    if (checked_at.tzinfo is None or checked_at.utcoffset() != dt.timedelta(0) or
            not 0 <= (now - checked_at).total_seconds() <= 7200):
        fail("Kaggle quota の確認時刻が未指定/古い。settings で再確認する")
    train_mask = required(config, "keep_mask_file")
    val_mask = required(config, "val_keep_mask_file")
    if not FILE_NAME.fullmatch(train_mask) or not FILE_NAME.fullmatch(val_mask):
        fail("keep mask は corpus_dir 直下のファイル名にする")
    min_tokens = positive(config, "min_train_tokens")
    files, train_tokens, val_tokens, train_windows = load_arrays(
        source, stage, train_mask, val_mask, min_tokens, CONTEXT[shape])
    files.extend(extra_corpus_files(source, config.get("extra_corpus_files", []), files))
    vocab = spm.SentencePieceProcessor(model_file=str(source / "tok.model")).get_piece_size()
    if shape in ("69M", "89M-PLE", "69M-fallback") and vocab != 24_576:
        fail(f"GQA 系の tokenizer は実測24576語彙が必要。入力は {vocab}")
    resume = optional_artifact(config, "resume")
    init = optional_artifact(config, "init")
    resume_local = config.get("resume_local_path")
    init_local = config.get("init_local_path")
    resume_sha = config.get("resume_sha256")
    init_sha = config.get("init_sha256")
    if persist_mode == "hf_private" and (resume_local or init_local or resume_sha or init_sha):
        fail("local checkpoint 指定には kaggle_output が必要")
    if persist_mode == "kaggle_output" and (resume or init):
        fail("kaggle_output では HF checkpoint 入力を使えない")
    if resume_local and init_local:
        fail("local resume/init は同時指定できない")
    allow_scratch = config.get("allow_scratch", False)
    if not isinstance(allow_scratch, bool):
        fail("allow_scratch は boolean にする")
    if allow_scratch and (resume or init or resume_local or init_local):
        fail("allow_scratch と checkpoint 入力は併用できない")
    local = {}
    for kind, path, digest in (("RESUME", resume_local, resume_sha), ("INIT", init_local, init_sha)):
        if not path and not digest:
            continue
        if (not isinstance(path, str) or not path.startswith("/kaggle/input/") or
                not path.endswith(".pt") or ".." in Path(path).parts):
            fail(f"{kind.lower()}_local_path は Kaggle Output mount の .pt 絶対パスにする")
        if not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest):
            fail(f"{kind.lower()}_sha256 は保存版で確認した SHA-256 にする")
        local[f"EVEX_{kind}_LOCAL_PATH"] = path
        local[f"EVEX_{kind}_SHA256"] = digest
    if resume and init:
        fail("resume と init は同時指定できない")
    if stage in ("finetune", "reacted") and phase == "training" and not (resume or init or local or allow_scratch):
        fail(f"{stage} には init または resume checkpoint が必要")
    if phase == "benchmark" and (resume or init or local):
        fail("benchmark package に checkpoint 入力を混ぜない")
    save_minutes = positive(config, "save_every_minutes")
    if save_minutes > 15:
        fail("保存間隔は15分以下にする")
    eval_batch = positive(config, "eval_batch")
    if int(eval_batch) != eval_batch:
        fail("eval_batch は整数にする")
    eval_iters = config.get("eval_iters")
    if eval_iters is not None and (isinstance(eval_iters, bool) or
                                   not isinstance(eval_iters, int) or eval_iters < 1):
        fail("eval_iters は正の整数にする")
    rates = {}
    for field, setting in (("pre_lr", "EVEX_PRE_LR"), ("ft_lr", "EVEX_FT_LR")):
        value = config.get(field)
        if value is not None:
            if (isinstance(value, bool) or not isinstance(value, (int, float)) or
                    not math.isfinite(value) or value <= 0):
                fail(f"{field} は正の有限な数にする")
            rates[setting] = str(value)
    wd_mode = config.get("wd_mode")
    if wd_mode is not None and wd_mode not in ("all", "matrices"):
        fail("wd_mode は all または matrices にする")
    compile_mode = config.get("compile")
    if compile_mode is not None and not isinstance(compile_mode, bool):
        fail("compile は boolean にする")
    gqa_backend = config.get("gqa_backend")
    if gqa_backend is not None and gqa_backend not in ("auto", "native", "repeat"):
        fail("gqa_backend は auto/native/repeat にする")
    length_buckets = config.get("length_buckets", False)
    if not isinstance(length_buckets, bool):
        fail("length_buckets は boolean にする")
    batch_margin = config.get("batch_margin")
    if batch_margin is not None and not isinstance(batch_margin, bool):
        fail("batch_margin は boolean にする")
    settings = {
        "EVEX_DATASET_REPO": dataset_id, "EVEX_CORPUS": corpus_name,
        "EVEX_PUSH_REPO": push_repo, "EVEX_PERSIST_MODE": persist_mode,
        "EVEX_SHAPE": shape, "EVEX_STAGE": stage,
        "EVEX_TOTAL_EPOCHS": int(epochs), "EVEX_DEVICE": "cuda",
        "EVEX_DATA_DEVICE": "cpu", "EVEX_PLE": int(shape == "89M-PLE"),
        "EVEX_QK_NORM": 1 if shape in ("69M", "89M-PLE", "69M-fallback") else 0,
        "EVEX_SAVE_EVERY_MINUTES": save_minutes, "EVEX_MAX_HOURS": max_hours,
        "EVEX_BENCH_ONLY": 1 if phase == "benchmark" else 0,
        "EVEX_ALLOW_SCRATCH": int(allow_scratch),
        "EVEX_EVAL_BATCH": int(eval_batch),
        "EVEX_VAL_KEEP_MASK": val_mask,
        "EVEX_TRAIN_WINDOWS": f"{TRAIN_NAME[stage]}.windows.npy",
        "EVEX_VAL_WINDOWS": "val.windows.npy",
        ("EVEX_KEEP_MASK" if stage == "pretrain" else "EVEX_FT_KEEP_MASK"): train_mask,
    }
    if length_buckets:
        settings["EVEX_LENGTH_BUCKETS"] = 1
    if batch_margin is not None:
        settings["EVEX_BATCH_MARGIN"] = int(batch_margin)
    if shape == "89M-PLE":
        settings["EVEX_DPLE"] = 64
    settings.update(rates)
    if wd_mode is not None:
        settings["EVEX_WD"] = wd_mode
    if compile_mode is not None:
        settings["EVEX_COMPILE"] = int(compile_mode)
    if gqa_backend is not None:
        settings["EVEX_GQA_BACKEND"] = gqa_backend
    if eval_iters is not None:
        settings["EVEX_EVAL_ITERS"] = eval_iters
    if phase == "benchmark" and config.get("bench_batch") is not None:
        bench_batch = config["bench_batch"]
        if (isinstance(bench_batch, bool) or not isinstance(bench_batch, int) or
                bench_batch < 1):
            fail("benchmark の bench_batch は正の整数にする")
        settings["EVEX_BATCH"] = bench_batch
    if phase == "training":
        batch = positive(config, "bench_batch")
        rate = positive(config, "bench_rate_tokens_per_second")
        if int(batch) != batch:
            fail("bench_batch は整数にする")
        effective_tokens = math.ceil(train_windows / batch) * batch * CONTEXT[shape]
        estimated = effective_tokens * epochs / rate / 3600
        if not (resume or resume_local) and estimated > remaining - reserve:
            fail(f"実測速度での段階所要 {estimated:.1f}h が残枠-reserve を超える")
        settings.update({"EVEX_BATCH": int(batch), "EVEX_BENCH_CONFIRMED": 1})
        settings.update(resume)
        settings.update(init)
        settings.update(local)
    destination = Path(destination).expanduser().resolve()
    if destination.exists():
        fail(f"出力先は既にあるため上書きしない: {destination}")
    if source == destination or source in destination.parents:
        fail("出力先を corpus_dir の中に置かない")
    destination.parent.mkdir(parents=True, exist_ok=True)
    reuse = config.get("reuse_dataset_manifest")
    needed = 0 if reuse else sum(path.stat().st_size for path in files)
    if shutil.disk_usage(destination.parent).free < needed * 1.1:
        fail("package 作成に必要な空き容量が無い")
    subprocess.run([sys.executable, str(GENERATOR), "runner"], check=True,
                   stdout=subprocess.DEVNULL)
    if reuse:
        return build_reuse_package(
            config, destination, settings, files, dataset_id=dataset_id,
            kernel_id=kernel_id, stage=stage, phase=phase, shape=shape,
            train_tokens=train_tokens, val_tokens=val_tokens,
            train_windows=train_windows, vocab=vocab, remaining=remaining,
            checked=checked, reserve=reserve, max_hours=max_hours)
    with tempfile.TemporaryDirectory(prefix=".kaggle-launch-", dir=destination.parent) as tmp:
        package = Path(tmp)
        dataset = package / "dataset"
        kernel = package / "kernel"
        dataset.mkdir()
        kernel.mkdir()
        hashes = {}
        for path in files + ([source / "speaker-counts.json"] if (source / "speaker-counts.json").is_file() else []):
            target = dataset / path.name
            shutil.copy2(path, target)
            # 入力配列は作成元で 0600。Kaggle の別ユーザーでmountされても読めるよう、
            # private dataset内のコピーだけ権限を正規化する。
            target.chmod(0o644)
            hashes[path.name] = sha256(target)
        shutil.copy2(GENERATED_RUNNER, dataset / "run.py")
        hashes["run.py"] = sha256(dataset / "run.py")
        (dataset / "runner-config.json").write_text(json.dumps(settings, indent=2) + "\n")
        (dataset / "dataset-metadata.json").write_text(json.dumps({
            "title": ("Private Evex " + dataset_id.split("/", 1)[1].replace("-", " "))[:50],
            "id": dataset_id,
            "description": "Private Evex training inputs. Reuse rights are not asserted.",
            "licenses": [{"name": "unknown"}],
        }, indent=2) + "\n")
        (kernel / "train.ipynb").write_text(json.dumps(notebook(dataset_id, settings, hashes), ensure_ascii=False, indent=2) + "\n")
        (kernel / "kernel-metadata.json").write_text(json.dumps({
            "id": kernel_id, "title": kernel_id.split("/", 1)[1].replace("-", " "),
            "code_file": "train.ipynb", "language": "python", "kernel_type": "notebook",
            "is_private": True, "enable_gpu": True, "enable_internet": True,
            "machine_shape": "NvidiaTeslaT4", "dataset_sources": [dataset_id],
            "competition_sources": [], "kernel_sources": [], "model_sources": [],
        }, indent=2) + "\n")
        (package / "manifest.json").write_text(json.dumps({
            "dataset_id": dataset_id, "kernel_id": kernel_id,
            "stage": stage, "phase": phase, "shape": shape,
            "persist_mode": persist_mode,
            "train_tokens": train_tokens, "val_tokens": val_tokens,
            "train_windows": train_windows, "vocab": vocab,
            "quota_remaining_hours": remaining, "quota_checked_at_utc": checked,
            "reserve_hours": reserve, "max_hours": max_hours,
            "files_sha256": hashes,
        }, indent=2) + "\n")
        package.rename(destination)
    print(f"prepared {destination} (private dataset + private GPU notebook; no upload)")
    print(f"tokens train={train_tokens:,} val={val_tokens:,} vocab={vocab:,}; "
          f"quota snapshot={remaining}h @ {checked}")
    return destination


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    build(json.loads(args.config.read_text(encoding="utf8")), args.output)


if __name__ == "__main__":
    main()
