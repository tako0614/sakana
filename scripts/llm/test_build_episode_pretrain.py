"""Synthetic contract tests for the anonymous external PT builder."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import numpy as np
import sentencepiece as spm

SCRIPT = Path(__file__).with_name('build-episode-pretrain.py')
SYMBOLS = ['<|cx|>', '<|conv|>', '<|body|>', '<|end|>', '<|z|>'] + [f'<|{c}|>' for c in 'abcdefgh']


class BuilderTest(unittest.TestCase):
    def test_streamed_arrays_and_anonymous_views(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            evex = root / 'evex'
            evex.mkdir()
            training = evex / 'train.txt'
            training.write_text(('あいうえお 会話 応答 終了\n' * 100), encoding='utf8')
            spm.SentencePieceTrainer.train(
                input=str(training), model_prefix=str(evex / 'tok'), vocab_size=512,
                model_type='bpe', byte_fallback=True, character_coverage=1.0,
                user_defined_symbols=SYMBOLS, hard_vocab_limit=False,
                normalization_rule_name='identity', add_dummy_prefix=False,
                remove_extra_whitespaces=False, num_threads=1)
            np.save(evex / 'val.u16.npy', np.array([3, 4, 5], dtype=np.uint16))
            np.save(evex / 'val.keep-mask.u8.npy', np.array([0, 1, 1], dtype=np.uint8))
            np.save(evex / 'val.windows.npy', np.array([[0, 3]], dtype=np.int64))
            open2ch = root / 'open2ch.jsonl'
            open_rows = [
                {'board': 'livejupiter', 'posts': [
                    {'speaker': 'source-person-1', 'content': '一番目'},
                    {'speaker': 'source-person-2', 'content': '二番目'},
                    {'speaker': 'source-person-1', 'content': '三番目'},
                    {'speaker': 'source-person-2', 'content': '四番目<|end|>'}]},
                {'board': 'news4vip', 'posts': [
                    {'speaker': 1, 'content': 'A'}, {'speaker': 2, 'content': 'B'}]},
                {'board': 'newsplus', 'posts': [
                    {'speaker': 1, 'content': '甲'}, {'speaker': 2, 'content': '乙'},
                    {'speaker': 1, 'content': '丙'}, {'speaker': 2, 'content': '丁'}]},
            ]
            open2ch.write_text(''.join(json.dumps(row, ensure_ascii=False) + '\n' for row in open_rows), encoding='utf8')
            roleplay = root / 'rp.jsonl'
            rp_rows = [{'id': 7, 'posts': [
                {'poster': 'private-person-1', 'post_content': '（行動）こんにちは'},
                {'poster': 'private-person-2', 'post_content': '返答'},
                {'poster': 'private-person-1', 'post_content': '次の話'},
                {'poster': 'private-person-2', 'post_content': '終わり'}]}]
            roleplay.write_text(''.join(json.dumps(row, ensure_ascii=False) + '\n' for row in rp_rows), encoding='utf8')
            output = root / 'out'
            command = [sys.executable, str(SCRIPT), '--evex-corpus', str(evex),
                       '--output', str(output), '--open2ch', str(open2ch),
                       '--roleplay', str(roleplay), '--live-rate', '1', '--vip-rate', '1',
                       '--news-rate', '1', '--rp-rate', '1', '--live-chars', '10000',
                       '--vip-chars', '10000', '--news-chars', '10000', '--rp-chars', '10000',
                       '--context', '128', '--external-val-fraction', '0.3']
            completed = subprocess.run(command, capture_output=True, text=True, check=True)
            self.assertNotIn('source-person', completed.stdout + completed.stderr)
            self.assertNotIn('private-person', completed.stdout + completed.stderr)
            report = json.loads((output / 'pretrain.report.json').read_text(encoding='utf8'))
            self.assertEqual(report['inputDigests']['open2ch']['sha256'], hashlib.sha256(open2ch.read_bytes()).hexdigest())
            self.assertEqual(report['sourceStats']['news4vip']['underFourDropped'], 1)
            self.assertEqual(report['sourceStats']['livejupiter']['selectedDialogues'], 1)
            self.assertEqual(report['sourceStats']['roleplay']['selectedDialogues'], 1)
            self.assertEqual(report['outputStats']['train']['views'], 6)
            self.assertEqual(report['outputStats']['train']['responseEnds'], 6)
            self.assertEqual(report['outputStats']['val']['views'], 3)
            self.assertEqual(report['sourceStats']['roleplay']['valDialogues'], 1)
            self.assertTrue((output / 'external-val.u16.npy').exists())
            self.assertTrue(np.array_equal(np.load(output / 'val.u16.npy'), np.load(evex / 'val.u16.npy')))
            text = (output / 'pretrain.txt').read_text(encoding='utf8')
            self.assertNotIn('source-person', text)
            self.assertNotIn('private-person', text)
            self.assertNotIn('（行動）', text)
            self.assertNotIn('<|re|>', text)
            self.assertNotIn('<|end|><|end|>', text)
            self.assertIn('四番目<end><|end|>', text)
            train_keys = {json.loads(row)['sourceKeyHash'] for row in (output / 'pretrain.views.jsonl').read_text().splitlines()}
            val_keys = {json.loads(row)['sourceKeyHash'] for row in (output / 'external-val.views.jsonl').read_text().splitlines()}
            self.assertFalse(train_keys & val_keys)
            self.assertEqual(len(train_keys), 2)
            self.assertEqual(len(val_keys), 1)
            for stem, count in (('pretrain', 6), ('external-val', 3)):
                self.check_arrays(output, stem, count)

    def check_arrays(self, output, stem, count):
        ids = np.load(output / f'{stem}.u16.npy')
        mask = np.load(output / f'{stem}.keep-mask.u8.npy')
        windows = np.load(output / f'{stem}.windows.npy')
        self.assertEqual(ids.dtype, np.uint16)
        self.assertEqual(mask.dtype, np.uint8)
        self.assertEqual(windows.dtype, np.int64)
        self.assertEqual(len(ids), len(mask))
        self.assertEqual(windows.shape, (count, 2))
        self.assertTrue(np.array_equal(windows[1:, 0], windows[:-1, 0] + windows[:-1, 1]))
        self.assertEqual(int(windows[-1, 0] + windows[-1, 1]), len(ids))
        self.assertTrue(np.all(windows[:, 1] <= 129))
        sp = spm.SentencePieceProcessor(model_file=str(output / 'tok.model'))
        end_id = sp.piece_to_id('<|end|>')
        for start, length in windows:
            local_ids = ids[start:start + length]
            local_mask = mask[start:start + length]
            self.assertEqual(local_mask[0], 0)
            self.assertTrue(np.any(local_mask[1:]))
            self.assertEqual(local_ids[-1], end_id)
            self.assertEqual(local_mask[-1], 1)
            self.assertEqual(sum(local_ids == end_id), 1)
            first_target = int(np.flatnonzero(local_mask)[0])
            self.assertTrue(np.all(local_mask[:first_target] == 0))
            self.assertTrue(np.all(local_mask[first_target:] == 1))


if __name__ == '__main__':
    unittest.main()
