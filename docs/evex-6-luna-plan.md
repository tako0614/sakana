# Evex-6-Luna 設計・開発計画

2026-10-18実行状況: v14の追加PT 2epochと人格SFT 3epoch、旧FTとの数値・66条件のAI生成比較まで完了した。人格SFTの検証lossは旧6.4891から新6.1758、132人物macro NLLは6.2699から6.0400へ改善。一方、楽しさと人格保持は未証明で、小規模な人物別退行検知も未通過のため採用保留。両段階の選択checkpointを取得・検証して保存した。[追加学習の結果](evex-6-luna-foundation-extension.md)、[実行履歴](evex-6-luna-kaggle-run.md)、[初回RL試作](evex-6-luna-rl-pilot.md)。

次回は基礎日本語PTを優先し、その後に人格FTを1epochごとに評価する。89M＋PLE64を維持し、RLは会話成立と人格評価の確認後に回す。[2026-10-18の決定と実施順](evex-6-luna-next-training-decision.md)。

作成日: 2026-10-03。2026-10-15改訂: Kaggle実測を通過したPLE64・89,179,328 parametersを初回に採用した。69M級は計測基準。本学習は起動済みで、現時点の品質評価と未完了事項は上記の実行記録を参照。公開は未実施。[実行手順](evex-6-luna-kaggle-run.md)を参照。[モデル本体の仕様](evex-6-luna-core-architecture.md)、[全体アーキテクチャ](evex-6-luna-architecture.md)、[episode学習仕様](evex-6-luna-episode-training.md)を参照。

## 1. 今回作るもの

**人物ごとの声で、相手の発言を受け、気の利いた返しや掛け合いができる小型チャットモデル。事前学習は会話の土台と話題の引き出し、FTは楽しい会話の実例、RLは実際に生成した会話の改善に使う。**

楽しさには、冗談、短いツッコミ、共通のネタ、落ち着いた会話、誤解の修復、自然な切り上げを含める。毎回ボケる、長く答える、質問を付けて会話を引き延ばす、という単独の目標にはしない。

| 条件 | 決定 |
| --- | --- |
| 名前 | Evex-6-Luna |
| 主機能 | 147人の人格模倣と楽しいチャット |
| 初期重み | ランダム初期化。外部の学習済みベース重みを使わない |
| サイズ上限 | 現行の約10倍、257,632,640 unique parameters |
| 初回の計算資源 | Kaggleの1週間分の無料GPU枠 |
| 初回の採用構成 | QK norm・PLE64込み89,179,328。12層×640。PLEなし69Mは計測基準、46,413,824は最終fallback |
| FT/RLの目標 | 同じ人物・同じ文脈で、会話が楽しくなること |
| データの正本 | 今のSakana canonical archiveの整合したsnapshot |
| 主な学習単位 | 実reply関係と時系列を持ち、対象personaが3回程度発話するepisode |
| 推論 | 長い思考文を生成する工程は設けない |

公開フレームワーク、自前tokenizer、利用条件を満たした公開文章・対話を利用する。既存Evexは比較対象にする。外部LLMによる教材生成や採点は必須にしない。scratchという選択自体に人格維持や品質改善の保証はないため、旧版と生成会話を比べる。

## 2. 現状と引き継ぐ資産

現ワークツリーの `evex53/pretrain-s2/ckpt-e8.pt` の共有embedding/headを重複除外した数は **25,763,264**。語彙12,288、8層、幅384、6 heads、文脈1,024、PLE有効・d_ple=64・QK norm有効を実checkpointで確認した。今回継承するのはPLEの機構であり、語彙と形が異なる旧重みは使わない。新しい構成とtokenizerへの変更は、新しいscratch runとして扱う。

| 資産 | 引き継ぎ方 |
| --- | --- |
| 147人の話者と人物選択 | version付きspeaker台帳と未知話者の条件へ |
| 対象話者だけへのloss | 新しいserializerでもmaskを維持 |
| 返信先、著者、連投 | 誰のどの発言への返しかを学習入力に残す |
| 現行アーカイブ | 出典・閲覧範囲を保った学習データ生成と評価へ |
| `speaker-fit.py` 等 | 補助診断。生成の人格・楽しさ評価を追加 |
| 旧checkpointと推論経路 | Evex-5.3を同条件で比較するbaselineへ |

`corpus-v13/stats.json` の基準会話窓は18,903、話者切り出しは867,353。ただし後者は反復を含む生成例数であり、一意な会話数ではない。最終valは446。`val_leaked_to_train=15` はtrainとの完全一致を検出してvalから除外した件数であり、残存漏洩件数ではない。これらは旧5.3の比較資産で、新モデルの現行データ量ではない。

旧exportはexact message IDと返信親を落とし、返信親を著者の直近発言で近似する経路へ渡す。新しい教材は旧raw/corpusを経由せずcanonical archiveから再exportする。実時系列とreply edgeを別々に保ち、取得できない親はunknown、削除済み本文は学習から除外する。147人のspeaker対応はsource author IDで維持する。

workspace直下の `archive.sqlite` は空なので使わない。2026-10-15にProxmoxの運用DBからsnapshotを取得し、3,110,932,480 bytes、quick_check正常、Evex 1,700,755発言を確認した。147人全員が含まれ、実返信関係を保ってtrain 1,036,105 / val 57,306件の学習候補を再構築した。token化後の採用数は[実行記録](evex-6-luna-kaggle-run.md)で管理する。

現行の候補選択は最長の使用可能な返答を残す。会話評価にも20文字以上率がある。短くて成立したツッコミや相槌を損なう可能性があるため、長さを楽しさの代理にしない。`speaker-fit.py` の同本文・別speaker条件でのloss比較も、新しい発言を本人らしく生成できる証明とは区別する。

## 3. サイズと学習量

基本構造はdense decoder、GQA、RoPE、RMSNorm、SwiGLU、入出力embedding共有。話者・制御tokenも表の語彙数に含める。以下はbiasなし、各層2個と最終段のRMSNormを含む設計値であり、最終実装ではunique parametersを再検算する。

| 候補 | パラメータ数 | 層 / 幅 / FFN | Q / KV | 語彙 | 用途 |
| --- | --- | --- | --- | --- | --- |
| 採用: PLE64 | 89,179,328 | 12 / 640 / 1,792 | 10 / 2 | 24,576 | QK norm込み。Kaggle v5で実行可能性を確認 |
| 未採用の中間候補: PLE32 | 79,004,832 | 12 / 640 / 1,792 | 10 / 2 | 24,576 | 同じ本体、PLE幅だけ縮小 |
| 計測基準: PLEなし | 68,830,336 | 12 / 640 / 1,792 | 10 / 2 | 24,576 | 同じ本体でPLEの費用を比較 |
| 最終fallback | 46,413,824 | 12 / 512 / 1,408 | 8 / 2 | 24,576 | QK norm込み、PLEなし |
| 次週以降の研究候補 | 125,854,464 | 16 / 768 / 2,048 | 12 / 4 | 32,768 | 追加の無料枠で比較 |
| 上限側候補 | 236,491,776 | 18 / 1,024 / 2,816 | 8 / 2 | 32,768 | 約9.18倍。追加の無料枠等で比較 |

本学習はPLE64の1構成に絞る。Kaggle v5は564.8秒で終了し、batch24の全4長さ区分のAMP学習・最長区分のFP32評価を通過した。安全側のbatch12も通過し、107,490 virtual tok/s、20,557 padding込みtok/s、8.75 step/s、PT約120分/epoch。69M基準のbatch12は126,798 virtual tok/sで、PLE64のPT epochは約18%長い。PLE64の追加20,348,992 parametersの大半はtoken×層のlookup表で、この採用は会話品質が旧5.3を上回る証拠ではない。人物tokenと本人発言だけへのlossを維持する。上位6層の人物rank16枝は追加138,598の設計案だが、初回必須にしない。126M級の深さ・幅・人物枝の比較は[本体仕様](evex-6-luna-core-architecture.md)の将来研究へ分ける。

PT 3 epochは安全側batch12の実測から約6時間と見積もり、7.5時間を段階上限にする。実データの独立token数と反復量も見る。小さいコーパスに時間を使い切るための大量反復を行わない。旧版よりよい流暢さや人格品質は別途評価する。

contextは初回1,024に固定し、返信対象・必要な親・直近の会話を収める。2,048や別会話の想起は後の実験へ分ける。配信に残すRL部品を含め総parameter上限を守る。

## 4. データとtokenizerをGPU起動前に準備する

初回の自前tokenizerは24,576語彙。byte fallback相当の未知文字対応、漢字、顔文字、改行、制御文字の往復を確認する。句読点、表記揺れ、口癖、連投境界を過度に正規化しない。

人物ID、role、返信先、引用元、発言終端、ターン終端は別項目にする。制御tokenに見える原文はescapeする。編集・削除、添付、引用、forward、reaction、bot由来文は本文と区別する。reactionは発言本文や人間の選好そのものに変換しない。

元発言IDと会話クラスタでtrain/dev/testを分割してから、窓・返信鎖・話者別例を生成する。派生例は親と同じsplitへ置き、近似重複と反復露出も管理する。会話選好用データは学習分と封印評価分を分ける。

各episodeの意思決定時のprefixに、後続発言・事後reaction・後日編集を混ぜない。当時の本文の版が復元できない例は厳密なoffline RLから除外する。対象personaの発言だけがaction/loss対象で、他人物の発言は実際の観測遷移として保持する。

```text
source_id, source_revision, source_hash, source_message_ids
conversation_cluster_id, parent_source_id, speaker_key
visibility_scope, publication_scope, deletion_status
permission_or_license, task_kind, quality_flags, split
tokenizer_hash, unique_target_tokens, sampling_weight, exposure_count
```

最初の事前学習配合仮説は、自然な公開対話・短い口語40%、日本語の一般文30%、日常・趣味・科学・文化の資料20%、英語・技術・短いコード10%。SFT配合仮説は、人物の実会話60%、掛け合い・連投25%、修復や落ち着いた会話10%、知識を会話へつなぐ例5%。割合の根拠と変更条件は[アーキテクチャの学習設計](evex-6-luna-architecture.md#8-事前学習とftも楽しさへ揃える)に従う。

割合は供給量と学習曲線に応じて変更する。カテゴリ間の重複を管理し、少数人物や短答が埋もれないようにする。私的ログを何百回も反復して公開対話不足を埋める計画にはしない。

## 5. FTとRLの工程

```mermaid
flowchart LR
  Init[ランダム初期化] --> PT[言葉と話題の事前学習]
  PT --> SFT[人格と楽しい掛け合いのSFT]
  Logs[人物・宛先・連投を保持した実会話] --> SFT
  SFT --> DPO[同文脈の人手選好DPO]
  SFT --> RL[報酬付き実episodeのoffline RL]
  DPO --> Online[実人間のepisode RLは別の候補]
  RL --> Eval[独立した人手による会話比較]
  Online --> Eval
  Old[Evex-5.3] --> Eval
  SFT --> Eval
  DPO --> Eval
  Eval --> Adopt[改善が確認できた版を採用]
```

SFTで、返信構造付きepisodeから話者の表現、受け方、距離感、短答、連投、終わり方を教える。DPOは同じ文脈とpersonaで比較する。真正な分岐episodeがあれば会話全体の選好を使い、なければ同文脈の単発比較に留める。異なる実ログを高低で対にしない。最初の500–1,000組は選好データの作成目標であり、147人全員の個別の好みを学べる保証ではない。[DPO](https://arxiv.org/abs/2305.18290)。

ILQL/IQL系offline RLはモデル本体のPT/SFT比較後の研究候補。実episodeへ人手0–4報酬を付け、対象personaの実発言と実際の次観測から価値を学ぶ。人間のbehavior logprobは必須でないが、因果的な遷移と信頼できる報酬が必要であり、会話末の点数だけから各発言の因果的な貢献が分かるとは扱わない。自前SFTからのQ/V学習には追加本体・headの総数とVRAMの検算を要し、reward-weighted SFTを対照にする。[ILQL](https://arxiv.org/abs/2206.11871)。

別の候補は、固定policyと実人間で新しい短いepisodeを作り、同じprefixからの2本程度へ人手報酬を付けるonline RL。各モデル発話のlogprobを保存して全対象actionへepisode advantageを適用し、相手の発言には勾配を掛けない。過去の次発言を別候補への実反応として貼らない。[二つのRL経路](evex-6-luna-architecture.md#10-実ログを使うoffline-rlと実人間とのonline-rl)。

初回から対象persona3回程度、上限5回の発話を持つepisodeを主単位にし、単発は診断へ残す。学習済みRMは必須にしない。RMや自前モデル同士の会話だけで、人間が楽しんだと判定しない。reaction数、返信回数、滞在時間、口癖、長文を単独の報酬にしない。

## 6. Kaggleの時間配分と実行条件

公開案内のGPU枠週30時間と1セッション最大12時間を計画基準にする。利用枠は資源状況等で変わるため、実行前に実アカウントの残量・選択可能GPU・quotaの消費単位を確認する。[利用枠](https://www.kaggle.com/docs/efficient-gpu-usage)、[セッション制限](https://www.kaggle.com/docs/notebooks)。1週間分の無料枠はGPU予算であり、データ加工や人手比較を含む開発全体の所要期間の保証ではない。

| 工程 | 初期配分 |
| --- | --- |
| 環境・速度・OOM・完全resumeの確認 | 1時間 |
| 日本語・会話・話題の事前学習 | 最大18時間 |
| 人格SFT | 最大6時間 |
| 準備済みの小さい選好学習またはRL | 最大2時間 |
| 生成評価 | 1時間 |
| 保存・終了・予備 | 2時間 |
| 合計 | 30時間 |

モデル構造を固定してから残り最大2時間を選好学習または一経路のRLへ使う。実装・ラベル・遷移・流暢さが揃った経路だけ比較し、不足する場合はPT/SFTへ戻す。ILQLは追加critic/headと学習費用を評価する研究枠であり、初回の既定にはしない。DPO/RLが未見の人手比較で改善しなければSFT版を採用する。[構造比較の手順](evex-6-luna-core-architecture.md#7-1週間の枠で決める方法)。

T4×2/P100等の実際に選べるGPUに合わせる。T4はFP16＋GradScaler。2枚のVRAMは自動で合算されない。DDPで各GPUへモデルを置く案を実装し、1枚/2枚の実効速度とquota消費を比較する。[Kaggle GPUの案内](https://docs.nvidia.com/datascience/deployment/latest/platforms/kaggle/)。

初回は1枚のGPUで完走できる設定とし、DDPの全面導入は必須にしない。`train.py` は `--resume` による完全状態復元を実装し、CPUで一致を確認済み。`--init` は段階間の重み引継ぎで、完全resumeとは区別する。実GPUで以下を確認する。

- model、optimizer、scheduler、GradScaler、RNG、global step、データcursorの保存復元。
- policy revision、tokenizer/data/reward/選好versionとlibrary lockを結び付けたrun manifest。
- 15–30分ごとの保存、制限前の終了、別セッションからの復元。
- 一時ディスクへの書き込みに加え、Kaggleの保存出力または外部保存先からのreadback。
- 原データとpersona checkpointの公開範囲を維持し、自動公開を既定にしない。

## 7. 実装順と完了条件

| 段階 | 成果物 | 次へ進む条件 |
| --- | --- | --- |
| P0 | 5.3の生成baseline、楽しさと人格の評価仕様 | 短答・長答・冗談・落ち着いた場面と少数話者を含む |
| P1 | 現行archive snapshot、新episode export、split、tokenizer | exact reply/時系列/147人の対応/因果的prefixからmaskまで追跡できる |
| P2 | 69M基準とPLE64の速度・VRAM確認 | Kaggle v5でPLE64の全区分AMPと最大長FP32評価を通過。保存・読戻しは本学習で確認 |
| P3 | 選んだ1構成のPTと人格SFT | 流暢さ・人物macro・少数人物・楽しさを評価。混同とコピーを把握 |
| P4 | 準備済みの選好学習または一経路のepisode RL | weighted SFTやsamplingだけの改善と区別し、人格を維持して会話全体が改善 |
| P5 | 配信serializer、終端・短答の扱い、生成評価 | 実際の待ち時間・連投・返信先を含むチャットで採用条件を満たす |
| 次の無料枠 | Attention gate、返信bias、別の条件付け、追加RL等 | 追加部品ごとの利益が対照実験で確認できる |

初回の優先順位は、採用済みPLE64のPT 3 epochと人格SFT 3 epoch、次に準備済みの小さい選好/RL。最初のsessionはPTを最大7.5時間、全体を最大10.5時間に制限する。実際に完了した `ckpt-e3.pt` のSHA-256を確認してからSFTを開始し、15分間隔とepoch完了時に保存し、時間上限では `latest.pt` を保存して停止する。未完了分は次の無料sessionで同一状態から再開する。深さ・幅・人物FFN比較は次の無料枠へ分ける。返信・著者・短答・終端を保つ教材とmaskは共通条件として用意する。高度な行動head、大量候補選択、自発参加を同時に入れない。過去の別会話の想起は初回計画から外す。[具体的な部品](evex-6-luna-architecture.md#14-工夫の優先順位)。

今後の実装配置案。以下は未作成の将来成果物。

```text
training/evex6/
  configs/        model, pretrain, episode_sft, dpo, offline_rl, online_rl
  data/           archive snapshot, exact edges, episodes, split, packing
  preferences/    episode scores, genuine pairs, policy revisions
  eval/           persona, fun, episodes, diversity, copying, latency
  export/         training checkpoint -> serving artifact
  reports/        run manifests, comparisons, throughput, quota
```

所有箇所: [モデル](../scripts/llm/model.py)、[コーパス](../scripts/llm/build-corpus.mjs)、[話者mask](../scripts/llm/speaker-mask.py)、[学習器](../scripts/llm/train.py)、[Kaggle生成](../scripts/llm/make-kaggle-notebook.py)、[会話入力](../src/mimic/serialize.js)、[候補と送信](../src/mimic/respond.js)、[構造化message](../src/conversation/message.js)。旧5.3の再現経路に新しいtokenizer/maskを混在させない。

## 8. 採用する証拠

主指標は、同persona・同条件での盲検の会話選好。Evex-5.3、SFT、DPO、RL、samplingのみ変更の版を分けて比較する。単発と3ターン、人物macro平均と少数人物、話題を揃えた人物の違い、短答と長答、反復とコピー、遅延と連投を集計する。

人格維持の非劣性は、許容幅と信頼区間をpilot後、本学習を見る前に固定する。初期案は勝率 `(勝ち + 0.5 × 引き分け) / 比較数` のmacro平均の95%区間下限が0.47以上。少数話者群も分け、人物・会話クラスタを考慮したbootstrapを用いる。3ポイントの許容幅は提案であり、人物別の明確な悪化を平均で埋めない。

楽しさの改善は、この人格gateとは別の選好で示す。少量の人手評価で区間が広ければ判断不能と記録する。147人の資料があることと、147人全員の品質を確認したことを混同しない。既存の内輪語彙頻度、20文字以上率、単語一致を報酬に変換しない。[評価の詳細](evex-6-luna-architecture.md#12-測定と採用)。

モデルには言葉と話し方を学ばせ、推論時には直近の会話と返信先を入力する。アーカイブは学習元と評価の出典として管理する。公開用の汎用checkpointが必要ならpersona FT前に分けて保存する。学習元の除外・削除反映と、推論時の人物opt-outは別に管理する。

**初回の成果は最大parameter数ではなく、旧Evexの人物らしさを保ち、同じ相手とのチャットが楽しくなるcheckpointと、その比較結果。**
