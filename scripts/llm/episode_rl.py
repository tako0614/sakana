"""Small utterance-level offline IQL experiment, not token-level ILQL.

Uses fixed SFT representations and observed human transitions. Q/V heads are
training-only. Actor extraction is advantage-weighted sequence likelihood with
reference KL and persona replay. See docs/evex-6-luna-rl-pilot.md.
"""

import hashlib
import json
import math
import os
import random
from pathlib import Path

import numpy as np
import torch
from torch import nn
from torch.nn import functional as F


def sha256(path):
    with Path(path).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def finite(value):
    if torch.is_tensor(value):
        return not value.is_floating_point() or bool(torch.isfinite(value).all())
    if isinstance(value, dict):
        return all(finite(x) for x in value.values())
    if isinstance(value, (tuple, list)):
        return all(finite(x) for x in value)
    if isinstance(value, float):
        return math.isfinite(value)
    return True


def rng_state():
    return {"python": random.getstate(), "numpy": np.random.get_state(),
            "torch": torch.get_rng_state(),
            "cuda": torch.cuda.get_rng_state_all() if torch.cuda.is_available() else None}


def restore_rng(state):
    random.setstate(state["python"])
    np.random.set_state(state["numpy"])
    torch.set_rng_state(state["torch"])
    if state["cuda"] is not None:
        if len(state["cuda"]) != torch.cuda.device_count():
            raise ValueError("CUDA device count changed on resume")
        torch.cuda.set_rng_state_all(state["cuda"])


def atomic_checkpoint(path, value):
    if not finite(value):
        raise ValueError("nonfinite RL checkpoint; previous saved state preserved")
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    with temporary.open("wb") as stream:
        torch.save(value, stream)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temporary, path)
    return sha256(path)


def load_labeled(directory):
    directory = Path(directory)
    records = [json.loads(line) for line in (directory / "trajectories.private.jsonl").read_text().splitlines()]
    labels = [json.loads(line) for line in (directory / "labels.private.jsonl").read_text().splitlines()]
    by_id = {row["id"]: row for row in labels}
    if len(by_id) != len(labels):
        raise ValueError("duplicate reward labels")
    if set(by_id) != {row["id"] for row in records}:
        raise ValueError("reward label coverage mismatch")
    seen_components = set()
    result = []
    for record in records:
        original = {k: v for k, v in record.items() if k not in ("content_sha256", "split")}
        actual_sha = hashlib.sha256(json.dumps(original, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
        if actual_sha != record["content_sha256"]:
            raise ValueError("trajectory content changed after export")
        label = by_id.get(record["id"])
        if label is None:
            raise ValueError(f"unlabeled trajectory: {record['id']}")
        if label["content_sha256"] != record["content_sha256"]:
            raise ValueError("label/content hash mismatch")
        if label.get("judge_type") != "AI" or not label.get("rationale"):
            raise ValueError("explicit AI provenance and rationale required")
        if record["component"] in seen_components:
            raise ValueError("overlapping source components")
        seen_components.add(record["component"])
        if record["split"] not in ("train", "dev", "test"):
            raise ValueError("unknown trajectory split")
        if label.get("exclude"):
            continue
        scores = [label[k] for k in ("fun", "context", "persona")]
        if any(type(x) is not int or not 0 <= x <= 4 for x in scores):
            raise ValueError("reward rubric scores must be integers in 0..4")
        reward = (0.5 * scores[0] + 0.3 * scores[1] + 0.2 * scores[2]) / 4
        if scores[1] == 0 or scores[2] == 0:
            reward = 0.0
        transitions = record["transitions"]
        if len(transitions) != 3 or record["horizon"] != "three_observed_persona_actions":
            raise ValueError("unexpected task horizon")
        for index, item in enumerate(transitions):
            start = item["response_start"]
            if not 1 <= start < len(item["ids"]) <= 1024:
                raise ValueError("invalid actor mask")
            if item["remaining_actions"] != 3 - index or item["task_terminal"] != (index == 2):
                raise ValueError("invalid transition horizon")
            if record["source_split"] != ("train" if record["split"] == "train" else "val"):
                raise ValueError("source split leaked")
            result.append({**item, "trajectory_id": record["id"], "persona": record["persona"],
                           "split": record["split"], "component": record["component"],
                           "reward": reward if index == 2 else 0.0,
                           "episode_reward": reward, "next_index": len(result) + 1 if index < 2 else None})
    return result


def expectile_loss(difference, tau):
    return (torch.where(difference > 0, tau, 1 - tau) * difference.square()).mean()


def td_target(reward, terminal, next_value, gamma):
    return (reward + gamma * (~terminal).float() * next_value).detach()


class Critic(nn.Module):
    def __init__(self, width, hidden=128):
        super().__init__()

        def head(size):
            return nn.Sequential(nn.LayerNorm(size), nn.Linear(size, hidden), nn.SiLU(),
                                 nn.Linear(hidden, hidden), nn.SiLU(), nn.Linear(hidden, 1))
        self.q1, self.q2 = head(width * 2 + 3), head(width * 2 + 3)
        self.v = head(width + 3)

    def value(self, state, horizon):
        return self.v(torch.cat((state, horizon), -1)).squeeze(-1)

    def qs(self, state, action, horizon):
        pair = torch.cat((state, action, horizon), -1)
        return self.q1(pair).squeeze(-1), self.q2(pair).squeeze(-1)


def critic_loss(critic, target, batch, *, tau=0.7, gamma=0.99):
    s, a, h = batch["state"], batch["action"], batch["horizon"]
    with torch.no_grad():
        q1, q2 = target.qs(s, a, h)
        qmin = torch.minimum(q1, q2)
        next_value = critic.value(batch["next_state"], batch["next_horizon"])
        target_value = td_target(batch["reward"], batch["terminal"], next_value, gamma)
    value_loss = expectile_loss(qmin - critic.value(s, h), tau)
    q1, q2 = critic.qs(s, a, h)
    q_loss = F.mse_loss(q1, target_value) + F.mse_loss(q2, target_value)
    return q_loss + value_loss, {"q": q_loss.detach(), "v": value_loss.detach()}


@torch.no_grad()
def update_target(target, critic, rate=0.005):
    for old, new in zip(target.parameters(), critic.parameters()):
        old.lerp_(new, rate)


@torch.no_grad()
def advantage_weights(critic, target, batch, temperature=3.0, max_weight=5.0):
    q1, q2 = target.qs(batch["state"], batch["action"], batch["horizon"])
    advantage = torch.minimum(q1, q2) - critic.value(batch["state"], batch["horizon"])
    return (temperature * advantage).clamp(-5, math.log(max_weight)).exp()


def response_statistics(logits, reference_logits, tokens, response_start):
    """Sequence NLL and KL(ref || policy); context tokens receive no direct loss."""
    positions = slice(response_start - 1, len(tokens) - 1)
    policy_logp = logits[0, positions].float().log_softmax(-1)
    labels = tokens[response_start:]
    nll = -policy_logp.gather(-1, labels[:, None]).sum()
    if reference_logits is None:
        return nll, nll.detach() * 0
    reference_logp = reference_logits[0, positions].float().log_softmax(-1).detach()
    kl = (reference_logp.exp() * (reference_logp - policy_logp)).sum()
    return nll, kl


def state_features(model, tokens, response_start):
    """Read the frozen model's existing norm output without changing model.py."""
    captured = []
    hook = model.norm.register_forward_hook(lambda _module, _args, output: captured.append(output))
    try:
        with torch.no_grad():
            model(tokens[None])
            hidden = captured[0][0].float()
            # The final end token is excluded from action content representation.
            state = hidden[response_start - 1]
            action = hidden[response_start:-1].mean(0)
            return state.detach(), action.detach()
    finally:
        hook.remove()
