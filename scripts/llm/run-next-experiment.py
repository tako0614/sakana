"""Pinned GPU stage with full-state boundaries and explicit review receipts.

One notebook version ends at a review boundary so its private Output can be
read and the next stage can resume the exact optimizer/RNG/token progress.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time


def sha(path):
    with Path(path).open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def atomic(path, value):
    temp = path.with_suffix('.tmp')
    with temp.open('w') as f:
        json.dump(value, f, indent=2)
        f.write('\n')
        f.flush()
        os.fsync(f.fileno())
    os.replace(temp, path)


def main():
    import torch
    from episode_rl import finite
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--stage', choices=['foundation', 'persona'], default='foundation')
    parser.add_argument('--checkpoint', type=Path)
    parser.add_argument('--checkpoint-sha256')
    parser.add_argument('--resume', action='store_true')
    parser.add_argument('--review-receipt', type=Path)
    parser.add_argument('--review-sha256')
    parser.add_argument('--pause-tokens', type=int, default=25_000_000)
    parser.add_argument('--pause-epoch', type=int, default=1)
    args = parser.parse_args()
    here = Path(__file__).resolve().parent
    root = here.parent
    plan = json.loads((root / 'plan.json').read_text())
    for name, digest in plan['files'].items():
        if sha(root / name) != digest:
            raise ValueError(f'input or runtime changed: {name}')
    work = Path('/kaggle/working/next-run')
    work.mkdir(exist_ok=False)
    started = time.monotonic()
    manifest_path = work / 'run-manifest.json'
    state = dict(schema=1, status='preparing', plan_sha256=sha(root / 'plan.json'),
                 adopted=False, checkpoints=[], stage=args.stage, target_tokens=100_000_000,
                 review_boundary_tokens=args.pause_tokens, review_boundary_epoch=args.pause_epoch)
    atomic(manifest_path, state)
    env = {**os.environ, **plan['environment'], 'PYTHONUNBUFFERED': '1'}
    corpus = root / args.stage
    checkpoint = args.checkpoint or root / 'initial-foundation.pt'
    checkpoint_sha = args.checkpoint_sha256 or plan['files']['initial-foundation.pt']
    if sha(checkpoint) != checkpoint_sha:
        raise ValueError('initial checkpoint hash mismatch')
    if args.stage == 'persona' or args.resume or args.checkpoint:
        if not args.review_receipt or sha(args.review_receipt) != args.review_sha256:
            raise ValueError('continuation requires the pinned completed evaluation receipt')
        review = json.loads(args.review_receipt.read_text())
        if (review.get('checkpoint_sha256') != checkpoint_sha or not review.get('continue_training') or
                review.get('next_stage') != args.stage or review.get('judge_type') != 'AI'):
            raise ValueError('review does not authorize this stage/checkpoint')
        state['review_sha256'] = args.review_sha256
        state['resume_mode'] = 'full_state' if args.resume else 'weights_only_new_stage'

    def command(cmd, log_name):
        with (work / log_name).open('w') as log:
            proc = subprocess.Popen(cmd, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                    text=True, bufsize=1)
            try:
                for line in proc.stdout:
                    print(line, end='', flush=True)
                    log.write(line)
                    log.flush()
                    if line.startswith('CHECKPOINT_READY '):
                        path = Path(line.strip().split(' ', 1)[1]).resolve()
                        if not path.is_relative_to(work):
                            raise ValueError('checkpoint escaped run directory')
                        item = dict(path=str(path.relative_to(Path('/kaggle/working'))),
                                    sha256=sha(path), bytes=path.stat().st_size)
                        state['latest_checkpoint'] = item
                        if path.name != 'latest.pt':
                            state['checkpoints'].append(item)
                        atomic(manifest_path, state)
                        print('VERIFIED_CHECKPOINT ' + json.dumps(item), flush=True)
                code = proc.wait()
            finally:
                if proc.poll() is None:
                    proc.terminate()
                    proc.wait()
                proc.stdout.close()
            if code:
                raise RuntimeError(f'{log_name} exited {code}; saved checkpoints retained')

    def evaluation(ckpt, digest, name):
        command([sys.executable, str(here / 'evaluate-next-run.py'), '--checkpoint', str(ckpt),
                 '--sha256', digest, '--data', str(root / (args.stage + '-eval')),
                 '--out', str(work / name), '--device', 'cuda'], name + '.log')

    base = [sys.executable, str(here / 'train.py'), '--corpus', str(corpus), '--train-name', 'pretrain',
            '--stage-id', 'luna-v16-foundation-100m', '--epochs', '4', '--batch', '24',
            '--eval-batch', '2', '--eval-iters', '500', '--lr', '0.00015', '--warmup', '0.02',
            '--wd-mode', 'matrices', '--device', 'cuda', '--data-device', 'cpu', '--threads', '4',
            '--compile', '--length-buckets', '--target-tokens', '100000000',
            '--evaluate-every-tokens', '25000000', '--save-every-minutes', '15',
            '--keep-mask', str(corpus / 'pretrain.keep-mask.u8.npy'),
            '--val-keep-mask', str(corpus / 'val.keep-mask.u8.npy'),
            '--train-windows', str(corpus / 'pretrain.windows.npy'),
            '--val-windows', str(corpus / 'val.windows.npy')]
    if args.stage == 'persona':
        for flag in ('--target-tokens', '--evaluate-every-tokens'):
            index = base.index(flag)
            del base[index:index + 2]
        for flag, value in [('--train-name', 'train'), ('--stage-id', 'luna-v16-persona-3epochs'),
                            ('--epochs', '3'), ('--lr', '0.00018'),
                            ('--keep-mask', str(corpus / 'train.keep-mask.u8.npy')),
                            ('--train-windows', str(corpus / 'train.windows.npy'))]:
            base[base.index(flag) + 1] = value
    try:
        state['status'] = 'benchmarking'
        atomic(manifest_path, state)
        command(base + ['--init', str(checkpoint), '--bench', '--out', str(work / 'benchmark')], 'benchmark.log')
        text = (work / 'benchmark.log').read_text()
        if 'BENCH_FINITE_STATE_READY' not in text or 'bucket OOM probe 通過' not in text:
            raise ValueError('benchmark did not prove finite full state and maximum length')
        state['status'] = 'baseline_evaluation'
        atomic(manifest_path, state)
        evaluation(checkpoint, checkpoint_sha, args.stage + '-before')
        state['status'] = 'training'
        atomic(manifest_path, state)
        remaining = max(0.01, 11.25 - (time.monotonic() - started) / 3600)
        pause = (['--pause-at-tokens', str(args.pause_tokens)] if args.stage == 'foundation'
                 else ['--pause-after-epoch', str(args.pause_epoch)])
        command(base + ['--resume' if args.resume else '--init', str(checkpoint),
                        '--out', str(work / args.stage), '--max-hours', str(remaining)] + pause, 'training.log')
        checkpoint = work / args.stage / 'latest.pt'
        digest = sha(checkpoint)
        blob = torch.load(checkpoint, map_location='cpu', weights_only=False)
        if not finite(blob):
            raise ValueError('nonfinite final full state')
        state['supervised_tokens'] = blob['supervised_tokens']
        state['global_step'] = blob['global_step']
        state['token_history'] = blob['resume']['token_history']
        state['epoch_history'] = blob['resume']['history']
        del blob
        reached = (state['supervised_tokens'] >= args.pause_tokens if args.stage == 'foundation'
                   else len(state['epoch_history']) >= args.pause_epoch)
        if not reached:
            state['status'] = 'session_limit_saved_resume_required'
        else:
            state['status'] = 'candidate_evaluation'
            atomic(manifest_path, state)
            evaluation(checkpoint, digest, args.stage + '-after')
            state['status'] = 'boundary_complete_AI_review_pending'
        atomic(manifest_path, state)
        print('NEXT_RUN_SAVED ' + json.dumps({k: state[k] for k in
              ('status', 'global_step', 'supervised_tokens', 'adopted')}), flush=True)
    except Exception as exc:
        state.update(status='failed_saved_checkpoints_preserved', error=str(exc))
        atomic(manifest_path, state)
        print(f'NEXT_RUN_FAILED {exc}', flush=True)
        # A normal notebook exit preserves Output even when a stage fails.


if __name__ == '__main__':
    main()
