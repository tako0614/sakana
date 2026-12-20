"""Sample balanced private SFT replay and held-out persona regression probes."""

import argparse
import collections
import hashlib
import json
from pathlib import Path
import shutil

import numpy as np


def sample_views(corpus, split, amount, excluded):
    tokens = np.load(corpus / f"{split}.u16.npy", mmap_mode="r", allow_pickle=False)
    choices = collections.defaultdict(list)
    with (corpus / f"{split}.views.jsonl").open() as stream:
        for line in stream:
            row = json.loads(line)
            if row["episode"] in excluded or row["tokenLength"] > 512:
                continue
            start, length = row["tokenStart"], row["tokenLength"]
            response_start = row["targetStart"] - start
            if not 1 <= response_start < length or row["targetEnd"] != start + length:
                continue
            score = hashlib.sha256(("rl-persona-probe-v1:" + row["targetId"]).encode()).hexdigest()
            selected = choices[row["persona"]]
            if len(selected) >= amount and score >= selected[-1][0]:
                continue
            item = {"persona": row["persona"], "target_id": row["targetId"],
                    "episode": row["episode"], "source_split": split,
                    "ids": tokens[start:start + length].astype(int).tolist(),
                    "response_start": response_start}
            selected.append((score, item))
            selected.sort(key=lambda pair: pair[0])
            del selected[amount:]
    return [item for persona in sorted(choices) for _, item in choices[persona]]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--train-corpus", type=Path, required=True)
    parser.add_argument("--val-corpus", type=Path, required=True)
    parser.add_argument("--pilot", type=Path, required=True)
    args = parser.parse_args()
    if (args.pilot / "replay.private.jsonl").exists():
        raise ValueError("persona view output already exists")
    trajectories = [json.loads(line) for line in (args.pilot / "trajectories.private.jsonl").open()]
    components = {row["component"] for row in trajectories}
    excluded = set()
    # Exclude the entire source component, not only the sampled episode window.
    for line in (args.train_corpus / "episodes.jsonl").open():
        episode = json.loads(line)
        if episode["component"] in components:
            excluded.add(int(episode["id"].removeprefix("episode-")))
    replay = sample_views(args.train_corpus, "train", 8, excluded)
    probes = sample_views(args.val_corpus, "val", 2, excluded)
    for name, rows in (("replay", replay), ("probes", probes)):
        (args.pilot / f"{name}.private.jsonl").write_text(
            "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows))
    shutil.copyfile(args.train_corpus / "tok.model", args.pilot / "tok.model")
    result = {"replay_views": len(replay), "replay_personas": len({r['persona'] for r in replay}),
              "probe_views": len(probes), "probe_personas": len({r['persona'] for r in probes}),
              "max_context": 512, "excluded_components": len(components),
              "probe_precision": "two_views_per_persona_regression_probe_not_quality_proof"}
    (args.pilot / "persona-view-manifest.json").write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
