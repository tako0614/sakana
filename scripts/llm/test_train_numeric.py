"""Numerical failure must stop updates and leave the last checkpoint intact."""

import ast
import math
import os
from pathlib import Path
from types import SimpleNamespace
import subprocess
import sys
import tempfile
import unittest

import sentencepiece as spm
import torch


TRAIN = Path(__file__).with_name("train.py")


def helpers(*names):
    tree = ast.parse(TRAIN.read_text(encoding="utf8"))
    selected = [node for node in tree.body
                if isinstance(node, ast.FunctionDef) and node.name in names]
    namespace = {"torch": torch, "math": math, "os": os, "tempfile": tempfile}
    exec(compile(ast.Module(body=selected, type_ignores=[]), str(TRAIN), "exec"), namespace)
    return namespace


class TrainNumericTest(unittest.TestCase):
    def test_invalid_state_cannot_replace_latest(self):
        scope = helpers("numeric_failure", "first_nonfinite", "require_finite",
                        "require_usable_scaler", "atomic_save", "checkpoint")
        scope.update(cfg=SimpleNamespace(vocab_size=4), steps_per_epoch=10, total_steps=20,
                     history=[], token_history=[], supervised_tokens=0, RUN_ID={}, rng_state=lambda: {},
                     uncompiled=SimpleNamespace(state_dict=lambda: {
                         "weight": torch.tensor([float("nan")])}),
                     scaler=SimpleNamespace(state_dict=lambda: {}), opts=[])
        with tempfile.TemporaryDirectory() as directory:
            latest = Path(directory) / "latest.pt"
            latest.write_bytes(b"known healthy checkpoint")
            with self.assertRaises(SystemExit):
                scope["atomic_save"](scope["checkpoint"](2, 4.0), latest)
            self.assertEqual(latest.read_bytes(), b"known healthy checkpoint")
            scope["uncompiled"].state_dict = lambda: {"weight": torch.tensor([1.0])}
            scope["scaler"].state_dict = lambda: {"scale": 0.0}
            with self.assertRaises(SystemExit):
                scope["atomic_save"](scope["checkpoint"](2, 4.0), latest)
            self.assertEqual(latest.read_bytes(), b"known healthy checkpoint")

    def test_amp_overflow_retries_same_batch_before_single_update(self):
        scope = helpers("numeric_failure", "first_nonfinite", "require_finite", "train_batch")
        weight = torch.nn.Parameter(torch.tensor([1.0]))
        optimizer = torch.optim.SGD([weight], lr=0.1)

        class Scaler:
            def __init__(self):
                self.calls = 0
                self.steps = 0
                self.scale_value = 8.0
                self.found_inf = False

            def scale(self, loss):
                return SimpleNamespace(backward=self.backward)

            def backward(self):
                self.calls += 1
                weight.grad = torch.tensor([float("inf") if self.calls == 1 else 2.0])

            def unscale_(self, _optimizer):
                self.found_inf = not bool(torch.isfinite(weight.grad).all())
                weight.grad.div_(self.scale_value)

            def is_enabled(self):
                return True

            def get_scale(self):
                return self.scale_value

            def step(self, target):
                self.steps += 1
                target.step()

            def update(self):
                if self.found_inf:
                    self.scale_value /= 2
                self.found_inf = False

        scaler = Scaler()
        scope.update(model=lambda *_args, **_kwargs: (None, torch.tensor(1.0)),
                     uncompiled=SimpleNamespace(parameters=lambda: [weight]),
                     opts=[optimizer], scaler=scaler,
                     args=SimpleNamespace(loss_chunks=1, z_loss=0.0),
                     amp_dtype=torch.float16, amp_on=False)
        loss = scope["train_batch"](4, None, None, None)
        self.assertEqual(loss.item(), 1.0)
        self.assertEqual(scaler.calls, 2)
        self.assertEqual(scaler.steps, 1)
        self.assertEqual(scaler.scale_value, 4.0)
        self.assertAlmostEqual(weight.item(), 0.95, places=6)

    def test_persistent_amp_overflow_aborts_without_update(self):
        scope = helpers("numeric_failure", "first_nonfinite", "require_finite", "train_batch")
        weight = torch.nn.Parameter(torch.tensor([1.0]))
        optimizer = torch.optim.SGD([weight], lr=0.1)

        class Scaler:
            def __init__(self):
                self.calls = 0
                self.scale_value = 65536.0

            def scale(self, _loss):
                return SimpleNamespace(backward=self.backward)

            def backward(self):
                self.calls += 1
                weight.grad = torch.tensor([float("inf")])

            def unscale_(self, _optimizer):
                pass

            def is_enabled(self):
                return True

            def get_scale(self):
                return self.scale_value

            def update(self):
                self.scale_value /= 2

            def step(self, _optimizer):
                raise AssertionError("optimizer step reached with invalid gradients")

        scaler = Scaler()
        scope.update(model=lambda *_args, **_kwargs: (None, torch.tensor(1.0)),
                     uncompiled=SimpleNamespace(parameters=lambda: [weight]),
                     opts=[optimizer], scaler=scaler,
                     args=SimpleNamespace(loss_chunks=1, z_loss=0.0),
                     amp_dtype=torch.float16, amp_on=False)
        with self.assertRaises(SystemExit) as raised:
            scope["train_batch"](6, None, None, None)
        self.assertEqual(raised.exception.code, 1)
        self.assertEqual(scaler.calls, 21)
        self.assertEqual(weight.item(), 1.0)

    def test_nonfinite_loss_exits_without_publishing_checkpoint(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            corpus = root / "corpus"
            corpus.mkdir()
            sample = "one two three four five six seven eight nine ten\n"
            (corpus / "train.txt").write_text(sample * 40, encoding="utf8")
            (corpus / "val.txt").write_text(sample * 40, encoding="utf8")
            spm.SentencePieceTrainer.train(
                input=str(corpus / "train.txt"), model_prefix=str(corpus / "tok"),
                vocab_size=32, model_type="bpe", hard_vocab_limit=False,
                character_coverage=1.0, minloglevel=2)
            env = os.environ.copy()
            env.update(LLM_LAYERS="1", LLM_DMODEL="32", LLM_HEADS="2",
                       LLM_CONTEXT="64", LLM_DROPOUT="0")
            out = root / "out"
            result = subprocess.run(
                [sys.executable, str(TRAIN), "--corpus", str(corpus), "--out", str(out),
                 "--epochs", "1", "--batch", "2", "--threads", "1", "--device", "cpu",
                 "--z-loss", "nan", "--save-steps", "1"],
                env=env, capture_output=True, text=True, timeout=60)
            self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertIn("TRAIN_NUMERIC_FAILURE step=1 phase=loss detail=loss", result.stdout)
            self.assertFalse((out / "latest.pt").exists())
            self.assertFalse(list(out.glob("ckpt-e*.pt")))


if __name__ == "__main__":
    unittest.main()
