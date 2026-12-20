"""Create an immutable Evex corpus copy with exact duplicate validation views removed.

The source corpus is never modified. Train artifacts are hardlinked; validation text,
metadata, token ids, loss mask, and whole-view index are filtered in one pass.
"""
import argparse
from array import array
import hashlib
import json
import os
from pathlib import Path

import numpy as np
import sentencepiece as spm

VAL_FILES = ('val.txt', 'val.spans.jsonl', 'val.views.jsonl',
             'val.u16.npy', 'val.keep-mask.u8.npy', 'val.windows.npy')


def digest(path):
    hash_ = hashlib.sha256()
    with path.open('rb') as stream:
        for block in iter(lambda: stream.read(8 * 1024 * 1024), b''):
            hash_.update(block)
    return hash_.hexdigest()


def copy_binary_to_npy(raw, destination, shape, dtype):
    target = np.lib.format.open_memmap(destination, mode='w+', dtype=dtype, shape=shape)
    flat = target.reshape(-1)
    with raw.open('rb') as stream:
        offset = 0
        while offset < flat.size:
            block = np.fromfile(stream, dtype=dtype, count=min(1_000_000, flat.size - offset))
            if not len(block):
                raise RuntimeError(f'short temporary array: {raw.name}')
            flat[offset:offset + len(block)] = block
            offset += len(block)
        if stream.read(1):
            raise RuntimeError(f'extra temporary array: {raw.name}')
    target.flush()
    del target
    os.chmod(destination, 0o600)
    raw.unlink()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', required=True, type=Path)
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()
    source, output = args.source.resolve(), args.output.resolve()
    if source == output:
        parser.error('source and output must differ')
    if output.exists() and any(output.iterdir()):
        parser.error('output directory must be empty')
    needed = ('train.txt', 'stats.json', 'tok.model', *VAL_FILES)
    if any(not (source / name).is_file() for name in needed):
        parser.error('source lacks episode train/val artifacts')
    output.mkdir(parents=True, mode=0o700, exist_ok=True)
    os.chmod(output, 0o700)
    for item in source.iterdir():
        if item.is_file() and item.name not in VAL_FILES and item.name != 'stats.json' and item.name != 'episodes.jsonl':
            os.link(item, output / item.name)
    model = spm.SentencePieceProcessor(model_file=str(source / 'tok.model'))
    end_id = model.piece_to_id('<|end|>')
    if end_id == model.unk_id() or len(model.encode('<|end|>', out_type=int)) != 1:
        raise RuntimeError('source tokenizer lacks atomic response end')
    train_hashes = set()
    train_digest = hashlib.sha256()
    train_rows = 0
    with (source / 'train.txt').open('rb') as stream:
        for line in stream:
            train_digest.update(line)
            train_hashes.add(hashlib.sha256(line.removesuffix(b'\n')).digest())
            train_rows += 1
    ids = np.load(source / 'val.u16.npy', mmap_mode='r', allow_pickle=False)
    mask = np.load(source / 'val.keep-mask.u8.npy', mmap_mode='r', allow_pickle=False)
    windows = np.load(source / 'val.windows.npy', mmap_mode='r', allow_pickle=False)
    if (ids.ndim != 1 or mask.ndim != 1 or len(ids) != len(mask) or
        ids.dtype != np.uint16 or mask.dtype != np.uint8 or
        windows.ndim != 2 or windows.shape[1] != 2 or windows.dtype != np.int64):
        raise RuntimeError('source validation array shape/dtype mismatch')
    old_views = len(windows)
    seen_val = set()
    counters = {'trainOverlapDropped': 0, 'valDuplicateDropped': 0, 'keptViews': 0,
                'keptTokens': 0, 'keptLossTokens': 0, 'responseEnds': 0}
    original_text_digest = hashlib.sha256()
    tmp_ids, tmp_mask = output / 'val.ids.tmp', output / 'val.mask.tmp'
    with (source / 'val.txt').open('rb') as text_in, \
         (source / 'val.spans.jsonl').open('rb') as spans_in, \
         (source / 'val.views.jsonl').open('rb') as views_in, \
         (output / 'val.txt').open('wb') as text_out, \
         (output / 'val.spans.jsonl').open('wb') as spans_out, \
         (output / 'val.views.jsonl').open('wb') as views_out, \
         tmp_ids.open('wb') as ids_out, tmp_mask.open('wb') as mask_out:
        for stream in (text_out, spans_out, views_out, ids_out, mask_out):
            os.chmod(stream.name, 0o600)
        expected_old_start = 0
        windows_out = []
        for row, (text_line, span_line, view_line) in enumerate(zip(text_in, spans_in, views_in, strict=True)):
            if row >= old_views:
                raise RuntimeError('validation text exceeds window count')
            original_text_digest.update(text_line)
            old_start, length = (int(v) for v in windows[row])
            old_end = old_start + length
            if old_start != expected_old_start or not 2 <= length <= 1025 or old_end > len(ids):
                raise RuntimeError(f'validation window boundary mismatch at row {row}')
            expected_old_start = old_end
            view = json.loads(view_line)
            span = json.loads(span_line)
            raw_view = text_line.removesuffix(b'\n')
            body_start, body_end = int(span['bodyStart']), int(span['bodyEnd'])
            target_start, target_end = int(view['targetStart']), int(view['targetEnd'])
            if (view['tokenStart'] != old_start or view['tokenLength'] != length or
                target_end != old_end or not old_start < target_start < old_end or
                not 0 <= body_start < body_end or raw_view[body_end:] != b'<|end|>' or
                span.get('endLabel') != 'single_view_response_end' or
                np.any(mask[old_start:target_start]) or
                not np.all(mask[target_start:old_end] == 1) or
                int(ids[old_end - 1]) != end_id or
                int(np.count_nonzero(ids[old_start:old_end] == end_id)) != 1):
                raise RuntimeError(f'validation target/end mismatch at row {row}')
            key = hashlib.sha256(raw_view).digest()
            if key in train_hashes:
                counters['trainOverlapDropped'] += 1
                continue
            if key in seen_val:
                counters['valDuplicateDropped'] += 1
                continue
            seen_val.add(key)
            new_start = counters['keptTokens']
            new_end = new_start + length
            text_out.write(text_line)
            spans_out.write(span_line)
            view.update(tokenStart=new_start, tokenLength=length,
                        targetStart=new_start + target_start - old_start,
                        targetEnd=new_end)
            views_out.write((json.dumps(view, ensure_ascii=False, separators=(',', ':')) + '\n').encode())
            ids[old_start:old_end].tofile(ids_out)
            mask[old_start:old_end].tofile(mask_out)
            windows_out.append((new_start, length))
            counters['keptViews'] += 1
            counters['keptTokens'] = new_end
            counters['keptLossTokens'] += old_end - target_start
            counters['responseEnds'] += 1
        if row + 1 != old_views or expected_old_start != len(ids):
            raise RuntimeError('validation windows/text count mismatch')
    if not counters['keptViews']:
        raise RuntimeError('no validation views remain')
    copy_binary_to_npy(tmp_ids, output / 'val.u16.npy', (counters['keptTokens'],), np.uint16)
    copy_binary_to_npy(tmp_mask, output / 'val.keep-mask.u8.npy', (counters['keptTokens'],), np.uint8)
    np.save(output / 'val.windows.npy', np.asarray(windows_out, dtype=np.int64))
    os.chmod(output / 'val.windows.npy', 0o600)
    if counters['keptViews'] + counters['trainOverlapDropped'] + counters['valDuplicateDropped'] != old_views:
        raise RuntimeError('validation row accounting mismatch')
    source_stats = json.loads((source / 'stats.json').read_text(encoding='utf8'))
    source_stats['tokenization']['val'] = {
        'views': counters['keptViews'], 'tokens': counters['keptTokens'],
        'personaBodyTokens': counters['keptLossTokens'] - counters['responseEnds'],
        'responseEndTokens': counters['responseEnds'],
        'overContextSkipped': source_stats['tokenization']['val']['overContextSkipped'],
    }
    source_stats['validationCleaning'] = {
        'method': 'sha256_exact_whole_view_train_overlap_then_val_dedup',
        'sourceCorpus': str(source), 'sourceStatsSha256': digest(source / 'stats.json'),
        'sourceTrainTextSha256': train_digest.hexdigest(),
        'sourceValTextSha256': original_text_digest.hexdigest(),
        'sourceTrainViews': train_rows, 'sourceValViews': old_views,
        'sourceTrainUniqueViews': len(train_hashes), **counters,
        'cleanValHashes': {name: digest(output / name) for name in VAL_FILES},
    }
    (output / 'stats.json').write_text(json.dumps(source_stats, ensure_ascii=False, indent=2) + '\n', encoding='utf8')
    os.chmod(output / 'stats.json', 0o600)
    print(json.dumps({'sourceTrainViews': train_rows, 'sourceTrainUniqueViews': len(train_hashes),
                      'sourceValViews': old_views, **counters,
                      'sourceTrainTextSha256': train_digest.hexdigest(),
                      'sourceValTextSha256': original_text_digest.hexdigest(),
                      'cleanValHashes': source_stats['validationCleaning']['cleanValHashes']}))


if __name__ == '__main__':
    main()
