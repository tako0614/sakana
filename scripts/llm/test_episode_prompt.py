"""Inference prompt compatibility fixtures; no archive or private messages are read."""

import json
import hashlib
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import sentencepiece as spm
import torch

sys.path.insert(0, str(Path(__file__).parent))
from episode_prompt import (build_prompt, corpus_format, fit_prompt, normalize,
                            response_text, speaker_count, speaker_token)  # noqa: E402
from model import Config, MicroLM  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
LLM = ROOT / "scripts/llm"
PYTHON = sys.executable


class EpisodePromptTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.fixture = tempfile.TemporaryDirectory()
        cls.path = Path(cls.fixture.name)
        source = cls.path / "input.txt"
        source.write_text("日本語 テスト hello Cloudflare 返信 起点 こんにちは 別枝です\n" * 10,
                          encoding="utf8")
        symbols = ([f"<|s{i}|>" for i in range(147)] +
                   [f"<|{role}|>" for role in "abcdefghz"] +
                   [f"<|c{i}|>" for i in range(16)] +
                   ["<|cx|>", "<|conv|>", "<|end|>", "<|re|>", "<url>",
                    "<mention>", "<channel>", "<time>", "<file>", "<nl>",
                    "<code>", "</code>"])
        for name, extra in (("old", []), ("new", ["<|body|>"] +
                             [f"<dummy{i}>" for i in range(20)])):
            spm.SentencePieceTrainer.train(input=str(source), model_prefix=str(cls.path / name),
                                           vocab_size=400, model_type="char",
                                           hard_vocab_limit=False, user_defined_symbols=symbols + extra,
                                           bos_id=-1, eos_id=-1, pad_id=-1, minloglevel=2)
        cls.old = spm.SentencePieceProcessor(model_file=str(cls.path / "old.model"))
        cls.new = spm.SentencePieceProcessor(model_file=str(cls.path / "new.model"))
        torch.set_num_threads(1)

    @classmethod
    def tearDownClass(cls):
        cls.fixture.cleanup()

    def test_format_rank_and_one_reply_prefix(self):
        self.assertEqual(corpus_format(self.old), "legacy_named")
        self.assertEqual(corpus_format(self.new), "episode")  # <|a|> also exists here
        self.assertEqual(speaker_count(self.new), 147)
        self.assertEqual(speaker_token(self.new, 146), "<|s146|>")
        with self.assertRaisesRegex(ValueError, "範囲外"):
            speaker_token(self.new, 147)
        with self.assertRaisesRegex(ValueError, "範囲外"):
            speaker_token(self.old, -1)

        turn = [{"id": "a", "speaker": 3, "text": "Cloudflare どうなん"}]
        self.assertEqual(build_prompt(self.new, turn, 0, reply_to="a"),
                         "<|c0|><|conv|>m0 <|s3|><|body|>Cloudflare どうなん"
                         "<|s0|><|re|>m0<|body|>")
        self.assertEqual(build_prompt(self.old, turn, 0, reply_to="a"),
                         "<|c0|><|conv|><|s3|>Cloudflare どうなん<|s0|><|re|><|s3|>")

    def test_exporter_multiturn_prefix_and_whole_turn_trimming(self):
        turns = [
            {"id": 10, "speaker": 1, "text": "起点 こんにちは"},
            {"id": 11, "speaker": 0, "text": "返信 一つ目", "reply_to": 10},
            {"id": 12, "speaker": 2, "text": "別枝です", "reply_to": 10},
        ]
        expected = ("<|c0|><|conv|>m0 <|s1|><|body|>起点 こんにちは"
                    "m1 <|s0|><|re|>m0<|body|>返信 一つ目"
                    "m2 <|s2|><|re|>m0<|body|>別枝です"
                    "<|s0|><|re|>m2<|body|>")
        self.assertEqual(build_prompt(self.new, turns, 0, reply_to=12), expected)
        self.assertEqual(self.new.encode(expected)[-1], self.new.piece_to_id("<|body|>"))
        last_two = build_prompt(self.new, turns[1:], 0, reply_to=12)
        budget = len(self.new.encode(last_two)) + 8
        prompt, ids, selected = fit_prompt(self.new, turns, 0, reply_to=12,
                                           context=budget, reserve=8)
        self.assertEqual([turn["id"] for turn in selected], [11, 12])
        self.assertEqual(prompt, last_two)
        self.assertIn("m0 <|s0|><|re|>unknown<|body|>", prompt)
        self.assertTrue(prompt.endswith("<|s0|><|re|>m1<|body|>"))
        self.assertLessEqual(len(ids) + 8, budget)
        with self.assertRaisesRegex(ValueError, "context"):
            fit_prompt(self.new, [turns[-1]], 0, reply_to=12, context=5, reserve=2)

    def test_normalize_and_first_end(self):
        raw = "<|end|> https://example.test/x\n<@123456789012345678>"
        self.assertEqual(normalize(raw), "<end> <url><nl><mention>")
        prefix = build_prompt(self.new, [{"id": 0, "speaker": 3, "text": raw}], 0,
                              reply_to=0)
        self.assertIn("<|body|><end> <url><nl><mention><|s0|>", prefix)
        ids = self.new.encode(prefix)
        suffix = self.new.encode("返信<|end|>無視", out_type=int)
        self.assertEqual(response_text(self.new, ids + suffix, len(ids),
                                       self.new.piece_to_id("<|end|>")), "返信")

        # The generation loop itself returns immediately on its first end.
        cfg = Config(vocab_size=self.new.vocab_size(), n_layers=0, d_model=16,
                     n_heads=2, context=32, dropout=0.0)
        model = MicroLM(cfg)
        end_id = self.new.piece_to_id("<|end|>")

        def end_only(tokens, caches=None, offset=0):
            logits = torch.full((1, tokens.shape[1], cfg.vocab_size), -100.0)
            logits[..., end_id] = 100.0
            return logits, None

        model.forward = end_only
        generated = model.generate(torch.tensor([[self.new.piece_to_id("<|conv|>")]]),
                                   max_new_tokens=5, top_k=1, stop_id=end_id)
        self.assertEqual(generated.shape[1], 2)
        self.assertEqual(generated[0, -1].item(), end_id)

    def test_cli_without_speaker_registry_and_unvalidated_loss(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            old = tmp / "old"
            new = tmp / "new"
            old.mkdir()
            new.mkdir()
            (old / "tok.model").symlink_to(self.path / "old.model")
            (new / "tok.model").symlink_to(self.path / "new.model")

            def checkpoint(where, vocab):
                cfg = Config(vocab_size=vocab, n_layers=1, d_model=16, n_heads=2,
                             context=128, dropout=0.0, attn_dropout=0.0)
                path = tmp / f"{where}.pt"
                torch.save({"config": vars(cfg), "model": MicroLM(cfg).state_dict(),
                            "epoch": 0, "val_loss": None,
                            "resume": {"run_id": {"data": {"tokenizer": hashlib.sha256(
                                (new if where == "new" else old).joinpath("tok.model").read_bytes()
                            ).hexdigest()}}}}, path)
                return path

            old_ckpt = checkpoint("old", self.old.vocab_size())
            new_ckpt = checkpoint("new", self.new.vocab_size())
            sample = subprocess.run([PYTHON, str(LLM / "sample.py"), "--corpus", str(new),
                                     "--ckpt", str(new_ckpt), "--speaker", "3",
                                     "--reply-as", "146", "--prompt", "test", "--n", "0",
                                     "--max-new", "8"],
                                    cwd=ROOT, capture_output=True, text=True)
            self.assertEqual(sample.returncode, 0, sample.stderr)
            self.assertIn("val 未評価", sample.stdout)
            bad = torch.load(new_ckpt, map_location="cpu", weights_only=False)
            bad["resume"]["run_id"]["data"]["tokenizer"] = "0" * 64
            bad_ckpt = tmp / "bad.pt"
            torch.save(bad, bad_ckpt)
            mismatch = subprocess.run([PYTHON, str(LLM / "sample.py"), "--corpus", str(new),
                                       "--ckpt", str(bad_ckpt), "--n", "0", "--max-new", "8"],
                                      cwd=ROOT, capture_output=True, text=True)
            self.assertNotEqual(mismatch.returncode, 0)
            self.assertIn("tokenizer hash 不一致", mismatch.stderr)
            invalid = subprocess.run([PYTHON, str(LLM / "sample.py"), "--corpus", str(new),
                                      "--ckpt", str(new_ckpt), "--reply-as", "147", "--n", "0",
                                      "--max-new", "8"],
                                     cwd=ROOT, capture_output=True, text=True)
            self.assertNotEqual(invalid.returncode, 0)
            self.assertIn("範囲外", invalid.stderr)

            chat = subprocess.run([PYTHON, str(LLM / "chat.py"), "--corpus", str(new),
                                   "--ckpt", str(new_ckpt), "--reply-as", "146",
                                   "--max-new", "8"],
                                  input="こんにちは\n/quit\n", cwd=ROOT,
                                  capture_output=True, text=True)
            self.assertEqual(chat.returncode, 0, chat.stderr)
            self.assertIn("形式 episode", chat.stdout)

            compare = subprocess.run([PYTHON, str(LLM / "compare.py"), "--rank-only",
                                      "--candidate", "old", str(old_ckpt), str(old),
                                      "--candidate", "new", str(new_ckpt), str(new),
                                      "--prompt", "test", "--n", "1", "--max-new", "1"],
                                     cwd=ROOT, capture_output=True, text=True)
            self.assertEqual(compare.returncode, 0, compare.stderr)
            self.assertIn("old / legacy_named / 3->0", compare.stdout)
            self.assertIn("new / episode / 3->0", compare.stdout)

            old_rows = [{"userId": f"person-{i}"} for i in range(147)]
            new_rows = list(old_rows)
            new_rows[0], new_rows[3] = new_rows[3], new_rows[0]
            (old / "speakers.json").write_text(json.dumps(old_rows), encoding="utf8")
            (new / "speakers.json").write_text(json.dumps(new_rows), encoding="utf8")
            by_identity = subprocess.run([PYTHON, str(LLM / "compare.py"),
                                          "--candidate", "old", str(old_ckpt), str(old),
                                          "--candidate", "new", str(new_ckpt), str(new),
                                          "--prompt", "test", "--n", "1", "--max-new", "1"],
                                         cwd=ROOT, capture_output=True, text=True)
            self.assertEqual(by_identity.returncode, 0, by_identity.stderr)
            self.assertIn("old / legacy_named / 3->0", by_identity.stdout)
            self.assertIn("new / episode / 0->3", by_identity.stdout)


if __name__ == "__main__":
    unittest.main()
