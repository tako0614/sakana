"""Build anonymous, non-overlapping conversation LM windows for continued PT.

Uses the existing tokenizer and the previous source-key validation split. Every
retained body and turn end receives loss; synthetic speaker/position headers do
not. No Evex private messages or inferred reply edges are added to this corpus.
"""
import argparse
from array import array
from collections import Counter
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil

import numpy as np
import sentencepiece as spm

spec = importlib.util.spec_from_file_location('episode_builder', Path(__file__).with_name('build-episode-pretrain.py'))
episode = importlib.util.module_from_spec(spec)
spec.loader.exec_module(episode)


def sha(path):
    h = hashlib.sha256()
    with Path(path).open('rb') as f:
        for block in iter(lambda: f.read(8 << 20), b''):
            h.update(block)
    return h.hexdigest()


def windows(sp, posts, context):
    prefix = sp.encode('<|cx|><|conv|>')
    end = sp.piece_to_id('<|end|>')
    roles, ids, keep, bodies = {}, list(prefix), [0] * len(prefix), 0
    for author, body in posts:
        if author not in roles:
            roles[author] = episode.ROLE[len(roles)] if len(roles) < 8 else '<|z|>'
        header = sp.encode(roles[author] + '<|body|>')
        content = sp.encode(body)
        # Preserve a complete body; never silently truncate a target.
        if not content or len(prefix) + len(header) + len(content) + 1 > context + 1:
            continue
        if len(ids) + len(header) + len(content) + 1 > context + 1:
            yield ids, keep, bodies
            ids, keep, bodies = list(prefix), [0] * len(prefix), 0
        ids.extend(header + content + [end])
        keep.extend([0] * len(header) + [1] * (len(content) + 1))
        bodies += 1
    if bodies:
        yield ids, keep, bodies


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--tokenizer', type=Path, required=True)
    p.add_argument('--open2ch', type=Path, required=True)
    p.add_argument('--roleplay', type=Path, required=True)
    p.add_argument('--previous-corpus', type=Path, required=True)
    p.add_argument('--out', type=Path, required=True)
    p.add_argument('--context', type=int, default=1024)
    p.add_argument('--live-chars', type=int, default=24_000_000)
    p.add_argument('--vip-chars', type=int, default=24_000_000)
    p.add_argument('--news-chars', type=int, default=400_000)
    p.add_argument('--rp-chars', type=int, default=16_000_000)
    p.add_argument('--exclude-dense-corpus', type=Path)
    p.add_argument('--min-document-chars', type=int, default=0)
    p.add_argument('--min-longest-body-chars', type=int, default=0)
    args = p.parse_args()
    if args.out.exists() or args.context < 16:
        p.error('new output directory and context >= 16 required')
    args.out.mkdir(parents=True, mode=0o700)
    os.umask(0o077)
    sp = spm.SentencePieceProcessor(model_file=str(args.tokenizer))
    if sp.get_piece_size() > 65535:
        raise ValueError('uint16 tokenizer required')
    for piece in ('<|cx|>', '<|conv|>', '<|body|>', '<|end|>', '<|z|>', *episode.ROLE):
        if sp.encode(piece) != [sp.piece_to_id(piece)] or sp.piece_to_id(piece) == sp.unk_id():
            raise ValueError('missing atomic control token')
    old_report = json.loads((args.previous_corpus / 'pretrain.report.json').read_text())
    if old_report['tokenizerSha256'] != sha(args.tokenizer):
        raise ValueError('previous tokenizer mismatch')
    if old_report['externalValFraction'] != 0.02:
        raise ValueError('previous split must be the pinned 2 percent split')
    old_train_keys = {json.loads(line)['sourceKeyHash']
                      for line in (args.previous_corpus / 'pretrain.views.jsonl').open()}
    old_val_keys = {json.loads(line)['sourceKeyHash']
                    for line in (args.previous_corpus / 'external-val.views.jsonl').open()}
    if old_train_keys & old_val_keys:
        raise ValueError('previous source split overlaps')
    old_keys = old_train_keys | old_val_keys
    excluded_keys, excluded_windows = set(), set()
    if args.exclude_dense_corpus:
        # Also exclude initial reply-only PT sources, not just the last dense run.
        excluded_keys.update(old_keys)
        for stem in ('pretrain', 'val'):
            for line in (args.exclude_dense_corpus / f'{stem}.provenance.private.jsonl').open():
                item = json.loads(line)
                excluded_keys.add(item['source_key_sha256'])
                excluded_windows.add(item['window_sha256'])
    caps = dict(zip(('livejupiter', 'news4vip', 'newsplus', 'roleplay'),
                    (args.live_chars, args.vip_chars, args.news_chars, args.rp_chars)))
    if min(caps.values()) < 0:
        raise ValueError('negative character cap')
    counts = {k: Counter() for k in caps}
    documents, duplicate_conflicts = {}, set()
    for kind, source in (('open2ch', args.open2ch), ('roleplay', args.roleplay)):
        if sha(source) != old_report['inputDigests'][kind]['sha256']:
            raise ValueError('raw source changed; stable line-based split no longer valid')
        with source.open() as f:
            for line_no, line in enumerate(f, 1):
                row = json.loads(line)
                board = row.get('board') if kind == 'open2ch' else 'roleplay'
                if board not in caps or counts[board]['selected_chars'] >= caps[board]:
                    continue
                key = f'open2ch:{board}:{line_no}' if kind == 'open2ch' else f'roleplay:roleplay:{row["id"]}'
                key_hash = hashlib.sha256(key.encode()).hexdigest()
                split = 'val' if episode.chosen('val:' + key, 0.02) else 'train'
                if key_hash in (old_train_keys if split == 'val' else old_val_keys):
                    raise ValueError('source moved across the previous validation split')
                if key_hash in excluded_keys:
                    counts[board]['previous_source_skipped'] += 1
                    continue
                posts = []
                for post in row.get('posts', []):
                    author = str(post.get('speaker') if kind == 'open2ch' else post.get('poster'))
                    body = post.get('content') if kind == 'open2ch' else post.get('post_content')
                    if kind == 'roleplay':
                        body = '\n'.join(episode.STAGE.sub('', part) for part in str(body or '').splitlines()
                                         if not episode.OOC.match(part.strip()))
                    body = episode.message_text(body)
                    if body == '<file>' or len(body) < 2 or len(body) > 2000:
                        counts[board]['filtered_posts'] += 1
                        continue
                    posts.append((author, body))
                if len(posts) < 2:
                    continue
                chars = sum(len(body) for _, body in posts)
                if chars < args.min_document_chars or max(len(body) for _, body in posts) < args.min_longest_body_chars:
                    counts[board]['short_document_skipped'] += 1
                    continue
                if counts[board]['selected_chars'] + chars > caps[board]:
                    continue
                # Content dedup does not reveal source account identifiers.
                digest = hashlib.sha256(json.dumps([body for _, body in posts], ensure_ascii=False).encode()).hexdigest()
                if digest in documents:
                    counts[board]['duplicate_documents'] += 1
                    if documents[digest]['split'] != split:
                        duplicate_conflicts.add(digest)
                    continue
                documents[digest] = dict(split=split, key=key_hash, posts=posts, source=board)
                counts[board]['selected_chars'] += chars
    shutil.copyfile(args.tokenizer, args.out / 'tok.model')
    report = dict(format='dense_anonymous_conversation_lm_v1', context=args.context,
                  tokenizer_sha256=sha(args.tokenizer), previous_report_sha256=sha(args.previous_corpus / 'pretrain.report.json'),
                  source_split='same source-key sha256 2% holdout as initial PT',
                  objective='all retained bodies and each turn end; headers masked; causal attention',
                  overlapping_context_windows=False, reply_edges='none invented',
                  cross_split_duplicate_documents_dropped=len(duplicate_conflicts),
                  excluded_previous_sources=len(excluded_keys),
                  excluded_previous_windows=len(excluded_windows),
                  selection=dict(min_document_chars=args.min_document_chars,
                                 min_longest_body_chars=args.min_longest_body_chars,
                                 character_caps=caps),
                  source_stats={k: dict(v) for k, v in counts.items()}, splits={})
    for split, stem in (('train', 'pretrain'), ('val', 'val')):
        stats = Counter()
        temporary = [args.out / f'{stem}.{ext}.tmp' for ext in ('ids', 'keep', 'windows')]
        with temporary[0].open('wb') as out_ids, temporary[1].open('wb') as out_keep, temporary[2].open('wb') as out_windows, (args.out / f'{stem}.provenance.private.jsonl').open('w') as provenance:
            seen_windows = set()
            for digest, doc in documents.items():
                if doc['split'] != split or digest in duplicate_conflicts:
                    continue
                retained = 0
                for ids, keep, bodies in windows(sp, doc['posts'], args.context):
                    encoded = array('H', ids)
                    window_hash = hashlib.sha256(encoded.tobytes()).hexdigest()
                    if window_hash in seen_windows or window_hash in excluded_windows:
                        stats['duplicate_windows_dropped'] += 1
                        continue
                    seen_windows.add(window_hash)
                    encoded.tofile(out_ids)
                    array('B', keep).tofile(out_keep)
                    array('q', (stats['tokens'], len(ids))).tofile(out_windows)
                    provenance.write(json.dumps(dict(source_key_sha256=doc['key'], window_sha256=window_hash,
                                                    source=doc['source'], offset=stats['tokens'], length=len(ids))) + '\n')
                    stats.update(tokens=len(ids), loss_tokens=sum(keep), views=1, bodies=bodies)
                    retained += 1
                if retained:
                    stats['documents'] += 1
                    stats['previously_selected_documents' if doc['key'] in old_keys else 'new_documents'] += 1
        if not stats['views']:
            raise ValueError('empty split')
        for raw, suffix, shape, dtype in zip(temporary, ('u16', 'keep-mask.u8', 'windows'),
                                             ((stats['tokens'],), (stats['tokens'],), (stats['views'], 2)),
                                             (np.uint16, np.uint8, np.int64)):
            episode.convert_binary(raw, args.out / f'{stem}.{suffix}.npy', shape, dtype)
        report['splits'][split] = dict(stats)
        print(json.dumps({split: dict(stats)}), flush=True)
    # Remove exact train/validation window overlap before allowing this corpus to launch.
    train_hashes = {json.loads(line)['window_sha256'] for line in (args.out / 'pretrain.provenance.private.jsonl').open()}
    val_rows = [json.loads(line) for line in (args.out / 'val.provenance.private.jsonl').open()]
    selected = [i for i, row in enumerate(val_rows) if row['window_sha256'] not in train_hashes]
    if not selected:
        raise ValueError('no validation windows survive exact-match removal')
    val_windows = np.load(args.out / 'val.windows.npy')
    np.save(args.out / 'val.windows.npy', val_windows[selected])
    report['splits']['val']['active_views'] = len(selected)
    report['splits']['val']['train_overlap_windows_removed'] = len(val_rows) - len(selected)
    report['files'] = {path.name: sha(path) for path in args.out.glob('*.npy')}
    report['files']['tok.model'] = sha(args.out / 'tok.model')
    (args.out / 'dense-pretrain-report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')


if __name__ == '__main__':
    main()
