"""Prepare a blind paired review, then compute the declared RL entrance gate.

AI judgments are supplied explicitly after reading all cases. This script never
invents fun/persona scores from NLL and never deploys or starts RL itself.
"""
import argparse
import hashlib
import json
import re
from pathlib import Path


def read_rows(path):
    return [json.loads(line) for line in path.read_text().splitlines()]


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def has_response_text(text):
    text = re.sub(r'<\|[^>]*\|>', '', text)
    text = re.sub(r'<(?:/?code|nl|file|url|mention|channel|time)>', '', text)
    return bool(text.strip())


def prepare(reference, candidate, output):
    output.mkdir(exist_ok=False, parents=True, mode=0o700)
    metrics = {name: json.loads((directory / 'metrics.json').read_text())
               for name, directory in [('reference', reference), ('candidate', candidate)]}
    if metrics['reference']['evaluation_manifest_sha256'] != metrics['candidate']['evaluation_manifest_sha256']:
        raise ValueError('evaluation conditions differ')
    samples = {name: read_rows(directory / 'samples.private.jsonl')
               for name, directory in [('reference', reference), ('candidate', candidate)]}
    if len(samples['reference']) != 64 or len(samples['candidate']) != 64:
        raise ValueError('the declared entrance gate requires all 64 frozen conditions')
    for name, rows in samples.items():
        # The generation artifact also keeps a raw token-only empty counter.
        # The decision concerns visible reply text: empty code/URL markers and
        # whitespace are not successful nonempty responses.
        metrics[name]['raw_token_empty_responses'] = metrics[name]['empty_responses']
        metrics[name]['empty_responses'] = sum(not has_response_text(r['response']) for r in rows)
        metrics[name]['empty_definition'] = 'no visible body after removing known control/symbol markers'
    blind, key = [], {}
    for i, (ref, cand) in enumerate(zip(samples['reference'], samples['candidate'], strict=True)):
        for field in ('id', 'seed', 'persona', 'prefix'):
            if ref[field] != cand[field]:
                raise ValueError('unpaired generation identity')
        names = (['candidate', 'reference'] if hashlib.sha256(f'luna-v16-persona-blind:{i}'.encode()).digest()[0] % 2
                 else ['reference', 'candidate'])
        case = f'case-{i:03d}'
        blind.append(dict(id=case, persona=ref['persona'], prefix=ref['prefix'],
                          candidates={letter: samples[name][i]['response'] for letter, name in zip('AB', names)}))
        key[case] = dict(zip('AB', names))
    (output / 'blind-review.private.jsonl').write_text(''.join(json.dumps(r, ensure_ascii=False) + '\n' for r in blind))
    (output / 'blind-key.private.json').write_text(json.dumps(key, indent=2) + '\n')
    (output / 'metrics.json').write_text(json.dumps(metrics, indent=2) + '\n')
    print('PAIRED_REVIEW_READY_AI_LABELS_REQUIRED')


def summarize(metrics, key, labels):
    if len(labels) != 64 or {r['id'] for r in labels} != set(key):
        raise ValueError('complete, unique 64-case judgments required')
    scores = {name: dict(context=[], fun=[], wins=0) for name in ('reference', 'candidate')}
    for row in labels:
        if row.get('judge_type') != 'AI' or not row.get('reason'):
            raise ValueError('explicit AI provenance and rationale required')
        if row.get('preferred') not in ('A', 'B', 'tie'):
            raise ValueError('invalid blinded preference')
        for letter in 'AB':
            for metric in ('context', 'fun'):
                value = row[letter][metric]
                if type(value) is not int or not 0 <= value <= 4:
                    raise ValueError('scores must be integers in 0..4')
                scores[key[row['id']][letter]][metric].append(value)
        if row['preferred'] != 'tie':
            scores[key[row['id']][row['preferred']]]['wins'] += 1
    summaries = {name: dict(context_at_least_2=sum(x >= 2 for x in values['context']),
                            mean_context=sum(values['context']) / 64,
                            fun_at_least_2=sum(x >= 2 for x in values['fun']), wins=values['wins'])
                 for name, values in scores.items()}
    ref, cand = metrics['reference'], metrics['candidate']
    ref_people, cand_people = (v['results']['probes']['personas'] for v in (ref, cand))
    if ref_people.keys() != cand_people.keys():
        raise ValueError('persona coverage changed')
    delta = cand['results']['probes']['macro_body_nll'] - ref['results']['probes']['macro_body_nll']
    sufficient_warnings, sparse_warnings = {}, {}
    for person, value in cand_people.items():
        change = value['body_nll'] - ref_people[person]['body_nll']
        if change > 0.5:
            (sufficient_warnings if value['sufficient'] and ref_people[person]['sufficient'] else sparse_warnings)[person] = change
    conditions = dict(context_half=summaries['candidate']['context_at_least_2'] >= 32,
                      context_improved=summaries['candidate']['mean_context'] > summaries['reference']['mean_context'],
                      no_more_repetition=cand['repeated_responses'] <= ref['repeated_responses'],
                      no_more_empty=cand['empty_responses'] <= ref['empty_responses'],
                      macro_persona_loss=delta <= 0.15,
                      no_clear_persona_loss_regression=not sufficient_warnings,
                      no_unreviewed_sparse_persona_warning=not sparse_warnings)
    return dict(judge_type='AI', cases=64, summaries=summaries, conditions=conditions,
                rl_entrance_pass=all(conditions.values()), adopted=False,
                persona_macro_body_nll_delta=delta, sufficient_persona_warnings=sufficient_warnings,
                sparse_persona_warnings_requiring_followup=sparse_warnings,
                human_fun_improvement_proven=False,
                limitation='Observed-prefix single-response comparison; no real counterfactual followup rewards')


if __name__ == '__main__':
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--reference', type=Path)
    p.add_argument('--candidate', type=Path)
    p.add_argument('--out', type=Path, required=True)
    p.add_argument('--judgments', type=Path)
    a = p.parse_args()
    if a.judgments:
        report = summarize(json.loads((a.out / 'metrics.json').read_text()),
                           json.loads((a.out / 'blind-key.private.json').read_text()), read_rows(a.judgments))
        report['judgments_sha256'] = sha(a.judgments)
        report['blinded_cases_sha256'] = sha(a.out / 'blind-review.private.jsonl')
        with (a.out / 'AI-review-summary.json').open('x') as f:
            json.dump(report, f, indent=2)
            f.write('\n')
        print(json.dumps(report))
    elif a.reference and a.candidate:
        prepare(a.reference, a.candidate, a.out)
    else:
        p.error('reference/candidate or completed judgments required')
