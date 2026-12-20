"""Small fixture for exact train/validation leakage removal."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import numpy as np
import sentencepiece as spm

SCRIPT = Path(__file__).with_name('clean-episode-validation.py')
SYMBOLS = ['<|cx|>', '<|conv|>', '<|body|>', '<|end|>', '<|a|>']


def create_split(root, stem, bodies, sp):
    ids, mask, windows = [], [], []
    with (root / f'{stem}.txt').open('w', encoding='utf8') as text_out, \
         (root / f'{stem}.spans.jsonl').open('w', encoding='utf8') as spans_out, \
         (root / f'{stem}.views.jsonl').open('w', encoding='utf8') as views_out:
        for i, body in enumerate(bodies):
            prefix = '<|cx|><|conv|><|a|><|body|>'
            line = prefix + body + '<|end|>'
            proto = sp.encode(line, return_type='proto')
            start = len(ids)
            body_start = len(prefix.encode())
            body_end = body_start + len(body.encode())
            target = next(j for j, p in enumerate(proto.pieces) if p.begin >= body_start)
            piece_ids = [p.id for p in proto.pieces]
            ids.extend(piece_ids)
            mask.extend([0] * target + [1] * (len(piece_ids) - target))
            windows.append((start, len(piece_ids)))
            span = {'episode': i, 'targetId': f'm{i}', 'persona': '<|a|>',
                    'bodyStart': body_start, 'bodyEnd': body_end,
                    'endLabel': 'single_view_response_end', 'parentState': 'none'}
            view = {**span, 'tokenStart': start, 'tokenLength': len(piece_ids),
                    'targetStart': start + target, 'targetEnd': len(ids)}
            text_out.write(line + '\n')
            spans_out.write(json.dumps(span) + '\n')
            views_out.write(json.dumps(view) + '\n')
    np.save(root / f'{stem}.u16.npy', np.array(ids, dtype=np.uint16))
    np.save(root / f'{stem}.keep-mask.u8.npy', np.array(mask, dtype=np.uint8))
    np.save(root / f'{stem}.windows.npy', np.array(windows, dtype=np.int64))


class ValidationCleanerTest(unittest.TestCase):
    def test_removes_train_overlap_and_internal_duplicate_without_changing_source(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source, output = root / 'source', root / 'clean'
            source.mkdir()
            (source / 'training.txt').write_text('甲乙丙丁\n' * 100, encoding='utf8')
            spm.SentencePieceTrainer.train(
                input=str(source / 'training.txt'), model_prefix=str(source / 'tok'),
                vocab_size=512, model_type='bpe', byte_fallback=True,
                character_coverage=1.0, user_defined_symbols=SYMBOLS,
                normalization_rule_name='identity', add_dummy_prefix=False,
                remove_extra_whitespaces=False, hard_vocab_limit=False, num_threads=1)
            sp = spm.SentencePieceProcessor(model_file=str(source / 'tok.model'))
            create_split(source, 'train', ['甲', '甲', '乙'], sp)
            create_split(source, 'val', ['甲', '丙', '丙', '丁'], sp)
            (source / 'stats.json').write_text(json.dumps({
                'tokenization': {'val': {'overContextSkipped': 0}},
                'views': {'train': 3, 'val': 4}}), encoding='utf8')
            source_hashes = {p.name: hashlib.sha256(p.read_bytes()).hexdigest()
                             for p in source.iterdir() if p.is_file()}
            result = subprocess.run([sys.executable, str(SCRIPT), '--source', str(source),
                                     '--output', str(output)], capture_output=True, text=True, check=True)
            summary = json.loads(result.stdout)
            self.assertEqual(summary['sourceTrainViews'], 3)
            self.assertEqual(summary['sourceTrainUniqueViews'], 2)
            self.assertEqual(summary['sourceValViews'], 4)
            self.assertEqual(summary['trainOverlapDropped'], 1)
            self.assertEqual(summary['valDuplicateDropped'], 1)
            self.assertEqual(summary['keptViews'], 2)
            self.assertEqual((output / 'val.txt').read_text(encoding='utf8').count('\n'), 2)
            self.assertEqual([v['targetId'] for v in map(json.loads, (output / 'val.views.jsonl').read_text().splitlines())],
                             ['m1', 'm3'])
            self.assertEqual(source_hashes, {p.name: hashlib.sha256(p.read_bytes()).hexdigest()
                                             for p in source.iterdir() if p.is_file()})
            self.assertEqual((source / 'train.txt').stat().st_ino, (output / 'train.txt').stat().st_ino)
            ids = np.load(output / 'val.u16.npy')
            mask = np.load(output / 'val.keep-mask.u8.npy')
            windows = np.load(output / 'val.windows.npy')
            self.assertEqual(len(ids), len(mask))
            self.assertEqual(windows.shape, (2, 2))
            self.assertEqual(windows[0, 0], 0)
            self.assertEqual(windows[1, 0], windows[0].sum())
            self.assertEqual(windows[1].sum(), len(ids))
            self.assertEqual(mask.sum(), summary['keptLossTokens'])
            self.assertTrue(all(ids[s + n - 1] == sp.piece_to_id('<|end|>') and mask[s + n - 1] == 1
                                for s, n in windows))
            stats = json.loads((output / 'stats.json').read_text())
            self.assertEqual(stats['tokenization']['val']['views'], 2)
            self.assertEqual(stats['validationCleaning']['trainOverlapDropped'], 1)


if __name__ == '__main__':
    unittest.main()
