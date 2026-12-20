"""evex と CLI で話す。

    .venv-llm/bin/python scripts/llm/chat.py
    .venv-llm/bin/python scripts/llm/chat.py --ckpt scripts/llm/out/ckpt-e10.pt

コマンド:
    /temp <数>   温度 (既定 0.9)
    /raw         生成の生トークンを見せる/隠す
    /reset       会話を捨てる
    /quit        終了

新episode tokenizer では --reply-as 0..146 で生成話者を選ぶ。--speaker を
省略した入力者は匿名の <|a|>。旧世代は tokenizer ごとの話者形式を使う。
"""

import argparse
import re
import readline  # noqa: F401 - import するだけで行編集と履歴が効く
import sys
from pathlib import Path

import sentencepiece as spm
import torch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from model import Config, MicroLM  # noqa: E402
from episode_prompt import (corpus_format, fit_prompt, has_piece, response_text,
                            speaker_token, verify_tokenizer)  # noqa: E402

parser = argparse.ArgumentParser()
parser.add_argument("--corpus", default="corpus")  # リポジトリ root から実行する前提
parser.add_argument("--ckpt", default="scripts/llm/out/ckpt-e10.pt")
parser.add_argument("--temperature", type=float, default=0.9)
parser.add_argument("--top-k", type=int, default=40)
parser.add_argument("--max-new", type=int, default=80)
parser.add_argument("--threads", type=int, default=8)
parser.add_argument("--speaker", type=int, help="入力者の固有話者順位。省略時は匿名")
parser.add_argument("--reply-as", type=int, help="生成する固有話者順位 (episode 既定 0)")
parser.add_argument("--channel", default="0", help="channel 順位 (0..15 または x)")
# 直近いくつを文脈にするか。episode view は最大15件の先行発言を含む。
parser.add_argument("--history", type=int, default=16)
args = parser.parse_args()
if args.history <= 0 or args.max_new <= 0:
    parser.error("--history と --max-new は正の値が必要")

torch.set_num_threads(args.threads)
torch.set_grad_enabled(False)

corpus = Path(args.corpus)
sp = spm.SentencePieceProcessor(model_file=str(corpus / "tok.model"))
END_ID = sp.piece_to_id("<|end|>")
fmt = corpus_format(sp)
if not has_piece(sp, "<|end|>"):
    raise SystemExit("tokenizer に <|end|> が無い")

# 正規化が作った記号は発言ではない。出させると「(画像)」だけの返答になる
# (禁止前は実測 38%、禁止後 12%)。
BAN = [sp.piece_to_id(t) for t in ("<file>", "<url>", "<mention>", "<channel>", "<time>")
       if has_piece(sp, t)]

if fmt in ("episode", "legacy_named"):
    YOU = args.speaker if args.speaker is not None else "a"
    EVEX = args.reply_as if args.reply_as is not None else 0
    try:
        speaker_token(sp, YOU)
        speaker_token(sp, EVEX)
    except ValueError as exc:
        parser.error(str(exc))
elif fmt == "legacy_relative":
    if args.speaker is not None or args.reply_as is not None:
        parser.error("この tokenizer には固有話者順位が無い")
    YOU, EVEX = "a", "b"
else:
    if args.speaker is not None or args.reply_as is not None:
        parser.error("この tokenizer には固有話者順位が無い")
    YOU = EVEX = "other"

def resolve_ckpt(given):
    """指定が無い / 見つからないときは out/ の一番進んだ epoch を使う。

    `npm run chat` を引数なしで叩けるようにするため。掃きの出力
    (out/lr*/ckpt-e*.pt) は拾わない — 直下だけ見る。
    """
    path = Path(given)
    if path.exists():
        return path

    out = Path(__file__).resolve().parent / "out"
    found = sorted(
        out.glob("ckpt-e*.pt"),
        key=lambda q: int(re.search(r"e(\d+)", q.name).group(1)),
    )
    if not found:
        raise SystemExit(f"チェックポイントが無い: {given} も {out}/ckpt-e*.pt も見つからない")

    print(f"({given} が無いので {found[-1]} を使う)")
    return found[-1]


ckpt = resolve_ckpt(args.ckpt)
blob = torch.load(ckpt, map_location="cpu", weights_only=False)
try:
    verify_tokenizer(blob, corpus / "tok.model")
except ValueError as exc:
    parser.error(str(exc))
saved = blob["config"]
cfg_values = {key: value for key, value in saved.items() if key in Config.__dataclass_fields__}
cfg_values.update(n_kv_heads=saved.get("n_kv_heads", 0), ffn_dim=saved.get("ffn_dim", 0),
                  qk_norm=saved.get("qk_norm", False), ple=saved.get("ple", False),
                  dropout=0.0, attn_dropout=0.0)
cfg = Config(**cfg_values)
if cfg.vocab_size != sp.vocab_size():
    raise SystemExit(f"checkpoint/tokenizer 語彙不一致: {cfg.vocab_size} != {sp.vocab_size()}")
model = MicroLM(cfg)
model.load_state_dict(blob["model"])
model.eval()


# 会話は id / speaker / raw text / reply_to で持ち、窓ごとに mN を振り直す。
history = []
temperature = args.temperature
show_raw = False

val = blob.get("val_loss")
val_label = f"{val:.4f}" if val is not None else "未評価"
print(f"evex ({ckpt} / epoch {blob.get('epoch')} / val {val_label})")
print(f"{blob['config']['n_layers']}層 {blob['config']['d_model']}次元")
print(f"形式 {fmt} / /temp /raw /reset /quit\n")


def build_prompt():
    parent = history[-1]["id"] if history else None
    return fit_prompt(sp, history, EVEX, channel=args.channel, reply_to=parent,
                      fmt=fmt, max_turns=args.history, context=cfg.context,
                      reserve=args.max_new)


def generate_reply():
    _, ids, _ = build_prompt()
    tensor = torch.tensor([ids], dtype=torch.long)

    # 短すぎたら引き直す。禁止しても「これ」のような2文字が 12% 出る
    for _ in range(3):
        out = model.generate(
            tensor.clone(), max_new_tokens=args.max_new, temperature=temperature,
            top_k=args.top_k, stop_id=END_ID, ban_ids=BAN,
            min_new_tokens=0 if fmt == "episode" else 2,
        )
        raw = sp.decode(out[0, len(ids):].tolist())
        body = response_text(sp, out[0].tolist(), len(ids), END_ID)
        if len(body) >= 3:
            return body, raw
    return body, raw


while True:
    try:
        line = input("> ").strip()
    except (EOFError, KeyboardInterrupt):
        print()
        break

    if not line:
        continue

    if line in ("/quit", "/exit", "/q"):
        break

    if line == "/reset":
        history = []
        print("(会話を捨てた)")
        continue

    if line == "/raw":
        show_raw = not show_raw
        print(f"(生トークン {'表示' if show_raw else '非表示'})")
        continue

    if line.startswith("/temp"):
        try:
            temperature = float(line.split()[1])
            print(f"(温度 {temperature})")
        except (IndexError, ValueError):
            print(f"(いまの温度 {temperature})")
        continue

    if line.startswith("/"):
        print("(/temp /raw /reset /quit)")
        continue

    previous = history[-1]["id"] if history else None
    user_id = len(history)
    history.append({"id": user_id, "speaker": YOU, "text": line, "reply_to": previous})
    try:
        body, raw = generate_reply()
    except ValueError as exc:
        history.pop()
        print(f"({exc})")
        continue
    history.append({"id": user_id + 1, "speaker": EVEX, "text": body,
                    "reply_to": user_id})

    print(f"evex: {body}")
    if show_raw:
        print(f"  raw: {raw!r}")
