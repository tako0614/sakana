"""Fast process-level checks for the Kaggle PT/SFT session controller."""

import hashlib
import json
import os
import runpy
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np


CONTROLLER = Path(__file__).with_name("kaggle-stage-controller.py")
PREDECESSOR_RUNNER_SHA256 = "81b8c2164109c3503937c727a78a855d68d85ba7bcbcfb1701dd35d4545c3286"
PREDECESSOR_IDENTITY_SHA256 = "37bbbe2aeb5d095363bcba5072212eec0f3747f0444703640f9f58d91deb7eb6"
IDENTITY_IGNORED_SETTINGS = {"EVEX_MAX_HOURS", "EVEX_BENCH_ONLY", "EVEX_BENCH_CONFIRMED"}


def plan_identity(plan, runner_sha256=None):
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


LEGACY_BASE_SETTINGS = {
    "EVEX_DATASET_REPO": "shoutatomi/evex-6-luna-input-20261015-v2",
    "EVEX_CORPUS": "corpus-v14-evex6", "EVEX_PUSH_REPO": "",
    "EVEX_PERSIST_MODE": "kaggle_output", "EVEX_SHAPE": "89M-PLE",
    "EVEX_STAGE": "pretrain", "EVEX_TOTAL_EPOCHS": 3,
    "EVEX_DEVICE": "cuda", "EVEX_DATA_DEVICE": "cpu", "EVEX_PLE": 1,
    "EVEX_QK_NORM": 1, "EVEX_SAVE_EVERY_MINUTES": 15,
    "EVEX_MAX_HOURS": 10.5, "EVEX_BENCH_ONLY": 0,
    "EVEX_ALLOW_SCRATCH": 0, "EVEX_EVAL_BATCH": 2,
    "EVEX_VAL_KEEP_MASK": "val.keep-mask.u8.npy",
    "EVEX_TRAIN_WINDOWS": "pretrain.windows.npy",
    "EVEX_VAL_WINDOWS": "val.windows.npy",
    "EVEX_KEEP_MASK": "pretrain.keep-mask.u8.npy",
    "EVEX_LENGTH_BUCKETS": 1, "EVEX_BATCH_MARGIN": 0,
    "EVEX_DPLE": 64, "EVEX_PRE_LR": "0.0003", "EVEX_FT_LR": "0.00018",
    "EVEX_WD": "matrices", "EVEX_COMPILE": 1,
    "EVEX_GQA_BACKEND": "repeat", "EVEX_EVAL_ITERS": 500,
    "EVEX_BATCH": 12, "EVEX_BENCH_CONFIRMED": 1,
}


class ControllerTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.work = self.root / "working"
        self.work.mkdir()
        self.dataset = self.root / "input"
        self.dataset.mkdir()
        np.save(self.dataset / "train.windows.npy", np.array([[0, 16], [16, 16]]))
        self.runner = self.root / "fake-runner.py"
        self.runner.write_text("""
import hashlib, json, os
from pathlib import Path
stage = os.environ['EVEX_STAGE']
Path('observed-environment.json').write_text(json.dumps({k:v for k,v in os.environ.items() if k.startswith('EVEX_')}))
if os.environ['EVEX_BENCH_ONLY'] == '1':
    if os.environ.get('FAKE_BENCH_FAIL') != '1':
        print(f"BENCH_COMPLETE batch={os.environ['EVEX_BATCH']} rate=100,000 tok/s", flush=True)
else:
    if stage == 'pretrain' and os.environ.get('EVEX_RESUME_LOCAL_PATH', '').endswith('latest.pt') and os.environ.get('FAKE_NOOP_PT') == '1':
        print('TRAIN_COMPLETE', flush=True)
        raise SystemExit(0)
    if stage == 'finetune' and os.environ.get('EVEX_RESUME_LOCAL_PATH', '').endswith('latest.pt') and os.environ.get('FAKE_NOOP_SFT') == '1':
        print('TRAIN_COMPLETE', flush=True)
        raise SystemExit(0)
    if stage == 'finetune' and os.environ.get('FAKE_SFT_NO_CHECKPOINT') == '1':
        raise SystemExit(0)
    output = Path('out-640x12-' + stage + '-ple')
    output.mkdir()
    complete = (stage == 'pretrain' and os.environ.get('FAKE_PT_PAUSE') != '1') or (stage == 'finetune' and os.environ.get('FAKE_SFT_COMPLETE') == '1')
    if stage == 'pretrain' and (os.environ.get('FAKE_PT_EXIT_FAILURE') == '1' or os.environ.get('FAKE_PT_NUMERIC_ABORT') == '1'):
        complete = False
    if complete:
        epoch = output / 'ckpt-e3.pt'
        epoch.write_bytes((stage + '-full-state').encode())
        digest = hashlib.sha256(epoch.read_bytes()).hexdigest()
        print(f'LOCAL_CHECKPOINT_READY {epoch} sha256={digest}', flush=True)
    checkpoint = output / 'latest.pt'
    checkpoint.write_bytes((stage + '-full-state').encode())
    digest = hashlib.sha256(checkpoint.read_bytes()).hexdigest()
    print(f'LOCAL_CHECKPOINT_READY {checkpoint} sha256={digest}', flush=True)
    if complete and not ((stage == 'pretrain' and os.environ.get('FAKE_PT_FINAL_PAUSE') == '1') or (stage == 'finetune' and os.environ.get('FAKE_SFT_FINAL_PAUSE') == '1')):
        print('TRAIN_COMPLETE', flush=True)
    if stage == 'pretrain' and os.environ.get('FAKE_PT_NUMERIC_ABORT') == '1':
        print('TRAIN_NUMERIC_FAILURE step=39500 phase=loss detail=nonfinite', flush=True)
        raise SystemExit(1)
    if stage == 'pretrain' and os.environ.get('FAKE_PT_EXIT_FAILURE') == '1':
        raise SystemExit(7)
""")
        self.sha = hashlib.sha256(self.runner.read_bytes()).hexdigest()
        self.plan = {
            "dataset_id": "tester/private-v2", "runner_sha256": self.sha,
            "identity_sha256": "a" * 64, "shape": "89M-PLE",
            "base_settings": {
                "EVEX_DATASET_REPO": "tester/private-v2", "EVEX_CORPUS": "corpus",
                "EVEX_PERSIST_MODE": "kaggle_output", "EVEX_SHAPE": "89M-PLE",
                "EVEX_PLE": 1, "EVEX_DPLE": 64, "EVEX_QK_NORM": 1,
                "EVEX_WD": "matrices", "EVEX_COMPILE": 1,
                "EVEX_EVAL_BATCH": 2, "EVEX_EVAL_ITERS": 500,
                "EVEX_PRE_LR": "0.0006", "EVEX_FT_LR": "0.00018",
            },
            "pt_epochs": 3, "sft_epochs": 3, "pt_batch": 12, "sft_batch": 12,
            "ft_lr": "0.00018", "pt_max_hours": 7.5,
            "session_max_hours": 10.5, "exit_reserve_minutes": 15,
            "min_sft_start_minutes": 30,
            "resume_output_root": None, "resume_manifest_sha256": None,
        }

    def invoke(self, *, pt_pause=False, pt_final_pause=False, bench_fail=False, noop_pt=False,
               noop_sft=False, sft_complete=False, sft_final_pause=False,
               sft_no_checkpoint=False, pt_exit_failure=False, pt_numeric_abort=False):
        env = {
            "EVEX_CONTROLLER_PLAN": json.dumps(self.plan),
            "EVEX_CONTROLLER_WORKING_ROOT": str(self.work),
            "EVEX_INPUT_ROOT": str(self.dataset),
            "EVEX_EMBEDDED_RUNNER_PATH": str(self.runner),
            "EVEX_DATASET_REPO": self.plan["dataset_id"],
        }
        if pt_pause:
            env["FAKE_PT_PAUSE"] = "1"
        if pt_final_pause:
            env["FAKE_PT_FINAL_PAUSE"] = "1"
        if bench_fail:
            env["FAKE_BENCH_FAIL"] = "1"
        if noop_pt:
            env["FAKE_NOOP_PT"] = "1"
        if noop_sft:
            env["FAKE_NOOP_SFT"] = "1"
        if sft_complete:
            env["FAKE_SFT_COMPLETE"] = "1"
        if sft_final_pause:
            env["FAKE_SFT_FINAL_PAUSE"] = "1"
        if sft_no_checkpoint:
            env["FAKE_SFT_NO_CHECKPOINT"] = "1"
        if pt_exit_failure:
            env["FAKE_PT_EXIT_FAILURE"] = "1"
        if pt_numeric_abort:
            env["FAKE_PT_NUMERIC_ABORT"] = "1"
        with patch.dict(os.environ, env):
            runpy.run_path(str(CONTROLLER), run_name="__main__")
        return json.loads((self.work / "session-manifest.json").read_text())

    def test_complete_pt_only_then_start_sft_and_pause_with_full_state(self):
        state = self.invoke()
        self.assertEqual(state["stages"], {"pretrain": "complete", "finetune": "paused"})
        self.assertEqual(state["next_stage"], "finetune")
        self.assertEqual(state["pretrain_final"]["relative_path"],
                         "pt/out-640x12-pretrain-ple/ckpt-e3.pt")
        self.assertEqual(state["latest_checkpoint"]["relative_path"],
                         "sft/out-640x12-finetune-ple/latest.pt")
        self.assertEqual(state["sft_benchmark"]["batch"], 12)
        next_config = json.loads((self.work / "next-session-config.json").read_text())
        self.assertEqual(next_config["resume_manifest_sha256"],
                         hashlib.sha256((self.work / "session-manifest.json").read_bytes()).hexdigest())

    def test_no_local_timer_runs_pt_and_sft_to_completion(self):
        self.plan.update(pt_max_hours=0, session_max_hours=0, exit_reserve_minutes=0)
        with patch("threading.Timer", side_effect=AssertionError("unexpected watchdog")):
            state = self.invoke(sft_complete=True)
        self.assertEqual(state["status"], "complete")
        for stage in ("pt", "sft"):
            env = json.loads((self.work / stage / "observed-environment.json").read_text())
            self.assertEqual(float(env["EVEX_MAX_HOURS"]), 0)
            self.assertEqual(env["EVEX_TOTAL_EPOCHS"], "3")
        bench = json.loads((self.work / "sft-bench/observed-environment.json").read_text())
        self.assertEqual(float(bench["EVEX_MAX_HOURS"]), 1)

    def test_invalid_controller_time_limits_are_rejected(self):
        for key in ("pt_max_hours", "session_max_hours", "exit_reserve_minutes"):
            for value in (-1, float("nan"), float("inf")):
                with self.subTest(key=key, value=value), patch.dict(self.plan, {key: value}):
                    with self.assertRaisesRegex(RuntimeError, "時間上限"):
                        self.invoke()

    def test_paused_pt_never_opens_sft(self):
        state = self.invoke(pt_pause=True)
        self.assertEqual(state["next_stage"], "pretrain")
        self.assertEqual(state["stages"]["pretrain"], "paused")
        self.assertFalse((self.work / "sft-bench").exists())
        self.assertFalse((self.work / "sft").exists())

    def test_nonzero_after_pt_checkpoint_is_failed_and_never_opens_sft(self):
        state = self.invoke(pt_exit_failure=True)
        self.assertEqual(state["status"], "failed")
        self.assertEqual(state["stages"]["pretrain"], "failed")
        self.assertEqual(state["next_stage"], "pretrain")
        self.assertIn("exit=7", state["reason"])
        self.assertTrue((self.work / state["latest_checkpoint"]["relative_path"]).is_file())
        self.assertFalse((self.work / "sft-bench").exists())
        self.assertFalse((self.work / "sft").exists())

    def test_numeric_abort_is_persisted_as_failure_and_never_opens_sft(self):
        state = self.invoke(pt_numeric_abort=True)
        self.assertEqual(state["status"], "failed")
        self.assertEqual(state["stages"]["pretrain"], "failed")
        self.assertIn("TRAIN_NUMERIC_FAILURE step=39500", state["reason"])
        self.assertFalse((self.work / "sft-bench").exists())
        self.assertFalse((self.work / "sft").exists())

    def test_failed_output_cannot_be_resumed_as_healthy_checkpoint(self):
        self.invoke(pt_numeric_abort=True)
        self.attach_output_and_resume(self.work, "failed-resume")
        with self.assertRaisesRegex(RuntimeError, "failed 状態"):
            self.invoke()

    def attach_output_and_resume(self, previous_work, name):
        mounted = Path('/kaggle/input') / f'evex-controller-test-{os.getpid()}-{name}'
        mounted.parent.mkdir(parents=True, exist_ok=True)
        if mounted.exists():
            raise AssertionError(f'test mount collision: {mounted}')
        shutil.copytree(previous_work, mounted)
        self.addCleanup(lambda: shutil.rmtree(mounted))
        self.plan['resume_output_root'] = str(mounted)
        self.plan['resume_manifest_sha256'] = hashlib.sha256(
            (mounted / 'session-manifest.json').read_bytes()).hexdigest()
        self.work = self.root / f'working-{name}'
        self.work.mkdir()
        return mounted

    def prepare_v8_resume(self, name, *, failed=False):
        self.plan["dataset_id"] = LEGACY_BASE_SETTINGS["EVEX_DATASET_REPO"]
        self.plan["shape"] = "89M-PLE"
        self.plan["base_settings"] = dict(LEGACY_BASE_SETTINGS)
        self.plan["runner_sha256"] = self.sha
        self.plan["identity_sha256"] = plan_identity(self.plan)
        self.invoke(pt_pause=True)
        mounted = self.attach_output_and_resume(self.work, name)
        manifest_path = mounted / "session-manifest.json"
        previous = json.loads(manifest_path.read_text())
        previous["runner_sha256"] = PREDECESSOR_RUNNER_SHA256
        previous["plan_identity_sha256"] = PREDECESSOR_IDENTITY_SHA256
        if failed:
            previous["status"] = "failed"
        manifest_path.write_text(json.dumps(previous, indent=2) + "\n")
        self.plan["resume_manifest_sha256"] = hashlib.sha256(manifest_path.read_bytes()).hexdigest()
        return mounted

    def test_exact_v8_predecessor_migrates_with_current_semantics(self):
        self.prepare_v8_resume("v8-compatible")
        state = self.invoke(pt_pause=True)
        self.assertEqual(state["status"], "paused")
        self.assertEqual(state["runner_migration"]["from_runner_sha256"],
                         PREDECESSOR_RUNNER_SHA256)
        self.assertEqual(state["runner_migration"]["to_runner_sha256"], self.sha)
        self.assertEqual(state["runner_migration"]["previous_plan_identity_sha256"],
                         PREDECESSOR_IDENTITY_SHA256)
        self.assertEqual(state["resumed_from_manifest_sha256"],
                         self.plan["resume_manifest_sha256"])

    def prepare_v11_sft_resume(self, name):
        self.plan["dataset_id"] = LEGACY_BASE_SETTINGS["EVEX_DATASET_REPO"]
        self.plan["base_settings"] = dict(LEGACY_BASE_SETTINGS)
        self.plan["identity_sha256"] = plan_identity(self.plan)
        self.invoke()
        mounted = self.attach_output_and_resume(self.work, name)
        manifest = mounted / "session-manifest.json"
        previous = json.loads(manifest.read_text())
        previous["runner_sha256"] = "6622949a5f70e6f94c5fb10405a9660495c3ea2f3c09bd19c818f043789261e3"
        previous["plan_identity_sha256"] = "df9733763d72240577d3ce1ff1ea603c2a3fe79a0fe59608f4cbdbbae9ca98d6"
        manifest.write_text(json.dumps(previous, indent=2) + "\n")
        self.plan["resume_manifest_sha256"] = hashlib.sha256(manifest.read_bytes()).hexdigest()
        self.plan.update(pt_max_hours=0, session_max_hours=0, exit_reserve_minutes=0)
        self.plan["base_settings"]["EVEX_MAX_HOURS"] = 0
        return mounted

    def test_v11_sft_resumes_without_timer_and_preserves_pt_final(self):
        mounted = self.prepare_v11_sft_resume("v11-sft")
        with patch("threading.Timer", side_effect=AssertionError("unexpected watchdog")):
            state = self.invoke(sft_complete=True)
        self.assertEqual(state["status"], "complete")
        self.assertFalse((self.work / "pt").exists())
        self.assertTrue((self.work / state["pretrain_final"]["relative_path"]).is_file())
        env = json.loads((self.work / "sft/observed-environment.json").read_text())
        self.assertEqual(env["EVEX_RESUME_LOCAL_PATH"],
                         str(mounted / "sft/out-640x12-finetune-ple/latest.pt"))
        self.assertEqual(float(env["EVEX_MAX_HOURS"]), 0)
        self.assertEqual(state["runner_migration"]["previous_plan_identity_sha256"],
                         "df9733763d72240577d3ce1ff1ea603c2a3fe79a0fe59608f4cbdbbae9ca98d6")

    def test_v11_migration_rejects_changed_persona_learning_rate(self):
        self.prepare_v11_sft_resume("v11-changed-lr")
        self.plan["base_settings"]["EVEX_FT_LR"] = "0.0002"
        self.plan["identity_sha256"] = plan_identity(self.plan)
        with self.assertRaisesRegex(RuntimeError, "current settings と違う"):
            self.invoke()

    def test_unknown_predecessor_runner_is_rejected(self):
        mounted = self.prepare_v8_resume("v8-unknown")
        manifest_path = mounted / "session-manifest.json"
        previous = json.loads(manifest_path.read_text())
        previous["runner_sha256"] = "b" * 64
        manifest_path.write_text(json.dumps(previous, indent=2) + "\n")
        self.plan["resume_manifest_sha256"] = hashlib.sha256(manifest_path.read_bytes()).hexdigest()
        with self.assertRaisesRegex(RuntimeError, "許可済み predecessor"):
            self.invoke(pt_pause=True)

    def test_v8_migration_rejects_changed_semantic_settings(self):
        self.prepare_v8_resume("v8-changed-settings")
        self.plan["base_settings"]["EVEX_PRE_LR"] = "0.00031"
        self.plan["identity_sha256"] = plan_identity(self.plan)
        with self.assertRaisesRegex(RuntimeError, "current settings と違う"):
            self.invoke(pt_pause=True)

    def test_v8_migration_rejects_incorrect_current_identity(self):
        self.prepare_v8_resume("v8-current-identity")
        self.plan["identity_sha256"] = "c" * 64
        with self.assertRaisesRegex(RuntimeError, "current controller plan identity recomputation"):
            self.invoke(pt_pause=True)

    def test_failed_v8_manifest_remains_non_resumable(self):
        self.prepare_v8_resume("v8-failed", failed=True)
        with self.assertRaisesRegex(RuntimeError, "failed 状態"):
            self.invoke(pt_pause=True)

    def test_pt_final_marker_then_latest_noop_keeps_portable_final(self):
        first = self.invoke(pt_final_pause=True)
        self.assertEqual(first['next_stage'], 'pretrain')
        self.assertEqual(first['latest_checkpoint']['relative_path'],
                         'pt/out-640x12-pretrain-ple/latest.pt')
        self.attach_output_and_resume(self.work, 'pt-noop')
        # PT was completed already. The second session pauses during SFT bench,
        # then a third can use only the second session's Output.
        second = self.invoke(noop_pt=True, bench_fail=True)
        self.assertTrue((self.work / second['pretrain_final']['relative_path']).is_file())
        self.assertEqual(second['next_stage'], 'finetune')
        self.attach_output_and_resume(self.work, 'pt-noop-third')
        third = self.invoke(sft_complete=True)
        self.assertEqual(third['status'], 'complete')

    def test_paused_sft_latest_survives_bench_pause_and_resume(self):
        first = self.invoke()
        self.assertEqual(first['latest_checkpoint']['stage'], 'finetune')
        self.attach_output_and_resume(self.work, 'sft-pause')
        second = self.invoke(bench_fail=True)
        self.assertEqual(second['next_stage'], 'finetune')
        self.assertEqual(second['latest_checkpoint']['stage'], 'finetune')
        self.assertTrue((self.work / second['pretrain_final']['relative_path']).is_file())
        self.assertTrue((self.work / second['latest_checkpoint']['relative_path']).is_file())
        self.attach_output_and_resume(self.work, 'sft-complete')
        third = self.invoke(sft_complete=True)
        self.assertEqual(third['status'], 'complete')

    def test_sft_final_marker_then_latest_noop_finishes(self):
        first = self.invoke(sft_complete=True, sft_final_pause=True)
        self.assertEqual(first['next_stage'], 'finetune')
        self.assertEqual(first['latest_checkpoint']['relative_path'],
                         'sft/out-640x12-finetune-ple/latest.pt')
        self.attach_output_and_resume(self.work, 'sft-noop')
        second = self.invoke(noop_sft=True)
        self.assertEqual(second['status'], 'complete')
        self.assertTrue((self.work / second['sft_final']['relative_path']).is_file())

    def test_sft_without_first_checkpoint_can_reinit_verified_pt(self):
        first = self.invoke(sft_no_checkpoint=True)
        self.assertEqual(first['next_stage'], 'finetune')
        self.assertEqual(first['stages']['finetune'], 'paused')
        self.assertEqual(first['latest_checkpoint']['stage'], 'pretrain')
        self.attach_output_and_resume(self.work, 'sft-reinit')
        second = self.invoke(sft_complete=True)
        self.assertEqual(second['status'], 'complete')


if __name__ == "__main__":
    unittest.main()
