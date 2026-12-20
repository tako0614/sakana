"""Run the private AI-scored utterance IQL pilot and its reward-weighted SFT control.

Always preserves the SFT reference. This script trains candidates; it never
publishes or replaces a serving model. max-hours=0 has no local time cap.
"""

import argparse
import copy
from dataclasses import asdict
import json
import math
import os
from pathlib import Path
import random
import signal
import sys
import time

import numpy as np
import sentencepiece as spm
import torch
from torch.nn import functional as F

from episode_rl import (Critic, advantage_weights, atomic_checkpoint, critic_loss, finite,
                        load_labeled, response_statistics, restore_rng, rng_state,
                        sha256, state_features, update_target)
from model import Config, MicroLM


def atomic_json(path, value):
    path = Path(path)
    temporary = path.with_name(path.name + ".tmp")
    with temporary.open("w") as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2)
        stream.write("\n")
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temporary, path)


def seed_all(seed):
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(seed)


class Pilot:
    def __init__(self, args):
        self.args = args
        self.out = args.out
        self.out.mkdir(parents=True, exist_ok=True)
        self.started = time.monotonic()
        self.stop = False
        signal.signal(signal.SIGTERM, lambda *_: setattr(self, "stop", True))
        signal.signal(signal.SIGINT, lambda *_: setattr(self, "stop", True))
        torch.set_num_threads(args.threads)
        seed_all(args.seed)
        self.device = torch.device(args.device)
        self.amp = self.device.type == "cuda"
        if sha256(args.init) != args.init_sha256:
            raise ValueError("SFT checkpoint hash mismatch")
        self.base = torch.load(args.init, map_location="cpu", weights_only=False)
        if not finite(self.base["model"]):
            raise ValueError("nonfinite SFT reference")
        if not args.allow_provisional and (self.base.get("epoch") != 3 or
                self.base.get("global_step") != self.base.get("resume", {}).get("total_steps")):
            raise ValueError("SFT 3 epochs must complete before the final RL pilot")
        self.tokenizer_sha = sha256(args.data / "tok.model")
        expected_tokenizer = self.base.get("resume", {}).get("run_id", {}).get("data", {}).get("tokenizer")
        if expected_tokenizer != self.tokenizer_sha:
            raise ValueError("SFT/pilot tokenizer mismatch")
        self.sp = spm.SentencePieceProcessor(model_file=str(args.data / "tok.model"))
        self.rows = load_labeled(args.data)
        self.replay = [json.loads(line) for line in (args.data / "replay.private.jsonl").read_text().splitlines()]
        self.probes = [json.loads(line) for line in (args.data / "probes.private.jsonl").read_text().splitlines()]
        if not self.replay or not self.probes:
            raise ValueError("persona replay and held-out probes are required")
        if any(row["source_split"] != "train" for row in self.replay):
            raise ValueError("replay must use only training views")
        if any(row["source_split"] != "val" for row in self.probes):
            raise ValueError("quality probes must use held-out views")
        config = self.base["config"]
        self.cfg = Config(**{k: v for k, v in config.items() if k in Config.__dataclass_fields__})
        if args.actor_blocks > self.cfg.n_layers:
            raise ValueError("actor block count exceeds model depth")
        self.reference = self.make_model().requires_grad_(False)
        self.plan = {
            "schema": "evex.utterance-iql-pilot.v1", "init_sha256": args.init_sha256,
            "data": {name: sha256(args.data / name) for name in
                     ("trajectories.private.jsonl", "labels.private.jsonl", "replay.private.jsonl",
                      "probes.private.jsonl", "tok.model")},
            "source": {name: sha256(Path(__file__).with_name(name)) for name in
                       ("train-episode-rl.py", "episode_rl.py", "model.py")},
            "config": asdict(self.cfg), "seed": args.seed, "actor_epochs": args.actor_epochs,
            "critic_epochs": args.critic_epochs, "actor_lr": args.actor_lr,
            "actor_blocks": args.actor_blocks, "accumulation": args.accumulation,
            "kl_coefficient": args.kl, "replay_coefficient": args.replay_weight,
            "gamma": 0.99, "expectile": 0.7, "advantage_temperature": 3.0,
            "torch": torch.__version__, "device_type": self.device.type,
            "provisional": args.allow_provisional,
        }
        previous_plan = self.out / "plan.json"
        if previous_plan.exists() and json.loads(previous_plan.read_text()) != self.plan:
            raise ValueError("RL output belongs to a different plan")
        atomic_json(previous_plan, self.plan)
        print(f"RL_PILOT reference_step={self.base.get('global_step')} "
              f"parameters={self.reference.parameter_count()} rows={len(self.rows)} "
              f"device={self.device} local_time_limit={args.max_hours or 'none'}", flush=True)

    def make_model(self):
        model = MicroLM(self.cfg)
        model.load_state_dict(self.base["model"], strict=True)
        return model.to(self.device).eval()

    def autocast(self):
        return torch.autocast(device_type=self.device.type, dtype=torch.float16, enabled=self.amp)

    def should_pause(self):
        return self.stop or bool(self.args.max_hours and
                                 time.monotonic() - self.started >= self.args.max_hours * 3600)

    def features(self):
        cache = self.out / "frozen-features.pt"
        if cache.exists():
            saved = torch.load(cache, map_location="cpu", weights_only=False)
            if saved["plan"] != self.plan or not finite(saved["features"]):
                raise ValueError("feature cache mismatch")
            return saved["features"]
        states, actions = [], []
        for i, row in enumerate(self.rows):
            tokens = torch.tensor(row["ids"], device=self.device, dtype=torch.long)
            with self.autocast():
                state, action = state_features(self.reference, tokens, row["response_start"])
            states.append(state.cpu())
            actions.append(action.cpu())
            if i % 32 == 0:
                print(f"FEATURES {i}/{len(self.rows)}", flush=True)
        states, actions = torch.stack(states), torch.stack(actions)
        horizon = F.one_hot(torch.tensor([r["remaining_actions"] - 1 for r in self.rows]), 3).float()
        result = {"state": states, "action": actions, "horizon": horizon,
                  "next_state": torch.stack([states[r["next_index"]] if r["next_index"] is not None
                                             else torch.zeros_like(states[0]) for r in self.rows]),
                  "next_horizon": torch.stack([horizon[r["next_index"]] if r["next_index"] is not None
                                               else torch.zeros(3) for r in self.rows]),
                  "reward": torch.tensor([r["reward"] for r in self.rows]),
                  "terminal": torch.tensor([r["task_terminal"] for r in self.rows]),
                  "observed_return": torch.tensor([0.99 ** (r["remaining_actions"] - 1) *
                                                   r["episode_reward"] for r in self.rows])}
        atomic_checkpoint(cache, {"plan": self.plan, "features": result})
        return result

    def fit_critic(self, features):
        directory = self.out / "critic"
        directory.mkdir(exist_ok=True)
        seed_all(self.args.seed)
        critic = Critic(self.cfg.d_model)
        target = copy.deepcopy(critic).requires_grad_(False)
        optimizer = torch.optim.Adam(critic.parameters(), lr=3e-4)
        train = torch.tensor([i for i, r in enumerate(self.rows) if r["split"] == "train"])
        dev = torch.tensor([i for i, r in enumerate(self.rows) if r["split"] == "dev"])
        if not len(train) or not len(dev):
            raise ValueError("critic needs train and dev trajectories")
        latest = directory / "latest.pt"
        start, best, stale, history = 0, float("inf"), 0, []
        if latest.exists():
            saved = torch.load(latest, map_location="cpu", weights_only=False)
            if saved["plan"] != self.plan or not finite(saved):
                raise ValueError("critic resume mismatch")
            critic.load_state_dict(saved["critic"])
            target.load_state_dict(saved["target"])
            optimizer.load_state_dict(saved["optimizer"])
            start, best, stale, history = saved["epoch"], saved["best"], saved["stale"], saved["history"]
            restore_rng(saved["rng"])
        for epoch in range(start, self.args.critic_epochs):
            if stale >= 25:
                break
            order = train[torch.randperm(len(train))]
            losses = []
            for indexes in order.split(32):
                batch = {k: v[indexes] for k, v in features.items()}
                optimizer.zero_grad(set_to_none=True)
                loss, _ = critic_loss(critic, target, batch)
                if not finite(loss):
                    raise ValueError("critic numeric failure")
                loss.backward()
                norm = torch.nn.utils.clip_grad_norm_(critic.parameters(), 1.0, error_if_nonfinite=True)
                optimizer.step()
                update_target(target, critic)
                losses.append(loss.item())
            with torch.no_grad():
                q1, q2 = critic.qs(features["state"][dev], features["action"][dev], features["horizon"][dev])
                dev_error = F.mse_loss(torch.minimum(q1, q2), features["observed_return"][dev]).item()
            improved = dev_error < best
            best, stale = (dev_error, 0) if improved else (best, stale + 1)
            history.append({"epoch": epoch + 1, "train_loss": sum(losses) / len(losses),
                            "dev_observed_return_mse": dev_error})
            saved = {"plan": self.plan, "critic": critic.state_dict(), "target": target.state_dict(),
                     "optimizer": optimizer.state_dict(), "epoch": epoch + 1,
                     "best": best, "stale": stale, "history": history, "rng": rng_state()}
            atomic_checkpoint(latest, saved)
            if improved:
                atomic_checkpoint(directory / "best.pt", saved)
            if epoch % 10 == 0:
                print(f"CRITIC epoch={epoch + 1} loss={history[-1]['train_loss']:.4f} dev={dev_error:.4f}", flush=True)
            if self.should_pause():
                raise SystemExit("RL_PAUSED critic saved")
        saved = torch.load(directory / "best.pt", map_location="cpu", weights_only=False)
        critic.load_state_dict(saved["critic"])
        target.load_state_dict(saved["target"])
        weights = advantage_weights(critic, target, features)
        weights /= weights[train].mean()
        atomic_json(directory / "metrics.json", {"best_epoch": saved["epoch"], "history": history,
                    "weight_min": weights[train].min().item(), "weight_max": weights[train].max().item(),
                    "parameter_count": sum(p.numel() for p in critic.parameters())})
        return weights

    @torch.no_grad()
    def evaluate(self, model):
        people = {}
        for row in self.probes:
            tokens = torch.tensor(row["ids"], device=self.device, dtype=torch.long)
            with self.autocast():
                logits, _ = model(tokens[None, :-1])
            nll, _ = response_statistics(logits, None, tokens, row["response_start"])
            if not finite(nll):
                raise ValueError("nonfinite persona probe loss")
            totals = people.setdefault(row["persona"], [0.0, 0])
            totals[0] += nll.item()
            totals[1] += len(row["ids"]) - row["response_start"]
        loss = {p: v[0] / v[1] for p, v in people.items()}
        return {"persona_macro_nll": sum(loss.values()) / len(loss), "personas": len(loss),
                "persona_nll": loss, "views": len(self.probes)}

    def actor(self, method, weights):
        directory = self.out / method
        directory.mkdir(exist_ok=True)
        seed_all(self.args.seed)
        model = self.make_model().requires_grad_(False)
        for block in model.blocks[-self.args.actor_blocks:]:
            block.requires_grad_(True)
        parameters = [p for p in model.parameters() if p.requires_grad]
        optimizer = torch.optim.AdamW(parameters, lr=self.args.actor_lr, weight_decay=0.0)
        scaler = torch.amp.GradScaler("cuda", enabled=self.amp)
        train = [i for i, r in enumerate(self.rows) if r["split"] == "train"]
        mean_tokens = sum(len(self.rows[i]["ids"]) - self.rows[i]["response_start"] for i in train) / len(train)
        replay_people = {}
        for row in self.replay:
            replay_people.setdefault(row["persona"], []).append(row)
        names = sorted(replay_people)
        replay_mean = sum(len(r["ids"]) - r["response_start"] for r in self.replay) / len(self.replay)
        stage_plan = {**self.plan, "method": method, "weights": weights.tolist()}
        epoch, cursor, order, steps, history = 0, 0, [], 0, []
        latest = directory / "latest.pt"
        if latest.exists():
            saved = torch.load(latest, map_location="cpu", weights_only=False)
            resume = saved["rl_resume"]
            if resume["plan"] != stage_plan or not finite(saved):
                raise ValueError("actor resume mismatch")
            model.load_state_dict(saved["model"], strict=True)
            optimizer.load_state_dict(resume["optimizer"])
            scaler.load_state_dict(resume["scaler"])
            epoch, cursor, order, steps, history = (resume[k] for k in ("epoch", "cursor", "order", "steps", "history"))
            restore_rng(resume["rng"])
            print(f"RL_RESUME method={method} epoch={epoch} cursor={cursor} steps={steps}", flush=True)

        def save(name):
            blob = {"model": model.state_dict(), "config": asdict(self.cfg), "epoch": epoch,
                    "global_step": steps, "tokenizer_sha256": self.tokenizer_sha,
                    "artifact_stage": f"episode_{method}", "sft_reference_sha256": self.args.init_sha256,
                    "rl_resume": {"plan": stage_plan, "optimizer": optimizer.state_dict(),
                                  "scaler": scaler.state_dict(), "epoch": epoch, "cursor": cursor,
                                  "order": order, "steps": steps, "history": history, "rng": rng_state()}}
            checksum = atomic_checkpoint(directory / name, blob)
            atomic_json(directory / "progress.json", {"epoch": epoch, "cursor": cursor, "steps": steps,
                        "checkpoint": name, "sha256": checksum, "history": history})
            print(f"RL_CHECKPOINT method={method} path={name} sha256={checksum}", flush=True)

        print(f"ACTOR method={method} trainable={sum(p.numel() for p in parameters)} epochs={self.args.actor_epochs}", flush=True)
        last_save = time.monotonic()
        while epoch < self.args.actor_epochs:
            if not order:
                order = random.sample(train, len(train))
            while cursor < len(order):
                selected = order[cursor:cursor + self.args.accumulation]
                # Freeze the sampled replay for an AMP retry of this same update.
                replay_rows = [random.choice(replay_people[names[(steps * self.args.accumulation + j) % len(names)]])
                               for j in range(len(selected))]
                for attempt in range(5):
                    optimizer.zero_grad(set_to_none=True)
                    loss_total = 0.0
                    for index, replay_row in zip(selected, replay_rows):
                        row = self.rows[index]
                        tokens = torch.tensor(row["ids"], device=self.device, dtype=torch.long)
                        with self.autocast():
                            logits, _ = model(tokens[None, :-1])
                            with torch.no_grad():
                                ref, _ = self.reference(tokens[None, :-1])
                            nll, kl = response_statistics(logits, ref, tokens, row["response_start"])
                            loss = (weights[index].to(self.device) * nll + self.args.kl * kl) / mean_tokens / len(selected)
                        if not finite(loss):
                            raise ValueError("nonfinite RL actor loss")
                        scaler.scale(loss).backward()
                        loss_total += loss.item()
                        del logits, ref, nll, kl, loss
                        tokens = torch.tensor(replay_row["ids"], device=self.device, dtype=torch.long)
                        with self.autocast():
                            logits, _ = model(tokens[None, :-1])
                            nll, _ = response_statistics(logits, None, tokens, replay_row["response_start"])
                            replay_loss = self.args.replay_weight * nll / replay_mean / len(selected)
                        if not finite(replay_loss):
                            raise ValueError("nonfinite persona replay loss")
                        scaler.scale(replay_loss).backward()
                        loss_total += replay_loss.item()
                        del logits, nll, replay_loss
                    scaler.unscale_(optimizer)
                    norm = torch.nn.utils.clip_grad_norm_(parameters, 1.0)
                    old_scale = scaler.get_scale()
                    if not finite(norm):
                        if not self.amp or attempt == 4 or old_scale <= 1e-8:
                            raise ValueError("nonfinite actor gradients")
                        scaler.update(new_scale=old_scale / 2)
                        continue
                    scaler.step(optimizer)
                    scaler.update()
                    if finite(norm) and (not self.amp or scaler.get_scale() >= old_scale):
                        break
                    if attempt == 4:
                        raise ValueError("AMP retries exhausted")
                cursor += len(selected)
                steps += 1
                if steps % 10 == 0:
                    print(f"ACTOR_UPDATE method={method} step={steps} epoch={epoch + 1} loss={loss_total:.4f}", flush=True)
                if time.monotonic() - last_save >= 900 or self.should_pause():
                    save("latest.pt")
                    last_save = time.monotonic()
                if self.should_pause():
                    raise SystemExit(f"RL_PAUSED actor={method} saved")
            metrics = self.evaluate(model)
            history.append({"epoch": epoch + 1, "steps": steps, **metrics})
            epoch, cursor, order = epoch + 1, 0, []
            save(f"ckpt-e{epoch}.pt")
            save("latest.pt")
            print(f"ACTOR_EPOCH method={method} epoch={epoch} persona_macro_nll={metrics['persona_macro_nll']:.4f}", flush=True)
        return model, history

    @torch.no_grad()
    def samples(self, model, method):
        records = []
        end_id = self.sp.piece_to_id("<|end|>")
        for i, row in enumerate(r for r in self.rows if r["split"] == "test"):
            prefix = row["ids"][:row["response_start"]]
            for sample in range(2):
                seed_all(self.args.seed + i * 7 + sample)
                inputs = torch.tensor([prefix], device=self.device, dtype=torch.long)
                with self.autocast():
                    generated = model.generate(inputs, max_new_tokens=min(80, self.cfg.context - len(prefix)),
                                               temperature=0.8, top_k=40, stop_id=end_id)
                output_ids = generated[0, len(prefix):].tolist()
                records.append({"trajectory_id": row["trajectory_id"], "target_id": row["target_id"],
                                "persona": row["persona"], "method": method, "sample": sample,
                                "prefix": row["prefix"], "response": self.sp.decode(output_ids),
                                "ids": output_ids, "ended": bool(output_ids and output_ids[-1] == end_id),
                                "evaluation": "single_response_on_observed_prefix_not_counterfactual_dialogue"})
        path = self.out / f"{method}-samples.private.jsonl"
        path.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in records))
        return records

    def run(self):
        features = self.features()
        weights = self.fit_critic(features)
        reference_metrics = self.evaluate(self.reference)
        atomic_json(self.out / "sft-metrics.json", reference_metrics)
        self.samples(self.reference, "sft")
        rewards = torch.tensor([r["episode_reward"] for r in self.rows])
        train = [i for i, r in enumerate(self.rows) if r["split"] == "train"]
        weighted = (3 * (rewards - rewards[train].mean())).clamp(-5, math.log(5)).exp()
        weighted /= weighted[train].mean()
        candidates = {}
        for method, w in (("weighted_sft", weighted), ("iql", weights)):
            model, history = self.actor(method, w)
            self.samples(model, method)
            delta = history[-1]["persona_macro_nll"] - reference_metrics["persona_macro_nll"]
            worst_delta = max(history[-1]["persona_nll"][p] - value
                              for p, value in reference_metrics["persona_nll"].items())
            candidates[method] = {"history": history, "persona_macro_nll_delta": delta,
                                  "worst_persona_nll_delta": worst_delta,
                                  "loss_gate_pass": delta <= 0.15 and worst_delta <= 0.5,
                                  "ai_generation_review": "pending",
                                  "adopted": False}
            del model
            if self.amp:
                torch.cuda.empty_cache()
        atomic_json(self.out / "result.json", {"status": "training_complete_evaluation_pending",
                    "reference": reference_metrics, "candidates": candidates,
                    "provisional": self.args.allow_provisional, "human_fun_improvement_proven": False})
        print("RL_PILOT_TRAINING_COMPLETE candidates saved; adoption requires generated-response review", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--init", type=Path, required=True)
    parser.add_argument("--init-sha256", required=True)
    parser.add_argument("--data", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--device", default="cuda")
    parser.add_argument("--threads", type=int, default=4)
    parser.add_argument("--seed", type=int, default=616)
    parser.add_argument("--actor-epochs", type=int, default=3)
    parser.add_argument("--critic-epochs", type=int, default=200)
    parser.add_argument("--actor-lr", type=float, default=1e-5)
    parser.add_argument("--actor-blocks", type=int, default=2)
    parser.add_argument("--accumulation", type=int, default=4)
    parser.add_argument("--kl", type=float, default=0.1)
    parser.add_argument("--replay-weight", type=float, default=1.0)
    parser.add_argument("--max-hours", type=float, default=0)
    parser.add_argument("--allow-provisional", action="store_true")
    args = parser.parse_args()
    if not math.isfinite(args.max_hours) or args.max_hours < 0:
        parser.error("max-hours must be finite and nonnegative")
    if min(args.actor_epochs, args.critic_epochs, args.actor_blocks, args.accumulation, args.threads) < 1:
        parser.error("epoch, block, accumulation and thread counts must be positive")
    if (not math.isfinite(args.actor_lr) or args.actor_lr <= 0 or
            any(not math.isfinite(x) or x < 0 for x in (args.kl, args.replay_weight))):
        parser.error("invalid learning rate or loss coefficient")
    Pilot(args).run()


if __name__ == "__main__":
    main()
