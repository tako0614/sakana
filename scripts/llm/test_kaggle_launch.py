"""Local packaging checks; no account access or GPU required."""

import datetime as dt
import hashlib
import importlib.util
import json
import os
import shutil
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
import sentencepiece as spm


SCRIPT = Path(__file__).with_name("prepare-kaggle-launch.py")
spec = importlib.util.spec_from_file_location("prepare_kaggle_launch", SCRIPT)
launcher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launcher)


class PackageTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.corpus = self.root / "real-corpus"
        self.corpus.mkdir()
        (self.corpus / "source.txt").write_text("a b c d\n" * 100)
        spm.SentencePieceTrainer.train(
            input=str(self.corpus / "source.txt"), model_prefix=str(self.corpus / "tok"),
            vocab_size=16, model_type="char", hard_vocab_limit=False,
        )
        (self.corpus / "source.txt").unlink()
        (self.corpus / "tok.vocab").unlink()
        np.save(self.corpus / "pretrain.u16.npy", np.arange(40, dtype=np.uint16))
        np.save(self.corpus / "val.u16.npy", np.arange(12, dtype=np.uint16))
        np.save(self.corpus / "pretrain.keep.npy", np.ones(40, dtype=bool))
        np.save(self.corpus / "val.keep.npy", np.ones(12, dtype=bool))
        np.save(self.corpus / "pretrain.windows.npy", np.array([[0, 20], [20, 20]], dtype=np.int64))
        np.save(self.corpus / "val.windows.npy", np.array([[0, 12]], dtype=np.int64))
        self.now = dt.datetime.now(dt.timezone.utc)
        self.config = {
            "dataset_id": "tester/evex-private-input",
            "kernel_id": "tester/evex-private-run",
            "corpus_dir": str(self.corpus), "corpus_name": "corpus-v-test",
            "hf_checkpoint_repo": "tester/evex-private-checkpoint",
            "persist_mode": "hf_private",
            "shape": "19M", "stage": "pretrain", "phase": "benchmark",
            "total_epochs": 2, "quota_remaining_hours": 30,
            "quota_checked_at_utc": self.now.isoformat(),
            "reserve_hours": 2, "max_hours": 1,
            "save_every_minutes": 15, "bench_batch": None,
            "eval_batch": 2,
            "bench_rate_tokens_per_second": None,
            "keep_mask_file": "pretrain.keep.npy",
            "val_keep_mask_file": "val.keep.npy", "min_train_tokens": 1,
        }

    def test_private_flat_dataset_and_gpu_kernel(self):
        (self.corpus / "pretrain.u16.npy").chmod(0o600)
        target = self.root / "package"
        launcher.build(self.config, target, now=self.now)
        self.assertTrue((target / "dataset/run.py").is_file())
        self.assertTrue((target / "dataset/pretrain.u16.npy").is_file())
        self.assertEqual((target / "dataset/pretrain.u16.npy").stat().st_mode & 0o777, 0o644)
        self.assertEqual((self.corpus / "pretrain.u16.npy").stat().st_mode & 0o777, 0o600)
        self.assertFalse((target / "dataset/speakers.json").exists())
        settings = json.loads((target / "dataset/runner-config.json").read_text())
        self.assertEqual(settings["EVEX_BENCH_ONLY"], 1)
        self.assertEqual(settings["EVEX_DATA_DEVICE"], "cpu")
        self.assertEqual(settings["EVEX_VAL_KEEP_MASK"], "val.keep.npy")
        self.assertEqual(settings["EVEX_TRAIN_WINDOWS"], "pretrain.windows.npy")
        self.assertNotIn("EVEX_LENGTH_BUCKETS", settings)
        self.assertNotIn("HF_TOKEN", settings)
        meta = json.loads((target / "kernel/kernel-metadata.json").read_text())
        self.assertTrue(meta["is_private"])
        self.assertTrue(meta["enable_gpu"])
        self.assertEqual(meta["dataset_sources"], [self.config["dataset_id"]])
        self.assertIn("/kaggle/input",
                      (target / "kernel/train.ipynb").read_text())
        notebook = json.loads((target / "kernel/train.ipynb").read_text())
        setup = notebook["cells"][2]["source"]
        compile(setup, "train.ipynb", "exec")
        self.assertIn("EVEX_USE_NOTEBOOK_CONFIG", setup)
        self.assertIn("expected_hashes", setup)
        self.assertIn("except SystemExit as stopped", setup)

    def test_nested_kaggle_mount_requires_unique_matching_hashes(self):
        self.config.update(persist_mode="kaggle_output", hf_checkpoint_repo="")
        package = launcher.build(self.config, self.root / "package", now=self.now)
        notebook = json.loads((package / "kernel/train.ipynb").read_text())
        self.assertEqual(notebook["cells"][1]["source"],
                         "%pip install -q sentencepiece==0.2.1\n")
        mount = self.root / "input"
        nested = mount / "datasets/tester/evex-private-input"
        shutil.copytree(package / "dataset", nested)
        setup = notebook["cells"][2]["source"].replace(
            "Path('/kaggle/input')", f"Path({str(mount)!r})")
        torch = types.SimpleNamespace(__version__="test", version=types.SimpleNamespace(cuda="test"),
                                      cuda=types.SimpleNamespace(device_count=lambda: 1,
                                                                 get_device_name=lambda _i: "T4"))
        with patch.dict(os.environ, {}, clear=True), patch("os.chdir"), \
             patch("runpy.run_path") as run_path, patch.dict("sys.modules", {"torch": torch}):
            exec(compile(setup, "train.ipynb", "exec"), {})
            self.assertEqual(os.environ["EVEX_INPUT_ROOT"], str(nested))
            self.assertEqual(os.environ["PYTHONUNBUFFERED"], "1")
            run_path.assert_called_once_with(str(nested / "run.py"), run_name="__main__")

        (nested / "tok.model").write_bytes(b"tampered")
        with patch.dict(os.environ, {}, clear=True), patch("os.chdir"), \
             patch("runpy.run_path") as run_path, patch.dict("sys.modules", {"torch": torch}):
            with self.assertRaisesRegex(RuntimeError, "一意に検証できない.*datasets/tester"):
                exec(compile(setup, "train.ipynb", "exec"), {})
            run_path.assert_not_called()

        shutil.copytree(package / "dataset", nested / "extra")
        shutil.copy(package / "dataset/tok.model", nested / "tok.model")
        with patch.dict(os.environ, {}, clear=True), patch("os.chdir"), \
             patch("runpy.run_path") as run_path, patch.dict("sys.modules", {"torch": torch}):
            with self.assertRaisesRegex(RuntimeError, "一意に検証できない"):
                exec(compile(setup, "train.ipynb", "exec"), {})
            run_path.assert_not_called()

    def test_training_requires_measured_batch_and_rate(self):
        self.config["phase"] = "training"
        with self.assertRaisesRegex(SystemExit, "bench_batch"):
            launcher.build(self.config, self.root / "package", now=self.now)
        self.assertFalse((self.root / "package").exists())

    def test_training_without_local_time_cap_keeps_periodic_saves(self):
        self.config.update(phase="training", bench_batch=4,
                           bench_rate_tokens_per_second=1000, max_hours=0, reserve_hours=0)
        target = launcher.build(self.config, self.root / "package", now=self.now)
        settings = json.loads((target / "dataset/runner-config.json").read_text())
        self.assertEqual(settings["EVEX_MAX_HOURS"], 0)
        self.assertEqual(settings["EVEX_SAVE_EVERY_MINUTES"], 15)
        self.assertEqual(settings["EVEX_TOTAL_EPOCHS"], 2)

    def test_time_budget_rejects_invalid_numbers_and_unbounded_benchmark(self):
        for value in (0, -1, float("nan"), float("inf")):
            with self.subTest(value=value), self.assertRaises(SystemExit):
                launcher.build({**self.config, "max_hours": value},
                               self.root / "invalid", now=self.now)

    def test_benchmark_batch_is_optional_but_explicit_value_is_pinned(self):
        self.config["bench_batch"] = 24
        target = launcher.build(self.config, self.root / "package", now=self.now)
        settings = json.loads((target / "dataset/runner-config.json").read_text())
        self.assertEqual(settings["EVEX_BATCH"], 24)
        invalid = {**self.config, "bench_batch": 0}
        with self.assertRaisesRegex(SystemExit, "bench_batch"):
            launcher.build(invalid, self.root / "invalid", now=self.now)

    def test_stale_quota_or_bad_mask_refuses_package(self):
        self.config["quota_checked_at_utc"] = (self.now - dt.timedelta(hours=3)).isoformat()
        with self.assertRaisesRegex(SystemExit, "quota"):
            launcher.build(self.config, self.root / "package", now=self.now)
        self.config["quota_checked_at_utc"] = self.now.isoformat()
        np.save(self.corpus / "pretrain.keep.npy", np.ones(39, dtype=bool))
        with self.assertRaisesRegex(SystemExit, "mask"):
            launcher.build(self.config, self.root / "package", now=self.now)

    def test_kaggle_output_package_has_no_secret_or_hf_repo(self):
        self.config.update(persist_mode="kaggle_output", hf_checkpoint_repo="",
                           phase="training", bench_batch=4,
                           bench_rate_tokens_per_second=1000, length_buckets=True)
        target = self.root / "package"
        launcher.build(self.config, target, now=self.now)
        notebook = json.loads((target / "kernel/train.ipynb").read_text())
        setup = notebook["cells"][2]["source"]
        self.assertIn("'EVEX_PERSIST_MODE': 'kaggle_output'", setup)
        self.assertIn("'EVEX_BENCH_ONLY': '0'", setup)
        self.assertIn("'EVEX_LENGTH_BUCKETS': '1'", setup)
        self.assertIn("if os.environ['EVEX_PERSIST_MODE'] == 'hf_private':", setup)
        manifest = json.loads((target / "manifest.json").read_text())
        self.assertEqual(manifest["persist_mode"], "kaggle_output")
        runner = (target / "dataset/run.py").read_bytes()
        self.assertIn(b'parser.add_argument("--length-buckets"', runner)
        self.assertIn(b'if LENGTH_BUCKETS == "1":', runner)
        self.assertEqual(manifest["files_sha256"]["run.py"], hashlib.sha256(runner).hexdigest())
        metadata = json.loads((target / "kernel/kernel-metadata.json").read_text())
        self.assertTrue(metadata["is_private"])
        self.assertEqual(metadata["dataset_sources"], [self.config["dataset_id"]])

    def test_length_buckets_requires_boolean(self):
        self.config["length_buckets"] = "true"
        with self.assertRaisesRegex(SystemExit, "length_buckets"):
            launcher.build(self.config, self.root / "package", now=self.now)

    def test_training_controls_are_explicit_and_validated(self):
        self.config.update(persist_mode="kaggle_output", hf_checkpoint_repo="",
                           pre_lr=0.001, ft_lr=0.0003, wd_mode="matrices",
                           compile=False, eval_iters=500, gqa_backend="repeat")
        target = launcher.build(self.config, self.root / "package", now=self.now)
        settings = json.loads((target / "dataset/runner-config.json").read_text())
        self.assertEqual(settings["EVEX_PRE_LR"], "0.001")
        self.assertEqual(settings["EVEX_FT_LR"], "0.0003")
        self.assertEqual(settings["EVEX_WD"], "matrices")
        self.assertEqual(settings["EVEX_COMPILE"], 0)
        self.assertEqual(settings["EVEX_EVAL_ITERS"], 500)
        self.assertEqual(settings["EVEX_GQA_BACKEND"], "repeat")
        for key, bad in (("pre_lr", 0), ("ft_lr", float("inf")),
                         ("wd_mode", "unknown"), ("compile", "false"),
                         ("eval_iters", 0), ("gqa_backend", "unknown")):
            invalid = {**self.config, key: bad}
            with self.subTest(key=key), self.assertRaises(SystemExit):
                launcher.build(invalid, self.root / f"bad-{key}", now=self.now)

    def test_finetune_scratch_requires_explicit_flag(self):
        self.config.update(stage="finetune", phase="training", bench_batch=4,
                           bench_rate_tokens_per_second=1000)
        (self.corpus / "pretrain.u16.npy").rename(self.corpus / "train.u16.npy")
        (self.corpus / "pretrain.keep.npy").rename(self.corpus / "train.keep.npy")
        (self.corpus / "pretrain.windows.npy").rename(self.corpus / "train.windows.npy")
        self.config["keep_mask_file"] = "train.keep.npy"
        with self.assertRaisesRegex(SystemExit, "checkpoint"):
            launcher.build(self.config, self.root / "package", now=self.now)
        self.config["allow_scratch"] = True
        launcher.build(self.config, self.root / "package", now=self.now)
        settings = json.loads((self.root / "package/dataset/runner-config.json").read_text())
        self.assertEqual(settings["EVEX_ALLOW_SCRATCH"], 1)

    def test_extra_stage_files_are_hashed_and_stage_can_switch_on_same_source(self):
        np.save(self.corpus / "train.u16.npy", np.arange(30, dtype=np.uint16))
        np.save(self.corpus / "train.keep-mask.u8.npy", np.ones(30, dtype=np.uint8))
        np.save(self.corpus / "train.windows.npy", np.array([[0, 15], [15, 15]], dtype=np.int64))
        other_stage = ["train.u16.npy", "train.keep-mask.u8.npy", "train.windows.npy"]
        self.config["extra_corpus_files"] = other_stage + ["pretrain.u16.npy"]
        first = launcher.build(self.config, self.root / "pretrain-package", now=self.now)
        first_hashes = json.loads((first / "manifest.json").read_text())["files_sha256"]
        for name in other_stage:
            self.assertTrue((first / "dataset" / name).is_file())
            self.assertIn(name, first_hashes)
        setup = json.loads((first / "kernel/train.ipynb").read_text())["cells"][2]["source"]
        for name in other_stage:
            self.assertIn(name, setup)

        self.config.update(stage="finetune", keep_mask_file="train.keep-mask.u8.npy",
                           extra_corpus_files=["pretrain.u16.npy", "pretrain.keep.npy",
                                               "pretrain.windows.npy"])
        second = launcher.build(self.config, self.root / "finetune-package", now=self.now)
        second_hashes = json.loads((second / "manifest.json").read_text())["files_sha256"]
        self.assertEqual(first_hashes, second_hashes)

    def test_extra_stage_files_reject_paths_and_missing_inputs(self):
        for name in ("../train.u16.npy", "train.txt", "train.other.npy",
                     "train.keep-mask.u8.npy"):
            self.config["extra_corpus_files"] = [name]
            with self.assertRaisesRegex(SystemExit, "extra_corpus_files"):
                launcher.build(self.config, self.root / "package", now=self.now)

    def test_reused_dataset_executes_hash_checked_notebook_runner(self):
        self.config.update(persist_mode="kaggle_output", hf_checkpoint_repo="")
        old = launcher.build(self.config, self.root / "old", now=self.now)
        (old / "dataset/run.py").write_text("print('old runner')\n")
        old_manifest = json.loads((old / "manifest.json").read_text())
        old_manifest["files_sha256"]["run.py"] = launcher.sha256(old / "dataset/run.py")
        (old / "manifest.json").write_text(json.dumps(old_manifest))
        self.config["reuse_dataset_manifest"] = str(old / "manifest.json")
        package = launcher.build(self.config, self.root / "reuse", now=self.now)
        self.assertFalse((package / "dataset").exists())
        manifest = json.loads((package / "manifest.json").read_text())
        self.assertTrue(manifest["dataset_reuse"])
        self.assertEqual(manifest["dataset_run_py_sha256"], old_manifest["files_sha256"]["run.py"])
        self.assertEqual(manifest["executed_runner"], "notebook_embedded")
        self.assertEqual(manifest["executed_runner_sha256"],
                         launcher.sha256(package / "runner-embedded.py"))
        self.assertNotEqual(manifest["executed_runner_sha256"],
                            manifest["dataset_run_py_sha256"])

        mount = self.root / "input"
        nested = mount / "datasets/tester/evex-private-input"
        shutil.copytree(old / "dataset", nested)
        working = self.root / "working"
        working.mkdir()
        notebook = json.loads((package / "kernel/train.ipynb").read_text())
        setup = notebook["cells"][2]["source"].replace(
            "Path('/kaggle/input')", f"Path({str(mount)!r})").replace(
            "Path('/kaggle/working')", f"Path({str(working)!r})")
        torch = types.SimpleNamespace(__version__="test", version=types.SimpleNamespace(cuda="test"),
                                      cuda=types.SimpleNamespace(device_count=lambda: 1,
                                                                 get_device_name=lambda _i: "T4"))
        with patch.dict(os.environ, {}, clear=True), patch("os.chdir"), \
             patch("runpy.run_path") as run_path, patch.dict("sys.modules", {"torch": torch}):
            exec(compile(setup, "reuse.ipynb", "exec"), {})
            called = Path(run_path.call_args.args[0])
            self.assertEqual(launcher.sha256(called), manifest["executed_runner_sha256"])
            self.assertNotEqual(called, nested / "run.py")
            self.assertEqual(os.environ["EVEX_INPUT_ROOT"], str(nested))

        digest = manifest["executed_runner_sha256"]
        bad_setup = setup.replace(f"embedded_runner_sha256 = {digest!r}",
                                  f"embedded_runner_sha256 = {'0' * 64!r}")
        with patch.dict(os.environ, {}, clear=True), patch("os.chdir"), \
             patch("runpy.run_path") as run_path, patch.dict("sys.modules", {"torch": torch}):
            with self.assertRaisesRegex(RuntimeError, "同梱 runner の hash"):
                exec(compile(bad_setup, "reuse.ipynb", "exec"), {})
            run_path.assert_not_called()

        (nested / "run.py").write_text("tampered old runner\n")
        with patch.dict(os.environ, {}, clear=True), patch("os.chdir"), \
             patch("runpy.run_path") as run_path, patch.dict("sys.modules", {"torch": torch}):
            with self.assertRaisesRegex(RuntimeError, "一意に検証できない"):
                exec(compile(setup, "reuse.ipynb", "exec"), {})
            run_path.assert_not_called()


if __name__ == "__main__":
    unittest.main()
