"""Run the verified Kaggle PT -> SFT sequence with an optional local time limit.

The notebook verifies the mounted dataset and this controller before execution.
Each stage runs the same embedded runner in a separate working directory. The
stage runner retains train.py's full-state resume and stable checkpoint writes.
"""

import hashlib
import json
import math
import os
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path

import numpy as np


READY = re.compile(r"^LOCAL_CHECKPOINT_READY (\S+) sha256=([0-9a-f]{64})")
BENCH = re.compile(r"^BENCH_COMPLETE batch=(\d+) rate=([\d,]+) tok/s")
PREDECESSOR_RUNNER_SHA256 = "81b8c2164109c3503937c727a78a855d68d85ba7bcbcfb1701dd35d4545c3286"
PREDECESSOR_IDENTITY_SHA256 = "37bbbe2aeb5d095363bcba5072212eec0f3747f0444703640f9f58d91deb7eb6"
KNOWN_PREDECESSORS = {
    PREDECESSOR_RUNNER_SHA256: PREDECESSOR_IDENTITY_SHA256,
    # v11: same training code and settings; only the wrapper time limit changes.
    "6622949a5f70e6f94c5fb10405a9660495c3ea2f3c09bd19c818f043789261e3":
        "df9733763d72240577d3ce1ff1ea603c2a3fe79a0fe59608f4cbdbbae9ca98d6",
}
IDENTITY_IGNORED_SETTINGS = {"EVEX_MAX_HOURS", "EVEX_BENCH_ONLY", "EVEX_BENCH_CONFIRMED"}


def digest(path):
    hasher = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for chunk in iter(lambda: stream.read(8 * 1024 * 1024), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


def plan_identity(plan, *, runner_sha256=None):
    identity = {
        "dataset_id": plan["dataset_id"],
        "runner_sha256": runner_sha256 or plan["runner_sha256"],
        "shape": plan["shape"], "pt_epochs": plan["pt_epochs"],
        "sft_epochs": plan["sft_epochs"], "pt_batch": plan["pt_batch"],
        "sft_batch": plan["sft_batch"],
        "base_settings": {key: value for key, value in plan["base_settings"].items()
                          if key not in IDENTITY_IGNORED_SETTINGS},
    }
    return hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()


def atomic_json(path, value):
    path = Path(path)
    temporary = path.with_name(path.name + ".tmp")
    with temporary.open("w", encoding="utf8") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.write("\n")
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temporary, path)


def strict_checkpoint(root, item):
    if not isinstance(item, dict):
        raise RuntimeError("previous Output に checkpoint 記録が無い")
    relative = item.get("relative_path")
    expected = item.get("sha256")
    if (not isinstance(relative, str) or not relative or
            Path(relative).is_absolute() or ".." in Path(relative).parts or
            not isinstance(expected, str) or not re.fullmatch(r"[0-9a-f]{64}", expected)):
        raise RuntimeError("previous Output の checkpoint 指定が不正")
    root = Path(root).resolve(strict=True)
    path = (root / relative).resolve(strict=True)
    if not path.is_relative_to(root) or not path.is_file() or path.suffix != ".pt":
        raise RuntimeError("previous Output の checkpoint が範囲外または未完成")
    if digest(path) != expected:
        raise RuntimeError("previous Output の checkpoint hash が一致しない")
    return path, expected


def inherit_checkpoint(work, root, item):
    """Keep every referenced checkpoint inside this session's saved Output."""
    source, expected = strict_checkpoint(root, item)
    stage = item.get("stage")
    if stage not in ("pretrain", "finetune"):
        raise RuntimeError("previous Output の checkpoint stage が不正")
    target = work / "inherited" / stage / source.name
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.exists():
        if digest(target) != expected:
            raise RuntimeError("継承 checkpoint の既存 hash が一致しない")
    else:
        temporary = target.with_name(target.name + ".tmp")
        with source.open("rb") as src, temporary.open("xb") as dst:
            shutil.copyfileobj(src, dst, 8 * 1024 * 1024)
            dst.flush()
            os.fsync(dst.fileno())
        if digest(temporary) != expected:
            temporary.unlink()
            raise RuntimeError("継承 checkpoint のコピー hash が一致しない")
        os.replace(temporary, target)
    return {"relative_path": str(target.relative_to(work)),
            "sha256": expected, "stage": stage}


def main():
    plan = json.loads(os.environ["EVEX_CONTROLLER_PLAN"])
    work = Path(os.environ.get("EVEX_CONTROLLER_WORKING_ROOT", "/kaggle/working")).resolve()
    input_root = Path(os.environ["EVEX_INPUT_ROOT"]).resolve(strict=True)
    runner = Path(os.environ["EVEX_EMBEDDED_RUNNER_PATH"]).resolve(strict=True)
    if digest(runner) != plan["runner_sha256"]:
        raise RuntimeError("controller が使う embedded runner hash が一致しない")
    if plan["dataset_id"] != os.environ["EVEX_DATASET_REPO"]:
        raise RuntimeError("controller の dataset ID が notebook と違う")
    if plan["base_settings"]["EVEX_SHAPE"] != "89M-PLE":
        raise RuntimeError("PT/SFT controller は 89M-PLE 専用")
    if (not 0 <= plan["pt_max_hours"] <= 7.5 or
            not 0 <= plan["session_max_hours"] <= 10.5 or
            not 0 <= plan["exit_reserve_minutes"] < 630 or
            not 0 < plan["min_sft_start_minutes"] < 60 or
            (plan["session_max_hours"] == 0 and plan["exit_reserve_minutes"] != 0)):
        raise RuntimeError("controller の時間上限が不正")
    if plan["pt_epochs"] != 3 or plan["sft_epochs"] != 3:
        raise RuntimeError("PT/SFT の総epoch契約は 3 + 3")
    if plan["pt_batch"] < 1 or plan["sft_batch"] < 1:
        raise RuntimeError("batch は正にする")

    started = time.monotonic()
    stop_before = (started + plan["session_max_hours"] * 3600 -
                   plan["exit_reserve_minutes"] * 60) if plan["session_max_hours"] else None
    if stop_before is not None and stop_before <= started:
        raise RuntimeError("終了余裕を取ると学習時間が残らない")
    print("SESSION_TIME_LIMIT " + (f"{plan['session_max_hours']}h" if stop_before is not None
                                   else "none (Kaggle platform limits still apply)"), flush=True)

    def remaining_hours():
        return None if stop_before is None else (stop_before - time.monotonic() - 120) / 3600

    state = {
        "schema": 1, "dataset_id": plan["dataset_id"],
        "runner_sha256": plan["runner_sha256"],
        "plan_identity_sha256": plan["identity_sha256"],
        "shape": "89M-PLE", "pt_total_epochs": 3, "sft_total_epochs": 3,
        "pt_batch": plan["pt_batch"], "sft_batch": plan["sft_batch"],
        "stages": {"pretrain": "pending", "finetune": "pending"},
        "epoch_checkpoints": {"pretrain": {}, "finetune": {}},
        "next_stage": "pretrain", "status": "starting",
        "session_max_hours": plan["session_max_hours"],
    }
    manifest_path = work / "session-manifest.json"

    def save_state():
        atomic_json(manifest_path, state)
        atomic_json(work / "next-session-config.json", {
            "resume_output_root": "<attach this Kaggle Notebook Output under /kaggle/input>",
            "resume_manifest_sha256": digest(manifest_path),
            "dataset_id": plan["dataset_id"],
            "next_stage": state["next_stage"],
            "status": state["status"],
            "latest_checkpoint": state.get("latest_checkpoint"),
            "pretrain_final": state.get("pretrain_final"),
        })

    previous_root = plan.get("resume_output_root")
    previous = None
    if previous_root:
        previous_root = Path(previous_root).resolve(strict=True)
        if not str(previous_root).startswith("/kaggle/input/"):
            raise RuntimeError("previous Output は /kaggle/input の mount にする")
        previous_manifest = previous_root / "session-manifest.json"
        if digest(previous_manifest) != plan.get("resume_manifest_sha256"):
            raise RuntimeError("previous session manifest hash が一致しない")
        previous = json.loads(previous_manifest.read_text(encoding="utf8"))
        if previous.get("status") == "failed":
            raise RuntimeError("previous Output は failed 状態。失敗 checkpoint から自動再開しない")
        if previous.get("dataset_id") != plan["dataset_id"]:
            raise RuntimeError("previous Output の dataset_id が違う")
        migration = None
        previous_runner = previous.get("runner_sha256")
        previous_identity = previous.get("plan_identity_sha256")
        if previous_runner == plan["runner_sha256"]:
            if previous_identity != plan["identity_sha256"]:
                raise RuntimeError("previous Output の plan_identity_sha256 が違う")
        elif previous_runner in KNOWN_PREDECESSORS:
            current_identity = plan_identity(plan)
            predecessor_identity = plan_identity(
                plan, runner_sha256=previous_runner)
            if plan["identity_sha256"] != current_identity:
                raise RuntimeError("current controller plan identity recomputation が一致しない")
            if (predecessor_identity != KNOWN_PREDECESSORS[previous_runner] or
                    previous_identity != predecessor_identity):
                raise RuntimeError("previous runner plan identity が current settings と違う")
            migration = {
                "from_runner_sha256": previous_runner,
                "to_runner_sha256": plan["runner_sha256"],
                "previous_plan_identity_sha256": predecessor_identity,
                "current_plan_identity_sha256": current_identity,
            }
            state["runner_migration"] = migration
            print("RUNNER_MIGRATION accepted known predecessor: "
                  f"{previous_runner} -> {plan['runner_sha256']}", flush=True)
        else:
            raise RuntimeError("previous Output の runner_sha256 が許可済み predecessor と違う")
        if previous.get("next_stage") not in ("pretrain", "finetune"):
            raise RuntimeError("previous Output は既に完了または不正")
        state["resumed_from_manifest_sha256"] = plan["resume_manifest_sha256"]
        state["next_stage"] = previous["next_stage"]
        state["latest_checkpoint"] = inherit_checkpoint(
            work, previous_root, previous.get("latest_checkpoint"))
        for stage in ("pretrain", "finetune"):
            final_name = "ckpt-e3.pt"
            previous_final = previous.get("epoch_checkpoints", {}).get(stage, {}).get(final_name)
            if previous_final:
                state["epoch_checkpoints"][stage][final_name] = inherit_checkpoint(
                    work, previous_root, previous_final)
        if previous["next_stage"] == "finetune":
            state["stages"]["pretrain"] = "complete"
            state["pretrain_final"] = inherit_checkpoint(
                work, previous_root, previous.get("pretrain_final"))
    save_state()

    def stage_environment(stage, *, benchmark=False, checkpoint=None, max_hours=0):
        env = {key: value for key, value in os.environ.items()
               if not key.startswith("EVEX_") and key != "HF_TOKEN"}
        base = {key: str(value) for key, value in plan["base_settings"].items()}
        for key in ("EVEX_INIT_LOCAL_PATH", "EVEX_INIT_SHA256",
                    "EVEX_RESUME_LOCAL_PATH", "EVEX_RESUME_SHA256",
                    "EVEX_ALLOW_WORKING_INIT", "EVEX_KEEP_MASK", "EVEX_FT_KEEP_MASK"):
            base.pop(key, None)
        base.update({
            "EVEX_INPUT_ROOT": str(input_root), "EVEX_USE_NOTEBOOK_CONFIG": "1",
            "EVEX_STAGE": stage, "EVEX_TOTAL_EPOCHS": str(
                plan["pt_epochs"] if stage == "pretrain" else plan["sft_epochs"]),
            "EVEX_BATCH": str(plan["pt_batch"] if stage == "pretrain" else plan["sft_batch"]),
            "EVEX_BENCH_ONLY": "1" if benchmark else "0",
            "EVEX_BENCH_CONFIRMED": "0" if benchmark else "1",
            "EVEX_MAX_HOURS": str(max_hours),
            "EVEX_TRAIN_WINDOWS": "pretrain.windows.npy" if stage == "pretrain" else "train.windows.npy",
        })
        if stage == "pretrain":
            base["EVEX_KEEP_MASK"] = "pretrain.keep-mask.u8.npy"
        else:
            base["EVEX_FT_KEEP_MASK"] = "train.keep-mask.u8.npy"
            base["EVEX_LR"] = str(plan["ft_lr"])
        if benchmark:
            base["EVEX_BATCH_MARGIN"] = "0"
        elif checkpoint:
            kind, path, sha = checkpoint
            base[f"EVEX_{kind}_LOCAL_PATH"] = str(path)
            base[f"EVEX_{kind}_SHA256"] = sha
            if kind == "INIT" and str(path).startswith(str(work) + "/"):
                base["EVEX_ALLOW_WORKING_INIT"] = "1"
        env.update(base)
        env["PYTHONUNBUFFERED"] = "1"
        return env

    def stage_directory(name):
        directory = work / name
        if directory.exists():
            if any(directory.iterdir()):
                raise RuntimeError(f"既存の {name} 作業dirを上書きしない")
        else:
            directory.mkdir()
        return directory

    def run_child(name, stage, env, *, allow_checkpoint=False):
        directory = stage_directory(name)
        markers = {}
        observed = {"complete": False, "bench_batch": None,
                    "bench_rate": None, "timed_out": False,
                    "failure": None, "numeric_failure": None}
        proc = subprocess.Popen([sys.executable, str(runner)], cwd=directory, env=env,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                text=True, bufsize=1, start_new_session=True)

        def stop_process():
            if proc.poll() is None:
                observed["timed_out"] = True
                os.killpg(proc.pid, signal.SIGTERM)

        timer = None
        if stop_before is not None:
            timer = threading.Timer(max(0, stop_before - time.monotonic()), stop_process)
            timer.daemon = True
            timer.start()
        try:
            with (directory / "runner.log").open("w", encoding="utf8") as log, proc.stdout:
                for line in proc.stdout:
                    print(f"[{name}] {line}", end="", flush=True)
                    log.write(line)
                    log.flush()
                    clean = line.rstrip("\n")
                    if clean == "TRAIN_COMPLETE":
                        observed["complete"] = True
                    if clean.startswith("PIPELINE_FAILED "):
                        observed["failure"] = clean.removeprefix("PIPELINE_FAILED ")
                    if clean.startswith("TRAIN_NUMERIC_FAILURE "):
                        observed["numeric_failure"] = clean
                    match = BENCH.match(clean)
                    if match:
                        observed["bench_batch"] = int(match.group(1))
                        observed["bench_rate"] = int(match.group(2).replace(",", ""))
                    match = READY.match(clean)
                    if match and allow_checkpoint:
                        candidate = (directory / match.group(1)).resolve(strict=True)
                        if not candidate.is_relative_to(directory) or digest(candidate) != match.group(2):
                            stop_process()
                            raise RuntimeError("stage checkpoint の hash または path が違う")
                        record = {"relative_path": str(candidate.relative_to(work)),
                                  "sha256": match.group(2), "stage": stage}
                        markers[candidate.name] = record
                        state["latest_checkpoint"] = record
                        if re.fullmatch(r"ckpt-e\d+\.pt", candidate.name):
                            state["epoch_checkpoints"][stage][candidate.name] = record
                        save_state()
            code = proc.wait()
        finally:
            if timer is not None:
                timer.cancel()
            if proc.poll() is None:
                stop_process()
                proc.wait()
        return code, observed, markers

    def pause(stage, reason):
        state["status"] = "paused"
        state["next_stage"] = stage
        state["reason"] = reason
        state["stages"][stage] = "paused"
        save_state()
        print(f"PIPELINE_PAUSED stage={stage}: {reason}", flush=True)

    def fail(stage, reason):
        state["status"] = "failed"
        state["next_stage"] = stage
        state["reason"] = reason
        state["stages"][stage] = "failed"
        save_state()
        print(f"PIPELINE_FAILED stage={stage}: {reason}", flush=True)

    if state["next_stage"] == "pretrain":
        resume = None
        if previous:
            path, sha = strict_checkpoint(previous_root, previous.get("latest_checkpoint"))
            resume = ("RESUME", path, sha)
        remaining = remaining_hours()
        pt_budget = plan["pt_max_hours"] or None
        if remaining is not None:
            pt_budget = min(pt_budget, remaining) if pt_budget is not None else remaining
        if pt_budget is not None and pt_budget < 0.5:
            pause("pretrain", "PT を安全に始める時間が無い")
            return
        state["status"] = "pretrain_running"
        state["stages"]["pretrain"] = "running"
        save_state()
        code, observed, markers = run_child(
            "pt", "pretrain", stage_environment("pretrain", checkpoint=resume,
                                                   max_hours=pt_budget or 0), allow_checkpoint=True)
        if observed["failure"] or observed["numeric_failure"]:
            fail("pretrain", observed["failure"] or observed["numeric_failure"])
            return
        if code != 0:
            if observed["timed_out"] and (markers or resume):
                pause("pretrain", "session watchdog が停止。確認済 full-state checkpoint から再開")
                return
            fail("pretrain", f"PT runner が異常終了 (exit={code})")
            return
        if not observed["complete"]:
            if not markers and not resume:
                raise RuntimeError("PT 未完了で確認済checkpointが無い")
            pause("pretrain", "PT の時間上限。full-state checkpoint から再開")
            return
        final_name = f"ckpt-e{plan['pt_epochs']}.pt"
        final = markers.get(final_name) or state["epoch_checkpoints"]["pretrain"].get(final_name)
        if final is None:
            raise RuntimeError("PT TRAIN_COMPLETE に最終epoch checkpointが伴わない")
        state["pretrain_final"] = final
        state["stages"]["pretrain"] = "complete"
        state["next_stage"] = "finetune"
        state["status"] = "pretrain_complete"
        save_state()
        init_path, init_sha = strict_checkpoint(work, final)
    else:
        final = state["pretrain_final"]
        if previous.get("latest_checkpoint", {}).get("stage") == "finetune":
            init_path = init_sha = None
        else:
            init_path, init_sha = strict_checkpoint(work, final)

    remaining = remaining_hours()
    if remaining is not None and remaining < plan["min_sft_start_minutes"] / 60:
        pause("finetune", "SFT の短benchとcheckpoint保存に足りる時間が無い")
        return
    bench_hours = min(1.0, max(0.01, remaining / 3)) if remaining is not None else 1.0
    code, observed, _ = run_child(
        "sft-bench", "finetune", stage_environment("finetune", benchmark=True,
                                                   max_hours=bench_hours))
    if (code != 0 or observed["bench_batch"] != plan["sft_batch"] or
            not observed["bench_rate"]):
        pause("finetune", "SFT 指定batchのGPU benchmark/evalが未確認")
        return
    windows = len(np.load(input_root / "train.windows.npy", mmap_mode="r", allow_pickle=False))
    virtual_tokens = math.ceil(windows / plan["sft_batch"]) * plan["sft_batch"] * 1024
    estimate_hours = virtual_tokens * plan["sft_epochs"] / observed["bench_rate"] / 3600
    state["sft_benchmark"] = {"batch": observed["bench_batch"],
                              "virtual_tokens_per_second": observed["bench_rate"],
                              "estimated_three_epoch_hours": estimate_hours}
    save_state()
    remaining = remaining_hours()
    remaining_label = f"{remaining:.2f}h" if remaining is not None else "独自の時間制限なし"
    print(f"SFT 3epoch 見込 {estimate_hours:.2f}h; このsessionの残り {remaining_label}", flush=True)
    if remaining is not None and remaining < plan["min_sft_start_minutes"] / 60:
        pause("finetune", "SFT benchmark後の残り時間が短い")
        return
    checkpoint = None
    if previous and previous.get("next_stage") == "finetune" and previous.get("latest_checkpoint", {}).get("stage") == "finetune":
        path, sha = strict_checkpoint(previous_root, previous.get("latest_checkpoint"))
        checkpoint = ("RESUME", path, sha)
    else:
        checkpoint = ("INIT", init_path, init_sha)
    state["status"] = "finetune_running"
    state["stages"]["finetune"] = "running"
    save_state()
    code, observed, markers = run_child(
        "sft", "finetune", stage_environment("finetune", checkpoint=checkpoint,
                                              max_hours=remaining or 0), allow_checkpoint=True)
    if observed["failure"] or observed["numeric_failure"]:
        fail("finetune", observed["failure"] or observed["numeric_failure"])
        return
    if code != 0:
        if observed["timed_out"] and (markers or checkpoint[0] == "RESUME" or
                                     state.get("pretrain_final")):
            pause("finetune", "session watchdog が停止。SFT checkpointまたは確認済PT finalから再開")
            return
        fail("finetune", f"SFT runner が異常終了 (exit={code})")
        return
    if not observed["complete"]:
        if not markers and checkpoint[0] != "RESUME" and not state.get("pretrain_final"):
            raise RuntimeError("SFT 未完了で確認済checkpointが無い")
        pause("finetune", "SFT の時間上限。SFT checkpointまたは確認済PT finalから再開")
        return
    final_name = f"ckpt-e{plan['sft_epochs']}.pt"
    final = markers.get(final_name) or state["epoch_checkpoints"]["finetune"].get(final_name)
    if final is None:
        raise RuntimeError("SFT TRAIN_COMPLETE に最終epoch checkpointが伴わない")
    state["sft_final"] = final
    state["stages"]["finetune"] = "complete"
    state["next_stage"] = None
    state["status"] = "complete"
    save_state()
    print("PIPELINE_COMPLETE PT 3epoch + SFT 3epoch", flush=True)


if __name__ == "__main__":
    main()
