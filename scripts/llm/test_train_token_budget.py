"""Real tiny training proves token accounting and interrupted state equivalence."""
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import numpy as np
import sentencepiece as spm
import torch

from test_train_resume import same


class TokenBudgetTest(unittest.TestCase):
    def test_masked_targets_pause_resume_and_completed_noop(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            corpus = root / 'corpus'
            corpus.mkdir()
            (corpus / 'text').write_text('hello answer world yes no\n' * 30)
            spm.SentencePieceTrainer.train(input=str(corpus / 'text'), model_prefix=str(corpus / 'tok'),
                vocab_size=48, model_type='bpe', hard_vocab_limit=False, minloglevel=2,
                user_defined_symbols=['<|body|>', '<|end|>', '<url>'])
            sp = spm.SentencePieceProcessor(model_file=str(corpus / 'tok.model'))
            one = sp.encode('hello <|body|>answer<url><|end|>')
            begin = one.index(sp.piece_to_id('<|body|>')) + 1
            keep = np.asarray([int(i >= begin) for i in range(len(one))], dtype=np.uint8)
            expected = len(one) - begin - 1  # <url> excluded; END included
            for split in ('train', 'val'):
                np.save(corpus / f'{split}.u16.npy', np.tile(np.asarray(one, dtype=np.uint16), 64))
                np.save(corpus / f'{split}.keep-mask.u8.npy', np.tile(keep, 64))
                np.save(corpus / f'{split}.windows.npy', np.asarray([(i * len(one), len(one)) for i in range(64)]))
            env = dict(os.environ, LLM_LAYERS='1', LLM_DMODEL='32', LLM_HEADS='2',
                       LLM_CONTEXT='64', LLM_DROPOUT='0.1')
            target = 10 * expected * 2
            common = [sys.executable, str(Path(__file__).with_name('train.py')),
                      '--corpus', str(corpus), '--epochs', '2', '--batch', '2',
                      '--threads', '1', '--device', 'cpu', '--data-device', 'cpu',
                      '--eval-batch', '1', '--eval-iters', '2', '--save-every-minutes', '0',
                      '--target-tokens', str(target), '--evaluate-every-tokens', str(target // 2)]
            for arg, file in [('keep-mask', 'train.keep-mask.u8'), ('val-keep-mask', 'val.keep-mask.u8'),
                              ('train-windows', 'train.windows'), ('val-windows', 'val.windows')]:
                common += ['--' + arg, str(corpus / (file + '.npy'))]
            def run(out, *extra, success=True):
                result = subprocess.run(common + ['--out', str(out), *extra], env=env,
                                        capture_output=True, text=True, timeout=60)
                self.assertEqual(result.returncode == 0, success, result.stdout + result.stderr)
                return result.stdout + result.stderr
            whole, split = root / 'whole', root / 'split'
            self.assertIn('TRAIN_COMPLETE', run(whole))
            self.assertIn('中断保存', run(split, '--pause-at-tokens', str(target // 2)))
            partial = torch.load(split / 'latest.pt', weights_only=False)
            self.assertEqual(partial['global_step'], 5)
            self.assertEqual(partial['supervised_tokens'], target // 2)
            self.assertIn('TRAIN_COMPLETE', run(split, '--resume', str(split / 'latest.pt')))
            a, b = (torch.load(p / 'latest.pt', weights_only=False) for p in (whole, split))
            self.assertEqual(a['global_step'], 10)
            self.assertEqual(a['supervised_tokens'], target)
            same(a, b)
            self.assertEqual(len(b['resume']['token_history']), 2)
            self.assertIn('TRAIN_COMPLETE', run(split, '--resume', str(split / 'latest.pt')))
            same(b, torch.load(split / 'latest.pt', weights_only=False))
            b['resume']['supervised_tokens'] = -1
            torch.save(b, root / 'corrupt.pt')
            self.assertIn('invalid supervised token progress',
                          run(root / 'bad', '--resume', str(root / 'corrupt.pt'), success=False))


if __name__ == '__main__':
    unittest.main()
