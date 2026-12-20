"""Prepare private, causal three-action trajectories for an AI-scored RL pilot.

No reward is inferred from reactions, reply counts, or conversation length.
The finite three-action task horizon is separate from a natural conversation end.
"""

import argparse
import collections
import hashlib
import json
from pathlib import Path

import sentencepiece as spm

from episode_prompt import build_prompt, normalize


def digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True).encode()).hexdigest()


def clean(message):
    return (not message["deleted"] and not message.get("editedAt") and
            message.get("originalAvailable") and bool(message.get("body", "").strip()) and
            message.get("body", "").strip() != "One message removed from a suspended account." and
            message["reply"]["kind"] != "forward" and
            not message.get("structure", {}).get("forwarded"))


def trajectory(episode, positions, sp, channel):
    messages = episode["messages"]
    target = messages[positions[0]]["speakerToken"]
    if len(positions) != 3 or any(messages[p]["speakerToken"] != target for p in positions):
        return None
    if positions[-1] - positions[0] > 16:
        return None
    # Missing or edited observations cannot become a clean offline transition.
    if not all(clean(m) for m in messages[max(0, positions[0] - 15):positions[-1] + 1]):
        return None
    for left, right in zip(positions, positions[1:]):
        if not any(m["authorId"] != messages[left]["authorId"] and not m.get("isBot")
                   for m in messages[left + 1:right]):
            return None
    transitions = []
    has_reply = False
    for index, at in enumerate(positions):
        action = messages[at]
        if not clean(action) or action.get("isBot"):
            return None
        context = messages[max(0, at - 15):at]
        if not context:
            return None
        parent_id = action["reply"]["exactParentId"]
        if parent_id and not any(m["id"] == parent_id for m in context):
            parent = next((m for m in messages[:at] if m["id"] == parent_id and clean(m)), None)
            if parent is None:
                return None
            context = [parent] + context
        # Do not silently change an unknown/out-of-window reply into a known edge.
        refs = {m["id"] for m in context}
        if any(m["reply"]["exactParentId"] and m["reply"]["exactParentId"] not in refs
               for m in context):
            return None
        roles = {}
        turns = []
        for message in context:
            token = message["speakerToken"]
            if token:
                speaker = int(token[3:-2])
            else:
                roles.setdefault(message["authorId"], "abcdefgh"[len(roles)] if len(roles) < 8 else "z")
                speaker = roles[message["authorId"]]
            turns.append({"id": message["id"], "speaker": speaker, "text": message["body"],
                          "reply_to": message["reply"]["exactParentId"]})
        prefix = build_prompt(sp, turns, int(target[3:-2]), channel=channel, reply_to=parent_id)
        response = normalize(action["body"]) + "<|end|>"
        prefix_ids = sp.encode(prefix, out_type=int)
        ids = sp.encode(prefix + response, out_type=int)
        if ids[:len(prefix_ids)] != prefix_ids:
            raise ValueError("tokenizer changed the response boundary")
        action_count = len(ids) - len(prefix_ids)
        if not 3 <= action_count <= 80 or len(ids) > 1024:
            return None
        transitions.append({
            "target_id": action["id"], "context_ids": [m["id"] for m in context],
            "reply_to": parent_id, "prefix": prefix, "response": response,
            "ids": ids, "response_start": len(prefix_ids),
            "remaining_actions": 3 - index, "task_terminal": index == 2,
            "conversation_terminal": "unknown", "reward": None,
        })
        has_reply |= bool(parent_id)
    if not has_reply:
        return None
    record = {
        "id": f"{episode['id']}:{target}:{positions[0]}", "episode_id": episode["id"],
        "component": episode["component"], "snapshot_id": episode["snapshotId"],
        "source_split": episode["split"], "persona": target,
        "horizon": "three_observed_persona_actions", "transitions": transitions,
        "review_context": [{"id": m["id"], "speaker": m["speakerToken"] or "anonymous",
                            "author_key": m["authorId"], "reply_to": m["reply"]["exactParentId"],
                            "text": m["body"]}
                           for m in messages[max(0, positions[0] - 6):positions[-1] + 1]],
    }
    record["content_sha256"] = digest(record)
    return record


def prepare(corpus, destination, *, personas=16, train_per_persona=4):
    if destination.exists():
        raise ValueError("destination already exists")
    sp = spm.SentencePieceProcessor(model_file=str(corpus / "tok.model"))
    channel_map = {r["id"]: str(r["rank"]) for r in json.loads((corpus / "channels.json").read_text())}
    candidates = collections.defaultdict(list)
    counts = collections.Counter()
    style = collections.defaultdict(list)
    for line in (corpus / "episodes.jsonl").open():
        ep = json.loads(line)
        channel = channel_map.get(ep["channelId"], "x")
        if channel != "x" and int(channel) >= 16:
            channel = "x"
        positions = collections.defaultdict(list)
        for at, message in enumerate(ep["messages"]):
            if message["speakerToken"] and clean(message) and not message.get("isBot"):
                positions[message["speakerToken"]].append(at)
                if ep["split"] == "train" and 8 <= len(message["body"]) <= 120:
                    item = {"text": message["body"], "component": ep["component"], "id": message["id"]}
                    choices = style[message["speakerToken"]]
                    choices.append((digest(item), item))
                    choices.sort(key=lambda x: x[0])
                    del choices[32:]
        for persona, indexes in positions.items():
            for start in range(len(indexes) - 2):
                record = trajectory(ep, indexes[start:start + 3], sp, channel)
                if record is None:
                    continue
                partition = ("train" if ep["split"] == "train" else
                             "dev" if int(digest(ep["component"])[0], 16) % 2 == 0 else "test")
                key = (persona, partition)
                counts[key] += 1
                choices = candidates[key]
                choices.append((digest(record["id"]), record))
                choices.sort(key=lambda x: x[0])
                del choices[40:]
                break  # one trajectory per persona per source episode
    eligible = [p for p, split in counts if split == "train" and counts[p, "dev"] and counts[p, "test"]]
    selected_personas = sorted(eligible, key=lambda p: (-counts[p, "train"], p))[:personas]
    selected, used_components = [], set()
    for partition, amount in (("test", 1), ("dev", 1), ("train", train_per_persona)):
        for persona in selected_personas:
            taken = 0
            for _, record in candidates[persona, partition]:
                if record["component"] in used_components:
                    continue
                record["split"] = partition
                selected.append(record)
                used_components.add(record["component"])
                taken += 1
                if taken == amount:
                    break
    if len(selected) < 24:
        raise ValueError(f"not enough independent eligible trajectories: {len(selected)}")
    destination.mkdir(mode=0o700, parents=True)
    records = destination / "trajectories.private.jsonl"
    records.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in selected))
    cards = {p: [v for _, v in style[p] if v["component"] not in used_components][:8]
             for p in selected_personas}
    (destination / "persona-examples.private.json").write_text(json.dumps(cards, ensure_ascii=False, indent=2) + "\n")
    manifest = {
        "schema": "evex.offline-episode-pilot.v1", "reward_source": "pending_AI_annotation",
        "trajectories_sha256": hashlib.sha256(records.read_bytes()).hexdigest(),
        "tokenizer_sha256": hashlib.sha256((corpus / "tok.model").read_bytes()).hexdigest(),
        "counts": dict(collections.Counter(r["split"] for r in selected)),
        "personas": selected_personas, "independent_components": len(used_components),
        "natural_termination_known": False, "task_horizon": 3,
        "source_split_preserved": True, "reaction_counts_used_for_reward": False,
    }
    (destination / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    print(json.dumps(manifest, ensure_ascii=False))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--corpus", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--personas", type=int, default=16)
    parser.add_argument("--train-per-persona", type=int, default=4)
    args = parser.parse_args()
    prepare(args.corpus, args.out, personas=args.personas, train_per_persona=args.train_per_persona)
