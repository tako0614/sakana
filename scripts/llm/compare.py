"""Compare checkpoints using each checkpoint's own tokenizer and prompt layout.

    .venv-llm/bin/python scripts/llm/compare.py --out evex53/pretrain-s2 --corpus corpus-v13
    .venv-llm/bin/python scripts/llm/compare.py \
      --candidate evex53 evex53/pretrain-s2/ckpt-e8.pt corpus-v13 \
      --candidate evex6 /path/to/ckpt-e1.pt corpus-v14-evex6 \
      --prompt 'Cloudflare Containers ってどうなん' --speaker 3 --reply-as 0

With speakers.json, rank 3/0 is resolved to a user ID in the first named
corpus and mapped into every other corpus. Use --rank-only explicitly when
anonymous Kaggle artifacts have no speaker registry.
"""

import argparse
import json
import mmap
import os
import re
from pathlib import Path

import sentencepiece as spm
import torch

from episode_prompt import (corpus_format, fit_prompt, response_text,
                            speaker_token, verify_tokenizer)
from model import Config, MicroLM

parser = argparse.ArgumentParser()
parser.add_argument("--corpus", default="corpus", help="旧 --out モード用 corpus")
parser.add_argument("--out", default="scripts/llm/out", help="旧モード: この直下の ckpt-e*.pt")
parser.add_argument("--candidate", nargs=3, action="append", metavar=("NAME", "CKPT", "CORPUS"),
                    help="比較するモデルと対応する tokenizer。複数回指定できる")
parser.add_argument("--prompt", action="append", help="同じ意味で各形式に符号化する入力文。複数可")
parser.add_argument("--speaker", type=int, default=3, help="最初の固有話者 corpus での入力者順位")
parser.add_argument("--reply-as", type=int, default=0, help="最初の固有話者 corpus での生成者順位")
parser.add_argument("--channel", default="x", help="channel 順位 (0..15 または x)。既定 x は世代間で同じ未知 channel")
parser.add_argument("--rank-only", action="store_true",
                    help="speakers.json が無くても数値順位をそのまま使う。世代間の人物一致は保証しない")
parser.add_argument("--n", type=int, default=2, help="1 プロンプトあたりの生成数")
parser.add_argument("--max-new", type=int, default=60)
parser.add_argument("--check-copy", action="store_true", help="train.txt との逐語一致を調べる")
parser.add_argument("--threads", type=int, default=int(os.environ.get("OMP_NUM_THREADS", 4)))
args = parser.parse_args()
if args.n <= 0 or args.max_new <= 0:
    parser.error("--n と --max-new は正の値が必要")
torch.set_num_threads(args.threads)
torch.set_grad_enabled(False)


def candidates():
    if args.candidate:
        return [(name, Path(ckpt), Path(corpus)) for name, ckpt, corpus in args.candidate]
    found = sorted(Path(args.out).glob("ckpt-e*.pt"),
                   key=lambda p: int(re.search(r"e(\d+)", p.name).group(1)))
    if not found:
        parser.error(f"チェックポイントが無い: {args.out}")
    return [(p.stem, p, Path(args.corpus)) for p in found]


def registry(corpus):
    path = corpus / "speakers.json"
    return json.loads(path.read_text(encoding="utf8")) if path.is_file() else None


def person_id(rows, rank):
    if rows is None or not 0 <= rank < len(rows):
        raise ValueError(f"speakers.json に順位 {rank} が無い")
    found = rows[rank].get("userId") or rows[rank].get("id")
    if found is None:
        raise ValueError("speakers.json に人物 ID が無い。順位だけなら --rank-only")
    return found


def mapped_rank(rows, user_id):
    for index, row in enumerate(rows):
        if (row.get("userId") or row.get("id")) == user_id:
            return index
    raise ValueError("比較対象 corpus に同じ話者がいない")


def copy_rate(text, train_map):
    body = re.sub(r"<\|[^|]*\|>|<nl>|<[a-z]+>", " ", text)
    pieces = [s for s in re.split(r"[\s。、！？]+", body) if len(s) >= 20]
    hits = [s for s in pieces if s.encode("utf8") in train_map]
    return len(hits), max((len(s) for s in hits), default=0)


items = candidates()
if len({name for name, _, _ in items}) != len(items):
    parser.error("--candidate NAME は重複できない")
semantic_prompts = args.prompt or [
    "Cloudflare Containers ってどうなん", "rebase 疲れた", "これバグってる？",
]
registries = {corpus: registry(corpus) for _, _, corpus in items}
formats = {corpus: corpus_format(spm.SentencePieceProcessor(model_file=str(corpus / "tok.model")))
           for _, _, corpus in items}
named_corpora = [corpus for corpus in formats if formats[corpus] in ("episode", "legacy_named")]
first_named = named_corpora[0] if named_corpora else None
source_id = target_id = None
if first_named is not None and registries[first_named] is not None and not args.rank_only:
    source_id = person_id(registries[first_named], args.speaker)
    target_id = person_id(registries[first_named], args.reply_as)
if len(set(named_corpora)) > 1 and not args.rank_only:
    if any(registries[corpus] is None for corpus in named_corpora):
        parser.error("世代間で同じ人物を比べるには各 corpus の speakers.json が必要。順位だけなら --rank-only")

summary = []
for name, path, corpus in items:
    sp = spm.SentencePieceProcessor(model_file=str(corpus / "tok.model"))
    fmt = formats[corpus]
    rows = registries[corpus]
    if fmt in ("episode", "legacy_named"):
        if rows is not None and source_id is not None and not args.rank_only:
            source_rank, target_rank = mapped_rank(rows, source_id), mapped_rank(rows, target_id)
        else:
            source_rank, target_rank = args.speaker, args.reply_as
        speaker_token(sp, source_rank)
        speaker_token(sp, target_rank)
    elif fmt == "legacy_relative":
        source_rank, target_rank = "a", "b"
    else:
        source_rank = target_rank = "other"

    blob = torch.load(path, map_location="cpu", weights_only=False)
    try:
        verify_tokenizer(blob, corpus / "tok.model")
    except ValueError as exc:
        parser.error(f"{name}: {exc}")
    saved = blob["config"]
    cfg_values = {key: value for key, value in saved.items() if key in Config.__dataclass_fields__}
    cfg_values.update(n_kv_heads=saved.get("n_kv_heads", 0), ffn_dim=saved.get("ffn_dim", 0),
                      qk_norm=saved.get("qk_norm", False), ple=saved.get("ple", False),
                      dropout=0.0, attn_dropout=0.0)
    cfg = Config(**cfg_values)
    if cfg.vocab_size != sp.vocab_size():
        raise SystemExit(f"{name}: checkpoint/tokenizer 語彙不一致: {cfg.vocab_size} != {sp.vocab_size()}")
    model = MicroLM(cfg)
    model.load_state_dict(blob["model"])
    model.eval()
    end_id = sp.piece_to_id("<|end|>")
    if end_id == sp.unk_id():
        raise SystemExit(f"{name}: tokenizer に <|end|> が無い")

    val = blob.get("val_loss")
    val_label = f"{val:.4f}" if val is not None else "未評価"
    print(f"\n{'=' * 72}\n{name} / {fmt} / {source_rank}->{target_rank} "
          f"/ epoch {blob.get('epoch')} / val {val_label}\n{'=' * 72}")

    copies = longest = 0
    train_file = train_map = None
    if args.check_copy:
        train_file = (corpus / "train.txt").open("rb")
        train_map = mmap.mmap(train_file.fileno(), 0, access=mmap.ACCESS_READ)
    try:
        for prompt in semantic_prompts:
            turns = [{"id": 0, "speaker": source_rank, "text": prompt}]
            _, ids, _ = fit_prompt(sp, turns, target_rank, channel=args.channel,
                                   reply_to=0, fmt=fmt, max_turns=1,
                                   context=cfg.context, reserve=args.max_new)
            seed = torch.tensor([ids], dtype=torch.long)
            for i in range(args.n):
                torch.manual_seed(1000 + i)
                got = model.generate(seed.clone(), max_new_tokens=args.max_new,
                                     temperature=0.9, top_k=40, stop_id=end_id)
                answer = response_text(sp, got[0].tolist(), len(ids), end_id)
                if train_map is not None:
                    n, span = copy_rate(answer, train_map)
                    copies += n
                    longest = max(longest, span)
                print(f"\n--- {prompt[:40]}… #{i + 1}\n{answer}")
    finally:
        if train_map is not None:
            train_map.close()
            train_file.close()

    summary.append({"name": name, "epoch": blob.get("epoch"), "val": val,
                    "copies": copies, "longest_copy": longest})
    del model, blob

print(f"\n{'=' * 72}\nまとめ\n{'=' * 72}")
for row in summary:
    val = f"{row['val']:.4f}" if row["val"] is not None else "未評価"
    suffix = f" / 逐語コピー {row['copies']} 箇所 (最長 {row['longest_copy']} 字)" if args.check_copy else ""
    print(f"{row['name']}: epoch {row['epoch']} / val {val}{suffix}")
