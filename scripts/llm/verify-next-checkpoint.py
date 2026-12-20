"""Verify downloaded complete state against the frozen new-stage runtime."""
import argparse
import hashlib
import json
from pathlib import Path

import torch
from episode_rl import finite, sha256
from model import Config, MicroLM


if __name__ == '__main__':
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--checkpoint', type=Path, required=True)
    p.add_argument('--plan', type=Path, required=True)
    p.add_argument('--out', type=Path, required=True)
    a = p.parse_args()
    torch.set_num_threads(4)
    plan = json.loads(a.plan.read_text())
    blob = torch.load(a.checkpoint, map_location='cpu', weights_only=False)
    if not finite(blob):
        raise ValueError('nonfinite complete state')
    resume = blob['resume']
    for name in ('train', 'model'):
        if resume['run_id']['code'][name] != plan['files'][f'code/{name}.py']:
            raise ValueError('checkpoint runtime changed')
    if resume['run_id']['data']['tokenizer'] != plan['files']['foundation/tok.model']:
        raise ValueError('tokenizer mismatch')
    if (resume['version'] != 1 or not resume['optimizers'] or
            resume['global_step'] != blob['global_step'] or
            resume['supervised_tokens'] != blob['supervised_tokens'] or
            blob['supervised_tokens'] <= 0):
        raise ValueError('incomplete or inconsistent progress')
    for name in ('python', 'numpy', 'torch_cpu', 'sampling', 'torch_cuda'):
        if name not in resume['rng']:
            raise ValueError('missing resumable RNG')
    cfg = Config(**blob['config'])
    model = MicroLM(cfg)
    model.load_state_dict(blob['model'], strict=True)
    if model.parameter_count() != 89179328:
        raise ValueError('architecture changed')
    a.out.write_text(json.dumps(dict(sha256=sha256(a.checkpoint), global_step=blob['global_step'],
        supervised_tokens=blob['supervised_tokens'], finite=True, strict_load=True,
        optimizer_scaler_rng_present=True, code_and_tokenizer_match=True), indent=2) + '\n')
    print('DOWNLOADED_FULL_STATE_VERIFIED', flush=True)
