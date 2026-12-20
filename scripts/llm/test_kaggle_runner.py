"""Generated Kaggle runner's checkpoint handoff, without GPU or network."""

import hashlib
import io
import json
import os
import runpy
import subprocess
import sys
import tempfile
import types
import unittest
from contextlib import contextmanager, redirect_stdout
from pathlib import Path
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[2]
GENERATOR = ROOT / "scripts/llm/make-kaggle-notebook.py"
GENERATED = ROOT / "dist/evex-3-run.py"


@contextmanager
def cwd(path):
    previous = Path.cwd()
    os.chdir(path)
    try:
        yield
    finally:
        os.chdir(previous)


class FakeProcess:
    mode = "normal"

    def __init__(self, cmd, **kwargs):
        self.cmd = cmd
        self.env = kwargs["env"]
        if "--bench" in cmd:
            self.stdout = iter(("実測 30,000 tok/s\n",))
            self.returncode = 0
            self.terminated = False
            return
        out = Path(cmd[cmd.index("--out") + 1])
        out.mkdir()
        if self.mode == "complete_only":
            self.stdout = iter(("TRAIN_COMPLETE\n",))
        elif self.mode == "empty":
            self.stdout = iter(())
        else:
            (out / "latest.pt").write_bytes(b"partial-full-state")
            (out / "ckpt-e1.pt").write_bytes(b"epoch-full-state")
            lines = [f"CHECKPOINT_READY {out / 'latest.pt'}\n",
                     f"CHECKPOINT_READY {out / 'ckpt-e1.pt'}\n"]
            if self.mode == "numeric_abort":
                lines.append("TRAIN_NUMERIC_FAILURE step=39500 phase=loss detail=nonfinite\n")
            if self.mode == "normal":
                lines.append("TRAIN_COMPLETE\n")
            self.stdout = iter(lines)
        self.returncode = 1 if self.mode in ("failed_after_save", "numeric_abort") else 0
        self.terminated = False

    def wait(self):
        return self.returncode

    def terminate(self):
        self.terminated = True


class FakeTensor:
    def __matmul__(self, other):
        return self

    def sum(self):
        return self

    def item(self):
        return 0


class FakeHub(types.ModuleType):
    __version__ = "1.27.0"

    def __init__(self, fail_readback=False, private=True):
        super().__init__("huggingface_hub")
        self.objects = {}
        self.uploaded = []
        self.snapshots = 0
        self.repo_creates = 0
        self.fail_readback = fail_readback
        self.private = private
        self.HfApi = lambda token: self
        self.snapshot_download = self.snapshot
        self.hf_hub_download = self.download

    def download(self, repo_id, filename, **_):
        if filename == "runner/config.json":
            raise FileNotFoundError(filename)
        path = Path("resume-input") / Path(filename).name
        path.parent.mkdir(exist_ok=True)
        path.write_bytes(b"saved-full-state")
        return str(path.resolve())

    def snapshot(self, **_):
        self.snapshots += 1
        corpus = Path("corpus-test")
        corpus.mkdir(exist_ok=True)
        (corpus / "tok.model").write_bytes(b"tokenizer")
        (corpus / "pretrain.u16.npy").write_bytes(b"fake-token-cache")
        return str(Path.cwd())

    def create_repo(self, *_args, **_kwargs):
        self.repo_creates += 1
        return None

    def repo_info(self, *_args, **_kwargs):
        return types.SimpleNamespace(private=self.private)

    def upload_file(self, *, path_or_fileobj, path_in_repo, **_):
        data = Path(path_or_fileobj).read_bytes()
        oid = f"commit-{len(self.uploaded) + 1}"
        self.objects[(oid, path_in_repo)] = data
        self.uploaded.append(path_in_repo)
        return types.SimpleNamespace(oid=oid)

    def get_paths_info(self, _repo, paths, *, revision, **_):
        path = paths[0]
        data = self.objects[(revision, path)]
        size = len(data) + int(self.fail_readback and path.endswith(".pt"))
        return [types.SimpleNamespace(path=path, size=size,
                                      lfs={"sha256": hashlib.sha256(data).hexdigest()})]


class RunnerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        subprocess.run([sys.executable, str(GENERATOR), "runner"], check=True,
                       stdout=subprocess.DEVNULL)

    def invoke(self, *, fail_readback=False, stage="pretrain", resume=True,
               mode="normal", private=True, shape="19M", local_input=False,
               persist_mode="hf_private", notebook_override=False,
               length_buckets=False, hub_available=True, options=None):
        hub = FakeHub(fail_readback, private)
        processes = []
        FakeProcess.mode = mode

        def popen(cmd, **kwargs):
            process = FakeProcess(cmd, **kwargs)
            processes.append(process)
            return process

        settings = {
            "HF_TOKEN": "test-token", "EVEX_DATASET_REPO": "test/private-data",
            "EVEX_CORPUS": "corpus-test", "EVEX_PUSH_REPO": "test/private-output",
            "EVEX_SHAPE": shape, "EVEX_STAGE": stage,
            "EVEX_TOTAL_EPOCHS": "2", "EVEX_BATCH": "8",
        }
        if resume:
            settings.update(EVEX_RESUME_REPO="test/private-output",
                            EVEX_RESUME_PATH=f"{stage}/latest.pt",
                            EVEX_RESUME_REVISION="old-commit")
        else:
            settings.update(EVEX_INIT_REPO="test/private-output",
                            EVEX_INIT_PATH="pretrain/ckpt-e1.pt")
        if mode == "bench_only":
            settings.pop("EVEX_INIT_REPO", None)
            settings.pop("EVEX_INIT_PATH", None)
            settings.pop("EVEX_RESUME_REPO", None)
            settings.pop("EVEX_RESUME_PATH", None)
            settings.pop("EVEX_RESUME_REVISION", None)
            settings["EVEX_BENCH_ONLY"] = "1"
        if local_input:
            settings["EVEX_TRAIN_WINDOWS"] = "pretrain.windows.npy"
            settings["EVEX_VAL_WINDOWS"] = "val.windows.npy"
            settings["EVEX_VAL_KEEP_MASK"] = "val.keep.npy"
        if length_buckets:
            settings["EVEX_LENGTH_BUCKETS"] = "1"
        if persist_mode == "kaggle_output":
            settings.pop("HF_TOKEN")
            for key in list(settings):
                if key.startswith(("EVEX_RESUME_", "EVEX_INIT_")):
                    settings.pop(key)
            settings["EVEX_PERSIST_MODE"] = persist_mode
        settings.update(options or {})
        numpy_stub = types.ModuleType("numpy")
        numpy_stub.load = lambda *args, **kwargs: [0] * 100
        torch_stub = types.ModuleType("torch")
        torch_stub.cuda = types.SimpleNamespace(is_available=lambda: True)
        torch_stub.zeros = lambda *args, **kwargs: FakeTensor()
        with tempfile.TemporaryDirectory() as tmp, cwd(tmp), \
             patch.dict(sys.modules, {"huggingface_hub": hub if hub_available else None,
                                      "numpy": numpy_stub,
                                      "torch": torch_stub}), \
             patch.dict(os.environ, settings, clear=True), \
             patch("subprocess.Popen", side_effect=popen):
            if local_input:
                root = Path("mounted-input")
                root.mkdir()
                (root / "runner-config.json").write_text(
                    json.dumps({**{k: v for k, v in settings.items() if k.startswith("EVEX_")},
                                **({"EVEX_BENCH_ONLY": "1"} if notebook_override else {})}))
                (root / "tok.model").write_bytes(b"tokenizer")
                (root / "pretrain.u16.npy").write_bytes(b"fake-token-cache")
                os.environ["EVEX_INPUT_ROOT"] = str(root.resolve())
                os.environ["EVEX_MAX_HOURS"] = settings.get(
                    "EVEX_MAX_HOURS", "1" if mode == "bench_only" else "10")
                if notebook_override:
                    os.environ["EVEX_USE_NOTEBOOK_CONFIG"] = "1"
                    os.environ["EVEX_BENCH_ONLY"] = "0"
            if fail_readback:
                with self.assertRaisesRegex(RuntimeError, "読み返しが一致しない"):
                    runpy.run_path(str(GENERATED), run_name="__main__")
            elif not private:
                with self.assertRaisesRegex(SystemExit, "private ではない"):
                    runpy.run_path(str(GENERATED), run_name="__main__")
            elif mode in ("interrupted", "failed_after_save", "numeric_abort"):
                output = io.StringIO()
                with redirect_stdout(output):
                    with self.assertRaises(SystemExit) as paused:
                        runpy.run_path(str(GENERATED), run_name="__main__")
                self.assertEqual(paused.exception.code, 0)
                self.last_output = output.getvalue()
                if mode == "interrupted":
                    self.assertIn("TRAIN_PAUSED", self.last_output)
                    self.assertNotIn("PIPELINE_FAILED", self.last_output)
                else:
                    self.assertIn("PIPELINE_FAILED", self.last_output)
                    if mode == "numeric_abort":
                        self.assertIn("TRAIN_NUMERIC_FAILURE step=39500", self.last_output)
            elif mode == "empty":
                with self.assertRaisesRegex(RuntimeError, "確認済み checkpoint が無い"):
                    runpy.run_path(str(GENERATED), run_name="__main__")
            elif mode == "bench_only":
                with self.assertRaises(SystemExit) as stopped:
                    runpy.run_path(str(GENERATED), run_name="__main__")
                self.assertEqual(stopped.exception.code, 0)
            else:
                runpy.run_path(str(GENERATED), run_name="__main__")
                if mode not in ("complete_only", "bench_only"):
                    example = Path("resume-config.json").read_text()
                    if options:
                        resume_config = json.loads(example)
                        for key, value in options.items():
                            self.assertEqual(str(resume_config[key]), value)
                    if persist_mode == "kaggle_output":
                        self.assertIn('"EVEX_RESUME_SHA256"', example)
                        self.assertIn('<mounted notebook Output>/out-', example)
                    else:
                        self.assertIn(f'"EVEX_RESUME_PATH": "{stage}/ckpt-e1.pt"', example)
                        self.assertIn('"EVEX_RESUME_REVISION": "commit-3"', example)
                    effective_batch = processes[-1].cmd[processes[-1].cmd.index("--batch") + 1]
                    self.assertIn(f'"EVEX_BATCH": {effective_batch}', example)
        return hub, processes

    def test_ready_checkpoints_are_uploaded_and_read_back(self):
        hub, processes = self.invoke()
        self.assertEqual(hub.uploaded,
                         ["pretrain/tok.model", "pretrain/latest.pt", "pretrain/ckpt-e1.pt"])
        cmd = processes[0].cmd
        self.assertTrue(cmd[cmd.index("--resume") + 1].endswith("/resume-input/latest.pt"))
        self.assertEqual(cmd[cmd.index("--epochs") + 1], "2")
        self.assertEqual(cmd[cmd.index("--stage-id") + 1], "pretrain")
        self.assertNotIn("--init", cmd)

    def test_upload_readback_failure_stops_training(self):
        hub, processes = self.invoke(fail_readback=True)
        self.assertEqual(hub.uploaded, ["pretrain/tok.model", "pretrain/latest.pt"])
        self.assertTrue(processes[0].terminated)

    def test_time_stop_is_not_reported_as_completion(self):
        hub, _ = self.invoke(mode="interrupted")
        self.assertEqual(hub.uploaded[-1], "pretrain/ckpt-e1.pt")

    def test_completed_resume_has_no_new_upload(self):
        hub, processes = self.invoke(mode="complete_only")
        self.assertEqual(hub.uploaded, [])
        self.assertIn("--resume", processes[0].cmd)

    def test_stage_transition_uses_init_only(self):
        _, processes = self.invoke(stage="finetune", resume=False)
        cmd = processes[-1].cmd
        self.assertIn("--init", cmd)
        self.assertNotIn("--resume", cmd)
        self.assertEqual(cmd[cmd.index("--stage-id") + 1], "finetune")

    def test_public_output_repo_is_rejected_before_training(self):
        hub, processes = self.invoke(private=False)
        self.assertEqual(hub.uploaded, [])
        self.assertEqual(processes, [])

    def test_69m_shape_and_cuda_are_explicit(self):
        _, processes = self.invoke(shape="69M")
        process = processes[0]
        self.assertEqual(process.env["LLM_DMODEL"], "640")
        self.assertEqual(process.env["LLM_LAYERS"], "12")
        self.assertEqual(process.env["LLM_KV_HEADS"], "2")
        self.assertEqual(process.env["LLM_FFN_DIM"], "1792")
        self.assertEqual(process.env["LLM_QK_NORM"], "1")
        self.assertEqual(process.env["LLM_PLE"], "0")
        self.assertEqual(process.cmd[process.cmd.index("--device") + 1], "cuda")

    def test_89m_ple_shape_requires_ple64_and_isolated_output(self):
        _, processes = self.invoke(shape="89M-PLE", options={
            "EVEX_PLE": "1", "EVEX_DPLE": "64", "EVEX_QK_NORM": "1",
            "EVEX_GQA_BACKEND": "repeat"})
        process = processes[0]
        self.assertEqual(process.env["LLM_DMODEL"], "640")
        self.assertEqual(process.env["LLM_KV_HEADS"], "2")
        self.assertEqual(process.env["LLM_PLE"], "1")
        self.assertEqual(process.env["LLM_DPLE"], "64")
        self.assertEqual(process.env["LLM_QK_NORM"], "1")
        self.assertEqual(process.env["LLM_GQA_BACKEND"], "repeat")
        self.assertTrue(process.cmd[process.cmd.index("--out") + 1].endswith("-pretrain-ple"))

    def test_gqa_shapes_reject_wrong_ple_contract(self):
        with self.assertRaisesRegex(SystemExit, "69M 系は PLE=0"):
            self.invoke(shape="69M", options={"EVEX_PLE": "1"})
        with self.assertRaisesRegex(SystemExit, "89M-PLE は PLE=1"):
            self.invoke(shape="89M-PLE", options={"EVEX_PLE": "0"})
        with self.assertRaisesRegex(SystemExit, "89M-PLE は PLE=1"):
            self.invoke(shape="89M-PLE", options={"EVEX_PLE": "1", "EVEX_DPLE": "32"})

    def test_private_kaggle_input_uses_local_files(self):
        hub, processes = self.invoke(local_input=True)
        self.assertEqual(hub.snapshots, 0)
        self.assertEqual(hub.uploaded[-1], "pretrain/ckpt-e1.pt")
        cmd = processes[0].cmd
        self.assertIn("--train-windows", cmd)
        self.assertIn("--val-windows", cmd)
        self.assertIn("--val-keep-mask", cmd)
        self.assertEqual(cmd[cmd.index("--data-device") + 1], "cpu")

    def test_benchmark_only_never_creates_output_repo_or_trains(self):
        hub, processes = self.invoke(mode="bench_only", local_input=True)
        self.assertEqual(hub.repo_creates, 0)
        self.assertEqual(hub.uploaded, [])
        self.assertTrue(processes)
        self.assertTrue(all("--bench" in process.cmd for process in processes))

    def test_benchmark_starts_from_explicit_batch(self):
        _, processes = self.invoke(mode="bench_only", local_input=True,
                                   options={"EVEX_BATCH": "24"})
        batches = [p.cmd[p.cmd.index("--batch") + 1] for p in processes]
        self.assertEqual(batches, ["24", "12"])

    def test_length_buckets_is_opt_in_for_bench_and_training(self):
        _, baseline = self.invoke(local_input=True)
        self.assertTrue(all("--length-buckets" not in process.cmd for process in baseline))
        _, benchmark = self.invoke(mode="bench_only", local_input=True,
                                   length_buckets=True)
        self.assertTrue(all("--length-buckets" in process.cmd for process in benchmark))
        _, training = self.invoke(local_input=True, length_buckets=True)
        self.assertTrue(all("--length-buckets" in process.cmd for process in training))

    def test_training_controls_flow_to_benchmark_and_full_resume_record(self):
        opts = {"EVEX_PRE_LR": "0.001", "EVEX_FT_LR": "0.0003",
                "EVEX_WD": "matrices", "EVEX_COMPILE": "0",
                "EVEX_EVAL_ITERS": "500", "EVEX_GQA_BACKEND": "repeat"}
        _, benchmark = self.invoke(mode="bench_only", local_input=True, options=opts)
        for process in benchmark:
            self.assertEqual(process.cmd[process.cmd.index("--eval-iters") + 1], "500")
            self.assertEqual(process.cmd[process.cmd.index("--wd-mode") + 1], "matrices")
            self.assertNotIn("--compile", process.cmd)
            self.assertEqual(process.env["LLM_GQA_BACKEND"], "repeat")
        _, training = self.invoke(local_input=True, persist_mode="kaggle_output",
                                  options=opts)
        command = next(process.cmd for process in training if "--bench" not in process.cmd)
        self.assertEqual(command[command.index("--eval-iters") + 1], "500")
        self.assertEqual(command[command.index("--wd-mode") + 1], "matrices")
        self.assertEqual(command[command.index("--lr") + 1], "0.001")
        self.assertNotIn("--compile", command)
        self.assertEqual(training[-1].env["LLM_GQA_BACKEND"], "repeat")

    def test_local_output_needs_no_hf_token_and_does_not_upload(self):
        hub, processes = self.invoke(local_input=True, persist_mode="kaggle_output",
                                     notebook_override=True, hub_available=False)
        self.assertEqual(hub.repo_creates, 0)
        self.assertEqual(hub.uploaded, [])
        self.assertEqual(sum("--bench" not in process.cmd for process in processes), 1)

    def test_zero_time_limit_runs_to_epoch_target_with_periodic_saves(self):
        _, processes = self.invoke(local_input=True, persist_mode="kaggle_output",
                                   options={"EVEX_MAX_HOURS": "0.0"})
        command = next(p.cmd for p in processes if "--bench" not in p.cmd)
        self.assertNotIn("--max-hours", command)
        self.assertEqual(command[command.index("--save-every-minutes") + 1], "15.0")
        self.assertEqual(command[command.index("--epochs") + 1], "2")

    def test_invalid_training_time_limits_are_rejected(self):
        for value in ("-1", "nan", "inf"):
            with self.subTest(value=value), self.assertRaises(SystemExit):
                self.invoke(local_input=True, persist_mode="kaggle_output",
                            options={"EVEX_MAX_HOURS": value})

    def test_local_benchmark_needs_no_hf_package(self):
        hub, processes = self.invoke(local_input=True, persist_mode="kaggle_output",
                                     mode="bench_only", hub_available=False)
        self.assertEqual(hub.uploaded, [])
        self.assertTrue(all("--bench" in process.cmd for process in processes))

    def test_local_time_pause_exits_cleanly_for_kaggle_version(self):
        hub, processes = self.invoke(local_input=True, persist_mode="kaggle_output",
                                     mode="interrupted")
        self.assertEqual(hub.uploaded, [])
        self.assertEqual(sum("--bench" not in process.cmd for process in processes), 1)

    def test_nonzero_after_checkpoint_is_reported_as_failure_not_pause(self):
        self.invoke(local_input=True, persist_mode="kaggle_output", mode="failed_after_save")
        self.assertIn("train.py exit=1 after verified checkpoint", self.last_output)
        self.assertNotIn("TRAIN_PAUSED", self.last_output)

    def test_numeric_abort_marker_is_preserved_as_failure(self):
        self.invoke(local_input=True, persist_mode="kaggle_output", mode="numeric_abort")
        self.assertIn("TRAIN_NUMERIC_FAILURE step=39500", self.last_output)
        self.assertIn("PIPELINE_FAILED", self.last_output)

    def test_no_marker_and_no_checkpoint_fails_closed(self):
        hub, _ = self.invoke(mode="empty", local_input=True,
                             persist_mode="kaggle_output")
        self.assertEqual(hub.uploaded, [])

    def test_local_train_error_preserves_verified_output_version(self):
        hub, _ = self.invoke(mode="failed_after_save", local_input=True,
                             persist_mode="kaggle_output")
        self.assertEqual(hub.uploaded, [])


if __name__ == "__main__":
    unittest.main()
