"""学習ループ。CPU でも GPU でも回る。

    # 速度だけ測る (これで所要時間を決める)。**本番の前に必ず通す**
    .venv-llm/bin/python scripts/llm/train.py --bench

    # 本番 (CPU)
    .venv-llm/bin/python scripts/llm/train.py --epochs 8

    # 本番 (GPU)。batch を上げないと GPU が埋まらない
    python train.py --corpus corpus-v4 --epochs 4 --batch 64 --lr 1e-3

モデルの大きさは環境変数で決まる (model.py の Config):

    LLM_DMODEL=384 LLM_LAYERS=8 LLM_HEADS=6 LLM_CONTEXT=1024   # evex-3  15.8M
    LLM_DMODEL=256 LLM_LAYERS=6 LLM_HEADS=4 LLM_CONTEXT=512    # evex-2   5.87M

train / val は build-corpus.mjs が時系列で切ってある。val は最後の 14 日で、
ランダム分割にしていない (完全一致の短文が 23% あるので時間で切らないと嘘になる)。
epoch ごとにチェックポイントと生成サンプルを残すので、あとから
「val が最小の点」と「文体が一番らしい点」を比べられる。
"""

import argparse
import hashlib
import json
import math
import os
import random
import tempfile
import time
from pathlib import Path

import numpy as np
import sentencepiece as spm
import torch

from model import Config, MicroLM

parser = argparse.ArgumentParser()
parser.add_argument("--corpus", default="corpus")
parser.add_argument("--out", default="scripts/llm/out")
# どのファイルを train に使うか。**二段学習のため。**
#   pretrain … 外部の会話 + evex。会話能力の土台を作る (段1)
#   train    … evex だけ。口調と 147 人を焼き付ける (段2)
# val はどちらの段でも evex のものを使う ({corpus}/val.txt) —
# 「外部を混ぜている最中に evex の val がどう動くか」が見たい値そのもの。
parser.add_argument("--train-name", default="train", help="{corpus}/<name>.txt を学習に使う")
parser.add_argument("--stage-id", default=None, help="runner の段階識別子。再開時は同一値が必須")
# 段1 のチェックポイントから続ける。形が違うものは弾く
parser.add_argument("--init", default=None, help="重みの初期値にする ckpt (段2 用)")
parser.add_argument("--resume", default=None,
                    help="同じ学習を完全再開する full-state ckpt。--epochs は元の総epoch数")
parser.add_argument("--epochs", type=int, default=8)
parser.add_argument("--batch", type=int, default=24)
parser.add_argument("--eval-batch", type=int, default=0,
                    help="fp32評価のmicrobatch。0 は学習batchと同じ (従来挙動)")
parser.add_argument("--eval-iters", type=int, default=20,
                    help="epoch末の各評価で引くbatch数。既定20")
parser.add_argument("--lr", type=float, default=3e-4)
parser.add_argument("--warmup", type=float, default=0.02)
parser.add_argument("--bench", action="store_true", help="200 step だけ回して速度を出す")
# i5-12600K は P コア 6 + E コア 4 の 16 スレッド。同期並列の行列積を全スレッドに
# 広げると P コアが E コアを待つので、素朴に 16 を指定すると逆に遅い
# (実測 attn_dropout=0 で 16 スレッド 2,104 → 12 スレッド 5,476 tok/s)。
parser.add_argument("--threads", type=int, default=12)
# GPU が使えるなら使う。auto は「あれば cuda」。
# CPU 決め打ちにしていたので、GPU のある機械に移しても回せなかった。
parser.add_argument("--device", default="auto", choices=["auto", "cpu", "cuda"])
parser.add_argument("--data-device", default="auto", choices=["auto", "cpu"],
                    help="cpu はトークン列をRAMに置き、窓だけ計算deviceへ転送する")
# 半精度で回す。**cuda に載せるだけでは速くならない。**
#
# 15.7M は 1 トークン 6×15.7M = 94 MFLOP。T4 の fp32 は 8.1 TFLOPS しかないので、
# 実効 25% で 24k tok/s = 14700K の CPU (実測 12k) の 2 倍にしかならない。
# 効くのは tensor core で、fp16 なら 65 TFLOPS ある。
#
# T4 (Turing / sm_75) には bf16 が無いので fp16 + GradScaler。sm_80 以上なら
# bf16 でスケーリング不要。重みは fp32 のまま持つ (finetune.py と同じ形)。
parser.add_argument("--amp", action=argparse.BooleanOptionalAction, default=True,
                    help="cuda のとき半精度で回す (cpu では無視される)")
# weight decay をどこに掛けるか。
#   all      … 全パラメータ (evex-1 と同じ。既定はこちらにして対照を崩さない)
#   matrices … 行列だけ。RMSNorm のゲインと埋め込みを外す
# 1次元パラメータに weight decay を掛けるのは標準的には有害とされる。
# 埋め込みは 5.87M のうち 105万 (18%) なので効き方が大きい。
parser.add_argument("--wd-mode", default="all", choices=["all", "matrices"])
# 正規化が作った記号 (<file> <url> <mention> <channel> <time>) を損失から外す。
# 文脈には残るので流れは学べるが、自分では書かなくなる
parser.add_argument("--mask-tokens", action=argparse.BooleanOptionalAction, default=True)
# 話者ごとの学習率の倍率の上限。1.0 で無効。
#
# 147 人の発言数は **最多 55,964 / 最少 203 で 276 倍**の開きがあり、下位50人の
# 合計は全体の 2.7% しかない。話者トークンは「その人が喋ったときにしか勾配が
# 来ない」ので、少ない人ほど更新回数が足りず、`/as` でその人を指名しても
# 実質学習されていない。
#
# **基準は幾何平均にする。**素朴に `sqrt(最多件数 / その人の件数)` にすると
# 上限 ×4 で 147 人中 116 人が上限に張り付き、「補正」ではなく
# 「話者だけ一律 4 倍」になる (実測)。幾何平均 (1,187 件) を基準にすると
# 多い人は下げ・少ない人は上げる形になり、埋め込み全体の学習率は動かない:
#
#   最多 55,964 件 → ×0.33     50位 1,816 件 → ×0.81
#   100位   415 件 → ×1.69     最少   203 件 → ×2.42     (上限 3.0)
parser.add_argument("--speaker-lr-cap", type=float, default=1.0)
# 学習に使うトークン数の上限。0 で無制限 (既定)。
#
# **形を振るときの等計算量比較に使う。**段1 は 179M トークンあるので、
# 15 分の振りでは 1 epoch も回らない。同じ「見るトークン数」で切れば、
# 大きい模型ほど不利という等トークン比較にならず、同じ持ち時間の比較になる
# (実測の tok/s × 分 をここに入れる)。
parser.add_argument("--max-tokens", type=int, default=0)
# torch.compile で学習の 1 step を融合する。
#
# **この規模ではここがいちばん効く見込み。**実測 54,556 tok/s は T4 の理論値
# (fp16 65 TFLOPS) の 7.9% しか使えていない。19M は行列が小さいので、
# RMSNorm の fp32 往復・RoPE の stack・SwiGLU の要素積といった**帯域律速の
# 小さいカーネルの数**で律速している。融合すればそこが縮む。
#
# 生成と保存は**元のモジュール**を使う (`uncompiled`)。compile 越しに generate すると
# 形が毎回変わって再コンパイルの嵐になるし、state_dict のキーに
# `_orig_mod.` が付いて推論側が読めなくなる。
parser.add_argument("--compile", action=argparse.BooleanOptionalAction, default=False)
# 途中保存は latest.pt に原子的に書く。ckpt-eN.pt は epoch 完了時のみ。
parser.add_argument("--save-steps", type=int, default=0)
parser.add_argument("--save-every-minutes", type=float, default=15.0,
                    help="途中の latest.pt 保存間隔。0 で無効 (既定15分)")
parser.add_argument("--max-hours", type=float, default=0.0,
                    help="今回の実行の時間上限。step 境界で保存して正常終了。0 で無制限")
parser.add_argument("--target-tokens", type=int, default=0,
                    help="mask後の正解token提示数で終了/LRを管理。0は従来のepoch管理")
parser.add_argument("--evaluate-every-tokens", type=int, default=0)
parser.add_argument("--pause-at-tokens", type=int, default=0,
                    help="絶対token進捗で評価保存して一時停止。resumeの学習契約は変えない")
parser.add_argument("--pause-after-epoch", type=int, default=0)

# --- evex-5 で足したもの。**既定は全部これまでどおり** ---
#
# Muon: 2 次元の行列だけを直交化して更新する optimizer。同じ精度に AdamW の
# 52% の FLOP で届くと報告されている (arXiv:2502.16982)。**埋め込みと 1 次元は
# AdamW のまま**にする決まりなので、`--wd-mode matrices` の分割がそのまま使える。
# 伸びなければ `--optimizer adamw` で即戻せる
parser.add_argument("--optimizer", default="adamw", choices=["adamw", "muon"])
# WSD: warmup → 一定 → 最後だけ減衰。cosine と違って**総ステップを先に決めなくて
# よい**ので、段1 の途中の重みがそのまま段2 の初期値として使える (MiniCPM)。
# 段1 を 1 回だけ回して段2 を何本も分岐させるために要る
parser.add_argument("--schedule", default="cosine", choices=["cosine", "wsd"])
# 最後の何割を減衰に使うか。段2 は 1.0 (最初から減衰) にして仕上げ相にする
parser.add_argument("--decay-frac", type=float, default=0.2)
# z-loss: logsumexp を 0 に寄せて logits の絶対値が膨らむのを抑える。
# fp16 で回すときの安定化。0 で切る
parser.add_argument("--z-loss", type=float, default=0.0)
# 損失を何分割して計算するか。1 で分割しない。
#
# **logits は batch×context×語彙。**48×1024×12288×4B = 2.25GB あって、
# これが 2 回 OOM を出した張本人。時間方向に割れば実体化する量が 1/n になり、
# 同じメモリで batch を増やせる
parser.add_argument("--loss-chunks", type=int, default=1)
# 文書内マスク。窓が会話をまたいだとき、前の会話にアテンションさせない。
#
# **いまは会話を連結して context で切っているので、1 つの窓に 1〜3 会話が入る。**
# 素の因果マスクだと、いま書いている発言が**無関係な前の会話**を参照できる。
# ここを塞ぐと言語モデリングと文脈内学習が良くなると報告がある (Trillion 7B)。
#
# ただし**マスクを渡すと融合カーネルから落ちて遅くなる**。bench で実測して決める
parser.add_argument("--doc-mask", action=argparse.BooleanOptionalAction, default=False)
# Rho-1: 参照モデルで採点したトークンだけ学習する (uint8 の 0/1 配列)。
# **入力としては全部見せたまま、損失からだけ外す**ので、文脈は壊れない
parser.add_argument("--keep-mask", default=None)
parser.add_argument("--val-keep-mask", default=None,
                    help="val の損失対象トークンを示す、val と同じ長さの 0/1 配列")
parser.add_argument("--train-windows", default=None,
                    help="全viewの[start,length]を持つ .npy。persona headerから丸ごと学習")
parser.add_argument("--val-windows", default=None,
                    help="val全viewの[start,length]を持つ .npy")
parser.add_argument("--length-buckets", action="store_true",
                    help="whole-viewを128/256/512/1024長にまとめてpadを減らす")
args = parser.parse_args()
if min(args.target_tokens, args.evaluate_every_tokens, args.pause_at_tokens, args.pause_after_epoch) < 0:
    parser.error("token/epoch pause values must be nonnegative")
if args.evaluate_every_tokens and not args.target_tokens:
    parser.error("token evaluation requires --target-tokens")
if args.pause_at_tokens and not args.target_tokens:
    parser.error("token pause requires --target-tokens")
if args.init and args.resume:
    parser.error("--init と --resume は併用できない")
if args.resume and args.bench:
    parser.error("--resume と --bench は併用できない")
if (args.epochs < 1 or args.batch < 1 or args.eval_batch < 0 or args.eval_iters < 1 or
        args.save_steps < 0 or
        args.save_every_minutes < 0 or args.max_hours < 0):
    parser.error("epochs/batch は正、保存間隔と max-hours は非負にする")
if bool(args.train_windows) != bool(args.val_windows):
    parser.error("--train-windows と --val-windows は両方指定する")
if args.train_windows and (not args.keep_mask or not args.val_keep_mask or args.max_tokens):
    parser.error("whole-view 学習は両方のkeep-maskが必須で、--max-tokens と併用できない")
if args.length_buckets and not args.train_windows:
    parser.error("--length-buckets は --train-windows/--val-windows が必要")

corpus = Path(args.corpus)
out = Path(args.out)
out.mkdir(parents=True, exist_ok=True)

torch.manual_seed(0)
random.seed(0)
np.random.seed(0)
torch.set_num_threads(args.threads)

sp = spm.SentencePieceProcessor(model_file=str(corpus / "tok.model"))
cfg = Config(vocab_size=sp.get_piece_size())


def load(name):
    """会話を連結して 1 本の列にする。会話の境界は <|conv|> / <|end|> が持っている。"""
    cache = corpus / f"{name}.u16.npy"
    if cache.exists():
        return np.load(cache)

    lines = (corpus / f"{name}.txt").read_text(encoding="utf8").splitlines()
    ids = []
    for chunk in sp.encode(lines, out_type=int):
        ids.extend(chunk)

    # 語彙 4096 なので uint16 で足りる (int64 だと 4 倍のメモリと帯域を食う)
    arr = np.asarray(ids, dtype=np.uint16)
    np.save(cache, arr)
    return arr


train_ids = load(args.train_name)
val_ids = load("val")

# Rho-1 の採点結果。train_ids と**同じ長さ**でなければ位置がずれるので止める
keep_mask = None
if args.keep_mask:
    keep_mask = np.load(args.keep_mask)
    if len(keep_mask) != len(train_ids):
        raise SystemExit(
            f"keep-mask の長さが合わない ({len(keep_mask):,} 対 {len(train_ids):,})。"
            f"採点したコーパスと学習するコーパスが違う")
    kept = int(keep_mask.sum())
    print(f"Rho-1: {kept:,} / {len(keep_mask):,} トークン "
          f"({kept / len(keep_mask) * 100:.1f}%) だけ損失に入れる")

val_keep_mask = None
if args.val_keep_mask:
    val_keep_mask = np.load(args.val_keep_mask)
    if len(val_keep_mask) != len(val_ids):
        raise SystemExit(
            f"val-keep-mask の長さが合わない ({len(val_keep_mask):,} 対 {len(val_ids):,})")
    kept = int(val_keep_mask.sum())
    if kept == 0:
        raise SystemExit("val-keep-mask に評価対象トークンが無い")
    print(f"val keep-mask: {kept:,} / {len(val_keep_mask):,} トークンを評価")


def load_windows(path, ids, keep, name):
    if path is None:
        return None
    windows = np.load(path, mmap_mode="r")
    if (windows.ndim != 2 or windows.shape[1] != 2 or windows.shape[0] == 0 or
            windows.dtype != np.int64):
        raise SystemExit(f"{name} windows は空でない int64 配列 (N,2) が必要")
    start, length = windows[:, 0], windows[:, 1]
    if (np.any(start < 0) or np.any(length < 2) or
            np.any(length > cfg.context + 1) or np.any(start > len(ids) - length)):
        raise SystemExit(f"{name} windows が token 範囲または context を超える")
    # exporter の契約を検証。対象が無いviewを引くと全ignoreで学習stepを失う。
    if keep is not None:
        for first, size in windows:
            if not np.any(keep[int(first) + 1:int(first) + int(size)]):
                raise SystemExit(f"{name} windows に target の無いviewがある: start={first}")
    return windows


train_windows = load_windows(args.train_windows, train_ids, keep_mask, "train")
val_windows = load_windows(args.val_windows, val_ids, val_keep_mask, "val")
BUCKET_CONTEXTS = tuple(size for size in (128, 256, 512, 1024) if size < cfg.context) + (cfg.context,)


def make_bucket_rows(windows):
    if not args.length_buckets or windows is None:
        return None
    labels = np.searchsorted(np.asarray(BUCKET_CONTEXTS) + 1, windows[:, 1])
    return tuple(np.flatnonzero(labels == bucket) for bucket in range(len(BUCKET_CONTEXTS)))


train_bucket_rows = make_bucket_rows(train_windows)
val_bucket_rows = make_bucket_rows(val_windows)

if args.max_tokens and len(train_ids) > args.max_tokens:
    # **先頭から切る。**コーパスは build-corpus.mjs が時系列に並べているので、
    # 先頭を取ると古い会話だけになる…が、pretrain.txt は外部が先で evex が後ろ
    # なので先頭切りだと evex が丸ごと落ちる。等間隔で間引く
    step = max(1, len(train_ids) // args.max_tokens)
    if step > 1:
        # 連続した並びを保ちたいので、間引くのではなく**塊で拾う**。
        # 1 塊 = context の 64 倍にしておけば、窓の中で文脈が切れない
        block = 64 * cfg.context
        spans = [slice(i, i + block) for i in range(0, len(train_ids), block * step)]
        train_ids = np.concatenate([train_ids[s] for s in spans])[: args.max_tokens]
        if keep_mask is not None:
            keep_mask = np.concatenate([keep_mask[s] for s in spans])[: args.max_tokens]
    else:
        train_ids = train_ids[: args.max_tokens]
        if keep_mask is not None:
            keep_mask = keep_mask[: args.max_tokens]
    print(f"上限 {args.max_tokens:,} トークンに絞った ({step} 塊に 1 塊)")

if ((not args.train_windows and len(train_ids) <= cfg.context + 1) or
        len(val_ids) <= cfg.context + 1):
    raise SystemExit("train/val のトークン数が context+1 以下で窓を切れない")


def digest_array(value):
    """実際に使うトークン/マスク列を hash する。パスや mtime では判定しない。"""
    contiguous = np.ascontiguousarray(value)
    digest = hashlib.sha256()
    digest.update(str(contiguous.shape).encode("ascii"))
    digest.update(str(contiguous.dtype).encode("ascii"))
    digest.update(memoryview(contiguous).cast("B"))
    return digest.hexdigest()


def digest_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


DATA_ID = {
    "tokenizer": digest_file(corpus / "tok.model"),
    "train": digest_array(train_ids),
    "val": digest_array(val_ids),
    "keep_mask": digest_array(keep_mask) if keep_mask is not None else None,
    "val_keep_mask": digest_array(val_keep_mask) if val_keep_mask is not None else None,
    "train_windows": digest_file(args.train_windows) if train_windows is not None else None,
    "val_windows": digest_file(args.val_windows) if val_windows is not None else None,
}
if args.speaker_lr_cap > 1.0:
    speaker_file = next((corpus / name for name in ("speaker-counts.json", "speakers.json")
                         if (corpus / name).exists()), None)
    DATA_ID["speaker_counts"] = digest_file(speaker_file) if speaker_file else None

RESUME_ARGS = (
    "train_name", "stage_id", "epochs", "batch", "eval_batch", "eval_iters", "lr", "warmup", "threads", "device", "amp",
    "data_device", "wd_mode", "mask_tokens", "speaker_lr_cap", "max_tokens", "compile",
    "length_buckets",
    "target_tokens", "evaluate_every_tokens",
    "optimizer", "schedule", "decay_frac", "z_loss", "loss_chunks", "doc_mask",
)
RUN_ID = {
    "config": vars(cfg).copy(),
    "args": {name: getattr(args, name) for name in RESUME_ARGS},
    "data": DATA_ID,
    "torch_version": torch.__version__,
    "code": {"train": digest_file(Path(__file__)),
             "model": digest_file(Path(__file__).with_name("model.py"))},
}

# v8 wrote healthy full-state checkpoints with this exact source pair. The only
# accepted code transition fixes CPU RNG placement while loading that state.
RNG_RESTORE_PREDECESSOR_CODE = {
    "train": "57a8595d9e5dcf65b4284f5947120cb4edd05a629145477b5e4f570dc5c42684",
    "model": "d1006bc1652b85e4170a16db3fb5b54bd4779ecb6673d871d80b40e3d36cc79f",
}


def compatible_resume_run_id(saved_run_id):
    if saved_run_id == RUN_ID:
        return True
    return (isinstance(saved_run_id, dict) and
            saved_run_id.keys() == RUN_ID.keys() and
            saved_run_id.get("code") == RNG_RESTORE_PREDECESSOR_CODE and
            RUN_ID["code"]["model"] == RNG_RESTORE_PREDECESSOR_CODE["model"] and
            all(saved_run_id[key] == RUN_ID[key] for key in RUN_ID if key != "code"))


def numeric_failure(step, phase, detail):
    """Do not advance or publish a run after arithmetic becomes invalid."""
    print(f"TRAIN_NUMERIC_FAILURE step={step} phase={phase} detail={detail}", flush=True)
    raise SystemExit(1)


def first_nonfinite(value, name):
    """Find a bad tensor/scalar in a checkpoint without copying it to the host."""
    if isinstance(value, torch.Tensor):
        return name if not bool(torch.isfinite(value).all().item()) else None
    if isinstance(value, (int, float)):
        return name if not math.isfinite(value) else None
    if isinstance(value, dict):
        for key, item in value.items():
            bad = first_nonfinite(item, f"{name}.{key}")
            if bad:
                return bad
    elif isinstance(value, (list, tuple)):
        for index, item in enumerate(value):
            bad = first_nonfinite(item, f"{name}[{index}]")
            if bad:
                return bad
    return None


def require_finite(value, step, phase, name):
    bad = first_nonfinite(value, name)
    if bad:
        numeric_failure(step, phase, bad)


def require_usable_scaler(state, step, phase):
    require_finite(state, step, phase, "scaler")
    scale = state.get("scale")
    if scale is not None and (not isinstance(scale, (int, float)) or scale <= 0):
        numeric_failure(step, phase, f"scaler.scale={scale}")

print(f"train {len(train_ids):,} トークン ({args.train_name}.txt) / val {len(val_ids):,} トークン")
print(f"vocab {cfg.vocab_size} / layers {cfg.n_layers} / d_model {cfg.d_model} "
      f"/ context {cfg.context} / dropout {cfg.dropout} (attn {cfg.attn_dropout})")
print(f"threads {args.threads} / batch {args.batch} / wd {args.wd_mode}")

model = MicroLM(cfg)
params = model.parameter_count()
print(f"パラメータ {params:,} ({params / 1e6:.2f}M)")

# --- 段1 の続きから始める ---
#
# **形が 1 つでも違ったら止める。**vocab や d_model が違う ckpt を
# strict=False で読ませると、合ったテンソルだけ入って残りは初期値のまま走る。
# 例外は出ないので「なぜか収束しない run」として時間だけ溶ける。
if args.init:
    blob = torch.load(args.init, map_location="cpu", weights_only=False)
    require_finite(blob.get("model", {}), blob.get("global_step", 0), "init", "model")
    saved = blob.get("config", {})
    required = ("vocab_size", "n_layers", "d_model", "n_heads", "context")
    missing = [key for key in required if key not in saved]
    if missing:
        raise SystemExit(f"--init のconfigが足りない: {missing}")
    mismatch = {k: (saved[k], getattr(cfg, k)) for k in required
                if saved[k] != getattr(cfg, k)}
    # 旧checkpointで新フィールドが無い場合は、当時のMHA/既定FFN幅を明示的に再現。
    old_ffn = saved.get("ffn_dim", 0) or (int(saved["d_model"] * 4 * 2 / 3) + 63) // 64 * 64
    semantic = {
        "n_kv_heads": (saved.get("n_kv_heads", 0) or saved["n_heads"], cfg.kv_heads),
        "d_ff": (old_ffn, cfg.d_ff),
        "qk_norm": (saved.get("qk_norm", False), cfg.qk_norm),
        "ple": (saved.get("ple", False), cfg.ple),
    }
    if saved.get("ple", False) or cfg.ple:
        semantic["d_ple"] = (saved.get("d_ple", 64), cfg.d_ple)
    mismatch.update({k: pair for k, pair in semantic.items() if pair[0] != pair[1]})
    if mismatch:
        raise SystemExit(f"--init の形が違う: {mismatch}")

    model.load_state_dict(blob["model"])
    saved_val = blob.get("val_loss")
    val_text = f"{saved_val:.4f}" if isinstance(saved_val, (int, float)) else "未評価"
    print(f"初期値 {args.init} (epoch {blob.get('epoch')} / val {val_text})")

def cuda_usable():
    """torch.cuda.is_available() だけでは足りない。

    GTX 960 (sm_52) では is_available() が True を返すのに、カーネルを起動すると
    「no kernel image is available」で落ちる。

    **対応表との突き合わせではなく、実際にカーネルを起動して確かめる。**
    以前は `get_device_capability()` が `get_arch_list()` に**完全一致**するかを
    見ていたが、それだと L4 (sm_89) を弾いた — wheel が sm_80/86/90 を積んでいて
    sm_89 が一覧に無くても、PTX から JIT されて普通に動く。
    HF Jobs の l4x1 で静かに CPU に落ち、200 step の bench が 24 分たっても
    終わらなかった (しかも bench は出力を握っていたので理由が見えなかった)。
    """
    if not torch.cuda.is_available():
        return False

    try:
        probe = torch.zeros(64, 64, device="cuda")
        (probe @ probe).sum().item()          # 同期させて実際に起動を確かめる
        return True
    except Exception as error:                # noqa: BLE001
        have = torch.cuda.get_device_capability(0)
        print(f"cuda を使わない: sm_{have[0]}{have[1]} でカーネルが起動しない "
              f"({type(error).__name__}: {error})。"
              f"PyTorch が持っているのは {sorted(torch.cuda.get_arch_list())}")
        return False


picked = args.device
if picked == "auto":
    picked = "cuda" if cuda_usable() else "cpu"

device = torch.device(picked)
model.to(device)
RUN_ID["runtime"] = {"device": picked,
                     "cuda_capability": torch.cuda.get_device_capability(0) if picked == "cuda" else None}

if picked == "cuda":
    print(f"device cuda: {torch.cuda.get_device_name(0)} "
          f"/ sm_{''.join(map(str, torch.cuda.get_device_capability(0)))}")
else:
    print(f"device cpu / threads {args.threads}")

# 半精度の型を決める。bf16 は sm_80 (Ampere) 以上、fp16 は sm_70 以上で
# tensor core に乗る。fp16 は指数部が狭くて勾配が 0 に落ちるので GradScaler が要る。
#
# **`torch.cuda.is_bf16_supported()` で判定してはいけない。** あれは T4 (sm_75) でも
# True を返す — エミュレーションを含めて「動くか」を答えるので、tensor core を
# 使わない経路に落ちる。実際に T4 で bf16 を選んでしまい、65 TFLOPS の fp16 経路に
# 乗らずに 13,223 tok/s (実効 1.27 TFLOPS / MFU 15.7%) しか出なかった。
# 世代で決めるのが確実。
amp_on = bool(args.amp and picked == "cuda")
amp_dtype = torch.float32
if amp_on:
    major = torch.cuda.get_device_capability(0)[0]
    amp_dtype = torch.bfloat16 if major >= 8 else torch.float16
    print(f"amp {str(amp_dtype).removeprefix('torch.')}"
          f"{' + GradScaler' if amp_dtype is torch.float16 else ''} (sm_{major}x)")

scaler = torch.amp.GradScaler("cuda", enabled=(amp_on and amp_dtype is torch.float16))
RUN_ID["runtime"]["amp_dtype"] = str(amp_dtype) if amp_on else None


# 正規化が作った記号。**文脈には残すが、書き方は教えない。**
#
# これらは「本文がそこにあったが渡せなかった」という印で、発言ではない。
# 普通に学習させると、モデルはこれを発言として書く — 実測で返答の 38% が
# 「(画像)」だけになり、推論時にトークンを禁止して 12% に抑えるしかなかった。
# あれは症状の抑え込みで、しかも高確率のトークンを削って再正規化するので
# 出てくる第二候補が歪む。
#
# 学習時に損失から外せば、確率の質量が最初から実際の語に乗る。
# 文脈からは消さない — 「誰かが画像を貼って、他の人が反応する」流れは学ばせたい。
#
# <nl> と <code> は外さない。改行もコードブロックもモデルが書いて良いもの。
# `<|hi|>` も同じ扱いにする。**条件として読むだけで、書き方は教えない。**
#
# evex-5 で入れ忘れたら、`www<|hi|>` のように本文として吐くようになった。
# 推論側で禁止すれば表には出ないが、それは症状の抑え込みで、モデルは
# そこに確率を割いたままになる (`<file>` で一度通った道)。
#
# `<|conv|>` と `<|cN|>` は窓の先頭にしか出ないので、モデルが途中で書くことは
# ほぼ無い。実際に漏れたのは `<|hi|>` だけなので、ここはそれだけ足す
MASKED_PIECES = ("<file>", "<url>", "<mention>", "<channel>", "<time>", "<|hi|>")
masked_ids = [sp.piece_to_id(p) for p in MASKED_PIECES if sp.piece_to_id(p) != sp.unk_id()]

# model.py の cross_entropy は ignore_index=-1 なので、-100 ではなく -1 を置く
IGNORE = -1


# 既定は従来どおり全列を計算deviceへ。大コーパスは --data-device cpu で
# uint16列をRAMに保ち、無作為窓だけlongへ変換して転送する。
storage_device = torch.device("cpu") if args.data_device == "cpu" else device
OFFSETS = torch.arange(cfg.context + 1, device=storage_device)


def on_device(ids):
    if args.data_device == "cpu":
        return torch.from_numpy(np.ascontiguousarray(ids))
    return torch.as_tensor(ids.astype(np.int64)).to(device)


END_ID = sp.piece_to_id("<|end|>")


def document_mask(x):
    """会話をまたいだアテンションを塞ぐ (B, 1, T, T) の真偽マスク。

    **`<|end|>` は自分の会話に属する。**その次のトークンから新しい会話なので、
    「自分より前にある `<|end|>` の数」を会話番号にすると境界がちょうど合う。

    因果性もここに含める — `attn_mask` を渡すと `is_causal` が使えなくなるため。
    """
    ends = (x == END_ID).to(torch.int32)
    # 自分より**前**にある <|end|> の数 (自分は含めない)
    doc = torch.cumsum(ends, dim=1) - ends
    same = doc[:, :, None] == doc[:, None, :]
    causal = torch.ones(x.size(1), x.size(1), dtype=torch.bool, device=x.device).tril()
    return (same & causal).unsqueeze(1)


def batches(ids, batch_size, generator, mask=None, keep=None, windows=None,
            bucket_rows=None, forced_buckets=()):
    """旧コーパスはoffset、新コーパスはheaderから始まるwhole-viewを引く。"""
    high = len(ids) - cfg.context - 1
    use = args.mask_tokens if mask is None else mask
    ban = torch.tensor(masked_ids, dtype=torch.long, device=storage_device) if use else None
    stream = on_device(ids)
    keep_stream = None
    if keep is not None:
        keep_stream = torch.from_numpy(keep.astype("bool")).to(storage_device)

    empty_attempts = 0
    forced = iter(forced_buckets)
    while True:
        # 開始位置は CPU の generator で引く。**乱数の出方を変えないため** —
        # device 側で引くと過去の run と同じ系列にならず、比べられなくなる
        if windows is None:
            starts = torch.randint(0, high, (batch_size,), generator=generator).to(storage_device)
            index = starts[:, None] + OFFSETS[None, :]
            valid = None
        else:
            offsets = OFFSETS
            if bucket_rows is None:
                rows = torch.randint(0, len(windows), (batch_size,), generator=generator).numpy()
            else:
                forced_bucket = next(forced, None)
                if forced_bucket is None:
                    # pivot は全viewから一様。そのbucketから残りを引くので、
                    # batch内の各位置も全viewに対して周辺確率 1/N のまま。
                    pivot = int(torch.randint(0, len(windows), (1,), generator=generator).item())
                    bucket = int(np.searchsorted(BUCKET_CONTEXTS,
                                                 int(windows[pivot, 1]) - 1))
                    choices = bucket_rows[bucket]
                    extra = torch.randint(0, len(choices), (batch_size - 1,),
                                          generator=generator).numpy()
                    rows = np.concatenate(([pivot], choices[extra]))
                else:
                    bucket = forced_bucket
                    choices = bucket_rows[bucket]
                    if not len(choices):
                        raise SystemExit(f"空のlength bucketを指定: {BUCKET_CONTEXTS[bucket]}")
                    drawn = torch.randint(0, len(choices), (batch_size,),
                                          generator=generator).numpy()
                    rows = choices[drawn]
                offsets = OFFSETS[:BUCKET_CONTEXTS[bucket] + 1]
            selected = windows[rows]
            starts = torch.as_tensor(selected[:, 0].copy(), device=storage_device)
            lengths = torch.as_tensor(selected[:, 1].copy(), device=storage_device)
            valid = offsets[None, :] < lengths[:, None]
            index = (starts[:, None] + offsets[None, :]).clamp(max=len(ids) - 1)
        chunk = stream[index].long()
        if valid is not None:
            chunk = chunk.masked_fill(~valid, sp.unk_id())
        x, y = chunk[:, :-1], chunk[:, 1:]
        if valid is not None:
            y = y.masked_fill(~valid[:, 1:], IGNORE)

        if ban is not None:
            # 入力 (x) はそのまま。目標 (y) だけ外すので、文脈としては見えたまま
            y = y.masked_fill(torch.isin(y, ban), IGNORE)

        # Rho-1。**y と同じ位置で引く** (y は 1 つずらしているので index も揃える)
        if keep_stream is not None:
            selected_keep = keep_stream[index[:, 1:]]
            y = y.masked_fill(~selected_keep, IGNORE)

        if windows is not None and not bool((y != IGNORE).any().item()):
            empty_attempts += 1
            if empty_attempts >= 32:
                raise SystemExit("whole-view の32 batchがすべて損失対象なし。windows/keep-maskを確認")
            continue
        empty_attempts = 0
        if args.data_device == "cpu":
            x, y = x.to(device), y.to(device)
        yield x, y, (document_mask(x) if args.doc_mask else None)


gen = torch.Generator().manual_seed(0)
probe_buckets = (tuple(i for i, rows in enumerate(train_bucket_rows) if len(rows))
                 if args.bench and train_bucket_rows is not None else ())
train_batches = batches(train_ids, args.batch, gen, keep=keep_mask, windows=train_windows,
                        bucket_rows=train_bucket_rows, forced_buckets=probe_buckets)

tokens_per_step = args.batch * cfg.context
steps_per_epoch = (max(1, math.ceil(len(train_windows) / args.batch)) if train_windows is not None
                   else max(1, len(train_ids) // tokens_per_step))
total_steps = 200 + len(probe_buckets) if args.bench else steps_per_epoch * args.epochs
warmup_steps = max(1, int(total_steps * args.warmup))

print(f"1 step {tokens_per_step:,} トークン / 1 epoch {steps_per_epoch:,} step "
      f"/ 合計 {total_steps:,} step")
if train_windows is not None:
    print(f"whole-view {len(train_windows):,} train / {len(val_windows):,} val。"
          "tok/s はpad込み計算量で、実際の損失対象トークン数ではない")
if train_bucket_rows is not None:
    counts = np.asarray([len(rows) for rows in train_bucket_rows], dtype=np.int64)
    mean_pad = float(np.dot(counts, np.asarray(BUCKET_CONTEXTS)) / counts.sum())
    print(f"length buckets {BUCKET_CONTEXTS} / 件数 {counts.tolist()} / "
          f"平均pad長 {mean_pad:.1f} (固定 {cfg.context})。"
          " 速度の実測値は固定context換算と実pad量を分けて表示")

def param_groups():
    if args.wd_mode == "all":
        return model.parameters()

    # 行列 (2次元以上) だけに weight decay を掛ける。RMSNorm のゲインは 1 次元、
    # 埋め込みは2次元でも対象外。名前ではなくmoduleの型でPLE表も識別する。
    # tyingしているheadも同じテンソルなので重複して更新しない。
    decay, plain = [], []
    embeddings = {id(module.weight) for module in model.modules()
                  if isinstance(module, torch.nn.Embedding)}
    seen = set()
    for name, param in model.named_parameters():
        if id(param) in seen:
            continue
        seen.add(id(param))
        (plain if param.dim() < 2 or id(param) in embeddings else decay).append(param)

    print(f"weight decay: 掛ける {sum(p.numel() for p in decay):,} / "
          f"外す {sum(p.numel() for p in plain):,}")
    return [{"params": decay, "weight_decay": 0.1},
            {"params": plain, "weight_decay": 0.0}]


def build_optimizer():
    """AdamW か、行列だけ Muon + 残り AdamW の 2 本立て。

    **Muon は 2 次元のパラメータ専用。**埋め込みと 1 次元 (RMSNorm のゲイン) は
    標準の optimizer で回す決まりなので、`--wd-mode matrices` が既に持っている
    「行列 / それ以外」の分割をそのまま使う。分け方を 2 箇所に持たない。
    """
    if args.optimizer == "adamw":
        return [torch.optim.AdamW(param_groups(), lr=args.lr, betas=(0.9, 0.95),
                                  weight_decay=0.1)]

    if not hasattr(torch.optim, "Muon"):
        raise SystemExit("この torch に torch.optim.Muon が無い (2.9 以降が要る)")

    matrices, plain = [], []
    seen = set()
    for _, param in model.named_parameters():
        if id(param) in seen:
            continue
        seen.add(id(param))
        # **埋め込みは Muon に渡さない。**2 次元でも「行列として直交化する」
        # 対象ではない (Muon の決まり)。PLE 表も引き表なので同じ扱いにする —
        # ここを外すと 6.29M ぶんが誤って Muon 側に入る
        embeddings = {id(m.weight) for m in model.modules()
                      if isinstance(m, torch.nn.Embedding)}
        (matrices if param.dim() == 2 and id(param) not in embeddings
         else plain).append(param)

    print(f"Muon: 行列 {sum(p.numel() for p in matrices):,} / "
          f"AdamW: 埋め込みと1次元 {sum(p.numel() for p in plain):,}")
    # **`match_rms_adamw` を使う。**Muon の更新はスペクトルノルムで正規化されて
    # いるので、素のままだと AdamW と適正な学習率が桁で違う。この調整を入れると
    # AdamW と同じ更新の大きさに揃うので、**同じ --lr で対照が取れる**
    # (Moonlight の「per-parameter update scale を合わせる」に相当)。
    return [
        torch.optim.Muon(matrices, lr=args.lr, weight_decay=0.1,
                         adjust_lr_fn="match_rms_adamw"),
        torch.optim.AdamW(plain, lr=args.lr, betas=(0.9, 0.95), weight_decay=0.0),
    ]


opts = build_optimizer()
opt = opts[0]        # 既存の呼び出しが 1 本目を見ている箇所のため


def speaker_grad_scale():
    """話者トークンの行にだけ勾配の倍率を掛ける。

    埋め込み表の一部だけ学習率を変えるには行単位のスケールが要るので、
    optimizer の param_group ではなく**勾配のフック**で掛ける。

    **head と embed は tying している**ので、この倍率は「その人を表す向き」
    だけでなく「その人が次に喋る確率」の学習にも掛かる。発言の少ない人の
    logit が振れやすくなるということなので、上限 (--speaker-lr-cap) を
    置いて効き過ぎないようにする。既定は 1.0 = 無効で、振りの軸にする。
    """
    if args.speaker_lr_cap <= 1.0:
        return None

    # **件数だけの表を先に見る。**HF のジョブには speakers.json (userId と
    # 表示名が入っている) を上げないので、あちらでは speaker-counts.json しかない
    found = next((corpus / name for name in ("speaker-counts.json", "speakers.json")
                  if (corpus / name).exists()), None)
    if found is None:
        print("speaker-counts.json が無いので話者の学習率補正は掛けない")
        return None

    rows = json.loads(found.read_text(encoding="utf8"))
    counts = [max(1, row["count"]) for row in rows]
    # 幾何平均。件数が 276 倍も開いているので算術平均だと上位に引っぱられる
    ref = math.exp(sum(math.log(c) for c in counts) / len(counts))
    cap = args.speaker_lr_cap

    scale = torch.ones(cfg.vocab_size)
    for row, count in zip(rows, counts):
        piece = sp.piece_to_id(row["token"])
        # 語彙に無い = 世代がずれている。**黙って進めない** (学習していない
        # トークンを推論で渡す形になる)
        if piece <= 0:
            raise SystemExit(f"{row['token']} が tokenizer に無い。世代が対になっていない")
        scale[piece] = min(cap, max(1.0 / cap, math.sqrt(ref / count)))

    touched = scale[scale != 1.0]
    print(f"話者の学習率補正: {len(rows)} 人 / 基準 {ref:,.0f} 件 / "
          f"範囲 ×{touched.min():.2f}〜×{touched.max():.2f} (上限 ×{cap})")

    scale = scale.to(device).unsqueeze(1)
    model.embed.weight.register_hook(lambda grad: grad * scale)
    return scale


speaker_scale = speaker_grad_scale()


def lr_at(step):
    if args.target_tokens:
        step = supervised_tokens
        duration = args.target_tokens
        warmup = max(1, int(duration * args.warmup))
    else:
        duration, warmup = total_steps, warmup_steps
    if step < warmup:
        return args.lr * (step + 1) / warmup

    progress = (step - warmup) / max(1, duration - warmup)

    if args.schedule == "wsd":
        # **一定 → 最後だけ減衰。**総ステップを先に決めなくてよいので、
        # 途中の重みがそのまま次の段の初期値として使える (MiniCPM)。
        # decay_frac=1.0 にすると最初から減衰 = 仕上げ相になる
        keep = 1.0 - args.decay_frac
        if progress <= keep:
            return args.lr
        tail = (progress - keep) / max(1e-9, args.decay_frac)
        return args.lr * (1.0 - 0.9 * min(1.0, tail))

    return args.lr * (0.1 + 0.9 * 0.5 * (1 + math.cos(math.pi * min(1.0, progress))))


@torch.no_grad()
def evaluate(ids, iters=40, mask=None, keep=None, windows=None, force_bucket=None):
    """val を測る。

    mask/keep は損失対象だけ変える。素のvalは mask=False, keep=None で別に残す。
    keep が疎なときは batch 平均を単純平均せず、対象token数で重み付けする。

    **ここは半精度にしない。** 20 iter しか回さないので速度に効かないし、
    fp16 で測ると evex-1 / evex-2 の val (4.2404 / 4.0384) と桁の揃わない数字になる。
    """
    model.eval()
    local = torch.Generator().manual_seed(1234)
    bucket_rows = (train_bucket_rows if windows is train_windows else val_bucket_rows
                   if windows is val_windows else None)
    stream = batches(ids, args.eval_batch or args.batch, local,
                     mask=mask, keep=keep, windows=windows,
                     bucket_rows=bucket_rows,
                     forced_buckets=(() if force_bucket is None else (force_bucket,)))
    total = 0.0
    counted = 0
    for _ in range(iters):
        x, y, doc = next(stream)
        n = int((y != IGNORE).sum().item())
        if not n:
            continue
        _, loss = model(x, y, attn_mask=doc, chunks=args.loss_chunks)
        total += loss.item() * n
        counted += n
    model.train()
    if not counted:
        raise SystemExit("評価窓に keep 対象が無い。val-keep-mask とコーパスを確認")
    return total / counted


# 話者トークンだけを渡すと文脈が無く、モデルは <url> や <file> のような
# 頻出トークンに流れる。実際の使い方 (直前の発言がある状態) に近い形で出す。
# epoch 1〜2 のサンプルが記号の羅列になっていて信号にならなかったので直した。
#
# **トークンは決め打ちにしない。**世代で語彙が変わる — evex-1/2 は <|other|> を
# 持っていたが v4 には無いので、そのまま書くとバイト分解された文字列を渡すことに
# なり、サンプルが読めなくなって「学習が壊れている」ように見える。
def piece(*candidates):
    """語彙にあるものを先頭から選ぶ。どれも無ければ最後のものを返す。"""
    for name in candidates:
        if sp.piece_to_id(name) != sp.unk_id():
            return name
    return candidates[-1]


ME, YOU, ANON = piece("<|s0|>"), piece("<|s3|>", "<|s0|>"), piece("<|a|>", "<|other|>")

# チャンネル (evex-4 以降)。**学習データは 100% がこれで始まる**ので、
# 付けずに引くとサンプルだけ分布の外になる。持たない世代では空文字になる
CH = piece("<|c0|>", "")
CH2 = piece("<|c2|>", "<|c0|>", "")

BODY = "<|body|>" if sp.piece_to_id("<|body|>") != sp.unk_id() else ""
if BODY:
    SAMPLE_PROMPTS = [
        f"{CH2}<|conv|>m0 {YOU}{BODY}Cloudflare Containers ってどうなん{ME}<|re|>m0{BODY}",
        f"{CH2}<|conv|>m0 {ME}{BODY}rebase 疲れた{YOU}<|re|>m0{BODY}",
        f"{CH}<|conv|>m0 {ANON}{BODY}これバグってる？{ANON}<|re|>m0{BODY}",
        f"{CH}<|conv|>m0 {ANON}{BODY}日本の首都どこ{ME}<|re|>m0{BODY}",
        f"{CH}<|conv|>{ME}{BODY}",
    ]
else:
    SAMPLE_PROMPTS = [
        f"{CH2}<|conv|>{YOU}Cloudflare Containers ってどうなん{ME}",
        f"{CH2}<|conv|>{ME}rebase 疲れた{YOU}",
        f"{CH}<|conv|>{ANON}これバグってる？{ANON}",
        f"{CH}<|conv|>{ANON}日本の首都どこ{ME}<|re|>{ANON}",
        f"{CH}<|conv|>",
    ]


def samples(tag):
    end_id = sp.piece_to_id("<|end|>")
    lines = []
    try:
        for prompt in SAMPLE_PROMPTS:
            # **モデルと同じ device に置く。**CPU 決め打ちにしていたので、cuda で回すと
            # epoch の終わりにここで落ちた (「index is on cpu」)。
            ids = torch.tensor([sp.encode(prompt, out_type=int)], dtype=torch.long, device=device)
            got = uncompiled.generate(ids, max_new_tokens=120, temperature=0.9, top_k=40,
                                      stop_id=end_id)
            lines.append(f"[{prompt}] {sp.decode(got[0].tolist())}")
    finally:
        # generate() は eval にする。例外時も次の epoch の dropout を戻す。
        model.train()
    (out / f"samples-{tag}.txt").write_text("\n\n".join(lines), encoding="utf8")
    return lines


# **compile はここまでの準備 (勾配フック / param_groups) が済んでから。**
# 先に掛けると named_parameters のキーが変わって、話者の補正が刺さらない
# **`raw` という名前は使えない。**下の epoch ブロックが「素の val」に使っている。
# 最初 raw にしたら、保存のところで float の state_dict を呼んで落ちた
# (段1 の 33 分がまるごと消えた)
uncompiled = model
if args.compile:
    if device.type == "cuda":
        model = torch.compile(model)
        print("torch.compile 有効 (最初の数十 step は遅い)")
    else:
        print("cpu なので torch.compile は掛けない")


def rng_state():
    return {
        "python": random.getstate(),
        "numpy": np.random.get_state(),
        "torch_cpu": torch.get_rng_state(),
        "torch_cuda": torch.cuda.get_rng_state_all() if picked == "cuda" else None,
        "sampling": gen.get_state(),
    }


def restore_rng(state):
    random.setstate(state["python"])
    np.random.set_state(state["numpy"])
    torch.set_rng_state(state["torch_cpu"])
    if picked == "cuda":
        if state["torch_cuda"] is None or len(state["torch_cuda"]) != torch.cuda.device_count():
            raise SystemExit("--resume: CUDA device 数が保存時と違う")
        torch.cuda.set_rng_state_all(state["torch_cuda"])
    gen.set_state(state["sampling"])


def atomic_save(blob, path):
    """同じ filesystem 上で書き切ってから公開する。中断時は旧ファイルを残す。"""
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            torch.save(blob, stream)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp_name, path)
    finally:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
    print(f"CHECKPOINT_READY {path.resolve()}", flush=True)


def publish_latest_from_epoch(epoch_path):
    """完成済み epoch と同じ inode を latest として原子的に公開する。"""
    latest = out / "latest.pt"
    tmp = out / f".latest.{os.getpid()}.{time.monotonic_ns()}.tmp"
    try:
        os.link(epoch_path, tmp)
        os.replace(tmp, latest)
    finally:
        if tmp.exists():
            tmp.unlink()
    print(f"CHECKPOINT_READY {latest.resolve()}", flush=True)


def checkpoint(next_step, train_loss, val_loss=None, val_raw=None):
    previous = history[-1] if history else None
    blob = {
        # 推論・--init の従来キーを維持する。
        "model": uncompiled.state_dict(), "config": vars(cfg),
        "epoch": next_step // steps_per_epoch,
        "train_loss": train_loss,
        "val_loss": val_loss if val_loss is not None else (previous["val"] if previous else None),
        "val_raw": val_raw if val_raw is not None else (previous["val_raw"] if previous else None),
        "val_view_raw": previous["val_view_raw"] if previous else None,
        "val_scope": previous["val_scope"] if previous else None,
        "global_step": next_step,
        "supervised_tokens": supervised_tokens,
        "resume": {
            "version": 1, "run_id": RUN_ID, "global_step": next_step,
            "steps_per_epoch": steps_per_epoch, "total_steps": total_steps,
            "optimizers": [optimizer.state_dict() for optimizer in opts],
            "scaler": scaler.state_dict(), "rng": rng_state(),
            "history": list(history),
            "supervised_tokens": supervised_tokens,
            "token_history": list(token_history),
            "best_val": min((row["val"] for row in history), default=None),
        },
    }
    # A finite last-batch loss is insufficient: an optimizer update or a past
    # evaluation can corrupt state before the next timed save.
    for key in ("train_loss", "val_loss", "val_raw", "val_view_raw", "model"):
        require_finite(blob[key], next_step, "checkpoint", key)
    for key in ("optimizers", "history", "best_val", "token_history"):
        require_finite(blob["resume"][key], next_step, "checkpoint", key)
    require_usable_scaler(blob["resume"]["scaler"], next_step, "checkpoint")
    return blob


def restore_checkpoint(path):
    global supervised_tokens, token_history
    # CPU and sampling Generator RNG state must remain CPU ByteTensors. Loading
    # the whole blob to CUDA moved them there and made torch.set_rng_state fail.
    # load_state_dict moves model and optimizer tensors to their CUDA parameters.
    blob = torch.load(path, map_location="cpu", weights_only=False)
    saved = blob.get("resume")
    if not isinstance(saved, dict) or saved.get("version") != 1:
        raise SystemExit("--resume: 完全状態のない旧checkpoint。重みだけ使う場合は --init を指定")
    if not compatible_resume_run_id(saved.get("run_id")):
        old = saved.get("run_id", {})
        changed = [name for name in RUN_ID if old.get(name) != RUN_ID[name]]
        raise SystemExit(f"--resume: 学習設定/データが違う: {', '.join(changed)}。同じ tokenizer、データ、設定を指定")
    if saved.get("steps_per_epoch") != steps_per_epoch or saved.get("total_steps") != total_steps:
        raise SystemExit("--resume: step 数または総epochsが違う。--epochs は元の予定総数")
    step = saved.get("global_step")
    if not isinstance(step, int) or not 0 <= step <= total_steps:
        raise SystemExit("--resume: global_step が不正")
    if blob.get("epoch") != step // steps_per_epoch or blob.get("global_step") != step:
        raise SystemExit("--resume: epoch/global_step が矛盾")
    if len(saved.get("optimizers", [])) != len(opts):
        raise SystemExit("--resume: optimizer の数が違う")
    rows = saved.get("history")
    if not isinstance(rows, list) or len(rows) != step // steps_per_epoch:
        raise SystemExit("--resume: history と完了epoch数が合わない")
    token_count = saved.get("supervised_tokens", 0)
    token_rows = saved.get("token_history", [])
    if (type(token_count) is not int or token_count < 0 or
            not isinstance(token_rows, list) or
            (RUN_ID['args'].get('target_tokens', 0) and
             (blob.get('supervised_tokens') != token_count or
              (step > 0 and token_count == 0)))):
        raise SystemExit("--resume: invalid supervised token progress")
    previous_tokens = -1
    for row in token_rows:
        count = row.get('supervised_tokens', -1)
        if not previous_tokens < count <= token_count or row.get('step', -1) > step:
            raise SystemExit("--resume: invalid token evaluation history")
        previous_tokens = count
    require_finite(token_rows, step, 'resume', 'token_history')
    for key in ("model", "train_loss", "val_loss", "val_raw", "val_view_raw"):
        require_finite(blob.get(key), step, "resume", key)
    for key in ("optimizers", "history", "best_val"):
        require_finite(saved.get(key), step, "resume", key)
    require_usable_scaler(saved.get("scaler", {}), step, "resume")
    try:
        uncompiled.load_state_dict(blob["model"], strict=True)
        for optimizer, state in zip(opts, saved["optimizers"]):
            optimizer.load_state_dict(state)
        scaler.load_state_dict(saved["scaler"])
        restore_rng(saved["rng"])
    except (KeyError, ValueError, RuntimeError, TypeError) as error:
        raise SystemExit(f"--resume: 状態を復元できない: {error}") from error
    if saved["run_id"]["code"] == RNG_RESTORE_PREDECESSOR_CODE:
        print("RESUME_RNG_RESTORE_PREDECESSOR_CHECKED", flush=True)
    supervised_tokens, token_history = token_count, token_rows
    return step, rows


model.train()
history = []
token_history = []
supervised_tokens = 0
start_step = 0
if args.resume:
    start_step, history = restore_checkpoint(args.resume)
    print(f"完全再開 {args.resume}: step {start_step}/{total_steps} / 完了epoch {len(history)}")
    latest = out / "latest.pt"
    if latest.exists() and Path(args.resume).resolve() != latest.resolve():
        saved_latest = torch.load(latest, map_location="cpu", weights_only=False)
        if (saved_latest.get("resume", {}).get("run_id") != RUN_ID or
                saved_latest.get("global_step", -1) > start_step):
            raise SystemExit("--resume: 出力先に別runまたは新しい latest.pt がある")
elif not args.bench and (list(out.glob("ckpt-e*.pt")) or (out / "latest.pt").exists()):
    raise SystemExit("出力先にcheckpointがある。継続には --resume、新しい学習には別 --out を指定")

# 過去の完成済み epoch を巻き戻して上書きしない。
if not args.bench and any((out / f"ckpt-e{epoch}.pt").exists()
                          for epoch in range(start_step // steps_per_epoch + 1, args.epochs + 1)):
    raise SystemExit("出力先に再開地点より先の epoch checkpoint がある")
if args.resume:
    (out / "history.json").write_text(json.dumps(history, indent=2))

started = time.time()
started_mono = time.monotonic()
last_save_mono = started_mono
window = time.time()
seen = 0
pad_seen = 0
bench_pad_total = 0
supervised_seen = 0
bench_supervised_total = 0
stopped_early = False

def train_batch(step, x, y, doc):
    # GradScaler starts at 65536. fp16 scaled gradients can overflow even when
    # the unscaled gradient is healthy. Retry this same batch at a lower scale;
    # never advance the optimizer, data stream, or global step on a bad gradient.
    for overflow_retry in range(21):
        with torch.autocast("cuda", dtype=amp_dtype, enabled=amp_on):
            _, loss = model(x, y, attn_mask=doc,
                            chunks=args.loss_chunks, z_loss=args.z_loss)
        require_finite(loss, step + 1, "loss", "loss")

        for optimizer in opts:
            optimizer.zero_grad(set_to_none=True)
        scaler.scale(loss).backward()
        # clip する前に必ず戻す。スケールしたままの勾配を切ると閾値が意味を失う
        for optimizer in opts:
            scaler.unscale_(optimizer)
        grad_norm = torch.nn.utils.clip_grad_norm_(uncompiled.parameters(), 1.0)
        if bool(torch.isfinite(grad_norm).item()):
            break
        # A finite set of gradients can still overflow the total fp32 norm.
        # GradScaler did not detect that case, so retrying the scale cannot fix it.
        has_bad_grad = any(not bool(torch.isfinite(param.grad).all().item())
                           for param in uncompiled.parameters() if param.grad is not None)
        if not scaler.is_enabled() or not has_bad_grad or overflow_retry == 20:
            numeric_failure(step + 1, "gradient", f"global_norm retries={overflow_retry}")
        old_scale = scaler.get_scale()
        scaler.update()  # consumes the inf detected by unscale_; no optimizer step
        new_scale = scaler.get_scale()
        if not math.isfinite(new_scale) or not 0 < new_scale < old_scale:
            numeric_failure(step + 1, "gradient", f"scaler_scale={new_scale}")
        print(f"TRAIN_AMP_OVERFLOW_RETRY step={step + 1} attempt={overflow_retry + 1} "
              f"scale={old_scale:g}->{new_scale:g}", flush=True)
    for optimizer in opts:
        scaler.step(optimizer)
    scaler.update()
    if scaler.is_enabled():
        scale = scaler.get_scale()
        if not math.isfinite(scale) or scale <= 0:
            numeric_failure(step + 1, "gradient", f"scaler_scale={scale}")
    return loss


for step in range(start_step, total_steps):
    if args.target_tokens and supervised_tokens >= args.target_tokens and not args.bench:
        break
    if not args.bench and ((args.pause_at_tokens and supervised_tokens >= args.pause_at_tokens) or
                          (args.pause_after_epoch and len(history) >= args.pause_after_epoch)):
        stopped_early = True
        break
    applied_lr = lr_at(step)
    for optimizer in opts:
        for group in optimizer.param_groups:
            group["lr"] = applied_lr

    x, y, doc = next(train_batches)
    loss = train_batch(step, x, y, doc)
    actual = int((y != IGNORE).sum().item())
    supervised_tokens += actual
    supervised_seen += actual

    seen += tokens_per_step
    pad_seen += x.numel()
    if not args.bench or step >= len(probe_buckets):
        bench_pad_total += x.numel()
        bench_supervised_total += actual

    if args.bench and probe_buckets and step + 1 == len(probe_buckets):
        # 短いbatchだけのbench成功をOOM安全性と取り違えない。
        # 最大train/val bucketをfp32評価でも通し、compileの各形状を先に温める。
        evaluate(train_ids, iters=1, keep=keep_mask, windows=train_windows,
                 force_bucket=probe_buckets[-1])
        val_largest = max(i for i, rows in enumerate(val_bucket_rows) if len(rows))
        evaluate(val_ids, iters=1, keep=val_keep_mask, windows=val_windows,
                 force_bucket=val_largest)
        print(f"bucket OOM probe 通過: AMP学習 {len(probe_buckets)} 形状、"
              f"fp32評価 最大train={BUCKET_CONTEXTS[probe_buckets[-1]]} / "
              f"val={BUCKET_CONTEXTS[val_largest]}", flush=True)
        if picked == "cuda":
            torch.cuda.synchronize()
        started = window = time.time()
        seen = pad_seen = supervised_seen = 0

    if (step + 1) % 20 == 0:
        elapsed = time.time() - window
        rate = seen / elapsed
        speed = (f"{rate:,.0f} virtual tok/s / {pad_seen / elapsed:,.0f} pad tok/s"
                 if train_bucket_rows is not None else f"{rate:,.0f} tok/s")
        print(f"step {step + 1:>6}/{total_steps}  loss {loss.item():.4f}  "
              f"lr {applied_lr:.2e}  {speed} / {supervised_seen / elapsed:,.0f} target tok/s "
              f"target_tokens={supervised_tokens}", flush=True)
        window, seen, pad_seen, supervised_seen = time.time(), 0, 0, 0

    if args.bench and step + 1 == total_steps:
        # **測る前に必ず同期する。** cuda はカーネルの起動が非同期なので、
        # 待たずに time.time() を読むと実際より速い数字が出る
        if picked == "cuda":
            torch.cuda.synchronize()
        elapsed = time.time() - started
        rate = 200 * tokens_per_step / elapsed
        # 本番ではepoch終端でfp32評価する。ここも試して初回OOMをbenchで検知する。
        bench_val = evaluate(val_ids, iters=1, keep=val_keep_mask, windows=val_windows)
        require_finite(bench_val, step + 1, "evaluation", "bench_val")
        checkpoint(step + 1, loss.item())  # state integrity probe; bench writes no checkpoint
        print("BENCH_FINITE_STATE_READY", flush=True)
        print(f"BENCH_TARGET_RATE {bench_supervised_total / elapsed:.2f} target tok/s", flush=True)
        need = steps_per_epoch * args.epochs * tokens_per_step / rate
        print()
        if train_bucket_rows is not None:
            print(f"実測 {rate:,.0f} tok/s (固定context換算のvirtual; "
                  f"{200 / elapsed:.2f} step/s / "
                  f"{bench_pad_total / elapsed:,.0f} 実pad tok/s、fp32評価1回も通過)")
        else:
            unit = "pad込み tok/s" if train_windows is not None else "tok/s"
            print(f"実測 {rate:,.0f} {unit} (fp32評価1回も通過)")
        print(f"{args.epochs} epoch = {steps_per_epoch * args.epochs:,} step "
              f"= {need / 3600:.1f} 時間")
        raise SystemExit(0)

    # epoch の終わりごとに評価とサンプル
    if not args.bench and (step + 1) % steps_per_epoch == 0:
        epoch = (step + 1) // steps_per_epoch
        tr = evaluate(train_ids, iters=args.eval_iters, keep=keep_mask, windows=train_windows)
        require_finite(tr, step + 1, "evaluation", "train")
        va = evaluate(val_ids, iters=args.eval_iters, keep=val_keep_mask, windows=val_windows)
        require_finite(va, step + 1, "evaluation", "val")
        # 素のvalは旧random-offsetの尺度を維持し、view内rawとは別記録にする。
        raw = (evaluate(val_ids, iters=args.eval_iters, mask=False)
               if args.mask_tokens or val_keep_mask is not None or val_windows is not None else va)
        require_finite(raw, step + 1, "evaluation", "val_raw")
        view_raw = (evaluate(val_ids, iters=args.eval_iters, mask=False, windows=val_windows)
                    if val_windows is not None else raw)
        require_finite(view_raw, step + 1, "evaluation", "val_view_raw")
        scope = "keep+symbols" if val_keep_mask is not None and args.mask_tokens else (
            "keep" if val_keep_mask is not None else (
                "symbols" if args.mask_tokens else "raw"))
        if val_windows is not None:
            scope += "+views"
        history.append({"epoch": epoch, "step": step + 1, "train": tr, "val": va,
                        "supervised_tokens": supervised_tokens,
                        "val_raw": raw, "val_view_raw": view_raw, "val_scope": scope})

        print(f"--- epoch {epoch}  train {tr:.4f}  val({scope}) {va:.4f}  "
              f"素の val(offset) {raw:.4f}  view raw {view_raw:.4f}  "
              f"({(time.time() - started) / 60:.0f} 分経過)", flush=True)

        epoch_path = out / f"ckpt-e{epoch}.pt"
        if epoch_path.exists():
            raise SystemExit(f"完成済み checkpoint を上書きしない: {epoch_path}")
        atomic_save(checkpoint(step + 1, tr, va, raw), epoch_path)
        publish_latest_from_epoch(epoch_path)
        last_save_mono = time.monotonic()
        (out / "history.json").write_text(json.dumps(history, indent=2))

        # Sampling is diagnostic only. Publish a checked checkpoint first: a
        # multinomial CUDA assert poisons the context and prevents later saves.
        # Keep sampling RNG out of the training stream so an epoch checkpoint
        # resumes identically even though sampling now happens after the save.
        try:
            with torch.random.fork_rng(devices=[torch.cuda.current_device()]
                                       if picked == "cuda" else []):
                for line in samples(f"e{epoch}"):
                    print(f"    {line[:160]}", flush=True)
        except Exception as error:                                    # noqa: BLE001
            print(f"    (サンプル生成は飛ばした: {error})", flush=True)
            if picked == "cuda":
                try:
                    torch.cuda.synchronize()
                except RuntimeError:
                    # A device-side assertion leaves CUDA unusable for further
                    # training. The checked epoch checkpoint is already safe.
                    numeric_failure(step + 1, "sampling", "cuda_context_poisoned")

    token_complete = bool(args.target_tokens and supervised_tokens >= args.target_tokens)
    token_pause = bool(args.pause_at_tokens and supervised_tokens >= args.pause_at_tokens)
    epoch_pause = bool(args.pause_after_epoch and len(history) >= args.pause_after_epoch)
    last_token_eval = token_history[-1]['supervised_tokens'] if token_history else 0
    token_due = bool(args.evaluate_every_tokens and
                     supervised_tokens // args.evaluate_every_tokens >
                     last_token_eval // args.evaluate_every_tokens)
    if not args.bench and (token_due or token_complete or token_pause):
        tr = evaluate(train_ids, iters=args.eval_iters, keep=keep_mask, windows=train_windows)
        va = evaluate(val_ids, iters=args.eval_iters, keep=val_keep_mask, windows=val_windows)
        require_finite(tr, step + 1, 'evaluation', 'token_train')
        require_finite(va, step + 1, 'evaluation', 'token_val')
        token_history.append(dict(step=step + 1, supervised_tokens=supervised_tokens, train=tr, val=va))
        token_path = out / f'ckpt-t{supervised_tokens}.pt'
        if token_path.exists():
            raise SystemExit('refusing to overwrite token checkpoint')
        atomic_save(checkpoint(step + 1, tr, va), token_path)
        publish_latest_from_epoch(token_path)
        last_save_mono = time.monotonic()
        (out / 'token-history.json').write_text(json.dumps(token_history, indent=2))
        print(f'TOKEN_EVALUATION target_tokens={supervised_tokens} train={tr:.6f} val={va:.6f}', flush=True)
    if not args.bench and (token_complete or token_pause or epoch_pause):
        stopped_early = not token_complete and step + 1 < total_steps
        print(f'TRAIN_PROGRESS_BOUNDARY tokens={supervised_tokens} epochs={len(history)} complete={not stopped_early}', flush=True)
        break

    now_mono = time.monotonic()
    hours_reached = bool(not args.bench and args.max_hours and
                         now_mono - started_mono >= args.max_hours * 3600)
    minutes_reached = bool(not args.bench and args.save_every_minutes and
                           now_mono - last_save_mono >= args.save_every_minutes * 60)
    steps_reached = bool(not args.bench and args.save_steps and
                         (step + 1) % args.save_steps == 0)
    if (step + 1) % steps_per_epoch != 0 and (hours_reached or minutes_reached or steps_reached):
        atomic_save(checkpoint(step + 1, loss.item()), out / "latest.pt")
        last_save_mono = time.monotonic()
    if hours_reached and step + 1 < total_steps:
        print(f"時間上限に達したため step {step + 1}/{total_steps} で保存して終了", flush=True)
        stopped_early = True
        break

print()
print(f"{'中断保存' if stopped_early else '完了'} {(time.time() - started) / 60:.0f} 分")
best = min(history, key=lambda h: h["val"]) if history else None
if best:
    print(f"val 最小は epoch {best['epoch']} ({best['val']:.4f})")
    print("文体は val 最小より後の方が「らしい」ことがあるので、samples-*.txt を読んで選ぶ")
if not stopped_early:
    if args.target_tokens and supervised_tokens < args.target_tokens:
        raise SystemExit('epoch safety bound exhausted before target token budget')
    print("TRAIN_COMPLETE", flush=True)
