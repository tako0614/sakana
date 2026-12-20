import importlib.util
from pathlib import Path
import unittest
import numpy as np

spec = importlib.util.spec_from_file_location('prepare_next', Path(__file__).with_name('prepare-next-evaluation.py'))
prepare = importlib.util.module_from_spec(spec)
spec.loader.exec_module(prepare)


class NextEvaluationTest(unittest.TestCase):
    def test_end_only_is_excluded_but_short_natural_body_survives(self):
        tokens = np.asarray([9, 8, 7, 3, 4, 9, 8, 7, 12, 4])
        first = dict(targetStart=3, targetEnd=5)
        second = dict(targetStart=8, targetEnd=10)
        self.assertEqual(prepare.body_count(tokens, first, [3]), 0)
        self.assertEqual(prepare.body_count(tokens, second, [3]), 1)

    def test_probe_selection_spreads_lengths_replies_and_episodes(self):
        rows = [dict(targetId=str(i), episode=i % 48, effective_body_tokens=[2, 8, 32, 80][i % 4],
                     parentState='in_episode' if i % 8 >= 4 else 'none') for i in range(240)]
        chosen = prepare.choose_probes(rows)
        self.assertEqual(len(chosen), 32)
        self.assertEqual(len({r['episode'] for r in chosen}), 32)
        self.assertEqual(len({r['effective_body_tokens'] for r in chosen}), 4)
        self.assertEqual({r['parentState'] for r in chosen}, {'in_episode', 'none'})
        self.assertEqual(chosen, prepare.choose_probes(list(reversed(rows))))


if __name__ == '__main__':
    unittest.main()
