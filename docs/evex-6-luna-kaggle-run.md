# Evex-6-Luna Kaggle無料枠での学習と再開

2026-10-18実行状況: v14の追加PT 2epochと人格SFT 3epoch、旧FTとの数値・66条件のAI生成比較まで完了した。人格SFTの検証lossは旧6.4891から新6.1758、132人物macro NLLは6.2699から6.0400へ改善。一方、楽しさと人格保持は未証明で、小規模な人物別退行検知も未通過のため採用保留。両段階の選択checkpointを取得・検証して保存した。[追加学習の結果](evex-6-luna-foundation-extension.md)、[実行履歴](evex-6-luna-kaggle-run.md)、[初回RL試作](evex-6-luna-rl-pilot.md)。 以下は初回からの設計・実行履歴。

2026-10-15。更新したSakanaアーカイブから、147人の人物指定と実返信先を保った教材を作る。初回は外部の学習済み重みを使わず、Kaggle v5実測を通過したPLE64込み89,179,328パラメータを採用した。PLEなし68,830,336は計測基準。Kaggle version 6の本学習は数値異常で停止し、正常完了したepochは0。学習データ、notebook、checkpointは非公開で扱う。

## 初回の構成

| 項目 | 設定 |
| --- | --- |
| 本体 | decoder 12層、幅640、FFN 1,792 |
| Attention | GQA Q10/KV2、RoPE、QK norm |
| その他 | RMSNorm、SwiGLU、入出力embedding共有、PLE有効・d_ple=64 |
| Tokenizer | 自前SentencePiece BPE、語彙24,576、byte fallback |
| Context | 1,024 |
| 人物 | 既存147人のsource author IDとspeaker tokenの対応を継承 |
| 学習窓 | 人物指定と返信先を含むview全体。右padding部分はlossから除外 |
| 長さ別バッチ | 128 / 256 / 512 / 1,024。窓の選択確率を一様に保ち、同じ長さ区分でまとめる |
| 保存 | epoch完了時と15分ごとの途中保存。optimizer、scaler、乱数、進捗を含む |

旧5.3 checkpointはPLE有効・d_ple=64・QK norm有効だったことを確認した。今回は機構を継承するscratch runで、旧重みは使わない。PLE64は89,179,328、未採用のPLE32は79,004,832、PLEなし基準は68,830,336。PLE64の追加20,348,992 parametersの大半はlookup表であり、品質の利益は未確定。人物用rank16 FFN枝は将来の比較案である。PLE64の実行可能性はKaggle v5で確認済みで、46,413,824は実行条件が変わったときの最終fallbackとする。

## 更新DBからの教材

運用DBはProxmox CT102の `/root/sakana/archive.sqlite`。Botを稼働させたままSQLite backupでsnapshotを取り、CT103の作業環境へ転送する。対象はEvex guildに限定する。ローカル直下の空の `archive.sqlite` や旧Evex会話本文は学習元にしない。

snapshotと教材はgitignore対象の `corpus-v14-source/`、`corpus-v14-evex6/` に置く。元発言ID、実返信先、編集履歴、reaction、source hashは私的なprovenanceとして保持し、Kaggleへ渡す入力には必要なtoken配列・mask・窓・tokenizerだけを選ぶ。人名とIDの対応表や生DB全体は含めない。

取得snapshotは3,110,932,480 bytes、SHA-256 `f9d08e0d59a5dd5b3d9d420211661118a7aae7965ecd03c2ddda9bfb56f65464`、転送後の `quick_check` は正常。Evex 1,700,755発言、うちbot 454,326・削除済み1,907、実返信252,438件。147人全員が含まれる。初期exportはtrain 1,036,105 / val 57,306 view。token化後はtrain 1,031,278 view / 162,751,808 token。評価側からtrainと完全一致する255 viewをさらに除き、clean valは56,796 view / 9,012,615 tokenとした。完全一致によるtrain/val重複とval内重複は0件。`corpus-v14-evex6-clean/stats.json` に検査結果とhashを記録する。

```bash
node scripts/llm/export-episodes.mjs \
  --db corpus-v14-source/20261015-evex6-snapshot/archive.sqlite \
  --guild-id 1255359848644608035 \
  --speakers corpus-v13/speakers.json \
  --private-channels include \
  --out corpus-v14-evex6

.venv-llm/bin/python scripts/llm/tokenize-episodes.py corpus-v14-evex6
```

`include` は対象guild内のprivate threadや親情報が欠落したthreadも非公開学習に含める指定。後者は未知として件数を記録する。`exclude` はこれらを除く。ただしDBの `is_private` はPrivateThread種別であり、通常channelの閲覧権限は記録していないため、`exclude` でも公開可能な教材を保証しない。発言自体のchannel台帳がない場合は停止する。削除本文、botのpersona target、復元できない編集前本文、forwardをpersona模倣の正解から除外する。

返信でつながるepisode群を同じtrain/valへまとめてからviewを生成する。prefixへ後続発言やreactionを入れない。対象人物の本文と、その返答を止める1個の `<|end|>` をloss対象にする。この記号はepisode全体の終端を意味しない。1,025 tokenを超えるviewは人物指定を切り取らず、除外数を記録する。

外部の日本語会話によるscratch事前学習は、既存のopen2chとJapanese-Roleplay-Dialoguesの生データから作る。新しいtokenizerで758,731 view / 83,785,247 context token / 14,027,307 loss tokenを生成済み。外部の学習済み重みは使わない。実行入力はこのpretrain配列、Evex train配列、clean val配列を `corpus-v14-launch-input/` にまとめる。

## Kaggleでの実行

2026-10-15のアカウント画面ではT4×2が選択可能で、GPU残量30時間を確認した。本学習の起動直前にも残量を確認する。69M基準とPLE64のbatch、VRAM、実速度、padding比率を測定済み。GPUの2枚分のメモリが1枚に合算される構成ではない。初回の非公開notebookは `https://www.kaggle.com/code/shoutatomi/evex-6-luna`。

2026-10-15時点でclean valを含むprivate input dataset v2のアップロードは完了した。notebook version 4で69M基準、version 5でPLE64のlength bucket・repeat GQA GPU benchmarkを完了し、PLE64を初回構成に採用した。本学習version 6は数値異常で停止した。benchmarkは旧5.3より高い会話品質を示さない。

`length_buckets=true` で固定1,024 paddingを避ける。PLE64のbatch24で128/256/512/1,024のAMP学習と最大長FP32評価を通過し、batch12も安全側設定として通過した。v5 benchmarkは564.8秒で正常終了した。ログのvirtual tok/sはepoch所要時間を計算するための1,024換算値なので、実際に計算したpadding込みtok/sと区別する。epochは窓数相当の一様復元抽出であり、全viewを必ず1回ずつ通る方式ではない。

`scripts/llm/kaggle-launch-config.template.json` を私的な作業ディレクトリへコピーし、実際のcorpus、account、quota確認時刻を設定する。`prepare-kaggle-launch.py --help` の引数に従い、非公開datasetとnotebookの入力一式を生成する。benchmarkは完了した。本学習controllerの起動時に同じ入力hashとコードを確認し、`phase=training` へ切り替える。

`persist_mode=kaggle_output` はHF_TOKENなしで実行する。notebookを非公開の **Save & Run All** で実行し、今回の時間上限でcheckpointを保存して正常終了させる。完了した版のOutputを次のnotebookへ入力として追加する。今回のPT→SFT controllerでは、Output直下の `next-session-config.json` に従い、生成設定の `resume_output_root` を実際の `/kaggle/input/…` のmount先へ置き換え、`resume_manifest_sha256` を設定する。`session-manifest.json` とcheckpointのSHA-256を検証し、必要なcheckpointを新しいOutputへコピーしてから未完了段階を再開する。各段階を単独実行する場合の `resume-config.json` も出力する。

Kaggle Output方式では、実行中の15分保存は `/kaggle/working` 内への保存である。保存版の完成前に環境自体が失われると、その版の途中checkpointを回収できる保証はない。毎回の実行を12時間制限より短い最大10.5時間で終える。`hf_private` 方式を選ぶ場合は、既存の非公開HF repoと書込用secretが必要で、checkpointごとの送信後にcommitを読み返す。

本学習はPT 3 epochを先に行い、PT上限7.5時間で**実際に完了した** `ckpt-e3.pt` とそのSHA-256を確認してから、更新DBの人物SFT 3 epochへ進む。初回sessionは総計10.5時間を上限とし、15分間隔とepoch完了時に保存し、時間上限では `latest.pt` を保存して停止する。未完了の段階は次の無料sessionで同じ状態から完全再開し、途中保存をepoch完了と数えない。データ不足を埋めるために私的ログを大量反復しない。RL用の信頼できる報酬や同文脈選好が揃うまでは、reaction数を報酬に変換しない。

## 初回本学習の起動記録

2026-10-15 22:31 UTC頃、非公開の[version 6実行ログ](https://www.kaggle.com/code/shoutatomi/evex-6-luna/log?scriptVersionId=358822933)でPT→SFT controllerを起動した。T4上で89,179,328 parameters、batch12、PT 3 epoch（189,684 step）、LR 6e-4を確認し、step300・loss7.4559まで実際の学習進行を確認した。初回compileを含むため、最初の20stepの速度を定常速度として使わない。入力・runner・controllerのhash照合は通過し、weight decay対象54,558,720 / 対象外34,620,608でPLE表の除外も確認した。

PT完了後に更新DBのSFT 3 epoch（LR 1.8e-4）へ進む。起動前の無料GPU枠の表示は30時間中24分使用で、約29時間36分残っていた。コードの起動関連37件と学習・optimizer・再開関連4件のローカルテストが通過した。この段落は起動時点の記録で、その後の失敗は次節に記載。SFT完了、旧5.3との会話品質比較、RLは未実施。

## 2026-10-16に確認した初回runの失敗

version 6のNotebookプロセスは6,667.6秒で終了し、Kaggle UIはSuccessfulを表示した。しかし実際にはPT step39,500付近からlossがNaNになり、epoch1評価も全てNaN。続くsample生成のCUDA assertionによりepoch checkpoint保存が失敗した。PT 3epochもSFTも完了していない。runnerは途中checkpointを残して正常exitしたため、controllerが誤って時間上限のpauseとして記録していた。

Outputに残った `latest.pt` は1,070,339,759 bytes。SHA-256 `a52557b8acfd7f5dff19d9a3e8e7391b24c4dde05720b0461c9db1c132ac27d6` を取得後に照合した。checkpointはstep60,923、GradScaler scale=0、modelの138 tensorとAdamWの274 moment tensorがすべてNaNで、再開・初期値のどちらにも使えない。ファイルのhash一致と学習状態の数値健全性は別の検証である。以前の正常な途中保存はlatest上書きにより残っていない。

非有限lossの即時停止、AMP overflowの上限付き同一batch再試行、保存・再開時のmodel/optimizer/scaler有限値検査、sample生成より先のepoch保存、異常終了と時間停止の識別を実装した。検証済みのlatestは、次の保存状態の検査が失敗した場合には上書きしない。epoch1以前のlatestは1世代で、複数世代のローテーションではない。NaNを発生させた最初の演算は既存ログからは特定できておらず、PLEが原因とは断定していない。再実行の成否は別runとして確認する。

復旧時はモデルの計算式・PLE64・batch12を保ち、PTのpeak LRを3e-4に下げて新しいscratch runにする。まず[version 7](https://www.kaggle.com/code/shoutatomi/evex-6-luna/log?scriptVersionId=359001467)で修正済みコードの短いT4 benchmarkを完了した（339.1秒）。全4長さ区分AMP、最大長FP32評価、model/optimizer/scalerの有限値検査を通過。batch12で110,035 virtual tok/s・21,044実pad tok/s・8.95step/sとなり、PT約118分/epochの推定。最初のPT sessionは全体2.75時間・PT上限2.5時間・終了余裕15分に制限し、epoch1の有限な評価を継続条件とする。総epoch数は3のままにして後続sessionの完全再開を維持する。短いbenchmark通過を長時間安定性の証明としない。

[version 8](https://www.kaggle.com/code/shoutatomi/evex-6-luna/log?scriptVersionId=359003350)として上記の新規scratch学習を送信した。2026-10-16 13:30 UTC頃、PT step28,760・loss5.4210、途中保存3回をログで確認した。実際の学習時間上限は約2.4667時間。epoch1の完了・評価は未確認で、PT 3epoch・人物SFT 3epochも未完了。

## T4実測に合わせた調整

KaggleのPyTorch 2.11.0+cu128 / CUDA 12.8 / Tesla T4でnative GQAを使うとmath SDPAに入り、固定1,024長のbatch48/24がOOMになった。B2・Q10/KV2・長さ1,024・head幅64・FP16のforward/backward比較ではnative autoが13.11ms / peak360.75MiB、K/VをSDPA直前に展開した経路が2.81ms / peak58.33MiBだった。後者がmemory-efficient SDPAを使うことをprofilerでも確認した。これはAttention単体の実測であり、モデル全体の速度ではない。

69M基準のモデル全体は、batch24で160,090 virtual tok/s、batch12で126,798 virtual tok/sだった。安全側のbatch12でPT 1epochは約102分。両batchで128/256/512/1,024のAMP学習と最大長のFP32評価を通過した。batch48は最大長でFFNのメモリ確保に失敗した。

採用したPLE64・89,179,328 parametersのv5 benchmarkはbatch24で141,265 virtual tok/s・26,311 padding込みtok/s。安全側batch12でも107,490 virtual tok/s・20,557 padding込みtok/s・8.75 step/sとなり、PTは約120分/epoch。69M基準のbatch12よりPLE64のPT epochは約18%長い。これらは学習可能性と時間計画の根拠であり、会話品質の比較ではない。

今回の設定は `gqa_backend=repeat` を明示する。Q/K/V投影のパラメータ数とcompact KV cacheは変えず、演算時だけK/VをQ head数へ展開する。出力・勾配・cached decodeの同値性をCPUで確認している。上の13.11→2.81msと360.75→58.33MiBはAttention単体の比較で、PLE込みモデル全体や1epochの見積もりへそのまま換算しない。

初回はAdamWのweight decayを `matrices` とし、PLE表を含むすべての `nn.Embedding` と1次元の正規化係数を対象外にする。評価は `eval_batch=2`、`eval_iters=500` として、旧既定の40 viewだけでbest epochを選ばない。学習率は採用batchに合わせて設定する。

## 同じ学習の継続

`train.py --resume latest.pt` は同じrunの完全再開。`--epochs` には最初に決めた総epoch数を渡す。元のmodel形状、学習設定、tokenizer、データ、mask、窓、コードhashが一致しなければ停止する。元の引数を保持した上で `--out` とcheckpoint所在を指定する。

`--init checkpoint.pt` は重みを次の段階へ渡す操作で、optimizerや学習進捗は引き継がない。PTから人物SFTへ進む場合はこちらを使い、同じtokenizer・形状を保つ。`--resume` と `--init` は併用しない。

epoch途中の保存名は `latest.pt`、完了epochは `ckpt-eN.pt`。`CHECKPOINT_READY` は原子的保存の完了、`TRAIN_COMPLETE` は元の総step完了を示す。時間上限による途中終了を学習完了と扱わない。

## 確認状況

CPUで、連続学習と中断後の完全再開のstate一致、GQAの出力・勾配・KV cache、旧checkpoint読み込みを検証する。合成DBで返信先、split、削除・編集・private thread、token maskを検証する。GPU上の速度・安定性と、旧Evexとの人物・会話品質の比較は別々に記録する。

Kaggleの制限はアカウントの実表示を優先する。[Notebooksの仕様](https://www.kaggle.com/docs/notebooks)と[GPU利用の説明](https://www.kaggle.com/docs/efficient-gpu-usage)も参照。

## 2026-10-16 version 8の正常中断と読戻し

v8は8,964.3秒で時間上限に達し、74,430 / 189,684 step（約1.177 epoch）で正常保存した。epoch1はtrain 5.4086、Evex clean val 7.5631。このvalは外部PT教材のheldoutではなく、人格FT前のEvex会話に対する評価。人物SFTは未開始。

Outputの `session-manifest.json` を読み戻し、SHA-256 `1edddcdefa70e9edfc586e78004a19f55da77731da4861e8ceb57dc493436ba7` をnext-session-configと照合した。`latest.pt` は1,070,339,887 bytes、SHA-256 `4c01a54f2dec1300731c45b9af476e7b4cadee81b2e6289408a1414d1657983a` が一致。全138 model tensorと411 optimizer tensorは有限値、AdamW stepは全て74,430、scalerは32,768。modelの厳密ロードとcode/data/config整合も検査した。別ファイルの `ckpt-e1.pt` はv8 Outputに保存通知と一覧があるが、今回の独立した読戻し検査はlatestに対して実施した。

同じ学習識別子を保ち、次sessionの上限を全体10.5時間・PT7.5時間へ戻す。T4×2・PyTorch2.11.0+cu128を維持し、74,430 stepからの完全再開ログを確認する。PT 3epoch完了後にSFTへ進み、session内で終わらない分は再び保存して次に引き継ぐ。

再開用[version 9](https://www.kaggle.com/code/shoutatomi/evex-6-luna/log?scriptVersionId=359048041)を送信した。前回v8 Outputを `/kaggle/input/notebooks/shoutatomi/evex-6-luna` として接続し、manifest hashを固定。runner/controller hashと学習識別子はv8と一致する。その後、88.2秒で再開処理が失敗した。checkpoint全体をCUDAへロードしたため、CPU RNGのByteTensorまでGPUへ移動し、`RNG state must be a torch.ByteTensor` で停止した。今回のrunではoptimizer更新は0回で、学習は進んでいない。元のv8 checkpointは無事である。


## version 9の再開不具合の修正

`restore_checkpoint` の読み込み先をCPUへ変更し、CPU・sampling・CUDA用の保存済みRNGバイト列を元のCPU配置で復元する。modelとoptimizerは各パラメータの配置に従って状態を読み込む。モデル形状、PLE、演算式、学習率、総epoch、データは変更しない。コードhashの変更には、健全なv8の既知のtrain/model hash組とrunner hashだけを許す移行経路を用意し、他のrun設定・データ・環境・manifest/checkpointの照合を維持する。失敗したv9 Outputは再開元にしない。

CPUの関連9テストで、中断再開と連続学習の最終状態一致、既知の旧hashからの再開、未知のhashや設定・データ・環境の変更拒否、CUDAを指定してもcheckpointはCPUへロードすることを検証した。実T4での更新確認は別途必要である。


version 10は39.5秒でmanifest hash不一致により停止した。実行時のNotebook Output manifestが期待SHAと違ったためで、学習更新は0回。後に取得した実行メタデータのsourceId自体はv8を指しており、実ファイルを別版と断定する根拠は不足している。実際のmount内バイト列は未取得。照合は緩めず、独立した固定datasetへ切り替えた。

正常なversion 8のOutput画面から非公開dataset `shoutatomi/evex-6-luna-resume-v8-20261016` version 1を作成した。作成後のData Explorerでpaused manifest、旧runner・plan identity、latestのSHAを読み返し、`Auto Syncing: Off` を確認した。直接のNotebook Output入力を外し、この固定datasetを接続する。mount先はUIのCopy pathで `/kaggle/input/datasets/shoutatomi/evex-6-luna-resume-v8-20261016` と確認した。manifest SHAとcheckpoint SHAはv8の値をそのまま使い、runner/controller・学習設定も修正版から変更しない。

同じNotebookを更新しながら古いOutputから再開する場合、Notebook Outputリンクだけを版固定の根拠にしない。対象の旧版Outputを自動同期オフの非公開datasetへ固定し、Data Explorerと実行時のmanifest/checkpoint hashの両方で確認する。


[version 11](https://www.kaggle.com/code/shoutatomi/evex-6-luna/log?scriptVersionId=359058059)を2026-10-16 15:50:59 UTC頃に送信した。修正版のrunner/controllerはv10と同一で、再開元のmountだけを固定datasetへ変更した。実行ログでT4×2・PyTorch 2.11.0+cu128、元checkpointのSHA一致、`RESUME_RNG_RESTORE_PREDECESSOR_CHECKED`、step74,430からの完全再開を確認した。その後step74,520・loss5.5601・LR2.15e-04まで実際に更新が進んだ。新runでの初回15分checkpoint保存と読戻しはこの時点では未確認。PT継続中で、SFTはまだ始まっていない。

固定dataset内の `session-manifest.json` も再取得した。1,040 bytes、SHA-256 `1edddcdefa70e9edfc586e78004a19f55da77731da4861e8ceb57dc493436ba7` が元のv8と一致した。


## 2026-10-17 version 11の正常終了を確認

v11は36,863.0秒（約10時間14分）でsessionの保存余裕を含む時間上限に達し、人格SFTの途中状態を保存して正常終了した。ログ末尾は `PIPELINE_PAUSED stage=finetune`。PTは3epoch・189,684 stepを完了し、epoch3はtrain 4.9586 / Evex clean val 7.3479。`pt/out-640x12-pretrain-ple/ckpt-e3.pt` の保存SHAは `f1bf3da728a80add7fbf9a9289da4c6b35bf21e8047b88584d182a025a716891` で、SFT開始時にも同じSHAを確認している。

人格SFTは167,688 / 257,820 step（約1.9512 / 3epoch、完了epochは1）まで進んだ。epoch1評価はtrain 6.6346 / clean val 6.7243。途中 `latest.pt` は `sft/out-640x12-finetune-ple/latest.pt`、SHA `b92900050dd44872b1a95fd7961a2a55b5944363940536265260fa4b30106ded`。残り90,132 stepで、直近の速度から再開後約3.5〜4時間を見込むが、compile・評価・保存時間で変動する。RLは未実行。

Outputのmanifestを再取得し、2,345 bytes・SHA `9f715620fa1fd3b98d6b4eb0257e3c5bef7f63173bcd1ba8e9fdc3c6f53be62d` をnext-session-config表示と照合した。manifestもPT complete / SFT pausedを示す。新しいcheckpointのbinary再取得・独立した数値検査はこの確認時点では未実施。次の学習runはまだ起動していない。


## 2026-10-17 独自の時間制限を外した継続

無料GPU使用量0:00 / 30時間を再確認し、ユーザー指示により `max_hours=0`、`pt_max_hours=0`、reserve=0とした。これは独自の時間停止を無効にする指定で、Kaggleの無料枠・session上限の変更ではない。元のPT/SFT総epoch数3、LR、model/train.py、tokenizer、corpus、15分間隔・epochごとの保存は同じ。既知のv11 runnerと元の学習設定だけを許すwrapper移行を追加した。起動・runner・controller関連55テストを通過した。

v11のSFT latestを実際に取得し、1,070,339,887 bytes・SHA `b92900050dd44872b1a95fd7961a2a55b5944363940536265260fa4b30106ded` を照合した。checkpoint全体の553 tensorは有限値。optimizer、scaler、CPU/CUDA RNG、epoch history、step167688/257820を確認した。

元の固定非公開dataset `evex-6-luna-resume-v8-20261016` のversion 2をv11 Outputから作成した。名前はv8のままだが、version 2のmanifestはv11のSHAと一致する内容で、auto syncはoff。Kaggleの版固定UIでversion 2を選ぶとmountは `/kaggle/input/evex-6-luna-resume-v8-20261016` に変わった。v12は旧nested pathを指定したため、34.3秒で学習前に失敗した。更新回数は0。元checkpointは影響を受けない。

[version 13](https://www.kaggle.com/code/shoutatomi/evex-6-luna/log?scriptVersionId=359256193)は観測したmountへ修正して起動した。実T4×2・torch2.11.0+cu128上でmanifest/runner/checkpoint照合を通過。SFT batch12 benchmarkは91,862 virtual tok/s。`--max-hours` を付けずにstep167688から完全再開し、step169640・loss6.2167まで更新を確認した。この時点ではSFT3epoch完了・RL実行はまだ。

ユーザーはRLまで進めること、およびAI評価による少量の報酬ラベルで試作することを承認した。[RL試作仕様](evex-6-luna-rl-pilot.md)に従い、SFT・reward-weighted SFT・発話単位IQLを比較する。学習完了と会話の楽しさ改善は分けて記録する。


## version 13のepoch2とRL暫定比較

v13はstep171,880でSFT epoch2を完了。train 6.4919、clean val 6.5706（epoch1は6.7243）、raw offset val 7.7863、view raw 8.4871。`ckpt-e2.pt` の保存SHAは `c020d052bedb47f95ee2b2f7bd4e84fa54601dcf7614e8c8533d1598a8467942`。これはrun内の保存確認で、v13完了Outputからの独立読戻しはまだ行っていない。epoch3へ進み、179,760 / 257,820 stepまで更新を確認した。

AI評価ラベル80件を使う暫定比較を、保存済みv11 SFT step167,688からローカルCPUで実行した。重み付きSFT・発話単位IQLとも3epoch・126 update完了。132人格のmacro NLLは6.3673→6.3324 / 6.3294だが、モデル名を伏せた66条件・198返答のAI比較で明確な楽しさ改善は確認できず、両候補を不採用とした。criticのdev return予測も単純な平均予測より悪い。小さいloss差と人格保持の証明は別である。詳細は[RL試作記録](evex-6-luna-rl-pilot.md)。

v13完了後は、版固定Outputの完了manifest・最終SFT checkpointを自動取得し、コード/学習識別子/SHAを照合して同じ比較をCPUで実行する監視プロセスを起動した。監視状態は `corpus-v14-source/rl-final-continuation-status.json`。FT最終版でのRLとAI生成比較はこの記録時点では未完了。checkpoint取得処理はv11のmanifestと1,070,339,887-byte checkpointで実際に試し、既知SHAとの一致を確認した。


## 2026-10-17 v13とRL比較の完了

v13のmanifestはPT/SFTともcomplete、next_stageはnull。SFTはepoch3・257,820/257,820 stepまで完了した。train loss 6.3123957、clean val 6.4890676、raw offset val 7.1419441、view raw 7.9233673。clean valの履歴は6.7243493→6.5706302→6.4890676。

最終SFT checkpointはローカル `corpus-v14-source/kaggle-v13-output/ckpt-e3.pt`、SHA `8f7449fdbe3e529171ba0f6bb6ec12321ebfee27172c5a552314f5294b331b8f`。版固定manifestと照合し、model/optimizer等の数値状態が有限、epochと元総stepが完了していることを確認した。再開状態を含む保存物を維持する。

監視プロセスは完了SFTから重み付きSFT・IQLをCPUで各3epoch・126 optimizer update実行し、09:55:13 UTCに数値評価と生成比較票を出力して終了した。その後、11人物・66条件・198返答を候補名を伏せてAIが比較した。重み付きSFTは2勝61同点3敗、IQLは3勝59同点4敗。微小な数値改善に対して、会話の楽しさや人格保持は確認できず、両候補を不採用とした。

今回の試作学習・AI比較は完了。FT epoch3を比較基準に残すが、実用品質の認定や公開はしていない。詳細は[最終RL試作結果](evex-6-luna-rl-pilot.md)。
