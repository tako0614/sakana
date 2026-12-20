"""Freeze v16 persona probes/generations and remove END-only SFT teachers.

Input token streams stay unchanged: filtered views remain available as context.
All private evaluation examples come from the existing heldout split.
"""
import argparse
from collections import Counter, defaultdict
import hashlib
import json
import os
from pathlib import Path
import re
import shutil

import numpy as np
import sentencepiece as spm

MASKED = ('<file>', '<url>', '<mention>', '<channel>', '<time>', '<|hi|>')


def sha(path):
    with Path(path).open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def rank(row):
    return hashlib.sha256(('luna-v16-eval:' + row['targetId']).encode()).hexdigest()


def body_count(tokens, row, banned):
    body = tokens[row['targetStart']:row['targetEnd'] - 1]
    return int(np.count_nonzero(~np.isin(body, banned)))


def choose_probes(rows, limit=32):
    # Round-robin across length/reply strata; prefer different episodes first.
    strata = defaultdict(list)
    for row in sorted(rows, key=rank):
        n = row['effective_body_tokens']
        strata[(0 if n <= 4 else 1 if n <= 15 else 2 if n <= 63 else 3,
                row['parentState'] != 'none')].append(row)
    picked, used_ids, used_episodes = [], set(), set()
    for distinct in (True, False):
        while len(picked) < limit:
            changed = False
            for key in sorted(strata):
                row = next((r for r in strata[key] if r['targetId'] not in used_ids and
                            (not distinct or r['episode'] not in used_episodes)), None)
                if row is None:
                    continue
                picked.append(row)
                used_ids.add(row['targetId'])
                used_episodes.add(row['episode'])
                changed = True
                if len(picked) == limit:
                    break
            if not changed:
                break
    return picked


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--corpus', type=Path, required=True)
    p.add_argument('--episodes', type=Path, required=True)
    p.add_argument('--old-eval', type=Path, required=True)
    p.add_argument('--out', type=Path, required=True)
    p.add_argument('--sft-out', type=Path, required=True)
    p.add_argument('--evaluation-only', action='store_true')
    args = p.parse_args()
    os.umask(0o077)
    args.out.mkdir(exist_ok=False)
    if not args.evaluation_only:
        args.sft_out.mkdir(exist_ok=False)
    sp = spm.SentencePieceProcessor(model_file=str(args.corpus / 'tok.model'))
    banned = np.asarray([sp.piece_to_id(x) for x in MASKED if sp.piece_to_id(x) != sp.unk_id()])
    old_components = {json.loads(line)['component'] for line in
                      (args.old_eval / 'trajectories.private.jsonl').open()}
    episode_components = {}
    for line in args.episodes.open():
        row = json.loads(line)
        if row['split'] == 'val':
            episode_components[int(row['id'].removeprefix('episode-'))] = row['component']
    tokens = np.load(args.corpus / 'train.u16.npy', mmap_mode='r')
    windows = np.load(args.corpus / 'train.windows.npy', mmap_mode='r')
    before, after, dropped = Counter(), Counter(), Counter()
    selected = []
    with (Path(os.devnull) if args.evaluation_only else args.sft_out / 'train.views.jsonl').open('w') as output:
        for i, line in enumerate((args.corpus / 'train.views.jsonl').open()):
            row = json.loads(line)
            if windows[i].tolist() != [row['tokenStart'], row['tokenLength']]:
                raise ValueError('view/window alignment mismatch')
            before[row['persona']] += 1
            if not body_count(tokens, row, banned):
                dropped[row['persona']] += 1
                continue
            after[row['persona']] += 1
            selected.append(i)
            output.write(line)
    if not before or before.keys() != after.keys():
        raise ValueError('filter removed a persona')
    if not args.evaluation_only:
        np.save(args.sft_out / 'train.windows.npy', windows[selected])
    for name in ('train.u16.npy', 'train.keep-mask.u8.npy', 'val.u16.npy',
                 'val.keep-mask.u8.npy', 'val.windows.npy', 'tok.model'):
        if not args.evaluation_only:
            os.link(args.corpus / name, args.sft_out / name)
    filter_report = dict(format='nonempty_body_sft_v1', before=dict(before), after=dict(after),
                         removed=dict(dropped), removed_views=sum(dropped.values()),
                         retained_views=len(selected), personas=len(after),
                         context_tokens_unchanged=True,
                         files={p.name: sha(p) for p in args.sft_out.iterdir()})
    if not args.evaluation_only:
        (args.sft_out / 'filter-report.json').write_text(json.dumps(filter_report, indent=2) + '\n')
    tokens = np.load(args.corpus / 'val.u16.npy', mmap_mode='r')
    by_persona, symbols = defaultdict(list), defaultdict(list)
    eligible = []
    for line in (args.corpus / 'val.views.jsonl').open():
        row = json.loads(line)
        component = episode_components[row['episode']]
        if component in old_components or row['tokenLength'] > 1024:
            continue
        row['component'] = component
        row['effective_body_tokens'] = body_count(tokens, row, banned)
        (by_persona if row['effective_body_tokens'] else symbols)[row['persona']].append(row)
        if (16 <= row['targetStart'] - row['tokenStart'] <= 432 and
                1 <= row['effective_body_tokens'] <= 80 and row['tokenLength'] <= 512):
            eligible.append(row)

    def materialize(row):
        start, length = row['tokenStart'], row['tokenLength']
        ids = tokens[start:start + length].astype(int).tolist()
        response_start = row['targetStart'] - start
        if not 1 <= response_start < len(ids) or ids[-1] != sp.piece_to_id('<|end|>'):
            raise ValueError('invalid heldout target boundary')
        return dict(persona=row['persona'], target_id=row['targetId'], episode=row['episode'],
                    component=row['component'], source_split='val', ids=ids,
                    response_start=response_start, parent_state=row['parentState'],
                    effective_body_tokens=row['effective_body_tokens'])

    probes = [materialize(r) for person in sorted(by_persona) for r in choose_probes(by_persona[person])]
    symbol_probes = [materialize(r) for person in sorted(symbols) for r in sorted(symbols[person], key=rank)[:8]]
    # These are sampling strata, not automated claims that a reply is funny.
    categories = [('technical', 5), ('joke', 5), ('consecutive', 5),
                  ('explicit_reply', 6), ('acknowledgment', 6), ('short_reply', 5)]
    generations, used_components, used_people = [], set(), Counter()
    prepared = []
    for row in sorted(eligible, key=rank):
        item = materialize(row)
        item['prefix'] = sp.decode(item['ids'][:item['response_start']])
        item['observed'] = sp.decode(item['ids'][item['response_start']:-1])
        if ('One message removed' in item['prefix'] or
                re.search(r'(.)\1{11,}', item['observed']) or
                not re.search(r'[ぁ-んァ-ン一-龥]', item['observed']) or
                any(p in item['observed'] for p in MASKED) or
                re.search(r'<\|re\|>unknown<\|body\|>$', item['prefix'])):
            continue
        headers = list(re.finditer(r'(m\d+) <\|(?:s\d+|[a-z])\|>(?:<\|re\|>(?:m\d+|unknown))?<\|body\|>', item['prefix']))
        target_header = re.search(r'<\|s\d+\|>(?:<\|re\|>(?:m\d+|unknown))?<\|body\|>$', item['prefix'])
        contexts = {h[1]: item['prefix'][h.end():headers[j+1].start() if j+1<len(headers) else target_header.start()]
                    for j,h in enumerate(headers)}
        if len(re.sub(r'<[^>]+>', '', ''.join(list(contexts.values())[-2:])).strip()) < 6:
            continue
        reply = re.search(r'<\|re\|>(m\d+)<\|body\|>$', item['prefix'])
        if reply:
            parent = contexts.get(reply[1], '')
            if len(re.sub(r'<[^>]+>', '', parent).strip()) < 2:
                continue
        prepared.append(item)
    for category, amount in categories:
        candidates = []
        for item in prepared:
            prefix, body = item['prefix'], item['observed']
            speakers = re.findall(r'<\|s\d+\|>', prefix)
            matches = dict(
                technical=bool(re.search(r'GPU|CPU|API|バグ|コード|サーバ|モデル|学習|実装|[Pp]ython|[Gg]it', prefix)),
                joke=bool(re.search(r'笑|草|[wｗ]{2,}|爆笑|ネタ', prefix + body)),
                consecutive=len(speakers) >= 2 and speakers[-2:] == [item['persona']] * 2,
                explicit_reply=item['parent_state'] != 'none',
                acknowledgment=item['effective_body_tokens'] <= 12 and bool(re.match(r'^(なるほど|そう[なんだでかやね！!。 ]|うん|確かに|わかる|ありがと|おけ|了解)', body)),
                short_reply=item['effective_body_tokens'] <= 4)
            if matches[category]:
                candidates.append(item)
        for _ in range(amount):
            available = [r for r in candidates if r['component'] not in used_components]
            if not available:
                raise ValueError(f'not enough heldout contexts for {category}')
            chosen = min(available, key=lambda r: used_people[r['persona']])
            used_components.add(chosen['component'])
            used_people[chosen['persona']] += 1
            generations.append(dict(chosen, category=category, id=f'new-{len(generations):02d}',
                                    seeds=[716 + len(generations) * 7, 717 + len(generations) * 7]))
    for name, rows in [('probes', probes), ('symbol-probes', symbol_probes), ('generations', generations)]:
        (args.out / f'{name}.private.jsonl').write_text(''.join(json.dumps(r, ensure_ascii=False) + '\n' for r in rows))
    shutil.copyfile(args.corpus / 'tok.model', args.out / 'tok.model')
    counts = Counter(r['persona'] for r in probes)
    body_counts = Counter()
    for row in probes:
        body_counts[row['persona']] += row['effective_body_tokens']
    coverage = {person: dict(views=counts[person], body_tokens=body_counts[person],
                            sufficient=counts[person] >= 32 and body_counts[person] >= 256)
                for person in before}
    report = dict(schema=1, selection_seed='luna-v16-eval', probe_views=len(probes),
                  symbol_probe_views=len(symbol_probes), generation_contexts=len(generations),
                  generation_conditions=64, coverage=coverage,
                  excluded_old_rl_components=len(old_components),
                  limitation='existing source-component holdout, not a new independent temporal test',
                  thresholds=dict(macro_body_nll_delta=0.15, person_body_nll_delta=0.5,
                                  context_score_2_minimum=32, ai_evaluation=True),
                  files={p.name: sha(p) for p in args.out.iterdir()})
    (args.out / 'manifest.json').write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps(dict(filtered_train_views=len(selected), removed=sum(dropped.values()),
                          personas=len(after), probes=len(probes), probe_personas=len(counts),
                          sufficient_personas=sum(v['sufficient'] for v in coverage.values()),
                          generations=len(generations))))


if __name__ == '__main__':
    main()
