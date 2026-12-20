import copy
import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location('compare_next', Path(__file__).with_name('compare-next-evaluation.py'))
compare = importlib.util.module_from_spec(spec)
spec.loader.exec_module(compare)


class EntranceTest(unittest.TestCase):
    def test_symbol_and_whitespace_only_outputs_have_no_reply_body(self):
        for text in ('<|end|>', '<code></code><|end|>', '  <nl><url><|end|>', '<|s4|>'):
            self.assertFalse(compare.has_response_text(text))
        for text in ('うん<|end|>', '草', '🙂<|end|>', '<code>print(1)</code><|end|>'):
            self.assertTrue(compare.has_response_text(text))

    def fixture(self):
        model = dict(results=dict(probes=dict(macro_body_nll=6.0,
                      personas={'s0': dict(body_nll=6.0, sufficient=True)})),
                     repeated_responses=0, empty_responses=0)
        metrics = dict(reference=copy.deepcopy(model), candidate=copy.deepcopy(model))
        key = {str(i): dict(A='reference', B='candidate') for i in range(64)}
        labels = [dict(id=str(i), judge_type='AI', reason='fixture context assessment', preferred='B',
                       A=dict(context=1, fun=0), B=dict(context=2 if i < 32 else 1, fun=1)) for i in range(64)]
        return metrics, key, labels

    def test_all_conditions_required_and_no_human_quality_claim(self):
        metrics, key, labels = self.fixture()
        result = compare.summarize(metrics, key, labels)
        self.assertTrue(result['rl_entrance_pass'])
        self.assertFalse(result['adopted'])
        self.assertFalse(result['human_fun_improvement_proven'])
        labels[31]['B']['context'] = 1
        self.assertFalse(compare.summarize(metrics, key, labels)['rl_entrance_pass'])
        labels[31]['B']['context'] = 2
        metrics['candidate']['empty_responses'] = 1
        self.assertFalse(compare.summarize(metrics, key, labels)['rl_entrance_pass'])

    def test_sparse_regression_needs_followup_and_missing_labels_are_not_ties(self):
        metrics, key, labels = self.fixture()
        metrics['candidate']['results']['probes']['personas']['s0'].update(body_nll=6.6, sufficient=False)
        result = compare.summarize(metrics, key, labels)
        self.assertFalse(result['rl_entrance_pass'])
        self.assertIn('s0', result['sparse_persona_warnings_requiring_followup'])
        with self.assertRaises(ValueError):
            compare.summarize(metrics, key, labels[:-1])
        labels[0]['judge_type'] = 'human'
        with self.assertRaises(ValueError):
            compare.summarize(metrics, key, labels)


if __name__ == '__main__':
    unittest.main()
