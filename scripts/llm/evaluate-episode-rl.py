"""Record RL sanity checks and prepare a blinded, private generation review."""
import argparse
import collections
import hashlib
import json
from pathlib import Path
import random
import re
import sys

import torch

from episode_rl import load_labeled, sha256


def read_lines(path):
    return [json.loads(line) for line in path.read_text().splitlines()]


def critic_baseline(rows, features, fitted_mse):
    means = {}
    for remaining in (1, 2, 3):
        indexes = [i for i, row in enumerate(rows) if row['split'] == 'train' and row['remaining_actions'] == remaining]
        if not indexes:
            raise ValueError('Missing train horizon for critic baseline')
        means[remaining] = features['observed_return'][indexes].mean().item()
    indexes = [i for i, row in enumerate(rows) if row['split'] == 'dev']
    guesses = torch.tensor([means[rows[i]['remaining_actions']] for i in indexes])
    mse = (guesses - features['observed_return'][indexes]).square().mean().item()
    return {'predictor': 'train_mean_observed_return_per_remaining_horizon',
            'train_means': means, 'dev_mse': mse, 'critic_dev_mse': fitted_mse,
            'critic_beats_constant_baseline': fitted_mse < mse,
            'meaning': 'diagnostic of heldout return prediction, not policy improvement proof'}


def sample_statistics(rows):
    def repeated(ids):
        return any(ids[i:i + 4] == [ids[i]] * 4 for i in range(max(0, len(ids) - 3)))
    return {'responses': len(rows), 'ended': sum(r['ended'] for r in rows),
            'four_repeated_token_runs': sum(repeated(r['ids']) for r in rows),
            'replacement_characters': sum('\ufffd' in r['response'] for r in rows),
            'unexpected_role_tokens': sum(bool(re.search(r'<\|(?:s\d+|conv|body|re|c\d+)\|>', r['response'])) for r in rows),
            'mean_output_tokens': sum(len(r['ids']) for r in rows) / len(rows)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--run', type=Path, required=True)
    parser.add_argument('--data', type=Path, required=True)
    args = parser.parse_args()
    torch.set_num_threads(2)
    plan = json.loads((args.run / 'plan.json').read_text())
    for name, expected in plan['data'].items():
        if sha256(args.data / name) != expected:
            raise ValueError('Evaluation data changed since training')
    result = json.loads((args.run / 'result.json').read_text())
    rows = load_labeled(args.data)
    saved = torch.load(args.run / 'frozen-features.pt', map_location='cpu', weights_only=False)
    if saved['plan'] != plan:
        raise ValueError('Critic feature identity mismatch')
    critic = json.loads((args.run / 'critic/metrics.json').read_text())
    selected = next(r for r in critic['history'] if r['epoch'] == critic['best_epoch'])
    baseline = critic_baseline(rows, saved['features'], selected['dev_observed_return_mse'])
    samples = {name: read_lines(args.run / f'{name}-samples.private.jsonl')
               for name in ('sft', 'weighted_sft', 'iql')}
    statistics = {name: sample_statistics(values) for name, values in samples.items()}
    comparison = {'status': 'awaiting_AI_blind_review', 'provisional': plan['provisional'],
                  'critic': baseline, 'generation': statistics, 'adopted': False,
                  'persona_loss_gates': {name: values['loss_gate_pass'] for name, values in result['candidates'].items()},
                  'probe_personas': result['reference']['personas'], 'human_fun_improvement_proven': False}
    (args.run / 'automated-review.json').write_text(json.dumps(comparison, indent=2) + '\n')
    joined = collections.defaultdict(dict)
    for method, values in samples.items():
        for row in values:
            key = (row['trajectory_id'], row['target_id'], row['sample'])
            if method in joined[key]:
                raise ValueError('Duplicate generated comparison candidate')
            joined[key][method] = row
    generator = random.Random(9137)
    review, keys = [], {}
    for index, (key, group) in enumerate(sorted(joined.items())):
        if set(group) != set(samples):
            raise ValueError('Unpaired generation comparison')
        methods = list(samples)
        generator.shuffle(methods)
        row = group['sft']
        item = {'id': f'case-{index:03d}', 'trajectory_id': key[0], 'target_id': key[1],
                'sample': key[2], 'persona': row['persona'], 'prefix': row['prefix'],
                'candidates': {letter: group[method]['response'] for letter, method in zip('ABC', methods)}}
        review.append(item)
        keys[item['id']] = dict(zip('ABC', methods))
    for name, value in (('blind-key.private.json', keys), ('blind-review-manifest.json', {
            'cases': len(review), 'seed': 9137, 'candidate_order_randomized_per_case': True,
            'review_target': 'single response to observed human prefix', 'judge_type': 'AI'})):
        (args.run / name).write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')
    (args.run / 'blind-review.private.jsonl').write_text(''.join(json.dumps(r, ensure_ascii=False) + '\n' for r in review))
    print(json.dumps(comparison))


if __name__ == '__main__':
    main()
