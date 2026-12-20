"""Tokenize private episode SFT views and align persona-body masks to exact token offsets.

    .venv-llm/bin/python scripts/llm/tokenize-episodes.py PRIVATE_CORPUS

The exporter writes one target decision per line and byte offsets for the target
body. Prefix/context/header tokens are masked out; target body and its single
response-end token are kept. Keep arrays are
aligned to train.py's concatenated SentencePiece token stream.
"""
import argparse
import json
import os
import struct
from pathlib import Path

import numpy as np
import sentencepiece as spm

parser = argparse.ArgumentParser()
parser.add_argument('corpus', type=Path)
parser.add_argument('--vocab-size', type=int, default=24576)
parser.add_argument('--context', type=int, default=1024)
parser.add_argument('--reuse-tokenizer', action='store_true',
                    help='reuse and validate the existing tok.model instead of retraining')
args = parser.parse_args()
corpus = args.corpus
if args.vocab_size > 65535 or args.vocab_size < 512:
    parser.error('vocab size must fit uint16 and be at least 512')
if not (corpus / 'train.txt').is_file() or not (corpus / 'speakers.json').is_file():
    parser.error('export-episodes output is required')

registry = json.loads((corpus / 'speakers.json').read_text(encoding='utf8'))
speakers = [r['token'] for r in registry]
symbols = ['<|conv|>', '<|end|>', '<|re|>', '<|body|>', '<|z|>', '<|hi|>',
           '<url>', '<mention>', '<channel>', '<time>', '<code>',
           '</code>', '<nl>', '<file>']
symbols += speakers + [f'<|{c}|>' for c in 'abcdefgh']
channels = json.loads((corpus / 'channels.json').read_text(encoding='utf8'))
symbols += sorted({c['token'] for c in channels} | {'<|cx|>'})
if args.reuse_tokenizer:
    if not (corpus / 'tok.model').is_file():
        parser.error('--reuse-tokenizer requires an existing tok.model')
else:
    spm.SentencePieceTrainer.train(
        input=str(corpus / 'train.txt'), model_prefix=str(corpus / 'tok'),
        vocab_size=args.vocab_size, model_type='bpe', byte_fallback=True,
        character_coverage=0.995, user_defined_symbols=symbols,
        max_sentence_length=32768, input_sentence_size=0,
        normalization_rule_name='identity', add_dummy_prefix=False,
        remove_extra_whitespaces=False, hard_vocab_limit=False, num_threads=8)
sp = spm.SentencePieceProcessor(model_file=str(corpus / 'tok.model'))
for extension in ('model', 'vocab'):
    if (corpus / f'tok.{extension}').exists():
        os.chmod(corpus / f'tok.{extension}', 0o600)
if sp.get_piece_size() != args.vocab_size:
    raise SystemExit(f'vocabulary is {sp.get_piece_size()}, requested {args.vocab_size}; no model-compatible corpus produced')
for symbol in symbols:
    token_id = sp.piece_to_id(symbol)
    if token_id == sp.unk_id() or sp.encode(symbol, out_type=int) != [token_id]:
        raise SystemExit(f'control token is not atomic: {symbol}')


def save_streamed_array(raw_path, output_path, dtype, shape):
    """Copy bounded chunks into a valid .npy without materializing the corpus."""
    count = int(np.prod(shape))
    if raw_path.stat().st_size != count * np.dtype(dtype).itemsize:
        raise SystemExit(f'raw token stream has the wrong size: {raw_path}')
    temporary = output_path.with_name(output_path.name + '.tmp')
    mapped = np.lib.format.open_memmap(temporary, mode='w+', dtype=dtype, shape=shape)
    flat = mapped.reshape(-1)
    with raw_path.open('rb') as source:
        for offset in range(0, count, 1_000_000):
            chunk = np.fromfile(source, dtype=dtype, count=min(1_000_000, count - offset))
            if len(chunk) != min(1_000_000, count - offset):
                raise SystemExit(f'short raw token stream: {raw_path}')
            flat[offset:offset + len(chunk)] = chunk
    mapped.flush()
    del flat, mapped
    os.chmod(temporary, 0o600)
    os.replace(temporary, output_path)
    raw_path.unlink()

summary = {}
for name in ('train', 'val'):
    token_count = 0
    rows = 0
    kept = 0
    response_ends = 0
    skipped_long = 0
    accepted_text = corpus / f'{name}.accepted.tmp'
    accepted_spans = corpus / f'{name}.accepted-spans.tmp'
    accepted_views = corpus / f'{name}.views.tmp'
    raw_tokens = corpus / f'{name}.tokens.raw.tmp'
    raw_keep = corpus / f'{name}.mask.raw.tmp'
    raw_windows = corpus / f'{name}.windows.raw.tmp'
    with (corpus / f'{name}.txt').open(encoding='utf8') as lines, \
         (corpus / f'{name}.spans.jsonl').open(encoding='utf8') as spans, \
         accepted_text.open('w', encoding='utf8') as text_sink, \
         accepted_spans.open('w', encoding='utf8') as span_sink, \
         accepted_views.open('w', encoding='utf8') as view_sink, \
         raw_tokens.open('wb') as token_sink, \
         raw_keep.open('wb') as keep_sink, \
         raw_windows.open('wb') as window_sink:
        os.chmod(accepted_text, 0o600)
        os.chmod(accepted_spans, 0o600)
        os.chmod(accepted_views, 0o600)
        for raw_path in (raw_tokens, raw_keep, raw_windows):
            os.chmod(raw_path, 0o600)
        while True:
            line = lines.readline()
            span_line = spans.readline()
            if not line and not span_line:
                break
            if not line or not span_line:
                raise SystemExit(f'{name} line/span count mismatch')
            span = json.loads(span_line)
            line = line.removesuffix('\n')
            body_start, body_end = span['bodyStart'], span['bodyEnd']
            encoded = line.encode('utf8')
            if not (0 <= body_start < body_end <= len(encoded)):
                raise SystemExit(f'invalid body span for {span["targetId"]}')
            proto = sp.encode(line, return_type='proto')
            piece_ids = [p.id for p in proto.pieces]
            if len(piece_ids) > args.context + 1:
                skipped_long += 1
                continue
            local_keep = []
            end_tokens = 0
            for p in proto.pieces:
                if (p.begin < body_start < p.end) or (p.begin < body_end < p.end):
                    raise SystemExit(f'token crosses persona mask boundary for {span["targetId"]}: {p.piece}')
                is_end = p.piece == '<|end|>' and p.begin == body_end and p.end == len(encoded)
                end_tokens += int(is_end)
                local_keep.append(int((p.begin >= body_start and p.end <= body_end) or is_end))
            if end_tokens != 1 or span.get('endLabel') != 'single_view_response_end':
                raise SystemExit(f'missing single-view response end for {span["targetId"]}')
            if not any(local_keep):
                raise SystemExit(f'empty target mask for {span["targetId"]}')
            if local_keep[0]:
                raise SystemExit(f'persona body starts at first token for {span["targetId"]}')
            first = local_keep.index(1)
            last = len(local_keep) - 1 - local_keep[::-1].index(1)
            if any(not value for value in local_keep[first:last + 1]):
                raise SystemExit(f'non-contiguous persona body for {span["targetId"]}')
            start = token_count
            view_sink.write(json.dumps({**span, 'tokenStart': start,
                'tokenLength': len(piece_ids), 'targetStart': start + first,
                'targetEnd': start + last + 1}, ensure_ascii=False) + '\n')
            np.asarray(piece_ids, dtype=np.uint16).tofile(token_sink)
            keep_sink.write(bytes(local_keep))
            window_sink.write(struct.pack('<qq', start, len(piece_ids)))
            token_count += len(piece_ids)
            text_sink.write(line + '\n')
            span_sink.write(span_line)
            rows += 1
            kept += sum(local_keep)
            response_ends += end_tokens
    if not rows:
        raise SystemExit(f'{name} has no views within the {args.context + 1}-token context limit')
    save_streamed_array(raw_tokens, corpus / f'{name}.u16.npy', np.uint16, (token_count,))
    save_streamed_array(raw_keep, corpus / f'{name}.keep-mask.u8.npy', np.uint8, (token_count,))
    save_streamed_array(raw_windows, corpus / f'{name}.windows.npy', np.int64, (rows, 2))
    os.replace(accepted_text, corpus / f'{name}.txt')
    os.replace(accepted_spans, corpus / f'{name}.spans.jsonl')
    os.replace(accepted_views, corpus / f'{name}.views.jsonl')
    os.chmod(corpus / f'{name}.u16.npy', 0o600)
    os.chmod(corpus / f'{name}.keep-mask.u8.npy', 0o600)
    os.chmod(corpus / f'{name}.windows.npy', 0o600)
    summary[name] = {'views': rows, 'tokens': token_count, 'personaBodyTokens': kept - response_ends,
                     'responseEndTokens': response_ends,
                     'overContextSkipped': skipped_long}

stats_path = corpus / 'stats.json'
stats = json.loads(stats_path.read_text(encoding='utf8'))
stats['tokenization'] = {'vocabSize': sp.get_piece_size(), 'context': args.context, **summary}
stats_path.write_text(json.dumps(stats, ensure_ascii=False, indent=2) + '\n', encoding='utf8')
print(json.dumps(stats['tokenization'], ensure_ascii=False))
