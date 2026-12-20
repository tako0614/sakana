"""Tiny artifact and rejection tests for the Evex-6-Luna release exporter."""
import importlib.util
import json
import subprocess
import sys
import shutil
import tempfile
import unittest
from pathlib import Path

import sentencepiece as spm
import torch
from safetensors.torch import load_file

HERE = Path(__file__).parent
spec = importlib.util.spec_from_file_location("package_luna_release", HERE / "package-luna-release.py")
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class LunaReleaseTest(unittest.TestCase):
    def make_fixture(self, root):
        root = Path(root)
        corpus = root / "corpus"
        corpus.mkdir()
        text = corpus / "text.txt"
        text.write_text(("hello world episode conversation speaker body end reply channel " * 20), encoding="utf-8")
        symbols = ["<|conv|>", "<|body|>", "<|end|>", "<|re|>", "<|a|>", "<|s0|>", "<|c0|>", "<|cx|>"]
        spm.SentencePieceTrainer.train(input=str(text), model_prefix=str(corpus / "tok"),
                                       vocab_size=40, model_type="unigram",
                                       user_defined_symbols=symbols, hard_vocab_limit=False,
                                       bos_id=-1, eos_id=-1, pad_id=-1, unk_id=0,
                                       character_coverage=1.0)
        tok = corpus / "tok.model"
        sp = spm.SentencePieceProcessor(model_file=str(tok))
        from model import Config, MicroLM
        cfg = Config(vocab_size=sp.get_piece_size(), n_layers=1, d_model=16,
                     n_heads=2, n_kv_heads=1, ffn_dim=24, context=32,
                     dropout=0.0, attn_dropout=0.0, qk_norm=True)
        torch.manual_seed(7)
        model = MicroLM(cfg).eval()
        checkpoint = root / "tiny.pt"
        torch.save({"model": model.state_dict(), "config": vars(cfg),
                    "artifact_stage": "persona_ft", "tokenizer_sha256": release.sha256(tok),
                    "epoch": 3, "train_loss": 1.25, "val_loss": 1.5,
                    "val_scope": "persona_validation",
                    "resume": {"run_id": {"code": {"model": release.sha256(HERE / "model.py")},
                                            "data": {"tokenizer": release.sha256(tok)}}}}, checkpoint)
        return corpus, tok, sp, model, checkpoint

    def test_tiny_package_loads_and_runs_inference(self):
        torch.set_num_threads(1)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            corpus, tok, sp, model, checkpoint = self.make_fixture(root)
            out = root / "package"
            manifest = release.package(checkpoint, corpus, out, HERE)
            self.assertEqual(manifest["model_name"], "evex-6-luna")
            config = json.loads((out / "config.json").read_text(encoding="utf-8"))
            self.assertEqual(config["tokenizer_sha256"], release.sha256(tok))
            self.assertEqual(config["corpus_format"], "episode")
            self.assertEqual(config["artifact_stage"], "persona_ft")
            self.assertEqual(config["trained_epoch"], 3)
            self.assertEqual(config["train_loss"], 1.25)
            self.assertEqual(config["val_loss"], 1.5)
            self.assertEqual(config["val_scope"], "persona_validation")
            self.assertEqual(config["persona_ranks"], [0])
            self.assertEqual(config["anonymous_role"], "a")
            self.assertEqual((out / "tok.model").read_bytes(), tok.read_bytes())
            self.assertFalse((out / "speakers.json").exists())
            self.assertFalse((out / "optimizer.pt").exists())

            packaged_model = release.load_model_module(out / "model.py")
            restored = packaged_model.MicroLM(packaged_model.Config(**{
                k: config[k] for k in packaged_model.Config.__dataclass_fields__ if k in config
            })).eval()
            state = load_file(str(out / "model.safetensors"), device="cpu")
            self.assertNotIn("head.weight", state)
            state["head.weight"] = state["embed.weight"]
            restored.load_state_dict(state, strict=True)
            ids = torch.tensor([[sp.piece_to_id("hello"), sp.piece_to_id("world")]])
            with torch.no_grad():
                expected, _ = model(ids)
                actual, _ = restored(ids)
            torch.testing.assert_close(actual, expected)
            turns = '[{"id":"u1","speaker":"a","text":"今日は何してた？"}]'
            generated = subprocess.run([sys.executable, str(out / "sample.py"),
                                        "--turns", turns, "--persona-rank", "0",
                                        "--reply-to", "u1", "--channel", "x", "--max-new", "3",
                                        "--top-k", "5"], text=True,
                                       stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            self.assertEqual(generated.returncode, 0, generated.stdout)
            self.assertIn('"--temperature", type=float, default=0.9',
                          (out / "sample.py").read_text(encoding="utf-8"))
            self.assertIn('"--min-new", type=int, default=2',
                          (out / "sample.py").read_text(encoding="utf-8"))
            self.assertIn("ban_ids=ban_ids, min_new_tokens=a.min_new",
                          (out / "sample.py").read_text(encoding="utf-8"))
            package_tok = out / "tok.model"
            package_tok.write_bytes(package_tok.read_bytes() + b"changed")
            sample = subprocess.run([sys.executable, str(out / "sample.py")], text=True,
                                    stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            self.assertNotEqual(sample.returncode, 0)
            self.assertIn("tokenizer SHA-256 mismatch", sample.stdout)

    def test_same_vocab_tokenizer_swap_is_rejected_by_sha(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            corpus, tok, _, _, checkpoint = self.make_fixture(root)
            replacement_dir = root / "replacement"
            replacement_dir.mkdir()
            from sentencepiece import sentencepiece_model_pb2
            proto = sentencepiece_model_pb2.ModelProto()
            proto.ParseFromString(tok.read_bytes())
            proto.pieces[-1].score += 0.125
            replacement = replacement_dir / "tok.model"
            replacement.write_bytes(proto.SerializeToString())
            self.assertEqual(spm.SentencePieceProcessor(model_file=str(tok)).get_piece_size(),
                             spm.SentencePieceProcessor(model_file=str(replacement)).get_piece_size())
            (corpus / "tok.model").write_bytes(replacement.read_bytes())
            with self.assertRaisesRegex(ValueError, "tokenizer SHA-256 mismatch"):
                release.package(checkpoint, corpus, root / "out", HERE)

    def test_runtime_model_hash_mismatch_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            corpus, _, _, _, checkpoint = self.make_fixture(root)
            runtime = root / "runtime"
            runtime.mkdir()
            shutil.copyfile(HERE / "model.py", runtime / "model.py")
            shutil.copyfile(HERE / "episode_prompt.py", runtime / "episode_prompt.py")
            with (runtime / "model.py").open("a", encoding="utf-8") as f:
                f.write("\n# changed runtime\n")
            with self.assertRaisesRegex(ValueError, "runtime model.py SHA-256"):
                release.package(checkpoint, corpus, root / "out", runtime)

    def test_unequal_tied_head_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            corpus, _, _, _, checkpoint = self.make_fixture(root)
            blob = torch.load(checkpoint, map_location="cpu", weights_only=False)
            blob["model"]["head.weight"] = blob["model"]["head.weight"].clone()
            blob["model"]["head.weight"][0, 0] += 1
            torch.save(blob, checkpoint)
            with self.assertRaisesRegex(ValueError, "tied head.weight"):
                release.package(checkpoint, corpus, root / "out", HERE)

    def test_nonfinite_weight_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            corpus, _, _, _, checkpoint = self.make_fixture(root)
            blob = torch.load(checkpoint, map_location="cpu", weights_only=False)
            blob["model"]["embed.weight"][0, 0] = float("nan")
            torch.save(blob, checkpoint)
            with self.assertRaisesRegex(ValueError, "non-finite tensor"):
                release.package(checkpoint, corpus, root / "out", HERE)

    def test_checkpoint_release_metrics_are_validated(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            corpus, _, _, _, checkpoint = self.make_fixture(root)
            blob = torch.load(checkpoint, map_location="cpu", weights_only=False)
            blob["epoch"] = -1
            torch.save(blob, checkpoint)
            with self.assertRaisesRegex(ValueError, "epoch must be a finite nonnegative"):
                release.package(checkpoint, corpus, root / "negative-epoch", HERE)
            blob["epoch"] = 3
            blob["val_loss"] = float("inf")
            torch.save(blob, checkpoint)
            with self.assertRaisesRegex(ValueError, "val_loss must be finite numeric"):
                release.package(checkpoint, corpus, root / "infinite-loss", HERE)

    def test_missing_stage_requires_explicit_metadata(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            corpus, _, _, _, checkpoint = self.make_fixture(root)
            blob = torch.load(checkpoint, map_location="cpu", weights_only=False)
            del blob["artifact_stage"]
            blob["resume"]["run_id"]["args"] = {"stage_id": "persona_ft"}
            torch.save(blob, checkpoint)
            manifest = release.package(checkpoint, corpus, root / "out-from-run-id", HERE)
            self.assertEqual(manifest["config"]["artifact_stage"], "persona_ft")
            del blob["resume"]["run_id"]["args"]
            torch.save(blob, checkpoint)
            with self.assertRaisesRegex(ValueError, "stage is absent"):
                release.package(checkpoint, corpus, root / "out", HERE)
            manifest = release.package(checkpoint, corpus, root / "out-explicit", HERE,
                                       artifact_stage="persona_ft")
            self.assertEqual(manifest["config"]["artifact_stage"], "persona_ft")


if __name__ == "__main__":
    unittest.main()
