"""Build private, anonymous external PT views with an existing episode tokenizer.

No synthetic reply edges.  The only supervision is each real turn's body and its
single response end.  Input dialogue/thread identity is the split unit.
"""
import argparse
from array import array
from collections import Counter
import hashlib
import json
import os
from pathlib import Path
import re
import shutil

import numpy as np
import sentencepiece as spm

ROLE = [f'<|{c}|>' for c in 'abcdefgh']
STAGE = re.compile(r'[(（][^)）\n]*[)）]?')
OOC = re.compile(r'^[(（]\s*/')
CODE = re.compile(r'```[a-zA-Z0-9+#-]*\n?([\s\S]*?)```')
RULES = [
    (re.compile(r'<\|([^|>]{0,40})\|>'), r'<\1>'),
    (re.compile(r'<\|'), '<'),
    (re.compile(r'https?://\S+'), '<url>'),
    (re.compile(r'<a?:([a-zA-Z0-9_]{2,32}):\d{15,25}>'), r':\1:'),
    (re.compile(r'<@[!&]?\d{15,25}>'), '<mention>'),
    (re.compile(r'<#\d{15,25}>'), '<channel>'),
    (re.compile(r'<t:\d+(?::[tTdDfFR])?>'), '<time>'),
    (re.compile(r'@everyone|@here'), '<mention>'),
    (re.compile(r'\r\n|[\n\r\v\f\u0085\u2028\u2029]'), '<nl>'),
]


def message_text(value):
    text = CODE.sub(lambda m: '<code>' + m.group(1) + '</code>', str(value or ''))
    for pattern, replacement in RULES:
        text = pattern.sub(replacement, text)
    return text.strip() or '<file>'


def chosen(key, rate):
    n = int.from_bytes(hashlib.sha256(key.encode()).digest()[:8], 'big')
    return n / (1 << 64) < rate


def convert_binary(raw_path, out_path, shape, dtype):
    target = np.lib.format.open_memmap(out_path, mode='w+', dtype=dtype, shape=shape)
    with raw_path.open('rb') as source:
        flat = target.reshape(-1)
        offset = 0
        while offset < flat.size:
            block = np.fromfile(source, dtype=dtype, count=min(1_000_000, flat.size - offset))
            if not len(block):
                raise RuntimeError(f'short binary cache: {raw_path}')
            flat[offset:offset + len(block)] = block
            offset += len(block)
        if source.read(1):
            raise RuntimeError(f'extra binary cache: {raw_path}')
    target.flush()
    del target
    os.chmod(out_path, 0o600)
    raw_path.unlink()


class Sink:
    def __init__(self, output, stem, sp, context):
        self.output, self.stem, self.sp, self.context = output, stem, sp, context
        self.ids_path = output / f'{stem}.ids.tmp'
        self.mask_path = output / f'{stem}.mask.tmp'
        self.windows_path = output / f'{stem}.windows.tmp'
        self.ids = self.ids_path.open('wb')
        self.mask = self.mask_path.open('wb')
        self.windows = self.windows_path.open('wb')
        self.text = (output / f'{stem}.txt').open('w', encoding='utf8')
        self.meta = (output / f'{stem}.views.jsonl').open('w', encoding='utf8')
        for stream in (self.ids, self.mask, self.windows, self.text, self.meta):
            os.chmod(stream.name, 0o600)
        self.stats = Counter()

    def add(self, key, turns, roles, target_index):
        """Return true for a retained whole view; trim only oldest context."""
        target_role = roles[turns[target_index][0]]
        body = turns[target_index][1]
        target = target_role + '<|body|>' + body + '<|end|>'
        # A single overly long response is a dropped view, never a truncated target.
        for first in range(max(0, target_index - 8), target_index + 1):
            preceding = ''.join(f'm{i} {roles[author]}<|body|>{content}'
                                for i, (author, content) in enumerate(turns[first:target_index]))
            prefix = '<|cx|><|conv|>' + preceding + target_role + '<|body|>'
            line = prefix + body + '<|end|>'
            proto = self.sp.encode(line, return_type='proto')
            if len(proto.pieces) <= self.context + 1:
                break
        else:
            self.stats['overContextDropped'] += 1
            return False
        begin = len(prefix.encode('utf8'))
        end = begin + len(body.encode('utf8'))
        encoded_size = len(line.encode('utf8'))
        flags = []
        end_count = 0
        for piece in proto.pieces:
            if piece.begin < begin < piece.end or piece.begin < end < piece.end:
                raise RuntimeError('token crossed target boundary')
            is_end = piece.piece == '<|end|>' and piece.begin == end and piece.end == encoded_size
            end_count += is_end
            flags.append(int((piece.begin >= begin and piece.end <= end) or is_end))
        if end_count != 1 or not any(flags[1:]) or flags[0]:
            raise RuntimeError('invalid response/end loss mask')
        ids = array('H', (p.id for p in proto.pieces))
        if max(ids) > 65535:
            raise RuntimeError('token id exceeds uint16')
        start = self.stats['tokens']
        ids.tofile(self.ids)
        array('B', flags).tofile(self.mask)
        array('q', (start, len(ids))).tofile(self.windows)
        self.text.write(line + '\n')
        self.meta.write(json.dumps({'sourceKeyHash': hashlib.sha256(key.encode()).hexdigest(),
                                    'targetTurn': target_index, 'contextTurns': target_index - first,
                                    'tokenStart': start, 'tokenLength': len(ids),
                                    'targetTokenStart': start + flags.index(1)},
                                   separators=(',', ':')) + '\n')
        self.stats['tokens'] += len(ids)
        self.stats['keptTokens'] += sum(flags)
        self.stats['responseEnds'] += 1
        self.stats['views'] += 1
        return True

    def finish(self):
        for stream in (self.ids, self.mask, self.windows, self.text, self.meta):
            stream.close()
        if self.stats['views']:
            convert_binary(self.ids_path, self.output / f'{self.stem}.u16.npy',
                           (self.stats['tokens'],), np.uint16)
            convert_binary(self.mask_path, self.output / f'{self.stem}.keep-mask.u8.npy',
                           (self.stats['tokens'],), np.uint8)
            convert_binary(self.windows_path, self.output / f'{self.stem}.windows.npy',
                           (self.stats['views'], 2), np.int64)
        else:
            for path in (self.ids_path, self.mask_path, self.windows_path):
                path.unlink()
        return dict(self.stats)


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--evex-corpus', required=True, type=Path)
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--open2ch', required=True, type=Path)
    parser.add_argument('--roleplay', required=True, type=Path)
    parser.add_argument('--context', type=int, default=1024)
    parser.add_argument('--external-val-fraction', type=float, default=0.0)
    parser.add_argument('--live-chars', type=int, default=12_000_000)
    parser.add_argument('--vip-chars', type=int, default=12_000_000)
    parser.add_argument('--news-chars', type=int, default=400_000)
    parser.add_argument('--rp-chars', type=int, default=12_000_000)
    parser.add_argument('--live-rate', type=float, default=0.65)
    parser.add_argument('--vip-rate', type=float, default=0.95)
    parser.add_argument('--news-rate', type=float, default=1.0)
    parser.add_argument('--rp-rate', type=float, default=0.25)
    parser.add_argument('--max-post-chars', type=int, default=600)
    args = parser.parse_args()
    if args.context < 16 or not 0 <= args.external_val_fraction < 1 or args.max_post_chars < 1:
        parser.error('invalid context, val fraction, or post cap')
    if any(not 0 <= rate <= 1 for rate in (args.live_rate, args.vip_rate, args.news_rate, args.rp_rate)):
        parser.error('rates must be in [0,1]')
    if any(cap < 0 for cap in (args.live_chars, args.vip_chars, args.news_chars, args.rp_chars)):
        parser.error('char caps must be nonnegative')
    return args


def main():
    args = parse_args()
    if args.output.exists() and any(args.output.iterdir()):
        raise SystemExit('output directory must be empty')
    args.output.mkdir(parents=True, mode=0o700, exist_ok=True)
    os.chmod(args.output, 0o700)
    model = args.evex_corpus / 'tok.model'
    if not model.is_file():
        raise SystemExit('existing Evex tok.model required')
    sp = spm.SentencePieceProcessor(model_file=str(model))
    for symbol in ('<|cx|>', '<|conv|>', '<|body|>', '<|end|>', *ROLE, '<|z|>'):
        if len(sp.encode(symbol, out_type=int)) != 1:
            raise SystemExit(f'Evex tokenizer lacks atomic token: {symbol}')
    if sp.get_piece_size() > 65535:
        raise SystemExit('tokenizer exceeds uint16')
    shutil.copyfile(model, args.output / 'tok.model')
    os.chmod(args.output / 'tok.model', 0o600)
    for name in ('val.u16.npy', 'val.keep-mask.u8.npy', 'val.windows.npy'):
        source = args.evex_corpus / name
        if not source.is_file():
            raise SystemExit(f'Evex validation array missing: {name}')
        shutil.copyfile(source, args.output / name)
        os.chmod(args.output / name, 0o600)
    sinks = {'train': Sink(args.output, 'pretrain', sp, args.context)}
    if args.external_val_fraction:
        sinks['val'] = Sink(args.output, 'external-val', sp, args.context)
    sources = {
        'livejupiter': (args.live_chars, args.live_rate),
        'news4vip': (args.vip_chars, args.vip_rate),
        'newsplus': (args.news_chars, args.news_rate),
        'roleplay': (args.rp_chars, args.rp_rate),
    }
    report = {source: Counter() for source in sources}
    digests = {}
    for file_kind, path in (('open2ch', args.open2ch), ('roleplay', args.roleplay)):
        digest = hashlib.sha256()
        with path.open('rb') as stream:
            for line_no, raw_line in enumerate(stream, 1):
                digest.update(raw_line)
                row = json.loads(raw_line)
                source = str(row.get('board', '')) if file_kind == 'open2ch' else 'roleplay'
                if source not in sources:
                    continue
                stat = report[source]
                stat['readDialogues'] += 1
                key = (f'{file_kind}:{source}:{line_no}' if file_kind == 'open2ch'
                       else f'roleplay:roleplay:{row["id"]}')
                if file_kind == 'open2ch':
                    raw_posts = [(str(p.get('speaker')), p.get('content')) for p in row.get('posts', [])]
                else:
                    raw_posts = [(str(p.get('poster')), p.get('post_content')) for p in row.get('posts', [])]
                if len(raw_posts) < 4:
                    stat['underFourDropped'] += 1
                    continue
                cap, rate = sources[source]
                if not chosen('select:' + key, rate):
                    stat['hashRejected'] += 1
                    continue
                posts = []
                for author, content in raw_posts:
                    if file_kind == 'roleplay':
                        content = '\n'.join(STAGE.sub('', segment) for segment in str(content or '').splitlines()
                                            if not OOC.match(segment.strip()))
                    normalized = message_text(content)
                    if normalized == '<file>':
                        stat['emptyPostDropped'] += 1
                    elif len(normalized) > args.max_post_chars:
                        stat['longPostDropped'] += 1
                    else:
                        posts.append((author, normalized))
                if len(posts) < 4:
                    stat['underFourAfterFilterDropped'] += 1
                    continue
                chars = sum(len(content) for _, content in posts)
                if stat['selectedChars'] + chars > cap:
                    stat['charCapDropped'] += 1
                    continue
                split = 'val' if args.external_val_fraction and chosen('val:' + key, args.external_val_fraction) else 'train'
                sink = sinks[split]
                stat['selectedDialogues'] += 1
                stat['selectedChars'] += chars
                stat['selectedPosts'] += len(posts)
                stat[f'{split}Dialogues'] += 1
                roles = {}
                for author, _ in posts:
                    if author not in roles:
                        roles[author] = ROLE[len(roles)] if len(roles) < len(ROLE) else '<|z|>'
                for turn in range(1, len(posts)):
                    if sink.add(key, posts, roles, turn):
                        stat['views'] += 1
                    else:
                        stat['overContextViewsDropped'] += 1
        digests[file_kind] = {'path': str(path.resolve()), 'sha256': digest.hexdigest(), 'bytes': path.stat().st_size}
    summary = {name: sink.finish() for name, sink in sinks.items()}
    if not summary['train'].get('views'):
        raise SystemExit('no PT views selected')
    manifest = {'format': 'anonymous_episode_pt_v1', 'tokenizerSha256': hashlib.sha256(model.read_bytes()).hexdigest(),
                'context': args.context, 'selection': {k: {'charCap': cap, 'hashRate': rate} for k, (cap, rate) in sources.items()},
                'externalValFraction': args.external_val_fraction, 'inputDigests': digests,
                'sourceStats': {k: dict(v) for k, v in report.items()}, 'outputStats': summary,
                'validation': 'Evex val arrays copied from evex-corpus; external-val files separate when requested',
                'replyEdges': 'none; source rows do not provide exact reply parents'}
    report_path = args.output / 'pretrain.report.json'
    report_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + '\n', encoding='utf8')
    os.chmod(report_path, 0o600)
    print(json.dumps({'outputStats': summary, 'sourceStats': manifest['sourceStats'],
                      'inputSha256': {k: v['sha256'] for k, v in digests.items()}}, ensure_ascii=False))


if __name__ == '__main__':
    main()
