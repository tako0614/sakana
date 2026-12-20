"""Token-weighted, separate body/END evaluation plus frozen observed contexts."""
import argparse
from collections import defaultdict
import json
from pathlib import Path
import random
import re

import sentencepiece as spm
import torch
import torch.nn.functional as F

from episode_prompt import verify_tokenizer
from episode_rl import finite, sha256
from model import Config, MicroLM


@torch.no_grad()
def run(checkpoint, expected, data, output, device):
    output.mkdir(exist_ok=False, parents=True)
    manifest = json.loads((data / 'manifest.json').read_text())
    for name, digest in manifest['files'].items():
        if sha256(data / name) != digest:
            raise ValueError(f'frozen evaluation input changed: {name}')
    if sha256(checkpoint) != expected:
        raise ValueError('checkpoint hash mismatch')
    blob = torch.load(checkpoint, map_location='cpu', weights_only=False)
    verify_tokenizer(blob, data / 'tok.model')
    if not finite(blob['model']):
        raise ValueError('nonfinite checkpoint')
    cfg = Config(**{k: v for k, v in blob['config'].items() if k in Config.__dataclass_fields__})
    model = MicroLM(cfg)
    model.load_state_dict(blob['model'], strict=True)
    model = model.to(device).eval()
    del blob
    sp = spm.SentencePieceProcessor(model_file=str(data / 'tok.model'))
    end = sp.piece_to_id('<|end|>')
    ban = torch.tensor([sp.piece_to_id(p) for p in ('<file>', '<url>', '<mention>', '<channel>', '<time>', '<|hi|>')
                        if sp.piece_to_id(p) != sp.unk_id()], device=device)
    results = {}
    for filename in ('probes', 'symbol-probes'):
        if not (data / f'{filename}.private.jsonl').exists():
            continue
        totals = defaultdict(lambda: dict(body_sum=0.0, body_tokens=0, end_sum=0.0, ends=0, views=0))
        rows = [json.loads(line) for line in (data / f'{filename}.private.jsonl').open()]
        for i, row in enumerate(rows):
            if row['source_split'] != 'val':
                raise ValueError('evaluation example not heldout')
            ids = torch.tensor(row['ids'], dtype=torch.long, device=device)
            logits, _ = model(ids[None, :-1])
            losses = F.cross_entropy(logits[0].float(), ids[1:], reduction='none')
            positions = torch.arange(1, len(ids), device=device)
            active = (positions >= row['response_start']) & ~torch.isin(ids[1:], ban)
            if 'keep' in row:
                active &= torch.tensor(row['keep'][1:], dtype=torch.bool, device=device)
            body, ending = active & (ids[1:] != end), active & (ids[1:] == end)
            entry = totals[row['persona']]
            entry['body_sum'] += float(losses[body].sum())
            entry['body_tokens'] += int(body.sum())
            entry['end_sum'] += float(losses[ending].sum())
            entry['ends'] += int(ending.sum())
            entry['views'] += 1
            if (i + 1) % 256 == 0:
                print(f'EVAL_PROGRESS {filename} {i + 1}/{len(rows)}', flush=True)
        for person, entry in totals.items():
            entry['body_nll'] = entry['body_sum'] / entry['body_tokens'] if entry['body_tokens'] else None
            entry['end_nll'] = entry['end_sum'] / entry['ends'] if entry['ends'] else None
            entry['sufficient'] = entry['views'] >= 32 and entry['body_tokens'] >= 256
        bodies = [v['body_nll'] for v in totals.values() if v['body_nll'] is not None]
        results[filename] = dict(personas=dict(totals), macro_body_nll=sum(bodies) / len(bodies) if bodies else None,
                                body_nll=sum(v['body_sum'] for v in totals.values()) / max(1, sum(v['body_tokens'] for v in totals.values())),
                                end_nll=sum(v['end_sum'] for v in totals.values()) / max(1, sum(v['ends'] for v in totals.values())))
    samples = []
    for row in map(json.loads, (data / 'generations.private.jsonl').read_text().splitlines()):
        prefix = row['ids'][:row['response_start']]
        for seed in row['seeds']:
            random.seed(seed)
            torch.manual_seed(seed)
            ids = torch.tensor([prefix], device=device)
            result = model.generate(ids, max_new_tokens=min(80, cfg.context - len(prefix)),
                                    temperature=0.8, top_k=40, stop_id=end)
            generated = result[0, len(prefix):].tolist()
            body = [i for i in generated if i != end]
            trigrams = [tuple(body[i:i+3]) for i in range(max(0, len(body)-2))]
            repeated = 1 - len(set(trigrams)) / len(trigrams) if trigrams else 0
            samples.append(dict(id=f'{row["id"]}-{seed}', context_id=row['id'], seed=seed,
                                persona=row['persona'], prefix=row.get('prefix', sp.decode(prefix)),
                                observed=row.get('observed'), response=sp.decode(generated), ids=generated,
                                ended=bool(generated and generated[-1] == end),
                                empty_body=not body, repeated_trigram_fraction=repeated,
                                category=row.get('category')))
    report = dict(checkpoint_sha256=expected, evaluation_manifest_sha256=sha256(data / 'manifest.json'),
                  results=results, generation_conditions=len(samples),
                  empty_responses=sum(r['empty_body'] for r in samples),
                  repeated_responses=sum(r['repeated_trigram_fraction'] >= 0.2 for r in samples),
                  ended_responses=sum(r['ended'] for r in samples), status='AI_review_pending', adopted=False)
    if not finite(report):
        raise ValueError('nonfinite evaluation result')
    (output / 'metrics.json').write_text(json.dumps(report, indent=2) + '\n')
    (output / 'samples.private.jsonl').write_text(''.join(json.dumps(r, ensure_ascii=False) + '\n' for r in samples))
    print('NEXT_RUN_EVALUATION_COMPLETE_AI_REVIEW_PENDING', flush=True)
    return report


if __name__ == '__main__':
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--checkpoint', type=Path, required=True)
    p.add_argument('--sha256', required=True)
    p.add_argument('--data', type=Path, required=True)
    p.add_argument('--out', type=Path, required=True)
    p.add_argument('--device', choices=['cpu', 'cuda'], default='cpu')
    a = p.parse_args()
    torch.set_num_threads(4)
    run(a.checkpoint, a.sha256, a.data, a.out, a.device)
