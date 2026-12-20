"""Pinned continued-PT -> persona-SFT experiment using the frozen training runner.

This is a new optimization stage (weights-only init), not an alteration of the
completed 3+3 epoch run. Each child retains train.py's atomic full-state saves.
"""
import hashlib
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys


READY = re.compile(r'^LOCAL_CHECKPOINT_READY (\S+) sha256=([0-9a-f]{64})')
BENCH = re.compile(r'^BENCH_COMPLETE batch=(\d+) rate=([\d,]+) tok/s')


def sha(path):
    h = hashlib.sha256()
    with Path(path).open('rb') as f:
        for b in iter(lambda: f.read(8 << 20), b''):
            h.update(b)
    return h.hexdigest()


def atomic_json(path, value):
    path = Path(path)
    temp = path.with_suffix('.tmp')
    with temp.open('w') as f:
        json.dump(value, f, ensure_ascii=False, indent=2)
        f.write('\n')
        f.flush()
        os.fsync(f.fileno())
    os.replace(temp, path)


def resolve_input(base, expected):
    candidates = []
    for tokenizer in base.rglob('tok.model'):
        root = tokenizer.parent
        if all((root / name).is_file() for name in expected):
            if all(sha(root / name) == digest for name, digest in expected.items()):
                candidates.append(root)
    if len(candidates) != 1:
        raise ValueError(f'expected exactly one matching corpus; found {len(candidates)}')
    return candidates[0]


def best_epoch(history, checkpoints):
    rows = [r for r in history if math.isfinite(r['val']) and f"ckpt-e{r['epoch']}.pt" in checkpoints]
    if not rows:
        raise ValueError('no finite, saved validation epoch')
    row = min(rows, key=lambda r: (r['val'], r['epoch']))
    return row, checkpoints[f"ckpt-e{row['epoch']}.pt"]


def run_stage(runner, directory, env, checkpoint_callback):
    directory.mkdir(exist_ok=False)
    complete, batch, rate, failure = False, None, None, None
    with (directory / 'runner.log').open('w') as log:
        proc = subprocess.Popen([sys.executable, str(runner)], cwd=directory, env=env,
                                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
        try:
            for line in proc.stdout:
                print(f'[{directory.name}] {line}', end='', flush=True)
                log.write(line)
                log.flush()
                text = line.strip()
                complete |= text == 'TRAIN_COMPLETE'
                if text.startswith(('PIPELINE_FAILED ', 'TRAIN_NUMERIC_FAILURE ')):
                    failure = text
                if match := BENCH.match(text):
                    batch, rate = int(match[1]), int(match[2].replace(',', ''))
                if match := READY.match(text):
                    path = (directory / match[1]).resolve()
                    if not path.is_relative_to(directory) or sha(path) != match[2]:
                        raise ValueError('child checkpoint path/hash mismatch')
                    checkpoint_callback(path, match[2])
            code = proc.wait()
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait()
            proc.stdout.close()
    if code != 0 or failure:
        raise RuntimeError(f'child failed: exit={code}, marker={failure}')
    return dict(complete=complete, batch=batch, rate=rate)


def main():
    import numpy as np
    plan_path = Path(os.environ['EVEX_EXTENSION_PLAN'])
    plan = json.loads(plan_path.read_text())
    work = Path(os.environ.get('EVEX_EXTENSION_WORK', '/kaggle/working')).resolve()
    input_base = Path('/kaggle/input').resolve()
    runner = Path(os.environ['EVEX_EXTENSION_RUNNER']).resolve()
    if sha(runner) != plan['runner_sha256']:
        raise ValueError('frozen runner hash mismatch')
    manifest = work / 'extension-manifest.json'
    if manifest.exists():
        raise ValueError('refusing to overwrite an existing experiment')
    state = dict(schema=1, plan_sha256=sha(plan_path), status='preparing',
                 stages={}, initial_checkpoint=plan['initial_checkpoint'], adopted=False)
    atomic_json(manifest, state)
    roots = {name: resolve_input(input_base, info['files']) for name, info in plan['inputs'].items()}
    init = (input_base / plan['initial_checkpoint']['path']).resolve(strict=True)
    if not init.is_relative_to(input_base) or sha(init) != plan['initial_checkpoint']['sha256']:
        raise ValueError('initial PT checkpoint identity mismatch')
    init_sha = plan['initial_checkpoint']['sha256']
    atomic_json(work / 'extension-plan.json', plan)
    try:
        for stage in plan['stages']:
            name = stage['name']
            root = roots[stage['input']]
            if stage['epochs'] < 1 or stage['batch'] < 1 or stage['lr'] <= 0:
                raise ValueError('invalid stage parameters')
            kind = stage['kind']
            stem = {'pretrain': 'pretrain', 'finetune': 'train'}[kind]
            env = {k: v for k, v in os.environ.items() if not k.startswith('EVEX_') and k != 'HF_TOKEN'}
            settings = dict(plan['base_settings'])
            settings.update(EVEX_DATASET_REPO=plan['inputs'][stage['input']]['dataset_id'],
                            EVEX_INPUT_ROOT=str(root), EVEX_USE_NOTEBOOK_CONFIG='1',
                            EVEX_CORPUS='corpus', EVEX_STAGE=kind, EVEX_TOTAL_EPOCHS=stage['epochs'],
                            EVEX_BATCH=stage['batch'], EVEX_LR=stage['lr'],
                            EVEX_PRE_LR=stage['lr'], EVEX_FT_LR=stage['lr'],
                            EVEX_TRAIN_WINDOWS=f'{stem}.windows.npy', EVEX_VAL_WINDOWS='val.windows.npy',
                            EVEX_VAL_KEEP_MASK='val.keep-mask.u8.npy', EVEX_MAX_HOURS=0)
            settings['EVEX_KEEP_MASK' if kind == 'pretrain' else 'EVEX_FT_KEEP_MASK'] = f'{stem}.keep-mask.u8.npy'
            env.update({k: str(v) for k, v in settings.items()})
            env['PYTHONUNBUFFERED'] = '1'
            record = dict(status='benchmarking', epochs=stage['epochs'], checkpoints={},
                          init_sha256=init_sha, init_mode='weights_only_new_optimizer', input=stage['input'])
            state['stages'][name] = record
            state.update(status='running', active_stage=name)
            atomic_json(manifest, state)
            bench_env = dict(env, EVEX_BENCH_ONLY='1', EVEX_MAX_HOURS='1', EVEX_BATCH_MARGIN='0')
            bench = run_stage(runner, work / f'{name}-benchmark', bench_env, lambda p, h: None)
            if bench['batch'] != stage['batch'] or not bench['rate']:
                raise ValueError('requested GPU batch did not pass benchmark')
            count = len(np.load(root / f'{stem}.windows.npy', mmap_mode='r'))
            estimate = math.ceil(count / stage['batch']) * stage['batch'] * 1024 * stage['epochs'] / bench['rate'] / 3600
            record.update(status='training', benchmark=bench, estimated_hours=estimate)
            print(f'EXTENSION_STAGE {name} epochs={stage["epochs"]} estimate={estimate:.2f}h', flush=True)
            atomic_json(manifest, state)
            def on_checkpoint(path, digest):
                value = dict(path=str(path.relative_to(work)), sha256=digest)
                record['latest_checkpoint'] = value
                if re.fullmatch(r'ckpt-e\d+\.pt', path.name):
                    record['checkpoints'][path.name] = value
                atomic_json(manifest, state)
            training_env = dict(env, EVEX_BENCH_ONLY='0', EVEX_BENCH_CONFIRMED='1',
                                EVEX_INIT_LOCAL_PATH=str(init), EVEX_INIT_SHA256=init_sha)
            if init.is_relative_to(work):
                training_env['EVEX_ALLOW_WORKING_INIT'] = '1'
            result = run_stage(runner, work / name, training_env, on_checkpoint)
            if not result['complete'] or f'ckpt-e{stage["epochs"]}.pt' not in record['checkpoints']:
                raise RuntimeError('stage ended before all requested epochs completed')
            history_path = work / name / f'out-640x12-{kind}-ple' / 'history.json'
            history = json.loads(history_path.read_text())
            row, chosen = best_epoch(history, record['checkpoints'])
            record.update(status='complete', history=history, selected_epoch=row['epoch'],
                          selected_checkpoint=chosen, selection_metric='stage-specific heldout loss')
            atomic_json(manifest, state)
            init, init_sha = work / chosen['path'], chosen['sha256']
        state.update(status='training_complete_comparison_pending', active_stage=None, candidate=chosen)
        atomic_json(manifest, state)
        print('EXTENSION_TRAINING_COMPLETE; persona/generation comparison still required', flush=True)
    except Exception as exc:
        state.update(status='failed', error=str(exc))
        atomic_json(manifest, state)
        print(f'EXTENSION_FAILED {exc}', flush=True)
        # Normal notebook exit preserves successfully written epoch Outputs.


if __name__ == '__main__':
    main()
