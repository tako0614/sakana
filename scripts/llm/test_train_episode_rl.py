"""Exercise real optimizer updates, artifact loading, and interrupted RL resume."""
import hashlib
import importlib.util
import json
from pathlib import Path
import signal
import sys
import tempfile
from types import SimpleNamespace
import unittest

import sentencepiece as spm
import torch

sys.path.insert(0, str(Path(__file__).parent))
from dataclasses import asdict
from episode_prompt import verify_tokenizer
from episode_rl import sha256
from model import Config, MicroLM

spec = importlib.util.spec_from_file_location("train_episode_rl", Path(__file__).with_name("train-episode-rl.py"))
trainer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(trainer)


class PilotIntegrationTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.handlers = {s: signal.getsignal(s) for s in (signal.SIGINT, signal.SIGTERM)}
        self.threads = torch.get_num_threads()
        torch.set_num_threads(1)
        self.data = self.root / "data"
        self.data.mkdir()
        text = self.data / "text.txt"
        text.write_text("hello there friend good morning\nhello good evening friend there\n")
        spm.SentencePieceTrainer.train(input=str(text), model_prefix=str(self.data / "tok"),
                                      vocab_size=32, hard_vocab_limit=False, minloglevel=2,
                                      user_defined_symbols=["<|end|>"])
        self.sp = spm.SentencePieceProcessor(model_file=str(self.data / "tok.model"))
        self.cfg = Config(vocab_size=self.sp.vocab_size(), n_layers=2, d_model=16,
                          n_heads=2, n_kv_heads=1, ffn_dim=32, context=16,
                          dropout=0, ple=True, d_ple=4, qk_norm=True)
        torch.manual_seed(7)
        self.initial = MicroLM(self.cfg).state_dict()
        self.init = self.root / "sft.pt"
        torch.save({"model": self.initial, "config": asdict(self.cfg), "epoch": 3,
                    "global_step": 2, "resume": {"total_steps": 2, "run_id": {
                        "data": {"tokenizer": sha256(self.data / "tok.model")}}}}, self.init)
        rows, labels = [], []
        for component, split in enumerate(("train", "train", "train", "dev", "test")):
            transitions = [{"ids": [1, 5, 6, 7 + (component % 2), 8, self.sp.piece_to_id("<|end|>")],
                            "response_start": 3, "remaining_actions": 3 - j,
                            "task_terminal": j == 2, "target_id": f"{component}-{j}",
                            "prefix": "hello"} for j in range(3)]
            row = {"id": str(component), "component": component, "persona": f"p{component % 2}",
                   "source_split": "train" if split == "train" else "val",
                   "horizon": "three_observed_persona_actions", "transitions": transitions}
            checksum = hashlib.sha256(json.dumps(row, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
            row.update(content_sha256=checksum, split=split)
            rows.append(row)
            labels.append({"id": row["id"], "content_sha256": checksum, "judge_type": "AI",
                           "rationale": "synthetic test fixture", "fun": component % 4,
                           "context": 3, "persona": 3})
        for name, records in (("trajectories", rows), ("labels", labels)):
            (self.data / f"{name}.private.jsonl").write_text("".join(json.dumps(r) + "\n" for r in records))
        for name, split in (("replay", "train"), ("probes", "val")):
            records = [{"ids": [1, 5, 6, 8, 9, 3], "response_start": 3,
                        "persona": f"p{j}", "source_split": split} for j in range(2)]
            (self.data / f"{name}.private.jsonl").write_text("".join(json.dumps(r) + "\n" for r in records))

    def tearDown(self):
        for s, handler in self.handlers.items():
            signal.signal(s, handler)
        torch.set_num_threads(self.threads)
        self.temporary.cleanup()

    def arguments(self, name):
        return SimpleNamespace(init=self.init, init_sha256=sha256(self.init), data=self.data,
                               out=self.root / name, device="cpu", threads=1, seed=616,
                               actor_epochs=2, critic_epochs=3, actor_lr=1e-3, actor_blocks=1,
                               accumulation=4, kl=.1, replay_weight=1., max_hours=0,
                               allow_provisional=False)

    def test_full_pilot_preserves_reference_and_keeps_candidates_unadopted(self):
        original_hash = sha256(self.init)
        pilot = trainer.Pilot(self.arguments("full"))
        pilot.run()
        self.assertEqual(sha256(self.init), original_hash)
        result = json.loads((pilot.out / "result.json").read_text())
        self.assertEqual(result["status"], "training_complete_evaluation_pending")
        for method in ("iql", "weighted_sft"):
            saved = torch.load(pilot.out / method / "latest.pt", weights_only=False)
            self.assertEqual(saved["epoch"], 2)
            self.assertFalse(result["candidates"][method]["adopted"])
            verify_tokenizer(saved, self.data / "tok.model")
            self.assertTrue((pilot.out / method / "ckpt-e1.pt").exists())
            self.assertTrue(any(not torch.equal(value, saved["model"][key])
                                for key, value in self.initial.items() if key.startswith("blocks.1.")))
            for key, value in self.initial.items():
                if not key.startswith("blocks.1."):
                    torch.testing.assert_close(value, saved["model"][key], atol=0, rtol=0)

    def test_mid_epoch_resume_matches_uninterrupted_optimizer_updates_exactly(self):
        baseline = trainer.Pilot(self.arguments("baseline"))
        weights = torch.linspace(.5, 1.5, len(baseline.rows))
        expected, history = baseline.actor("iql", weights)
        args = self.arguments("resumed")
        interrupted = trainer.Pilot(args)
        interrupted.should_pause = lambda: True
        with self.assertRaisesRegex(SystemExit, "RL_PAUSED actor"):
            interrupted.actor("iql", weights)
        partial = torch.load(args.out / "iql" / "latest.pt", weights_only=False)
        self.assertEqual(partial["rl_resume"]["cursor"], 4)
        self.assertEqual(partial["global_step"], 1)
        resumed = trainer.Pilot(args)
        actual, actual_history = resumed.actor("iql", weights)
        self.assertEqual(actual_history, history)
        for key, value in expected.state_dict().items():
            torch.testing.assert_close(value, actual.state_dict()[key], atol=0, rtol=0)
        args.actor_lr *= 2
        with self.assertRaisesRegex(ValueError, "different plan"):
            trainer.Pilot(args)

    def test_rl_tokenizer_identity_is_required_and_must_match(self):
        with self.assertRaisesRegex(ValueError, "missing tokenizer"):
            verify_tokenizer({"artifact_stage": "episode_iql"}, self.data / "tok.model")
        with self.assertRaisesRegex(ValueError, "hash"):
            verify_tokenizer({"tokenizer_sha256": "0" * 64}, self.data / "tok.model")


if __name__ == "__main__":
    unittest.main()
