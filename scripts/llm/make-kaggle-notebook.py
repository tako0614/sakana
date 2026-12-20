"""Kaggle にそのまま入れられるノートブックを作る。

    .venv-llm/bin/python scripts/llm/make-kaggle-notebook.py ft     # Qwen の追加学習
    .venv-llm/bin/python scripts/llm/make-kaggle-notebook.py evex   # ゼロから学習

出力: dist/evex-ft-kaggle.ipynb / dist/evex-3-kaggle.ipynb

学習の本体 (finetune.py / train.py + model.py) を**そのまま埋め込む**。手書きの
ノートブックに写しを置くと必ず古くなるので、ここで生成する。本体は 1 箇所だけ。

Kaggle を選んだ理由: 無料枠が週30時間、1セッション12時間、"Save Version → Run All"
でブラウザを閉じても走る。Colab の無料枠は4時間前後で切られる。

**枠の残りはノートブック内の表示を信じないこと。** あれは古い値が出る
(実際に 09:06 と出ていて settings では 24:58 だった)。kaggle.com/settings で見る。
"""

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
LLM = ROOT / "scripts" / "llm"

MODE = (sys.argv[1] if len(sys.argv) > 1 else "ft").lower()
if MODE not in {"ft", "evex", "runner", "scorer", "colab"}:
    raise SystemExit("使い方: make-kaggle-notebook.py [ft|evex|runner|scorer|colab]")

DATASET = "tako080614/sakana-sft"          # private。実在の会話が入っている

# --- Qwen3-0.6B の追加学習 (evex-ft-N) ---

FT_PUSH = "tako080614/evex-ft-4"

FT_INTRO = """# evex-ft — Qwen3-0.6B にこのサーバーの口調を移す

## 動かす前に 2 つ

1. **Add-ons → Secrets** で `HF_TOKEN` を登録する (write 権限のあるトークン)。
   private のデータセットを読むのと、結果を push するのに使う。
2. 右の **Session options → Accelerator** を **GPU T4 x2** にする
   (使うのは 1 枚だが、T4 の枠はこれで取れる)。

そのあと右上の **Save Version → Save & Run All (Commit)**。
これでブラウザを閉じても走る。

## T4 で気をつけた点

- **bf16 が無い** (Turing) ので fp16 + GradScaler。重みは fp32 で持つ —
  fp16 のまま更新すると 5e-5 の変化が丸めで消える
- vocab が 151,936 あるので **logits がメモリの本体**。micro-batch 2 / accum 8 で
  実効 16,384 tokens。OOM したら `--batch 1 --accum 16` に落とす
"""

FT_RUN = f"""import os
from kaggle_secrets import UserSecretsClient

os.environ["HF_TOKEN"] = UserSecretsClient().get_secret("HF_TOKEN")

!python finetune.py \\
  --dataset {DATASET} \\
  --push {FT_PUSH} \\
  --epochs 2 --lr 5e-5 \\
  --batch 2 --accum 8 --seq 1024 --keep 3
"""

# --- ゼロから学習 (evex-3) ---

EVEX_PUSH = "tako080614/evex-3.5"
CORPUS_DIR = "corpus-v5"

EVEX_INTRO = f"""# evex-3 — このサーバーのログだけで一から学習する

## 動かす前に 2 つ

1. **Add-ons → Secrets** で `HF_TOKEN` を登録する (write 権限のあるトークン)。
2. **Session options → Accelerator** を **GPU T4 x2** にする。

そのあと **Save Version → Save & Run All (Commit)**。

## 何をしているか

`{DATASET}` (private) に置いた `{CORPUS_DIR}/` を読んで、**2 本**回す:

| | d_model | 層 | head | context | パラメータ |
|---|---|---|---|---|---|
| **evex-3** | 384 | 8 | 6 | 1024 | 約 15.8M |
| 対照 | 256 | 6 | 4 | 512 | 約 5.87M (evex-2 と同一) |

対照を同じコーパスで回すのは、**良くなったのがコーパスのおかげか大きさのおかげか**を
分けるため。1 本が数分なので、ここをけちる理由が無い。

## コーパス v4 で変えたこと

evex-2 のコーパスには evex-ft-2 / ft-3 で効いた工夫が入っていなかった。全部
コーパス側の話なので記号に翻訳して持ち込んである:

- 上位 **147 人**に固有トークン (evex-1 は 48 人 / 被覆 85.3% → 96.6%)
- **返信先を残す** `<|re|><|sM|>` (真偽だけだと誰に答えたかを捨てている)
- 窓を 60分 / 60件 / 3600字 に (検索用の 15分 / 20件 / 1200字 は学習には短い)
- 噛み合った箇所と長い発言を切り出して重く見せる (train の 12.5% / 24.5%)
- 窓の切り方を 3 通りにして 2.08 倍に増やす

train **23,950,617 トークン** (evex-2 は 6,479,221 = 3.70 倍)。

## epoch の数え方に注意

窓の切り方で 2.08 倍にしてあるので、**1 epoch が evex-2 の約 2 epoch にあたる**。
evex-2 の 12 epoch に相当するのは **5〜6 epoch**。ここを間違えると丸暗記する。

## T4 で気をつけた点

- **cuda に載せるだけでは速くならない。** 15.8M は 1 トークン 94 MFLOP で、
  T4 の fp32 は 8.1 TFLOPS しかない。fp16 の tensor core (65 TFLOPS) に乗せる
- bf16 は sm_80 以上。T4 は sm_75 なので fp16 + GradScaler になる
- **トークン列は最初に一度だけ GPU に載せる。**毎 step CPU で窓を作ると、
  1 step が数十 ms しかないのでそこが支配的になる
- val だけは fp32 で測る。evex-1 / evex-2 の val と桁を揃えるため
"""

EVEX_SETUP = f"""import os
from kaggle_secrets import UserSecretsClient
from huggingface_hub import snapshot_download

os.environ["HF_TOKEN"] = UserSecretsClient().get_secret("HF_TOKEN")

# private のデータセットから コーパスだけ取る。
# **speakers.json は入れていない** (userId と表示名が入っているので手元だけ)
snapshot_download(
    repo_id="{DATASET}", repo_type="dataset", local_dir=".",
    allow_patterns=["{CORPUS_DIR}/*"], token=os.environ["HF_TOKEN"],
)
!ls -la {CORPUS_DIR}/
"""

# 速度を先に測る。ここを飛ばすと「12 時間で終わらない設定」に気付けない
EVEX_BENCH = f"""%env LLM_DMODEL=384
%env LLM_LAYERS=8
%env LLM_HEADS=6
%env LLM_CONTEXT=1024
!python train.py --corpus {CORPUS_DIR} --bench --batch 24 --lr 1e-3
"""

EVEX_RUN = f"""# --- evex-3 本命 15.8M ---
%env LLM_DMODEL=384
%env LLM_LAYERS=8
%env LLM_HEADS=6
%env LLM_CONTEXT=1024
!python train.py --corpus {CORPUS_DIR} --out out-15m --epochs 6 --batch 24 --lr 1e-3
"""

EVEX_CONTROL = f"""# --- 対照 5.87M (evex-2 と同じ形・同じ新コーパス) ---
%env LLM_DMODEL=256
%env LLM_LAYERS=6
%env LLM_HEADS=4
%env LLM_CONTEXT=512
!python train.py --corpus {CORPUS_DIR} --out out-6m --epochs 6 --batch 24 --lr 1e-3
"""

# **学習が終わるたびに押す。**まとめて最後に押すと、枠切れやセッション断で
# 全部消える。1 本目 (本命) を先に確保してから 2 本目に進む
def push_cell(folder, prefix):
    return f"""from huggingface_hub import HfApi
api = HfApi(token=os.environ["HF_TOKEN"])
api.create_repo("{EVEX_PUSH}", private=True, exist_ok=True)

# tok.model も一緒に上げる。重みだけあっても読めない
!cp {CORPUS_DIR}/tok.model {folder}/

api.upload_folder(repo_id="{EVEX_PUSH}", folder_path="{folder}",
                  path_in_repo="{prefix}", commit_message="evex-3 {prefix}")
print("pushed {prefix} → https://huggingface.co/{EVEX_PUSH} (private)", flush=True)
"""


# --- ノートブックを使わない経路 ---
#
# Kaggle の「Import Notebook」は a11y ツリーに出ないダイアログなので、
# 自動で .ipynb を入れられなかった。**代わりに全部入りの run.py を private
# データセットに置いて、ノートブック側は 6 行だけにする。**
# 貼るのが 6 行なら手でもすぐ直せるし、中身を直すのは HF に上げ直すだけで済む。

RUNNER = f'''# /// script
# requires-python = ">=3.10"
# dependencies = ["torch", "numpy", "sentencepiece", "huggingface_hub"]
# ///
"""evex の一段階を GPU で回す。Kaggle でも HF Jobs でも同じものが動く。

HF Jobs:
    hf jobs uv run --flavor l4x1 --secrets HF_TOKEN --timeout 2h dist/evex-3-run.py

上の PEP 723 ヘッダを uv が読んで依存を入れる。torch は既定の wheel に
CUDA が同梱されているので、それでそのまま GPU が使える。

ノートブック側はこれだけ:

    import os
    from kaggle_secrets import UserSecretsClient
    os.environ["HF_TOKEN"] = UserSecretsClient().get_secret("HF_TOKEN")
    !pip install -q sentencepiece -U huggingface_hub
    from huggingface_hub import hf_hub_download
    exec(open(hf_hub_download("{DATASET}", "runner/run.py",
         repo_type="dataset", token=os.environ["HF_TOKEN"])).read())

runner/config.json の必須項目: EVEX_DATASET_REPO, EVEX_CORPUS,
EVEX_PUSH_REPO, EVEX_SHAPE, EVEX_STAGE, EVEX_TOTAL_EPOCHS。別セッションで同じ段階を
続けるときだけ EVEX_RESUME_REPO, EVEX_RESUME_PATH を指定する。
Kaggle private dataset に置く場合は EVEX_INPUT_ROOT 直下の runner-config.json と
token cache を使う。EVEX_DATASET_REPO はその dataset の識別子として記録する。
EVEX_RESUME_PATH は保存済み latest.pt か ckpt-eN.pt の repo 内パス。
段階間の重み引き継ぎは EVEX_INIT_REPO, EVEX_INIT_PATH で別に指定する。
前回の Kaggle Save Version の出力または HF のコミットを確認してから再開する。
"""

import hashlib
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

DATASET = "{DATASET}"

# **走らせ方はデータセット側の runner/config.json で決める。**
#
# Kaggle のノートブックはブラウザで編集するしかなく、セルを書き換えるのは
# 壊しやすい (実際に選択が外れてショートカットが暴発した)。設定をファイルに
# 出しておけば、**ノートブックを触らずに何を回すかを変えられる**。
# 環境変数が既に立っていればそちらを優先する (ジョブ側の指定を上書きしない)。
def _apply_config():
    input_root = os.environ.get("EVEX_INPUT_ROOT")
    if input_root and os.environ.get("EVEX_USE_NOTEBOOK_CONFIG") == "1":
        print("Notebook の明示設定を使用", flush=True)
        return
    if input_root:
        path = Path(input_root) / "runner-config.json"
        if not path.is_file():
            raise SystemExit(f"Kaggle 入力に runner-config.json が無い: {{path}}")
    else:
        try:
            from huggingface_hub import hf_hub_download
            path = hf_hub_download("{DATASET}", "runner/config.json", repo_type="dataset",
                                   token=os.environ["HF_TOKEN"])
        except Exception as error:
            print(f"runner/config.json は無い ({{type(error).__name__}})。環境変数だけで回す",
                  flush=True)
            return
    import json as _json
    loaded = _json.loads(Path(path).read_text(encoding="utf8"))
    if not isinstance(loaded, dict):
        raise SystemExit("runner/config.json は JSON object にする")
    for key, value in loaded.items():
        if not key.startswith("EVEX_"):
            raise SystemExit(f"runner/config.json に許可していないキー: {{key}}")
        os.environ.setdefault(key, str(value))
    print("config.json のキー:", ", ".join(sorted(loaded)), flush=True)


_apply_config()
PERSIST_MODE = os.environ.get("EVEX_PERSIST_MODE", "hf_private")
if PERSIST_MODE not in ("hf_private", "kaggle_output"):
    raise SystemExit("EVEX_PERSIST_MODE は hf_private または kaggle_output")
TOKEN = os.environ.get("HF_TOKEN")
if PERSIST_MODE == "hf_private" and not TOKEN:
    raise SystemExit("HF private checkpoint 保存には HF_TOKEN が必要")
if PERSIST_MODE == "kaggle_output" and not os.environ.get("EVEX_INPUT_ROOT"):
    raise SystemExit("kaggle_output は Kaggle 入力datasetが必要")
if PERSIST_MODE == "hf_private":
    from huggingface_hub import HfApi, hf_hub_download, snapshot_download


def required(name):
    value = os.environ.get(name, "").strip()
    if not value:
        raise SystemExit(f"runner/config.json または環境変数に {{name}} が必要")
    return value


# 生成済み notebook に設定が残っても別世代へ勝手に保存しない。
DATASET = required("EVEX_DATASET_REPO")
CORPUS = required("EVEX_CORPUS")
if Path(CORPUS).is_absolute() or ".." in Path(CORPUS).parts:
    raise SystemExit("EVEX_CORPUS は dataset 内の相対ディレクトリにする")
PUSH = required("EVEX_PUSH_REPO") if PERSIST_MODE == "hf_private" else "kaggle-output"
STAGE = required("EVEX_STAGE")
if STAGE not in ("pretrain", "finetune", "reacted", "control"):
    raise SystemExit(f"EVEX_STAGE が不正: {{STAGE}}")
TOTAL_EPOCHS = int(required("EVEX_TOTAL_EPOCHS"))
if TOTAL_EPOCHS < 1:
    raise SystemExit("EVEX_TOTAL_EPOCHS は 1 以上")


def artifact(kind):
    repo = os.environ.get(f"EVEX_{{kind}}_REPO", "").strip()
    path = os.environ.get(f"EVEX_{{kind}}_PATH", "").strip()
    revision = os.environ.get(f"EVEX_{{kind}}_REVISION", "").strip() or None
    if bool(repo) != bool(path):
        raise SystemExit(f"EVEX_{{kind}}_REPO と EVEX_{{kind}}_PATH は両方指定する")
    if revision and not repo:
        raise SystemExit(f"EVEX_{{kind}}_REVISION に対応する repo/path が無い")
    if not repo:
        return None
    if not path.endswith(".pt") or path.startswith("/") or ".." in Path(path).parts:
        raise SystemExit(f"EVEX_{{kind}}_PATH は repo 内の .pt 相対パスにする")
    return repo, path, revision


RESUME_ARTIFACT = artifact("RESUME")
INIT_ARTIFACT = artifact("INIT")
if RESUME_ARTIFACT and INIT_ARTIFACT:
    raise SystemExit("同一段階の --resume と段階間の --init は同時指定できない")
RESUME_LOCAL = os.environ.get("EVEX_RESUME_LOCAL_PATH", "").strip()
INIT_LOCAL = os.environ.get("EVEX_INIT_LOCAL_PATH", "").strip()
if (RESUME_LOCAL or INIT_LOCAL) and PERSIST_MODE != "kaggle_output":
    raise SystemExit("local checkpoint 入力は kaggle_output のみ")
if (RESUME_LOCAL or INIT_LOCAL) and (RESUME_ARTIFACT or INIT_ARTIFACT):
    raise SystemExit("HF checkpoint 入力と local checkpoint 入力は併用できない")
if PERSIST_MODE == "kaggle_output" and (RESUME_ARTIFACT or INIT_ARTIFACT):
    raise SystemExit("kaggle_output の checkpoint 入力は local path のみ")
if RESUME_LOCAL and INIT_LOCAL:
    raise SystemExit("local resume と init は同時指定できない")


def local_artifact(value, kind):
    if not value:
        return None
    try:
        saved = Path(value).resolve(strict=True)
    except FileNotFoundError as error:
        raise SystemExit(f"{{kind}} の Kaggle Output が mount されていない: {{value}}") from error
    mounted_output = str(saved).startswith("/kaggle/input/")
    current_session_init = (kind == "init" and
                            os.environ.get("EVEX_ALLOW_WORKING_INIT") == "1" and
                            str(saved).startswith("/kaggle/working/"))
    if not saved.is_file() or saved.suffix != ".pt" or not (mounted_output or current_session_init):
        raise SystemExit(f"{{kind}} は mount 済み Output または明示許可した同session init の .pt 絶対パスにする")
    expected = os.environ.get(f"EVEX_{{kind.upper()}}_SHA256", "").strip()
    if len(expected) != 64 or any(c not in "0123456789abcdef" for c in expected):
        raise SystemExit(f"EVEX_{{kind.upper()}}_SHA256 に保存版で確認した hash が必要")
    digest = sha256_file(saved)
    if digest != expected:
        raise SystemExit(f"{{kind}} checkpoint hash が一致しない")
    print(f"{{kind}} 入力 {{saved}} sha256={{digest}}", flush=True)
    return str(saved)


def download_artifact(spec, kind):
    repo, path, revision = spec
    # local_dir を使わない。HF cache の immutable snapshot に固定し、出力先と
    # 分離する。再開元をダウンロードで上書きしない。
    saved = hf_hub_download(repo_id=repo, filename=path, revision=revision, token=TOKEN)
    print(f"{{kind}} 入力: {{repo}}/{{path}} @ {{revision or 'main'}} → {{saved}}", flush=True)
    return saved

# 実トークン数 (train-tokenizer.py が測った値)。持ち時間から epoch を逆算する。
# コーパスを作り直したら stats.json から取り直す
PRETRAIN_TOKENS = 208_844_436       # 段1: 外部 70% + evex 30% (corpus-v10)
TRAIN_TOKENS = 44_718_427           # 段2: evex だけ (切り方 8 通り + 切り出し)
REACTED_TOKENS = 692_050            # 段3: **使わない** (evex-4 で噛み合いが 53.3 → 36.7)

# 本体は 2 ファイル。ここに丸ごと埋め込んである (写しを手で持たないため)
Path("model.py").write_text(MODEL_PY, encoding="utf8")
Path("train.py").write_text(TRAIN_PY, encoding="utf8")

# Kaggle private dataset は読み取り専用で mount される。事前に token cache
# (*.u16.npy) を同梱してあるので、作業dirにリンクしても train.py は書かない。
# HF dataset 経路は以前の runner と同じ。
if os.environ.get("EVEX_INPUT_ROOT"):
    source = Path(os.environ["EVEX_INPUT_ROOT"]).resolve()
    if not (source / "tok.model").is_file():
        raise SystemExit(f"Kaggle 入力の tokenizer が無い: {{source}}")
    target = Path(CORPUS)
    if target.exists() or target.is_symlink():
        raise SystemExit(f"既存の corpus path を上書きしない: {{target}}")
    target.symlink_to(source, target_is_directory=True)
else:
    # **speakers.json は入っていない** (userId と表示名が入っているので手元だけ)
    snapshot_download(repo_id=DATASET, repo_type="dataset", local_dir=".",
                      allow_patterns=[CORPUS + "/*"], token=TOKEN)
print("corpus:", sorted(p.name for p in Path(CORPUS).iterdir()), flush=True)

api = HfApi(token=TOKEN) if PERSIST_MODE == "hf_private" else None
_output_ready = False


def ensure_private_output():
    global _output_ready
    if PERSIST_MODE != "hf_private":
        return
    if not _output_ready:
        api.create_repo(PUSH, private=True, exist_ok=True)
        if not api.repo_info(PUSH).private:
            raise SystemExit(f"出力先 {{PUSH}} が private ではないので停止")
        _output_ready = True


def env_for(size):
    d_model, layers, heads, context = size[:4]
    kv_heads, ffn_dim = size[4:] if len(size) > 4 else (0, 0)
    return {{**os.environ,
            "LLM_DMODEL": str(d_model), "LLM_LAYERS": str(layers),
            "LLM_HEADS": str(heads), "LLM_CONTEXT": str(context),
            "LLM_KV_HEADS": str(kv_heads), "LLM_FFN_DIM": str(ffn_dim),
            "LLM_GQA_BACKEND": GQA_BACKEND,
            # evex-5 の形。**既定は切ってある** — 環境変数で入れる
            "LLM_PLE": os.environ.get("EVEX_PLE", "0"),
            "LLM_DPLE": os.environ.get("EVEX_DPLE", "64"),
            "LLM_QK_NORM": os.environ.get("EVEX_QK_NORM", "1" if kv_heads else "0"),
            # **断片化で落ちるのを防ぐ。**30M / batch 48 は bench (200 step) を
            # 通ったのに本番の 1 step 目で OOM した。空きは 838 MiB あるのに
            # 「reserved but unallocated が 962 MiB」という典型的な断片化で、
            # 1.12 GiB の連続領域が取れなかった。可変セグメントにすると繋がる
            "PYTORCH_CUDA_ALLOC_CONF": os.environ.get(
                "PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")}}


# batch と compile。**実測で決めた既定** (t4-small / 18.88M):
#   batch 24            56,194 tok/s
#   batch 48            OOM (語彙ヘッドの logits が 2.25 GiB)
#   batch 48 + compile  74,140 tok/s  ← compile は速いだけでなくメモリも減る
#   batch 96 + compile  OOM
BATCH = int(os.environ.get("EVEX_BATCH", 48))
COMPILE_SETTING = os.environ.get("EVEX_COMPILE", "1")
if COMPILE_SETTING not in ("0", "1"):
    raise SystemExit("EVEX_COMPILE は 0 または 1")
COMPILE = COMPILE_SETTING == "1"
WD_MODE = os.environ.get("EVEX_WD")
if WD_MODE is not None and WD_MODE not in ("all", "matrices"):
    raise SystemExit("EVEX_WD は all または matrices")
EVAL_ITERS = os.environ.get("EVEX_EVAL_ITERS")
if EVAL_ITERS is not None and (not EVAL_ITERS.isdecimal() or int(EVAL_ITERS) < 1):
    raise SystemExit("EVEX_EVAL_ITERS は正の整数")
DEVICE = os.environ.get("EVEX_DEVICE", "cuda")
if DEVICE not in ("cuda", "cpu"):
    raise SystemExit("EVEX_DEVICE は cuda または cpu")
DATA_DEVICE = os.environ.get("EVEX_DATA_DEVICE", "cpu" if os.environ.get("EVEX_INPUT_ROOT") else "auto")
if DATA_DEVICE not in ("auto", "cpu"):
    raise SystemExit("EVEX_DATA_DEVICE は auto または cpu")
LENGTH_BUCKETS = os.environ.get("EVEX_LENGTH_BUCKETS", "0")
if LENGTH_BUCKETS not in ("0", "1"):
    raise SystemExit("EVEX_LENGTH_BUCKETS は 0 または 1")
GQA_BACKEND = os.environ.get("EVEX_GQA_BACKEND", "auto")
if GQA_BACKEND not in ("auto", "native", "repeat"):
    raise SystemExit("EVEX_GQA_BACKEND は auto/native/repeat")
BENCH_DEADLINE = None


def bench(size, batch=BATCH, compile_on=COMPILE, strict=True):
    """実測の tok/s を返す。**本番の前に必ず通す。**

    Kaggle の週枠は 30 時間で、残りが 1 時間ということが普通にある。
    速度を測らずに epoch を決め打ちすると、押す前に切られて全部消える。
    """
    cmd = [sys.executable, "train.py", "--corpus", CORPUS, "--batch", str(batch),
           "--device", DEVICE, "--data-device", DATA_DEVICE, "--bench",
           "--eval-batch", os.environ.get("EVEX_EVAL_BATCH", "2"),
           "--train-name", {{"pretrain": "pretrain", "finetune": "train",
                            "reacted": "reacted", "control": "train"}}[STAGE]]
    if EVAL_ITERS is not None:
        cmd += ["--eval-iters", EVAL_ITERS]
    if WD_MODE is not None:
        cmd += ["--wd-mode", WD_MODE]
    keep = (os.environ.get("EVEX_KEEP_MASK") if STAGE == "pretrain"
            else os.environ.get("EVEX_FT_KEEP_MASK"))
    if keep:
        cmd += ["--keep-mask", f"{{CORPUS}}/{{keep}}"]
    if os.environ.get("EVEX_VAL_KEEP_MASK"):
        cmd += ["--val-keep-mask", f"{{CORPUS}}/{{os.environ['EVEX_VAL_KEEP_MASK']}}"]
    if os.environ.get("EVEX_TRAIN_WINDOWS"):
        cmd += ["--train-windows", f"{{CORPUS}}/{{os.environ['EVEX_TRAIN_WINDOWS']}}"]
    if os.environ.get("EVEX_VAL_WINDOWS"):
        cmd += ["--val-windows", f"{{CORPUS}}/{{os.environ['EVEX_VAL_WINDOWS']}}"]
    if os.environ.get("EVEX_DOC_MASK") == "1":
        cmd += ["--doc-mask"]
    if os.environ.get("EVEX_LOSS_CHUNKS"):
        cmd += ["--loss-chunks", os.environ["EVEX_LOSS_CHUNKS"]]
    if LENGTH_BUCKETS == "1":
        cmd += ["--length-buckets"]
    if compile_on:
        cmd += ["--compile"]
    print("\\n$ " + " ".join(cmd), flush=True)

    # **握りつぶさずに流す。**capture_output にしていたら、l4x1 で
    # 「cuda を使わない」と出ていたのが見えないまま CPU で 24 分回り続けた。
    # 1 行ずつ出しながら、必要な行だけ拾う
    rate = None
    proc = subprocess.Popen(cmd, env=env_for(size), stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, text=True, bufsize=1)
    timer = None
    if BENCH_DEADLINE is not None:
        left = BENCH_DEADLINE - time.monotonic()
        if left <= 0:
            proc.terminate()
            proc.wait()
            raise SystemExit("benchmark の時間上限に達した")
        timer = threading.Timer(left, proc.terminate)
        timer.daemon = True
        timer.start()
    try:
        for line in proc.stdout:
            print(line.rstrip(), flush=True)
            if line.startswith("実測"):
                rate = float(line.split()[1].replace(",", "").replace("tok/s", ""))
    finally:
        if timer is not None:
            timer.cancel()
    proc.wait()
    if rate is None or proc.returncode != 0:
        # 速度の振りでは OOM も情報なので、止めずに None を返せるようにする
        if not strict:
            return None
        raise RuntimeError("bench の tok/s を読めなかった")

    return rate


def pick_batch(size):
    """乗る batch を**測って**決める。落ちたら半分にして試す。

    **形を変えると乗る batch も変わる。**19M では 48 が通ったが、30M や
    context 2048 では同じ 48 で OOM する。決め打ちのまま投げると、段1 の
    1 step 目で落ちて job ごと無駄になる (回せる job は限られている)。
    bench は 200 step なので、1 段あたり数分の保険で済む。
    """
    batch = BATCH
    while batch >= 1:
        rate = bench(size, batch=batch, compile_on=COMPILE, strict=False)
        if rate and rate > 0:
            print(f"batch {{batch}} で {{rate:,.0f}} tok/s", flush=True)
            # **bench を通っても本番で落ちることがある。**bench は train.txt を
            # 200 step 回すだけで、途中保存も勾配フックも無い。実際 30M は
            # bench を通ってから本番の 1 step 目で OOM した。ぎりぎりを避けて
            # 1 段下げる余地を残す (EVEX_BATCH_MARGIN=0 で切れる)
            if os.environ.get("EVEX_BATCH_MARGIN", "1") == "1" and batch > 1:
                safe_batch = max(1, batch // 2)
                print(f"  安全側に batch {{safe_batch}} で回す "
                      f"(EVEX_BATCH_MARGIN=0 で無効化)", flush=True)
                safe_rate = bench(size, batch=safe_batch, compile_on=COMPILE, strict=False)
                if safe_rate is None:
                    raise SystemExit(f"安全側 batch {{safe_batch}} の bench が失敗")
                return safe_batch, safe_rate
            return batch, rate
        print(f"batch {{batch}} は乗らなかった。半分にする", flush=True)
        batch //= 2
    raise SystemExit("batch 1 でも乗らない。形かハードを見直す")


def epochs_for(rate, minutes, tokens=TRAIN_TOKENS, hi=6):
    """持ち時間に収まる epoch 数。上限は 6 (evex-2 の 12 epoch 相当)。

    **下限を 2 にしていたのが間違いだった。**13,223 tok/s のとき 32 分に収まるのは
    1.06 epoch なのに、下限で 2 epoch に切り上げて 60 分の予定になっていた
    (持ち時間を守るための計算が、持ち時間を破る方向に働いていた)。
    収まらないなら 1 epoch にして、**足りないことを表示する**。
    """
    fits = int(rate * minutes * 60 // tokens)
    if fits < 1:
        need = tokens / rate / 60
        print(f"⚠ 1 epoch に {{need:.0f}} 分かかる (持ち時間 {{minutes:.0f}} 分)。"
              f"1 epoch で回すが学習は足りない", flush=True)
    return max(1, min(hi, fits))


def run(size, epochs, batch=BATCH, lr="1e-3", train_name="train", init=None, tag="",
        max_tokens=0, save_steps=0, push_to=None, resume=None, max_hours=0,
        save_every_minutes=15, require_complete=False):
    """安定保存を受けた時点で HF に置き、読み返してから学習を続ける。"""
    d_model, layers = size[0], size[1]
    out = f"out-{{d_model}}x{{layers}}{{tag}}"
    cmd = [sys.executable, "train.py", "--corpus", CORPUS, "--batch", str(batch),
           "--lr", lr, "--out", out, "--epochs", str(epochs),
           "--train-name", train_name, "--stage-id", push_to or train_name,
           "--device", DEVICE, "--data-device", DATA_DEVICE,
           "--eval-batch", os.environ.get("EVEX_EVAL_BATCH", "2")]
    if EVAL_ITERS is not None:
        cmd += ["--eval-iters", EVAL_ITERS]
    if init:
        cmd += ["--init", init]
    if resume:
        cmd += ["--resume", resume]
    # 等計算量で振るときの上限 (実測 tok/s × 分)
    if max_tokens:
        cmd += ["--max-tokens", str(max_tokens)]
    # 振りの軸。環境変数で渡してここで train.py の引数に直す
    if WD_MODE is not None:
        cmd += ["--wd-mode", WD_MODE]
    if os.environ.get("EVEX_SPEAKER_LR"):
        cmd += ["--speaker-lr-cap", os.environ["EVEX_SPEAKER_LR"]]
    if COMPILE:
        cmd += ["--compile"]
    # evex-5 の学習側の軸。**渡さなければ全部これまでどおり**
    for flag, key in (("--optimizer", "EVEX_OPTIMIZER"), ("--schedule", "EVEX_SCHEDULE"),
                      ("--z-loss", "EVEX_Z_LOSS"), ("--loss-chunks", "EVEX_LOSS_CHUNKS")):
        if os.environ.get(key):
            cmd += [flag, os.environ[key]]
    # **WSD の減衰は段によって違う。**段1 は一定のまま走らせて最後だけ落とす
    # (途中の重みを段2 の初期値に使えるようにするため)。段2 は**最初から減衰** =
    # 仕上げ相にする。1 つの環境変数で両方を賄うと、どちらかが必ず間違う
    if os.environ.get("EVEX_SCHEDULE") == "wsd":
        cmd += ["--decay-frac",
                "1.0" if train_name != "pretrain"
                else os.environ.get("EVEX_DECAY_FRAC", "0.2")]
    if os.environ.get("EVEX_DOC_MASK") == "1":
        cmd += ["--doc-mask"]
    # **マスクは段ごとに別の環境変数で渡す。**1 つで賄うと必ずどちらかが間違う。
    #
    #   EVEX_KEEP_MASK     段1 用。Rho-1 の採点結果 (いまは使っていない)
    #   EVEX_FT_KEEP_MASK  段2 用。話者ごとの切り出しで「対象の人の発言だけ」を
    #                      損失に入れる (evex-5.3 / speaker-mask.py が作る)
    keep = (os.environ.get("EVEX_KEEP_MASK") if train_name == "pretrain"
            else os.environ.get("EVEX_FT_KEEP_MASK"))
    if keep:
        cmd += ["--keep-mask", f"{{CORPUS}}/{{keep}}"]
    if os.environ.get("EVEX_VAL_KEEP_MASK"):
        cmd += ["--val-keep-mask", f"{{CORPUS}}/{{os.environ['EVEX_VAL_KEEP_MASK']}}"]
    if os.environ.get("EVEX_TRAIN_WINDOWS"):
        cmd += ["--train-windows", f"{{CORPUS}}/{{os.environ['EVEX_TRAIN_WINDOWS']}}"]
    if os.environ.get("EVEX_VAL_WINDOWS"):
        cmd += ["--val-windows", f"{{CORPUS}}/{{os.environ['EVEX_VAL_WINDOWS']}}"]
    if LENGTH_BUCKETS == "1":
        cmd += ["--length-buckets"]
    # 長い epoch の途中でも書く。段1 は 179M トークンを 1 epoch で回すので、
    # 33 分のあいだ 1 度も書かないと事故で全部消える (実際に消した)
    if save_steps:
        cmd += ["--save-steps", str(save_steps)]
    cmd += ["--save-every-minutes", str(save_every_minutes)]
    if max_hours:
        cmd += ["--max-hours", str(max_hours)]

    print("\\n$ " + " ".join(cmd), flush=True)

    proc = subprocess.Popen(cmd, env=env_for(size), stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, text=True, bufsize=1)
    uploaded_tokenizer = False
    completed = False
    saved_checkpoints = 0
    numeric_failure = None
    try:
        for line in proc.stdout:
            print(line.rstrip(), flush=True)
            if line.strip() == "TRAIN_COMPLETE":
                completed = True
            if line.startswith("TRAIN_NUMERIC_FAILURE "):
                numeric_failure = line.strip()
            if line.startswith("CHECKPOINT_READY ") and push_to:
                ready = Path(line.removeprefix("CHECKPOINT_READY ").strip()).resolve()
                if ready.parent != Path(out).resolve() or ready.name not in (
                        "latest.pt",) and not (
                            ready.name.startswith("ckpt-e") and ready.name.endswith(".pt")
                            and ready.stem.removeprefix("ckpt-e").isdigit()):
                    raise RuntimeError(f"train.py の保存通知パスが不正: {{ready}}")
                if not uploaded_tokenizer:
                    push(Path(CORPUS) / "tok.model", push_to)
                    uploaded_tokenizer = True
                # train.py は次の save で latest.pt を原子的に差し替える。
                # 同じ inode を別名で保持し、転送中も通知された内容を固定する。
                with tempfile.TemporaryDirectory(prefix=".upload-", dir=out) as staging:
                    stable = Path(staging) / ready.name
                    os.link(ready, stable)
                    push(stable, push_to)
                    saved_checkpoints += 1
    except BaseException:
        proc.terminate()
        proc.wait()
        raise
    proc.wait()
    if proc.returncode != 0:
        if PERSIST_MODE == "kaggle_output" and require_complete:
            reason = (numeric_failure or
                      f"train.py exit={{proc.returncode}} "
                      f"{{'after' if saved_checkpoints else 'before'}} verified checkpoint")
            print(f"TRAIN_FAILED: {{reason}}", flush=True)
            return out, ("failed", reason)
        raise RuntimeError(f"train.py が {{proc.returncode}} で終了。最後の読み返し済み保存を確認する")
    if require_complete:
        if not completed and saved_checkpoints == 0:
            raise RuntimeError("train.py は未完了で終了し、確認済み checkpoint が無い")
        return out, (("complete", None) if completed else ("paused", None))
    return out


def last_ckpt(out):
    """その run で一番進んだチェックポイント。段2 の初期値に使う。"""
    found = sorted(Path(out).glob("ckpt-e*.pt"),
                   key=lambda p: int(p.stem.removeprefix("ckpt-e")))
    return str(found[-1]) if found else None


def best_ckpt(out):
    """**val が最小の** epoch。段3 の初期値はこちらでなければならない。

    段1 が強くなってから、段2 は 1 epoch で val が底を打って以降は
    丸暗記になる (実測: 4.7410 → 4.7852 → ... → 5.0172)。最後の epoch から
    段3 を始めると、**一番過学習した重みを土台にする**ことになる
    (実際にそれをやって段3 が 5.0413 まで悪化した)。
    """
    history = Path(out, "history.json")
    if not history.exists():
        return last_ckpt(out)

    rows = [r for r in json.loads(history.read_text(encoding="utf8"))
            if r.get("val_loss") is not None]
    if not rows:
        return last_ckpt(out)

    best = min(rows, key=lambda r: r["val_loss"])
    found = Path(out, f"ckpt-e{{best['epoch']}}.pt")
    print(f"段3 の初期値は val 最小の epoch {{best['epoch']}} "
          f"(val {{best['val_loss']:.4f}}) を使う", flush=True)
    return str(found) if found.exists() else last_ckpt(out)


def push(path, prefix):
    """単一ファイルを upload し、同一 commit のファイル情報を読み返す。"""
    ensure_private_output()
    path = Path(path)
    if not path.is_file():
        raise FileNotFoundError(path)
    remote = f"{{prefix}}/{{path.name}}"
    size = path.stat().st_size
    hasher = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(8 * 1024 * 1024), b""):
            hasher.update(block)
    digest = hasher.hexdigest()
    if PERSIST_MODE == "kaggle_output":
        target = Path(OUTPUT_DIR) / path.name
        if path.suffix == ".pt":
            if not target.is_file() or sha256_file(target) != digest:
                raise RuntimeError(f"{{target}} の安定保存読み返しが一致しない")
            next_config = {{
                "EVEX_DATASET_REPO": DATASET, "EVEX_CORPUS": CORPUS,
                "EVEX_PERSIST_MODE": PERSIST_MODE, "EVEX_SHAPE": SHAPE,
                "EVEX_STAGE": STAGE, "EVEX_TOTAL_EPOCHS": TOTAL_EPOCHS,
                **globals().get("RUN_CONFIG", {{}}),
                "EVEX_RESUME_LOCAL_PATH": f"<mounted notebook Output>/{{target}}",
                "EVEX_RESUME_SHA256": digest,
            }}
            Path("resume-config.json").write_text(json.dumps(next_config, indent=2) + "\\n",
                                                  encoding="utf8")
            print(f"LOCAL_CHECKPOINT_READY {{target}} sha256={{digest}}; "
                  "Kaggle Save Version 完了後に Output から readback して再開", flush=True)
        else:
            shutil.copy2(path, target)
            if sha256_file(target) != digest:
                raise RuntimeError(f"{{target}} の tokenizer copy が一致しない")
        return None
    # **上げる前に LFS に乗ることを確かめる。**Kaggle の huggingface_hub が古いと
    # 103MB の重みを**コミットの本文に詰めて**送り、`413 Payload Too Large` で
    # 毎 epoch 落ちる (evex-5.3 の 1 回目がこれで 3 epoch ぶん消えた)。
    # ノートブック側で `-U huggingface_hub` を入れるのが本筋だが、
    # 入れ忘れても気付けるように版を出しておく
    import huggingface_hub as _hub
    print(f"huggingface_hub {{_hub.__version__}} で押す", flush=True)
    commit = api.upload_file(path_or_fileobj=str(path), path_in_repo=remote,
                             repo_id=PUSH, commit_message=f"evex {{remote}}")
    oid = commit.oid
    files = api.get_paths_info(PUSH, [remote], revision=oid, expand=True)
    if len(files) != 1 or files[0].path != remote or files[0].size != size:
        raise RuntimeError(f"{{remote}} の upload 読み返しが一致しない: {{files}}")
    lfs = getattr(files[0], "lfs", None)
    remote_sha = lfs.get("sha256") if isinstance(lfs, dict) else getattr(lfs, "sha256", None)
    if size >= 10 * 1024 * 1024 and not (remote_sha or getattr(files[0], "xet_hash", None)):
        raise RuntimeError(f"{{remote}} が LFS/Xet として確認できない")
    if remote_sha is not None and remote_sha != digest:
        raise RuntimeError(f"{{remote}} の SHA256 が一致しない")
    print(f"保存確認 {{PUSH}}/{{remote}} @ {{oid}} bytes={{size}} "
          f"local_sha256={{digest}}", flush=True)
    if path.suffix == ".pt":
        example = {{
            "EVEX_DATASET_REPO": DATASET, "EVEX_CORPUS": CORPUS,
            "EVEX_PUSH_REPO": PUSH, "EVEX_SHAPE": SHAPE, "EVEX_STAGE": STAGE,
            "EVEX_TOTAL_EPOCHS": TOTAL_EPOCHS,
        }}
        example.update(globals().get("RUN_CONFIG", {{}}))
        example.update({{"EVEX_RESUME_REPO": PUSH, "EVEX_RESUME_PATH": remote,
                        "EVEX_RESUME_REVISION": oid}})
        Path("resume-config.json").write_text(json.dumps(example, indent=2) + "\\n",
                                              encoding="utf8")
        print("次の Kaggle Save Version の runner/config.json:",
              json.dumps(example, ensure_ascii=False), flush=True)
    return oid


def sha256_file(path):
    hasher = hashlib.sha256()
    with Path(path).open("rb") as stream:
        for block in iter(lambda: stream.read(8 * 1024 * 1024), b""):
            hasher.update(block)
    return hasher.hexdigest()


# 形。**振りの候補**でもある (d_model, layers, heads, context)。
SHAPES = {{
    "19M": (384, 8, 6, 1024),      # evex-3.5 と同じ (語彙 12288 で埋め込みが 4.72M)
    "30M": (448, 10, 7, 1024),
    "45M": (512, 12, 8, 1024),
    "19M-c2048": (384, 8, 6, 2048),
    # v24 tokenizer の実測語彙 24576 を前提に 68,830,336 unique parameters。
    # tokenizer が未確定の corpus にこの数値を一般化しない。
    "69M": (640, 12, 10, 1024, 2, 1792),
    # 69M と同じ GQA 本体 + PLE64。v24 語彙で 89,179,328 unique params。
    "89M-PLE": (640, 12, 10, 1024, 2, 1792),
    "69M-fallback": (512, 12, 8, 1024, 2, 1408),
}}
SHAPE = required("EVEX_SHAPE")
if SHAPE not in SHAPES:
    raise SystemExit(f"EVEX_SHAPE={{SHAPE}} は未実装。対応: {{', '.join(SHAPES)}}")
SIZE = SHAPES[SHAPE]
OUTPUT_DIR = f"out-{{SIZE[0]}}x{{SIZE[1]}}-{{STAGE}}" + ("-ple" if SHAPE == "89M-PLE" else "")
if SHAPE.startswith("69M") and (
        os.environ.get("EVEX_PLE", "0") != "0" or
        os.environ.get("EVEX_QK_NORM", "1") != "1"):
    raise SystemExit("69M 系は PLE=0 / QK_NORM=1 に固定する")
if SHAPE == "89M-PLE" and (
        os.environ.get("EVEX_PLE", "0") != "1" or
        os.environ.get("EVEX_DPLE", "64") != "64" or
        os.environ.get("EVEX_QK_NORM", "1") != "1"):
    raise SystemExit("89M-PLE は PLE=1 / DPLE=64 / QK_NORM=1 に固定する")

if os.environ.get("EVEX_BENCH_ONLY") == "1":
    # 初回はこれで止め、実GPUの速度・使用量を見て総epochを決める。
    import numpy as np
    bench_hours = float(os.environ.get("EVEX_MAX_HOURS", "0"))
    if os.environ.get("EVEX_INPUT_ROOT") and not (0 < bench_hours <= 1):
        raise SystemExit("Kaggle benchmark の EVEX_MAX_HOURS は 0 超、1 以下")
    if bench_hours:
        BENCH_DEADLINE = time.monotonic() + bench_hours * 3600
    train_name = {{"pretrain": "pretrain", "finetune": "train",
                  "reacted": "reacted", "control": "train"}}[STAGE]
    token_file = Path(CORPUS, f"{{train_name}}.u16.npy")
    if not token_file.is_file():
        raise SystemExit(f"bench 用 token cache が無い: {{token_file}}")
    batch, rate = pick_batch(SIZE)
    windows_file = os.environ.get("EVEX_TRAIN_WINDOWS")
    if windows_file:
        import math
        windows = len(np.load(Path(CORPUS, windows_file), mmap_mode="r"))
        effective_tokens = math.ceil(windows / batch) * batch * SIZE[3]
    else:
        effective_tokens = len(np.load(token_file, mmap_mode="r"))
    minutes = effective_tokens * TOTAL_EPOCHS / rate / 60
    print(f"BENCH_COMPLETE batch={{batch}} rate={{rate:,.0f}} tok/s "
          f"{{TOTAL_EPOCHS}} epoch の目安={{minutes:.0f}}分", flush=True)
    raise SystemExit(0)

# 持ち時間 (分)。**トークン数ではなく分で配る。**段1 のデータが 7.7 倍になっても、
# 分で配れば段1 の epoch が減るだけで evex に使う割合は動かない。
# 実測: 段1 ×1 + 段2 ×6 で evex に触れる計算量が 57%
PRE_MINUTES = float(os.environ.get("EVEX_PRE_MIN", 56))
FT_MINUTES = float(os.environ.get("EVEX_FT_MIN", 58))

# 学習率。**batch を上げたら合わせて上げる。**batch 24 → 48 で 1 step あたりの
# トークンが倍になるぶん、同じトークン数での更新回数が半分になる。
# 教科書どおり sqrt(2) 倍にしておく (線形だと上げ過ぎで崩れやすい)。
# 既定は batch 48 前提の値。batch 24 で回すなら 1e-3 / 3e-4 / 1e-4 に戻す
PRE_LR = os.environ.get("EVEX_PRE_LR", "1.4e-3")
FT_LR = os.environ.get("EVEX_FT_LR", "4.2e-4")
S3_LR = os.environ.get("EVEX_S3_LR", "1.4e-4")
for label, value in (("EVEX_PRE_LR", PRE_LR), ("EVEX_FT_LR", FT_LR),
                     ("EVEX_S3_LR", S3_LR), ("EVEX_LR", os.environ.get("EVEX_LR", PRE_LR))):
    try:
        valid = math.isfinite(float(value)) and float(value) > 0
    except ValueError:
        valid = False
    if not valid:
        raise SystemExit(f"{{label}} は正の有限な学習率")

# --- 速度を振る ---
#
# **形より先にこれを測る。**実測 54,556 tok/s は T4 の理論値 (fp16 65 TFLOPS) の
# 7.9% しか使えていない。19M は行列が小さいので、RMSNorm の fp32 往復・RoPE の
# stack・SwiGLU の要素積といった**帯域律速の小さいカーネルの数**で律速している。
#
# batch を上げて torch.compile を掛けると、同じ金額で回せる量が変わる。
# 本番が 2 時間の仕事なので、ここで 1.5 倍出れば 40 分ぶんが浮く。
# **この振り自体は数分で終わる** (200 step の bench を並べるだけ)。
if os.environ.get("EVEX_SPEED"):
    grid = [(24, False), (48, False), (48, True), (96, True), (192, True)]
    cost_per_hour = float(os.environ.get("EVEX_COST_HOUR", 0.40))
    found = []

    # evex-5 の軸も同じ土俵で測る。**Muon は CPU で 26 倍遅かった**が、
    # 直交化が CPU 向きでないだけなので GPU で測るまで採否を決めない。
    # 文書内マスクは融合カーネルから落ちるので、その代償をここで見る
    extra = []
    if os.environ.get("EVEX_SPEED_AXES") == "1":
        extra = [("muon", {{"EVEX_OPTIMIZER": "muon"}}),
                 ("doc-mask", {{"EVEX_DOC_MASK": "1"}}),
                 ("PLE", {{"EVEX_PLE": "1", "EVEX_QK_NORM": "1"}})]

    for batch, comp in grid:
        label = f"batch {{batch}}" + (" + compile" if comp else "")
        try:
            rate = bench(SIZE, batch=batch, compile_on=comp, strict=False)
        except Exception as error:                      # OOM も情報なので拾う
            print(f"  {{label}}: 落ちた ({{type(error).__name__}})", flush=True)
            rate = None
        found.append((label, batch, comp, rate))

    # 軸ごとに 1 本ずつ。基準は既定の batch + compile
    for name, env in extra:
        os.environ.update(env)
        try:
            rate = bench(SIZE, batch=BATCH, compile_on=COMPILE, strict=False)
        except Exception as error:
            print(f"  {{name}}: 落ちた ({{type(error).__name__}})", flush=True)
            rate = None
        for key in env:
            os.environ.pop(key, None)
        found.append((f"+ {{name}}", BATCH, COMPILE, rate))

    print("\\n=== 速度の振り ===", flush=True)
    best = None
    for label, batch, comp, rate in found:
        if rate is None:
            print(f"  {{label:<22}} —  (乗らなかった)", flush=True)
            continue
        # 本番で見るトークン数 = 段1 ×1 + 段2 ×6
        total = PRETRAIN_TOKENS + TRAIN_TOKENS * 6
        hours = total / rate / 3600
        print(f"  {{label:<22}} {{rate:>8,.0f}} tok/s  本番 {{hours:>4.1f}} 時間 "
              f"${{hours * cost_per_hour:>5.2f}}", flush=True)
        if best is None or rate > best[1]:
            best = (label, rate, batch, comp)
    if best:
        print(f"\\n最良: {{best[0]}} ({{best[1]:,.0f}} tok/s)", flush=True)
    raise SystemExit(0)


# --- 形を振る ---
#
# **同じ持ち時間で回す。**等トークン数で比べると大きい模型が不利に出るので、
# 実測 tok/s × 分 を --max-tokens に入れて「同じ計算量」を揃える。
#
# **val だけで判定してはいけない。**容量を増やせば val はほぼ必ず下がるので、
# それだけ見ると毎回「大きい方が良い」になる。evex-3 のときも val は 15.74M の
# 方が低かったが、生成を見たら噛み合いの差は +3.4pt しか無かった。
# ここで出すのは段1 の val だけ。生成側の判定は段2 まで通してから。
if os.environ.get("EVEX_SWEEP"):
    if os.environ.get("EVEX_TRAIN_WINDOWS") or os.environ.get("EVEX_VAL_WINDOWS"):
        raise SystemExit("whole-view windows と旧 --max-tokens sweep は併用できない")
    minutes = float(os.environ.get("EVEX_SWEEP_MIN", 15))
    names = os.environ.get("EVEX_SWEEP_SHAPES", "19M,30M,45M").split(",")
    results = []

    for name in [x.strip() for x in names if x.strip()]:
        size = SHAPES[name]
        rate = bench(size)
        budget = int(rate * minutes * 60)
        print(f"\\n振り {{name}} {{size}} — {{rate:,.0f}} tok/s × {{minutes:.0f}} 分 "
              f"= {{budget:,}} トークン", flush=True)
        out = run(size, 1, lr="1e-3", train_name="pretrain", tag=f"-sw-{{name}}",
                  max_tokens=budget)
        latest = last_ckpt(out)
        if latest:
            push(latest, f"sweep-{{name}}")

        history = Path(out, "history.json")
        val = None
        if history.exists():
            rows = json.loads(history.read_text(encoding="utf8"))
            val = rows[-1].get("val_loss") if rows else None
        results.append((name, size, rate, budget, val))

    print("\\n=== 振りの結果 (段1 の val だけ。生成側は段2 まで通してから) ===", flush=True)
    for name, size, rate, budget, val in results:
        shown = f"{{val:.4f}}" if val is not None else "—"
        print(f"  {{name:<10}} d{{size[0]}}x{{size[1]}} ctx{{size[3]}}  "
              f"{{rate:>7,.0f}} tok/s  {{budget:>12,}} tok  val {{shown}}", flush=True)
    raise SystemExit(0)

if os.environ.get("EVEX_RESUME"):
    raise SystemExit("旧 EVEX_RESUME は重み初期化であり完全再開ではない。"
                     "EVEX_RESUME_REPO/PATH に変更する")

train_name = {{"pretrain": "pretrain", "finetune": "train",
              "reacted": "reacted", "control": "train"}}[STAGE]
resume_path = (local_artifact(RESUME_LOCAL, "resume") if RESUME_LOCAL else
               download_artifact(RESUME_ARTIFACT, "resume") if RESUME_ARTIFACT else None)
init_path = (local_artifact(INIT_LOCAL, "init") if INIT_LOCAL else
             download_artifact(INIT_ARTIFACT, "init") if INIT_ARTIFACT else None)
if STAGE in ("finetune", "reacted") and not (resume_path or init_path or
                                           os.environ.get("EVEX_ALLOW_SCRATCH") == "1"):
    raise SystemExit(f"{{STAGE}} には EVEX_INIT_REPO/PATH または EVEX_RESUME_REPO/PATH が必要")

# 同一段階の再開では保存済み batch が契約の一部。bench による再選択をしない。
if resume_path or os.environ.get("EVEX_BENCH_CONFIRMED") == "1":
    chosen_batch = BATCH
else:
    chosen_batch, _ = pick_batch(SIZE)

lr = os.environ.get("EVEX_LR", {{"pretrain": PRE_LR, "finetune": FT_LR,
                                "reacted": S3_LR, "control": PRE_LR}}[STAGE])
save_steps = int(os.environ.get("EVEX_SAVE_STEPS", "0"))
save_every_minutes = float(os.environ.get("EVEX_SAVE_EVERY_MINUTES", "15"))
max_hours = float(os.environ.get("EVEX_MAX_HOURS", "0"))
if (save_steps < 0 or not math.isfinite(save_every_minutes) or save_every_minutes < 0 or
        not math.isfinite(max_hours) or max_hours < 0):
    raise SystemExit("保存間隔と上限時間は 0 以上にする")
if os.environ.get("EVEX_INPUT_ROOT") and max_hours > 10.5:
    raise SystemExit("Kaggle の EVEX_MAX_HOURS は 0 (独自の時間制限なし) または 10.5 以下にする")

# 次セッションの設定は、bench の結果や段階固有の学習設定も固定する。
# 特に batch は再開時に自動選択しないので実効値を残す。
RUN_CONFIG = {{key: os.environ[key] for key in (
    "EVEX_PLE", "EVEX_DPLE", "EVEX_QK_NORM", "EVEX_WD", "EVEX_SPEAKER_LR",
    "EVEX_OPTIMIZER", "EVEX_SCHEDULE", "EVEX_Z_LOSS", "EVEX_LOSS_CHUNKS",
    "EVEX_DECAY_FRAC", "EVEX_DOC_MASK", "EVEX_KEEP_MASK", "EVEX_FT_KEEP_MASK",
    "EVEX_VAL_KEEP_MASK", "EVEX_TRAIN_WINDOWS", "EVEX_VAL_WINDOWS",
    "EVEX_ALLOW_SCRATCH", "EVEX_EVAL_BATCH", "EVEX_EVAL_ITERS",
    "EVEX_PRE_LR", "EVEX_FT_LR", "EVEX_LENGTH_BUCKETS", "EVEX_GQA_BACKEND",
) if key in os.environ}}
RUN_CONFIG.update({{"EVEX_BATCH": chosen_batch, "EVEX_LR": lr,
                   "EVEX_COMPILE": int(COMPILE), "EVEX_DEVICE": DEVICE,
                   "EVEX_DATA_DEVICE": DATA_DEVICE,
                   "EVEX_SAVE_STEPS": save_steps,
                   "EVEX_SAVE_EVERY_MINUTES": save_every_minutes,
                   "EVEX_MAX_HOURS": max_hours}})

output_label = (f"{{PUSH}}/{{STAGE}}" if PERSIST_MODE == "hf_private"
                else f"Kaggle Output: {{OUTPUT_DIR}}")
print(f"段階={{STAGE}} 入力={{DATASET}}/{{CORPUS}} 出力={{output_label}} "
      f"合計={{TOTAL_EPOCHS}} epoch batch={{chosen_batch}} lr={{lr}}", flush=True)
if DEVICE == "cuda":
    import torch
    if not torch.cuda.is_available():
        raise SystemExit("CUDA GPU が無い。Kaggle Accelerator を確認する")
    try:
        probe = torch.zeros((16, 16), device="cuda")
        (probe @ probe).sum().item()
    except Exception as error:
        raise SystemExit(f"CUDA kernel が起動しない: {{error}}") from error
ensure_private_output()
_, stage_result = run(SIZE, TOTAL_EPOCHS, batch=chosen_batch, lr=lr,
                      train_name=train_name, init=init_path, resume=resume_path,
                      tag="-" + STAGE + ("-ple" if SHAPE == "89M-PLE" else ""),
                      save_steps=save_steps,
                      save_every_minutes=save_every_minutes,
                      max_hours=max_hours, push_to=STAGE, require_complete=True)
stage_status, stage_reason = stage_result
if stage_status == "failed":
    print(f"PIPELINE_FAILED stage={{STAGE}} reason={{stage_reason}}", flush=True)
    # Kaggle must finish normally to retain the notebook Output. The explicit
    # failure marker is consumed by the stage controller and remains visible.
    raise SystemExit(0)
if stage_status == "paused":
    print("TRAIN_PAUSED: 段階は未完了。確認済み checkpoint から同じ段階を再開する", flush=True)
    raise SystemExit(0)
print("\\n段階の目標まで完了", flush=True)

'''


def code(source):
    return {"cell_type": "code", "metadata": {}, "execution_count": None,
            "outputs": [], "source": source}


def markdown(source):
    return {"cell_type": "markdown", "metadata": {}, "source": source}


def embed(name):
    """学習の本体をノートブックに書き出すセル。写しを手で持たないための仕掛け。"""
    return code(f"%%writefile {name}\n{(LLM / name).read_text(encoding='utf8')}")


# Rho-1 の採点をジョブで回すための台本。208.8M トークンの forward は CPU では
# 20 時間かかるので GPU に投げる。runner と同じで**本体を 1 ファイルに埋め込む**
SCORER = f'''
import os
import subprocess
import sys
from pathlib import Path

from huggingface_hub import HfApi, snapshot_download

DATASET = "{DATASET}"
# 押し先。**世代ごとに分ける。**1 つのリポジトリに溜め続けると、commit の
# メタデータが上限に当たって `413 Payload Too Large` になる (実際になった)
PUSH = os.environ.get("EVEX_PUSH_REPO", "{EVEX_PUSH}")
CORPUS = os.environ.get("EVEX_CORPUS", "corpus-v10")
REF = os.environ["EVEX_REF"]          # 押してある参照モデルの path (repo 内)
NAME = os.environ.get("EVEX_SCORE_NAME", "pretrain")
KEEP = os.environ.get("EVEX_KEEP", "0.6")
TOKEN = os.environ["HF_TOKEN"]

Path("model.py").write_text(MODEL_PY, encoding="utf8")
Path("score-tokens.py").write_text(SCORE_TOKENS_PY, encoding="utf8")

snapshot_download(repo_id=DATASET, repo_type="dataset", local_dir=".",
                  allow_patterns=[CORPUS + "/*"], token=TOKEN)
got = snapshot_download(repo_id=PUSH, local_dir="ref",
                        allow_patterns=[REF], token=TOKEN)
ref_path = str(Path(got, REF))
print("参照", ref_path, flush=True)

cmd = [sys.executable, "score-tokens.py", "--ckpt", ref_path, "--corpus", CORPUS,
       "--name", NAME, "--keep", KEEP, "--batch", os.environ.get("EVEX_SCORE_BATCH", "32")]
print("$ " + " ".join(cmd), flush=True)
done = subprocess.run(cmd, check=False)
if done.returncode != 0:
    raise SystemExit(f"採点が {{done.returncode}} で終了")

api = HfApi(token=TOKEN)
api.upload_file(path_or_fileobj=f"{{CORPUS}}/{{NAME}}.keep.npy",
                path_in_repo=f"{{CORPUS}}/{{NAME}}.keep.npy",
                repo_id=DATASET, repo_type="dataset")
print(f"pushed {{CORPUS}}/{{NAME}}.keep.npy", flush=True)
'''



# --- Colab / Kaggle で「続きから」回すためのノートブック ---
#
# HF Jobs のクレジットが尽きたときの逃げ道。**押してある一番新しい重みを
# 自分で見つけて続ける**ので、どこで切れても同じ手順で再開できる。
#
# 続きから回すときは**学習率を下げる**。WSD の減衰相の途中で再スタートすると
# スケジュールが最初からになって LR が跳ね上がる (evex-3.5 を延長したときと同じ罠)。

COLAB_SETUP = f"""import os, glob, re
from huggingface_hub import snapshot_download, HfApi

# Colab なら左の鍵アイコンで HF_TOKEN を登録しておく。無ければ入力を求める
try:
    from google.colab import userdata
    os.environ["HF_TOKEN"] = userdata.get("HF_TOKEN")
except Exception:
    try:
        from kaggle_secrets import UserSecretsClient
        os.environ["HF_TOKEN"] = UserSecretsClient().get_secret("HF_TOKEN")
    except Exception:
        import getpass
        os.environ["HF_TOKEN"] = getpass.getpass("HF_TOKEN: ")

CORPUS = "{CORPUS_DIR}"
DATASET = "{DATASET}"
# 押し先。世代ごとに分ける (1 つに溜めると 413 になる)
PUSH = "tako080614/evex-5-ckpt"
# 段1 はこちらに置いてある
RESUME_REPO = "tako080614/evex-3.5"

snapshot_download(repo_id=DATASET, repo_type="dataset", local_dir=".",
                  allow_patterns=[CORPUS + "/*"], token=os.environ["HF_TOKEN"])
print("corpus:", sorted(os.path.basename(p) for p in glob.glob(CORPUS + "/*")))
"""


COLAB_PICK = """# --- 押してある一番新しい重みを探す ---
#
# 段2 の epoch が 1 つでも押してあればそれを、無ければ段1 を初期値にする。
# **どこで切れても同じ手順で再開できる**ようにするための仕掛け。

def newest(repo, prefix):
    try:
        got = snapshot_download(repo_id=repo, local_dir=f"resume-{prefix}",
                                allow_patterns=[prefix + "/*"],
                                token=os.environ["HF_TOKEN"])
    except Exception as error:
        print(f"  {repo}/{prefix} は取れなかった: {type(error).__name__}")
        return None, 0
    found = sorted(glob.glob(f"{got}/{prefix}/ckpt-e*.pt"),
                   key=lambda p: int(re.search(r"ckpt-e(\\d+)", p).group(1)))
    if not found:
        return None, 0
    n = int(re.search(r"ckpt-e(\\d+)", found[-1]).group(1))
    return found[-1], n

init, done = newest(PUSH, "pretrain-evex5")     # 段2 の続き
if init:
    STAGE = "段2 の続き"
    LR = "1.5e-4"          # 減衰相の途中なので下げる
    EPOCHS = max(1, 8 - done)
else:
    init, _ = newest(RESUME_REPO, "pretrain")   # 段1 から段2 を始める
    STAGE = "段1 から段2"
    LR = "4.2e-4"
    EPOCHS = 8
    done = 0

if not init:
    raise SystemExit("初期値になる重みが見つからない")
print(f"{STAGE}: {init} (済み {done} epoch) → あと {EPOCHS} epoch / lr {LR}")
"""


COLAB_RUN = """# --- 続きを回す ---
#
# 形は evex-5 のまま。**1 つでも取り違えると重みが読めない**
%env LLM_DMODEL=384
%env LLM_LAYERS=8
%env LLM_HEADS=6
%env LLM_CONTEXT=1024
%env LLM_PLE=1
%env LLM_DPLE=64
%env LLM_QK_NORM=1

!python train.py --corpus {CORPUS} --out out-evex5 --epochs {EPOCHS} --batch 24 \\
  --lr {LR} --init {init} --optimizer muon --schedule wsd --decay-frac 1.0 \\
  --doc-mask --z-loss 1e-4 --loss-chunks 4 --compile --save-steps 400
"""


COLAB_PUSH = """# --- 押す。**1 epoch でも回ったら必ずここまで来ること** ---
#
# **1 ファイルずつ上げる。**フォルダごと上げると epoch が進むほどコミットが
# 膨らんで `413 Payload Too Large` になる (HF Jobs で epoch 2 以降が全部落ちた)
api = HfApi(token=os.environ["HF_TOKEN"])
api.create_repo(PUSH, private=True, exist_ok=True)

for path in sorted(glob.glob("out-evex5/ckpt-e*.pt")) + ["out-evex5/history.json",
                                                         f"{CORPUS}/tok.model"]:
    if not os.path.exists(path):
        continue
    try:
        api.upload_file(path_or_fileobj=path, repo_id=PUSH,
                        path_in_repo="pretrain-evex5/" + os.path.basename(path),
                        commit_message="evex-5 " + os.path.basename(path))
        print("pushed", path)
    except Exception as error:
        print("⚠", path, type(error).__name__, str(error)[:120])
print("→ https://huggingface.co/" + PUSH)
"""


COLAB_INTRO = """# evex-5 の続き (Colab / Kaggle)

HF Jobs のクレジットが尽きたときの逃げ道。**押してある一番新しい重みを自分で
見つけて続ける**ので、どこで切れても同じ手順で再開できる。

- 残り 3 epoch なら **約 52 分**。Colab の 1 セッションに収まる
- GPU を有効にすること (ランタイム → ランタイムのタイプを変更 → T4)
- `HF_TOKEN` は Colab の鍵アイコン / Kaggle の Secrets に入れておく

**続きは学習率を下げる。**WSD の減衰相の途中で再スタートするとスケジュールが
最初からになって LR が跳ね上がる (evex-3.5 を延長したときに踏んだ罠)。
"""

if MODE == "scorer":
    header = (
        "# /// script\n"
        '# requires-python = ">=3.10"\n'
        '# dependencies = ["torch", "numpy", "sentencepiece", "huggingface_hub"]\n'
        "# ///\n\n"
    )
    body = header + "".join(
        f"{name.removesuffix('.py').upper().replace('-', '_')}_PY = r'''"
        + (LLM / name).read_text(encoding="utf8").replace("'''", "\\x27\\x27\\x27")
        + "'''\n\n"
        for name in ("model.py", "score-tokens.py")
    ) + SCORER

    out = ROOT / "dist" / "evex-score.py"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(body, encoding="utf8")
    print(f"{out}  {out.stat().st_size / 1024:.0f} KB")
    raise SystemExit(0)


if MODE == "runner":
    # **PEP 723 は必ずファイルの先頭。**uv はここしか読まない。
    # 埋め込んだ本体より前に置かないと、依存が入らないまま起動して落ちる
    header = (
        "# /// script\n"
        '# requires-python = ">=3.10"\n'
        '# dependencies = ["torch", "numpy", "sentencepiece", "huggingface_hub"]\n'
        "# ///\n\n"
    )
    # 本体を文字列として先頭に置く。書き出す側と書き出される側を 1 ファイルにする
    body = header + "".join(
        f"{name.removesuffix('.py').upper()}_PY = r'''"
        + (LLM / name).read_text(encoding="utf8").replace("'''", "\\x27\\x27\\x27")
        + "'''\n\n"
        for name in ("model.py", "train.py")
    ) + RUNNER

    out = ROOT / "dist" / "evex-3-run.py"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(body, encoding="utf8")

    print(f"{out}  {out.stat().st_size / 1024:.0f} KB")
    print("次: private データセットの runner/run.py として上げる")
    print(f"  hf upload {DATASET} {out} runner/run.py --repo-type dataset")
    raise SystemExit(0)

if MODE == "colab":
    cells = [
        markdown(COLAB_INTRO),
        code("%pip install -q sentencepiece -U huggingface_hub\n"),
        embed("model.py"),
        embed("train.py"),
        code(COLAB_SETUP),
        code(COLAB_PICK),
        code(COLAB_RUN),
        code(COLAB_PUSH),
    ]
    out = ROOT / "dist" / "evex-5-continue.ipynb"
    embedded = ["model.py", "train.py"]
elif MODE == "ft":
    cells = [
        markdown(FT_INTRO),
        # torch は Kaggle に入っている。transformers はローカルで確かめた版に固定する
        code("%pip install -q transformers==5.15.0 -U huggingface_hub\n"),
        embed("finetune.py"),
        code(FT_RUN),
    ]
    out = ROOT / "dist" / "evex-ft-kaggle.ipynb"
    embedded = ["finetune.py"]
else:
    cells = [
        markdown(EVEX_INTRO),
        code("%pip install -q sentencepiece -U huggingface_hub\n"),
        # train.py が `from model import Config, MicroLM` するので両方要る
        embed("model.py"),
        embed("train.py"),
        code(EVEX_SETUP),
        markdown("## 速度を測る\n\n**本番の前に必ず通す。**"
                 "ここで 1 本あたりの所要が分かる (12 時間に収まるか)。"),
        code(EVEX_BENCH),
        markdown("## 本命 15.8M\n\n**先にこちらを回して押し切る。**"
                 "週の残り枠が少ないので、途中で切れても本命だけは残る順にする。"),
        code(EVEX_RUN),
        code(push_cell("out-15m", "15m")),
        markdown("## 対照 5.87M\n\n同じコーパス・同じ epoch。"
                 "これが無いと「コーパスのおかげか大きさのおかげか」を分けられない。"
                 "**ここで枠が切れても本命は上に押してある。**"),
        code(EVEX_CONTROL),
        code(push_cell("out-6m", "6m")),
    ]
    out = ROOT / "dist" / "evex-3-kaggle.ipynb"
    embedded = ["model.py", "train.py"]

notebook = {
    "cells": cells,
    "metadata": {
        "kernelspec": {"display_name": "Python 3", "language": "python", "name": "python3"},
        "language_info": {"name": "python"},
        "accelerator": "GPU",
    },
    "nbformat": 4,
    "nbformat_minor": 5,
}

out.parent.mkdir(parents=True, exist_ok=True)
out.write_text(json.dumps(notebook, ensure_ascii=False, indent=1) + "\n", encoding="utf8")

print(f"{out}  {out.stat().st_size / 1024:.0f} KB")
for name in embedded:
    lines = len((LLM / name).read_text(encoding="utf8").splitlines())
    print(f"  {name} を {lines} 行そのまま埋め込んだ")
print(f"dataset {DATASET} / push {FT_PUSH if MODE == 'ft' else EVEX_PUSH}")
