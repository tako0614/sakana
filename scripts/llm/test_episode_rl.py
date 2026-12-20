import copy
import json
import random
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
import torch
from torch.nn import functional as F

sys.path.insert(0, str(Path(__file__).parent))
from episode_rl import (Critic, advantage_weights, atomic_checkpoint, critic_loss,
                        expectile_loss, response_statistics, restore_rng, rng_state,
                        sha256, state_features, td_target, update_target)
from model import Config, MicroLM


class OfflineRLTest(unittest.TestCase):
    def setUp(self):
        torch.manual_seed(43)

    def test_expectile_weights_positive_residual_more(self):
        self.assertAlmostEqual(expectile_loss(torch.tensor([1.0]), 0.7).item(), 0.7)
        self.assertAlmostEqual(expectile_loss(torch.tensor([-1.0]), 0.7).item(), 0.3)

    def test_task_terminal_disables_bootstrap_and_gradient(self):
        next_v = torch.tensor([10.0, 10.0], requires_grad=True)
        result = td_target(torch.tensor([0.0, 1.0]), torch.tensor([False, True]), next_v, 0.9)
        torch.testing.assert_close(result, torch.tensor([9.0, 1.0]))
        self.assertFalse(result.requires_grad)

    def test_delayed_reward_propagates_to_observed_prior_action(self):
        critic = Critic(2, hidden=16)
        target = copy.deepcopy(critic).requires_grad_(False)
        batch = {"state": torch.tensor([[-1.0, 0.0], [1.0, 0.0]]),
                 "action": torch.tensor([[0.0, 1.0], [0.0, 1.0]]),
                 "horizon": torch.tensor([[0., 1., 0.], [1., 0., 0.]]),
                 "next_state": torch.tensor([[1.0, 0.0], [0.0, 0.0]]),
                 "next_horizon": torch.tensor([[1., 0., 0.], [0., 0., 0.]]),
                 "reward": torch.tensor([0.0, 1.0]), "terminal": torch.tensor([False, True])}
        optimizer = torch.optim.Adam(critic.parameters(), lr=0.01)
        for _ in range(250):
            optimizer.zero_grad(set_to_none=True)
            loss, _ = critic_loss(critic, target, batch, gamma=0.9)
            loss.backward()
            optimizer.step()
            update_target(target, critic, rate=0.1)
        q1, q2 = critic.qs(batch["state"], batch["action"], batch["horizon"])
        torch.testing.assert_close(torch.minimum(q1, q2), torch.tensor([0.9, 1.0]), atol=0.06, rtol=0)
        weights = advantage_weights(critic, target, batch)
        self.assertTrue(bool(torch.isfinite(weights).all()))
        self.assertFalse(weights.requires_grad)

    def test_sequence_loss_only_scores_response_and_stops_reference_gradient(self):
        logits = torch.zeros(1, 6, 7, requires_grad=True)
        reference = torch.zeros_like(logits, requires_grad=True)
        tokens = torch.tensor([1, 2, 3, 4, 5, 6])
        nll, kl = response_statistics(logits, reference, tokens, 4)
        self.assertAlmostEqual(nll.item(), 2 * np.log(7), places=5)
        self.assertAlmostEqual(kl.item(), 0.0, places=5)
        (nll + kl).backward()
        self.assertEqual(logits.grad[:, :3].abs().sum().item(), 0)
        self.assertGreater(logits.grad[:, 3:5].abs().sum().item(), 0)
        self.assertEqual(logits.grad[:, 5:].abs().sum().item(), 0)
        self.assertIsNone(reference.grad)

    def test_frozen_state_feature_cannot_see_future_response(self):
        model = MicroLM(Config(vocab_size=32, n_layers=2, d_model=32, n_heads=4,
                               n_kv_heads=2, ffn_dim=64, context=16, dropout=0,
                               ple=True, d_ple=4, qk_norm=True)).eval()
        a = torch.tensor([1, 2, 3, 4, 5, 6])
        b = torch.tensor([1, 2, 3, 4, 7, 8])
        s1, a1 = state_features(model, a, 4)
        s2, a2 = state_features(model, b, 4)
        torch.testing.assert_close(s1, s2, atol=0, rtol=0)
        self.assertFalse(torch.equal(a1, a2))
        self.assertFalse(s1.requires_grad)
        self.assertEqual(len(model.norm._forward_hooks), 0)

    def test_atomic_save_preserves_good_checkpoint_on_numeric_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "latest.pt"
            atomic_checkpoint(path, {"model": torch.ones(2), "rng": rng_state()})
            old = sha256(path)
            with self.assertRaisesRegex(ValueError, "nonfinite"):
                atomic_checkpoint(path, {"model": torch.tensor([float("nan")])})
            self.assertEqual(sha256(path), old)

    def test_cpu_checkpoint_rng_restores_all_local_generators(self):
        saved = rng_state()
        expected = (random.random(), np.random.rand(), torch.rand(3))
        restore_rng(saved)
        observed = (random.random(), np.random.rand(), torch.rand(3))
        self.assertEqual(expected[:2], observed[:2])
        torch.testing.assert_close(expected[2], observed[2], atol=0, rtol=0)


if __name__ == "__main__":
    unittest.main()
