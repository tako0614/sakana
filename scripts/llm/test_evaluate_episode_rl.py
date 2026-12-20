import importlib.util
from pathlib import Path
import sys
import unittest

import torch

sys.path.insert(0, str(Path(__file__).parent))
spec = importlib.util.spec_from_file_location('evaluate_episode_rl', Path(__file__).with_name('evaluate-episode-rl.py'))
evaluation = importlib.util.module_from_spec(spec)
spec.loader.exec_module(evaluation)


class EvaluationTest(unittest.TestCase):
    def test_critic_that_fits_train_but_loses_to_constant_is_not_approved(self):
        rows = [{'split': split, 'remaining_actions': remaining}
                for split in ('train', 'dev') for remaining in (1, 2, 3)]
        features = {'observed_return': torch.tensor([.8, .7, .6, .8, .7, .6])}
        result = evaluation.critic_baseline(rows, features, .1)
        self.assertEqual(result['dev_mse'], 0)
        self.assertFalse(result['critic_beats_constant_baseline'])

    def test_generation_anomalies_are_counted_per_response(self):
        rows = [{'response': '<|s0|>aaa\ufffd<|end|>', 'ids': [2, 2, 2, 2, 3], 'ended': True},
                {'response': 'hello<|end|>', 'ids': [4, 3], 'ended': True}]
        stats = evaluation.sample_statistics(rows)
        self.assertEqual(stats['four_repeated_token_runs'], 1)
        self.assertEqual(stats['replacement_characters'], 1)
        self.assertEqual(stats['unexpected_role_tokens'], 1)
        self.assertEqual(stats['ended'], 2)


if __name__ == '__main__':
    unittest.main()
