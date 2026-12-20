"""Compare a completed foundation/SFT candidate with the preserved v13 SFT.

Uses the exact heldout persona views and generation seeds of the earlier pilot.
Outputs a blinded private review; loss improvement alone never adopts a model.
"""
import argparse
import collections
import json
from pathlib import Path
import random

import sentencepiece as spm
import torch

from episode_prompt import verify_tokenizer
from episode_rl import finite, load_labeled, response_statistics, sha256
from model import Config, MicroLM


@torch.no_grad()
def evaluate(checkpoint, checksum, data, device):
    if sha256(checkpoint) != checksum:
        raise ValueError('checkpoint hash mismatch')
    blob = torch.load(checkpoint, map_location='cpu', weights_only=False)
    if not finite(blob['model']):
        raise ValueError('nonfinite model')
    verify_tokenizer(blob, data / 'tok.model')
    cfg = Config(**{k: v for k, v in blob['config'].items() if k in Config.__dataclass_fields__})
    model = MicroLM(cfg)
    model.load_state_dict(blob['model'], strict=True)
    model = model.to(device).eval()
    del blob
    sp = spm.SentencePieceProcessor(model_file=str(data / 'tok.model'))
    probes = [json.loads(line) for line in (data / 'probes.private.jsonl').read_text().splitlines()]
    totals = collections.defaultdict(lambda: [0.0, 0])
    for row in probes:
        if row['source_split'] != 'val':
            raise ValueError('persona probe is not heldout')
        tokens = torch.tensor(row['ids'], device=device, dtype=torch.long)
        logits, _ = model(tokens[None, :-1])
        nll, _ = response_statistics(logits, None, tokens, row['response_start'])
        if not finite(nll):
            raise ValueError('nonfinite probe loss')
        totals[row['persona']][0] += nll.item()
        totals[row['persona']][1] += len(row['ids']) - row['response_start']
    losses = {person: v[0] / v[1] for person, v in totals.items()}
    metrics = dict(persona_macro_nll=sum(losses.values()) / len(losses), persona_nll=losses,
                   personas=len(losses), views=len(probes))
    samples = []
    rows = [r for r in load_labeled(data) if r['split'] == 'test']
    end = sp.piece_to_id('<|end|>')
    for i, row in enumerate(rows):
        prefix = row['ids'][:row['response_start']]
        for sample in range(2):
            seed = 616 + i * 7 + sample
            random.seed(seed)
            torch.manual_seed(seed)
            tokens = torch.tensor([prefix], device=device, dtype=torch.long)
            output = model.generate(tokens, max_new_tokens=min(80, cfg.context - len(prefix)),
                                    temperature=0.8, top_k=40, stop_id=end)
            ids = output[0, len(prefix):].tolist()
            samples.append(dict(trajectory_id=row['trajectory_id'], target_id=row['target_id'], sample=sample,
                                persona=row['persona'], prefix=row['prefix'], response=sp.decode(ids), ids=ids,
                                ended=bool(ids and ids[-1] == end), seed=seed))
    return metrics, samples


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--reference', type=Path, required=True)
    p.add_argument('--reference-sha256', required=True)
    p.add_argument('--candidate', type=Path, required=True)
    p.add_argument('--candidate-sha256', required=True)
    p.add_argument('--data', type=Path, required=True)
    p.add_argument('--out', type=Path, required=True)
    args = p.parse_args()
    args.out.mkdir(parents=True, exist_ok=False, mode=0o700)
    torch.set_num_threads(4)
    results, samples = {}, {}
    for name, checkpoint, checksum in [('reference', args.reference, args.reference_sha256),
                                       ('candidate', args.candidate, args.candidate_sha256)]:
        results[name], samples[name] = evaluate(checkpoint, checksum, args.data, 'cpu')
        results[name]['checkpoint_sha256'] = checksum
        (args.out / f'{name}-samples.private.jsonl').write_text(''.join(json.dumps(row, ensure_ascii=False) + '\n' for row in samples[name]))
        print(name, results[name]['persona_macro_nll'], flush=True)
    generator, blind, key = random.Random(20261017), [], {}
    for i, (a, b) in enumerate(zip(samples['reference'], samples['candidate'], strict=True)):
        for field in ('trajectory_id', 'target_id', 'sample', 'prefix', 'persona'):
            if a[field] != b[field]:
                raise ValueError('unpaired generation comparison')
        names = ['reference', 'candidate']
        generator.shuffle(names)
        case = f'case-{i:03d}'
        blind.append(dict(id=case, persona=a['persona'], prefix=a['prefix'],
                          candidates={letter: samples[name][i]['response'] for letter, name in zip('AB', names)}))
        key[case] = dict(zip('AB', names))
    reference, candidate = results['reference'], results['candidate']
    delta = candidate['persona_macro_nll'] - reference['persona_macro_nll']
    worst = max(value - reference['persona_nll'][person] for person, value in candidate['persona_nll'].items())
    report = dict(status='automated_comparison_complete_AI_review_pending', results=results,
                  persona_macro_nll_delta=delta, worst_persona_nll_delta=worst,
                  persona_loss_gate_pass=delta <= 0.15 and worst <= 0.5,
                  identical_responses=sum(a['ids'] == b['ids'] for a, b in zip(samples['reference'], samples['candidate'])),
                  cases=len(blind), adopted=False, human_fun_improvement_proven=False,
                  limitation='single responses to observed prefixes; no counterfactual dialogue evaluation')
    (args.out / 'comparison.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
    (args.out / 'blind-key.private.json').write_text(json.dumps(key, indent=2) + '\n')
    (args.out / 'blind-review.private.jsonl').write_text(''.join(json.dumps(row, ensure_ascii=False) + '\n' for row in blind))
    print('FOUNDATION_COMPARISON_COMPLETE_AI_REVIEW_PENDING', flush=True)


if __name__ == '__main__':
    main()
