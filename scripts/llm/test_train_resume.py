"""小型実学習で中断/再開と連続実行の状態一致を検証する。"""

import ast
import copy
import hashlib
import json
import math
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import numpy as np
import sentencepiece as spm
import torch


TRAIN = Path(__file__).with_name("train.py")
sys.path.insert(0, str(TRAIN.parent))
from model import Config, MicroLM  # noqa: E402


def same(left, right, where="root"):
    if isinstance(left, torch.Tensor):
        assert isinstance(right, torch.Tensor) and torch.equal(left, right), where
    elif isinstance(left, np.ndarray):
        assert isinstance(right, np.ndarray) and np.array_equal(left, right), where
    elif isinstance(left, dict):
        assert isinstance(right, dict) and left.keys() == right.keys(), where
        for key in left:
            same(left[key], right[key], f"{where}.{key}")
    elif isinstance(left, (list, tuple)):
        assert isinstance(right, type(left)) and len(left) == len(right), where
        for index, (a, b) in enumerate(zip(left, right)):
            same(a, b, f"{where}[{index}]")
    else:
        assert left == right, where


class TrainResumeTest(unittest.TestCase):
    def test_cuda_resume_loads_rng_on_cpu(self):
        """A CUDA run still has CPU ByteTensor generator states in its checkpoint."""
        parsed = ast.parse(TRAIN.read_text(encoding="utf8"))
        names = {"numeric_failure", "first_nonfinite", "require_finite",
                 "require_usable_scaler", "compatible_resume_run_id", "restore_checkpoint"}
        functions = [node for node in parsed.body
                     if isinstance(node, ast.FunctionDef) and node.name in names]
        scope = {"torch": torch, "math": math}
        exec(compile(ast.Module(body=functions, type_ignores=[]), str(TRAIN), "exec"), scope)
        identity = {"config": {}, "args": {}, "data": {}, "torch_version": "test",
                    "code": {"train": "current", "model": "model"}}
        rng = {"torch_cpu": torch.get_rng_state(), "sampling": torch.Generator().get_state()}
        blob = {"model": {"weight": torch.ones(1)}, "epoch": 0, "global_step": 1,
                "train_loss": 1.0, "val_loss": None, "val_raw": None,
                "val_view_raw": None,
                "resume": {"version": 1, "run_id": identity, "steps_per_epoch": 10,
                           "total_steps": 20, "global_step": 1, "optimizers": [],
                           "scaler": {}, "history": [], "best_val": None, "rng": rng}}
        loads = []

        def load(_path, *, map_location, weights_only):
            loads.append((map_location, weights_only))
            return blob

        def restore_rng(state):
            self.assertEqual(state["torch_cpu"].device.type, "cpu")
            self.assertEqual(state["sampling"].device.type, "cpu")
            torch.Generator().set_state(state["sampling"])

        scope.update(RUN_ID=identity, RNG_RESTORE_PREDECESSOR_CODE={"train": "old", "model": "model"},
                     steps_per_epoch=10, total_steps=20, device=torch.device("cuda"),
                     uncompiled=SimpleNamespace(load_state_dict=lambda *_a, **_kw: None),
                     opts=[], scaler=SimpleNamespace(load_state_dict=lambda _state: None),
                     restore_rng=restore_rng)
        with mock.patch.object(torch, "load", side_effect=load):
            self.assertEqual(scope["restore_checkpoint"]("checkpoint.pt"), (1, []))
        self.assertEqual(loads, [("cpu", False)])

    def test_length_buckets_resume_and_bench_probe(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            corpus = root / "corpus"
            corpus.mkdir()
            text = "one two three four five six seven eight nine ten\n"
            for name in ("train", "val"):
                (corpus / f"{name}.txt").write_text(text * 20, encoding="utf8")
            spm.SentencePieceTrainer.train(
                input=str(corpus / "train.txt"), model_prefix=str(corpus / "tok"),
                vocab_size=32, model_type="bpe", hard_vocab_limit=False,
                character_coverage=1.0, minloglevel=2,
            )
            sp = spm.SentencePieceProcessor(model_file=str(corpus / "tok.model"))
            base = np.asarray(sp.encode(text.strip(), out_type=int), dtype=np.uint16)
            lengths = [80, 180, 380, 800] * 4
            pieces = [np.resize(base, length) for length in lengths]
            ids = np.concatenate(pieces)
            keep = np.concatenate([np.r_[np.zeros(length - 3, dtype=np.uint8),
                                         np.ones(3, dtype=np.uint8)] for length in lengths])
            starts = np.cumsum([0, *lengths[:-1]])
            windows = np.asarray(list(zip(starts, lengths)), dtype=np.int64)
            for name in ("train", "val"):
                np.save(corpus / f"{name}.u16.npy", ids)
                np.save(corpus / f"{name}.keep-mask.u8.npy", keep)
                np.save(corpus / f"{name}.windows.npy", windows)
            env = os.environ.copy()
            env.update(LLM_LAYERS="1", LLM_DMODEL="32", LLM_HEADS="2",
                       LLM_CONTEXT="1024", LLM_DROPOUT="0.1")
            common = [sys.executable, str(TRAIN), "--corpus", str(corpus),
                      "--epochs", "1", "--batch", "2", "--eval-batch", "1",
                      "--threads", "1", "--device", "cpu", "--data-device", "cpu",
                      "--save-every-minutes", "0", "--length-buckets",
                      "--keep-mask", str(corpus / "train.keep-mask.u8.npy"),
                      "--val-keep-mask", str(corpus / "val.keep-mask.u8.npy"),
                      "--train-windows", str(corpus / "train.windows.npy"),
                      "--val-windows", str(corpus / "val.windows.npy")]

            def run(out, *extra):
                result = subprocess.run(common + ["--out", str(out), *extra],
                                        env=env, capture_output=True, text=True, timeout=180)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                return result.stdout

            whole = root / "whole"
            split = root / "split"
            run(whole)
            stopped = run(split, "--max-hours", "0.000000000001")
            self.assertIn("中断保存", stopped)
            resumed = run(split, "--resume", str(split / "latest.pt"))
            self.assertIn("TRAIN_COMPLETE", resumed)
            same(torch.load(whole / "ckpt-e1.pt", map_location="cpu", weights_only=False),
                 torch.load(split / "ckpt-e1.pt", map_location="cpu", weights_only=False))

            bench = run(root / "bench", "--bench")
            self.assertIn("BENCH_FINITE_STATE_READY", bench)
            self.assertIn("AMP学習 4 形状", bench)
            self.assertIn("fp32評価 最大train=1024 / val=1024", bench)
            self.assertIn("virtual", bench)
            self.assertIn("実pad tok/s", bench)
            self.assertIn("step/s", bench)

            invalid = subprocess.run([arg for arg in common if arg != "--length-buckets"] +
                                     ["--out", str(root / "invalid"), "--resume",
                                      str(whole / "ckpt-e1.pt")],
                                     env=env, capture_output=True, text=True, timeout=30)
            self.assertNotEqual(invalid.returncode, 0)
            self.assertIn("学習設定/データが違う", invalid.stdout + invalid.stderr)
            changed_eval = subprocess.run(common + ["--out", str(root / "changed-eval"),
                                                    "--eval-iters", "25", "--resume",
                                                    str(whole / "ckpt-e1.pt")],
                                          env=env, capture_output=True, text=True, timeout=30)
            self.assertNotEqual(changed_eval.returncode, 0)
            self.assertIn("学習設定/データが違う", changed_eval.stdout + changed_eval.stderr)

    def test_episode_views_keep_headers_and_generate_body_prompts(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            corpus = root / "corpus"
            corpus.mkdir()
            view_text = ("<|c0|><|conv|>m0 <|s1|><|body|>hello"
                         "<|s0|><|re|>m0<|body|>answer<|end|>")
            (corpus / "train.txt").write_text((view_text + "\n") * 40, encoding="utf8")
            (corpus / "val.txt").write_text((view_text + "\n") * 40, encoding="utf8")
            spm.SentencePieceTrainer.train(
                input=str(corpus / "train.txt"), model_prefix=str(corpus / "tok"),
                vocab_size=64, model_type="bpe", hard_vocab_limit=False,
                character_coverage=1.0, minloglevel=2,
                user_defined_symbols=["<|c0|>", "<|conv|>", "<|s0|>", "<|s1|>",
                                      "<|re|>", "<|body|>", "<|end|>"],
            )
            sp = spm.SentencePieceProcessor(model_file=str(corpus / "tok.model"))
            one = np.asarray(sp.encode(view_text, out_type=int), dtype=np.uint16)
            body_positions = np.flatnonzero(one == sp.piece_to_id("<|body|>"))
            end = int(np.flatnonzero(one == sp.piece_to_id("<|end|>"))[0])
            self.assertEqual(len(body_positions), 2)
            one_keep = np.zeros(len(one), dtype=np.uint8)
            one_keep[body_positions[-1] + 1:end + 1] = 1
            self.assertGreater(one_keep.sum(), 0)
            ids = np.tile(one, 40)
            keep = np.tile(one_keep, 40)
            windows = np.asarray([(i * len(one), len(one)) for i in range(40)], dtype=np.int64)
            for name in ("train", "val"):
                np.save(corpus / f"{name}.u16.npy", ids)
                np.save(corpus / f"{name}.keep-mask.u8.npy", keep)
                np.save(corpus / f"{name}.windows.npy", windows)

            env = os.environ.copy()
            env.update(LLM_LAYERS="1", LLM_DMODEL="32", LLM_HEADS="2",
                       LLM_CONTEXT="128", LLM_DROPOUT="0.0")
            out = root / "out"
            cmd = [sys.executable, str(TRAIN), "--corpus", str(corpus), "--out", str(out),
                   "--epochs", "1", "--batch", "2", "--threads", "1", "--device", "cpu",
                   "--eval-batch", "1",
                   "--data-device", "cpu", "--save-every-minutes", "0",
                   "--keep-mask", str(corpus / "train.keep-mask.u8.npy"),
                   "--val-keep-mask", str(corpus / "val.keep-mask.u8.npy"),
                   "--train-windows", str(corpus / "train.windows.npy"),
                   "--val-windows", str(corpus / "val.windows.npy")]
            result = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=180)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertIn("TRAIN_COMPLETE", result.stdout)
            self.assertTrue((out / "samples-e1.txt").exists(), result.stdout)
            self.assertIn("<|body|>", (out / "samples-e1.txt").read_text(encoding="utf8"))
            blob = torch.load(out / "ckpt-e1.pt", map_location="cpu", weights_only=False)
            self.assertEqual(blob["val_scope"], "keep+symbols+views")
            self.assertGreater(blob["resume"]["global_step"], 0)
            bench = subprocess.run(cmd + ["--bench", "--out", str(root / "bench")],
                                   env=env, capture_output=True, text=True, timeout=180)
            self.assertEqual(bench.returncode, 0, bench.stdout + bench.stderr)
            self.assertIn("fp32評価1回も通過", bench.stdout)

            (corpus / "speakers.json").write_text(
                json.dumps([{"name": "A"}, {"name": "B"}]), encoding="utf8")
            gqa_cfg = Config(vocab_size=sp.get_piece_size(), n_layers=1, d_model=32,
                             n_heads=2, n_kv_heads=1, ffn_dim=48, context=128,
                             qk_norm=True, ple=True, d_ple=8, dropout=0.0)
            gqa_ckpt = root / "gqa.pt"
            torch.save({"model": MicroLM(gqa_cfg).state_dict(), "config": vars(gqa_cfg),
                        "epoch": 1, "val_loss": 1.0}, gqa_ckpt)
            sampled = subprocess.run(
                [sys.executable, str(TRAIN.with_name("sample.py")), "--corpus", str(corpus),
                 "--ckpt", str(gqa_ckpt), "--speaker", "1", "--reply-as", "0",
                 "--prompt", "hello", "--n", "1", "--max-new", "1"],
                env=env, capture_output=True, text=True, timeout=30,
            )
            self.assertEqual(sampled.returncode, 0, sampled.stdout + sampled.stderr)
            self.assertIn("<|body|>", sampled.stdout)

            export_source = root / "export-source"
            export_source.mkdir()
            (export_source / "config.json").write_text(json.dumps(vars(gqa_cfg)), encoding="utf8")
            rejected = subprocess.run(
                [sys.executable, str(TRAIN.with_name("export-web.py")), str(export_source),
                 str(root / "browser-export")],
                env=env, capture_output=True, text=True, timeout=30,
            )
            self.assertNotEqual(rejected.returncode, 0)
            self.assertIn("未対応", rejected.stdout + rejected.stderr)

    def test_cpu_resume_matches_uninterrupted_training(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            corpus = root / "corpus"
            corpus.mkdir()
            text = "one two three four five six seven eight nine ten\n"
            (corpus / "train.txt").write_text(text * 80, encoding="utf8")
            (corpus / "val.txt").write_text(text * 80, encoding="utf8")
            spm.SentencePieceTrainer.train(
                input=str(corpus / "train.txt"), model_prefix=str(corpus / "tok"),
                vocab_size=32, model_type="bpe", hard_vocab_limit=False,
                character_coverage=1.0, minloglevel=2,
            )
            # 実際の token 数に基づき、1 epoch が複数 step になる上限を選ぶ。
            sp = spm.SentencePieceProcessor(model_file=str(corpus / "tok.model"))
            ids = np.concatenate([np.asarray(sp.encode(text.strip(), out_type=int), dtype=np.uint16)
                                  for _ in range(80)])
            np.save(corpus / "train.u16.npy", ids)
            np.save(corpus / "val.u16.npy", ids)
            keep = np.ones(len(ids), dtype=np.uint8)
            keep[::7] = 0
            np.save(corpus / "keep.npy", keep)
            val_keep = np.ones(len(ids), dtype=np.uint8)
            val_keep[::3] = 0
            np.save(corpus / "val.keep.npy", val_keep)

            common = [sys.executable, str(TRAIN), "--corpus", str(corpus),
                      "--epochs", "2", "--batch", "2", "--threads", "1",
                      "--device", "cpu", "--stage-id", "finetune",
                      "--save-every-minutes", "0",
                      "--keep-mask", str(corpus / "keep.npy"),
                      "--val-keep-mask", str(corpus / "val.keep.npy"),
                      "--max-tokens", str(len(ids) - 3)]
            env = os.environ.copy()
            env.update(LLM_LAYERS="1", LLM_DMODEL="32", LLM_HEADS="2",
                       LLM_CONTEXT="256", LLM_DROPOUT="0.1")

            def run(out, *extra):
                result = subprocess.run(common + ["--out", str(out), *extra],
                                        env=env, capture_output=True, text=True,
                                        timeout=180)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                return result.stdout

            continuous = root / "continuous"
            interrupted = root / "interrupted"
            from_epoch = root / "from-epoch"
            continuous_log = run(continuous)
            self.assertTrue((continuous / "samples-e1.txt").exists(), continuous_log)
            self.assertIn("TRAIN_COMPLETE", continuous_log)
            first = run(interrupted, "--max-hours", "0.000000000001")
            self.assertIn("中断保存", first)
            self.assertNotIn("TRAIN_COMPLETE", first)
            latest = torch.load(interrupted / "latest.pt", map_location="cpu", weights_only=False)
            self.assertGreater(latest["global_step"], 0)
            self.assertLess(latest["global_step"], latest["resume"]["steps_per_epoch"])
            self.assertFalse(list(interrupted.glob("ckpt-e*.pt")))
            init_log = run(root / "init-latest", "--init", str(interrupted / "latest.pt"),
                           "--max-hours", "0.000000000001")
            self.assertIn("val 未評価", init_log)
            run(interrupted, "--resume", str(interrupted / "latest.pt"))
            run(from_epoch, "--resume", str(continuous / "ckpt-e1.pt"))

            expected = torch.load(continuous / "ckpt-e2.pt", map_location="cpu", weights_only=False)
            predecessor = torch.load(continuous / "ckpt-e1.pt", map_location="cpu", weights_only=False)
            predecessor["resume"]["run_id"]["code"] = {
                "train": "57a8595d9e5dcf65b4284f5947120cb4edd05a629145477b5e4f570dc5c42684",
                "model": "d1006bc1652b85e4170a16db3fb5b54bd4779ecb6673d871d80b40e3d36cc79f",
            }
            predecessor_path = root / "predecessor.pt"
            torch.save(predecessor, predecessor_path)
            migrated = root / "migrated"
            migrated_log = run(migrated, "--resume", str(predecessor_path))
            self.assertIn("RESUME_RNG_RESTORE_PREDECESSOR_CHECKED", migrated_log)
            same(expected, torch.load(migrated / "ckpt-e2.pt", map_location="cpu",
                                      weights_only=False))

            for label, key, value in (
                ("unknown-code", "code", {"train": "unknown", "model": predecessor["resume"]["run_id"]["code"]["model"]}),
                ("changed-config", "config", {**predecessor["resume"]["run_id"]["config"], "d_model": 64}),
                ("changed-data", "data", {**predecessor["resume"]["run_id"]["data"], "train": "unknown"}),
                ("changed-runtime", "torch_version", "different-torch-version"),
            ):
                rejected_blob = copy.deepcopy(predecessor)
                rejected_blob["resume"]["run_id"][key] = value
                rejected_path = root / f"{label}.pt"
                torch.save(rejected_blob, rejected_path)
                rejected = subprocess.run(
                    common + ["--out", str(root / f"rejected-{label}"),
                              "--resume", str(rejected_path)],
                    env=env, capture_output=True, text=True, timeout=30)
                self.assertNotEqual(rejected.returncode, 0, label)
                self.assertIn("学習設定/データが違う", rejected.stdout + rejected.stderr, label)

            self.assertEqual(expected["val_scope"], "keep+symbols")
            self.assertNotEqual(expected["val_loss"], expected["val_raw"])
            for actual_path in (interrupted / "ckpt-e2.pt", from_epoch / "ckpt-e2.pt"):
                actual = torch.load(actual_path, map_location="cpu", weights_only=False)
                try:
                    same(expected, actual)
                except AssertionError as error:
                    self.fail(f"{actual_path.parent.name}: {error}")

            cpu_data = root / "cpu-data"
            cpu_split = root / "cpu-split"
            run(cpu_data, "--data-device", "cpu")
            run(cpu_split, "--data-device", "cpu", "--max-hours", "0.000000000001")
            run(cpu_split, "--data-device", "cpu", "--resume", str(cpu_split / "latest.pt"))
            cpu_full_blob = torch.load(cpu_data / "ckpt-e2.pt", map_location="cpu", weights_only=False)
            cpu_split_blob = torch.load(cpu_split / "ckpt-e2.pt", map_location="cpu", weights_only=False)
            same(cpu_full_blob, cpu_split_blob)
            for key in ("model", "train_loss", "val_loss", "val_raw"):
                same(expected[key], cpu_full_blob[key])
            same(expected["resume"]["optimizers"], cpu_full_blob["resume"]["optimizers"])
            same(expected["resume"]["history"], cpu_full_blob["resume"]["history"])

            muon_full = root / "muon-full"
            muon_split = root / "muon-split"
            run(muon_full, "--optimizer", "muon", "--schedule", "wsd")
            run(muon_split, "--optimizer", "muon", "--schedule", "wsd",
                "--max-hours", "0.000000000001")
            run(muon_split, "--optimizer", "muon", "--schedule", "wsd",
                "--resume", str(muon_split / "latest.pt"))
            same(torch.load(muon_full / "ckpt-e2.pt", map_location="cpu", weights_only=False),
                 torch.load(muon_split / "ckpt-e2.pt", map_location="cpu", weights_only=False))

            line_tokens = len(sp.encode(text.strip(), out_type=int))
            windows = np.asarray([(i * line_tokens, line_tokens) for i in range(80)], dtype=np.int64)
            np.save(corpus / "train.windows.npy", windows)
            np.save(corpus / "val.windows.npy", windows)
            view_flags = ("--max-tokens", "0", "--data-device", "cpu",
                          "--train-windows", str(corpus / "train.windows.npy"),
                          "--val-windows", str(corpus / "val.windows.npy"))
            view_full = root / "view-full"
            view_split = root / "view-split"
            run(view_full, *view_flags)
            run(view_split, *view_flags, "--max-hours", "0.000000000001")
            run(view_split, *view_flags, "--resume", str(view_split / "latest.pt"))
            view_expected = torch.load(view_full / "ckpt-e2.pt", map_location="cpu", weights_only=False)
            view_actual = torch.load(view_split / "ckpt-e2.pt", map_location="cpu", weights_only=False)
            same(view_expected, view_actual)
            self.assertEqual(view_expected["val_scope"], "keep+symbols+views")
            self.assertNotEqual(view_expected["val_view_raw"], view_expected["val_raw"])
            self.assertEqual(view_expected["resume"]["steps_per_epoch"], 40)

            bad_windows = windows.copy()
            bad_windows[0, 0] = 1
            np.save(corpus / "train.windows.npy", bad_windows)
            wrong_windows = subprocess.run(
                common + ["--out", str(root / "wrong-windows"), *view_flags,
                          "--resume", str(view_full / "ckpt-e1.pt")],
                env=env, capture_output=True, text=True, timeout=30,
            )
            self.assertNotEqual(wrong_windows.returncode, 0)
            self.assertIn("学習設定/データが違う", wrong_windows.stdout + wrong_windows.stderr)

            # 旧形式は --init 用であり、同一形でも resume を拒否する。
            legacy = root / "legacy.pt"
            torch.save({"model": expected["model"], "config": expected["config"]}, legacy)
            bad = subprocess.run(common + ["--out", str(root / "legacy-out"),
                                           "--resume", str(legacy)],
                                 env=env, capture_output=True, text=True, timeout=30)
            self.assertNotEqual(bad.returncode, 0)
            self.assertIn("完全状態のない旧checkpoint", bad.stdout + bad.stderr)

            wrong_stage = subprocess.run(
                common + ["--out", str(root / "wrong-stage"), "--stage-id", "control",
                          "--resume", str(continuous / "ckpt-e1.pt")],
                env=env, capture_output=True, text=True, timeout=30,
            )
            self.assertNotEqual(wrong_stage.returncode, 0)
            self.assertIn("学習設定/データが違う", wrong_stage.stdout + wrong_stage.stderr)

            for field, value in (("n_heads", 4), ("n_kv_heads", 1),
                                 ("ffn_dim", 48), ("qk_norm", True), ("ple", True)):
                changed_config = root / f"changed-{field}.pt"
                bad_init = {"model": expected["model"], "config": dict(expected["config"])}
                bad_init["config"][field] = value
                torch.save(bad_init, changed_config)
                bad_shape = subprocess.run(
                    common + ["--out", str(root / f"bad-{field}"),
                              "--init", str(changed_config)],
                    env=env, capture_output=True, text=True, timeout=30,
                )
                self.assertNotEqual(bad_shape.returncode, 0, field)
                self.assertIn("--init の形が違う", bad_shape.stdout + bad_shape.stderr)

            val_keep[1] = 0
            np.save(corpus / "val.keep.npy", val_keep)
            wrong_val = subprocess.run(
                common + ["--out", str(root / "wrong-val"),
                          "--resume", str(continuous / "ckpt-e1.pt")],
                env=env, capture_output=True, text=True, timeout=30,
            )
            self.assertNotEqual(wrong_val.returncode, 0)
            self.assertIn("学習設定/データが違う", wrong_val.stdout + wrong_val.stderr)

            keep[1] = 0
            np.save(corpus / "keep.npy", keep)
            wrong_data = subprocess.run(
                common + ["--out", str(root / "wrong-data"),
                          "--resume", str(continuous / "ckpt-e1.pt")],
                env=env, capture_output=True, text=True, timeout=30,
            )
            self.assertNotEqual(wrong_data.returncode, 0)
            self.assertIn("学習設定/データが違う", wrong_data.stdout + wrong_data.stderr)

            # block 間引きの際も keep-mask の同じ位置を拾う。
            long_ids = np.tile(ids, 25)
            long_keep = np.arange(len(long_ids), dtype=np.int64) % 5 != 0
            np.save(corpus / "train.u16.npy", long_ids)
            np.save(corpus / "keep.npy", long_keep.astype(np.uint8))
            sliced_log = run(root / "sliced", "--max-tokens", "20000",
                             "--max-hours", "0.000000000001")
            self.assertIn("中断保存", sliced_log)
            sliced = torch.load(root / "sliced" / "latest.pt", map_location="cpu", weights_only=False)
            block = 64 * 256
            selected_ids = np.concatenate((long_ids[:block], long_ids[2 * block:3 * block]))[:20000]
            selected_keep = np.concatenate((long_keep[:block],
                                            long_keep[2 * block:3 * block]))[:20000]

            def digest(value):
                contiguous = np.ascontiguousarray(value)
                sha = hashlib.sha256()
                sha.update(str(contiguous.shape).encode("ascii"))
                sha.update(str(contiguous.dtype).encode("ascii"))
                sha.update(memoryview(contiguous).cast("B"))
                return sha.hexdigest()

            self.assertEqual(sliced["resume"]["run_id"]["data"]["train"], digest(selected_ids))
            self.assertEqual(sliced["resume"]["run_id"]["data"]["keep_mask"],
                             digest(selected_keep.astype(np.uint8)))


if __name__ == "__main__":
    unittest.main()
