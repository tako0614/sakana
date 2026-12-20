# Evex-6-Luna — 現行アーカイブへの移行と会話episode学習

2026-10-18実行状況: v14の追加PT 2epochと人格SFT 3epoch、旧FTとの数値・66条件のAI生成比較まで完了した。人格SFTの検証lossは旧6.4891から新6.1758、132人物macro NLLは6.2699から6.0400へ改善。一方、楽しさと人格保持は未証明で、小規模な人物別退行検知も未通過のため採用保留。両段階の選択checkpointを取得・検証して保存した。[追加学習の結果](evex-6-luna-foundation-extension.md)、[実行履歴](evex-6-luna-kaggle-run.md)、[初回RL試作](evex-6-luna-rl-pilot.md)。

2026-10-15改訂。canonical archiveからの再export、whole-view/token mask、完全checkpoint再開を実装した。初回のAI評価によるoffline RL試作・比較を完了し、候補は不採用。[実行記録](evex-6-luna-kaggle-run.md)を参照。

最新の方針は、**今のSakanaアーカイブからデータセットを再構築し、返信関係と実際の会話の流れを保持して、短い会話全体をFT/RLの単位にすること**。[全体設計](evex-6-luna-architecture.md)と[開発計画](evex-6-luna-plan.md)をこの方針へ更新する。

ここでのepisodeは学習・評価用の短い会話単位であり、推論時に過去の別会話を思い出す機能ではない。2026-10-04の見直しにより、初回の推論入力は直近の会話と返信先に絞る。

## 1. 正本を移す

Evex-5.3の `corpus-v13` や旧raw exportを、新しい学習データの正本にしない。運用中のcanonical archiveのsnapshotを正本にする。旧corpusと旧checkpointは比較・再現用に保存する。

現行 [export-raw.mjs](../scripts/llm/export-raw.mjs) は `messages.reply_to` のmessage IDをreply真偽とreply authorに縮約する。[build-corpus.mjs](../scripts/llm/build-corpus.mjs) は親を相手の直近発言で近似するため、その出力から正確な親を復元できない。新exportはこの中間形式を経由しない。

```mermaid
flowchart LR
  Archive[運用中archiveの整合したsnapshot] --> Messages[IDと構造を保持する原発言]
  Messages --> Episodes[時系列と実reply edgeを持つepisode]
  Episodes --> SFT[対象persona発言だけのSFT]
  Episodes --> Labels[実episodeへの人手報酬]
  Labels --> Offline[報酬付き実遷移でoffline RL]
  Episodes --> Prefix[未来を含まない開始文脈]
  Prefix --> Online[現policyと実人間の新しいepisode]
  Online --> Preference[episode選好・online RL]
```

workspace直下の `archive.sqlite` は空で、旧 `corpus-v13` は2026-08-16時点の生成物である。2026-10-15に運用中DBへSQLite backup APIを使ってsnapshotを作り、別の私的ディレクトリへ転送した。quick_checkは正常、Evexは1,700,755発言、実返信252,438件、既存147人全員の被覆を確認した。旧corpusはspeaker台帳だけ引き継ぎ、会話本文はこのsnapshotから再構築する。

## 2. 原発言とepisodeの契約

原発言の構造は [discord.message.v1](../src/conversation/message.js) とarchive側のcanonical列を利用する。新exportはDBをread-onlyで開く独立した処理にし、archive moduleのimportで元DBを初期化・変更しない。

| 対象 | 保持する項目 |
| --- | --- |
| 原発言 | source message ID、author ID、created/edited/deleted、本文の版 |
| 会話の場所 | guild/channel/thread、visibility scope、snapshot ID |
| 返信 | exact parent ID、親の取得状態、reply種別 |
| 引用・転送 | 元発言・snapshot・帰属。著者の発言と分離 |
| reaction | snapshot時点の種類と件数。発言や選好とは別のmetadata |
| 収集状態 | 収集時刻、channel被覆、欠損、使用許可、公開範囲 |

datasetの人物対応はversion付きの台帳に固定する。147人の旧speakerとの対応をsource author IDで移し、入力順の番号で別人へ割り当てない。新しい人物は既存人物と区別し、同じ少量データで旧147人と同等に学習できたとは扱わない。

episodeは次の二つを同時に持つ。

1. **実際に起きた時系列**。発言の著者、連投、割り込み、作成順を保持する。
2. **実際の返信の辺**。Aへの返信BとAへの返信Cを、Bへの返信Cへ付け替えない。

同じチャンネルで実際に見えていた横の会話は、必要な観測文脈として残せる。別の生成分岐の続きや、別の時間の返信を、一つの実trajectoryに合成しない。timestampが同じ場合もsource順を再現可能にする。

親が未取得・削除済み・scope外なら状態を明記する。近い発言を勝手に親へ補完しない。削除済み本文と履歴版は学習から除外する既定にし、必要な構造だけtombstoneで残す。scope外の親を取得して混ぜない。

## 3. 学習するときの観測を再構成する

offline RLの一つの状態には、その対象発言が起きる前に見えていた情報だけを入れる。後続の人間発言、後から付いたreaction、episodeの点数をprefixへ漏らさない。

現snapshotの本文は後日の編集を含み得る。判断時点の版が履歴から確認できる場合はそれを使う。後で編集された本文しかなく、当時の版が復元不能な例は、厳密なoffline RLの対象から外し、欠損率を報告する。取得前の編集・hard deleteを復元できたとは主張しない。

modelに生の長いmessage IDを生成させない。原本にIDを残し、入力窓では `m0`、`m1` 等の局所参照へ写像する。親・著者・役割・発言終端・ターン終端を明示し、原文の改行や口癖は保持する。初回はホストが応答対象を指定し、モデルは返答と終端を生成する。返信先そのものを選ぶpointer policyは後の独立実験とする。

例示用の構造。本文は実ログではない。

```text
m0: A「今の話題」
m1: B -> m0「返し」
m2: C -> m0「横からの返し」
m3: B -> m2「Cへのツッコミ」
```

BのFTでは `m1` と `m3` が対象になる。`m3` の状態は先行した `m0,m1,m2` と返信先 `m2` を含む。A/Cの発言は文脈であり、Bの行動としてlossやpolicy gradientを掛けない。

## 4. splitと実際の学習単位

元発言・会話クラスタでtrain/dev/testを固定してから、windowやpersona別viewを派生させる。同じrootを共有する枝、重なる窓、同じ人手ラベル、合成派生は同じsplitへ置く。全threadを単純に細切れにして、ほぼ同じ文脈をtrain/testに置かない。

長く連結した会話では、丸ごとのcomponent割当か、共通の親・重複境界を評価から除いた時期分割を選び、規則を記録する。巨大componentを都合よく分割してsplit独立を宣言しない。episode長とcontext上限は別に管理し、各意思決定時の窓を因果順にpackする。

初回の目標は、対象personaの発話が**3回程度、上限5回**ある短いepisode。各発話は1–3投稿の連投を許す。他人物の発言もepisodeには含めるが、対象personaのactionとは区別する。短い実会話と自然な終わりも残し、長さのために架空の後続発言を足さない。

対象personaの一つのactionから、次の対象personaの意思決定までの実人間の発言列を観測遷移にする。自然に終わったterminalと、長さ・context・取得不足によるtruncatedを分ける。窓を切った位置を会話終了やEOSの正解にせず、criticのbootstrap・次観測の欠損処理を明示して検証する。

| view | 使用する内容 | 追加するもの |
| --- | --- | --- |
| SFT | 全episodeの先行文脈と対象personaの実発言 | persona-only mask、連投と終端 |
| offline RL | 実際の状態・対象発言・人間側の次観測 | 人手episode reward、terminal/truncated |
| rollout starts | 学習splitのepisodeから切ったprefix | 固定persona、返信先、可視scope |
| episode preference | 同じprefix/personaから作った実際の候補会話 | 選好、対象発言mask、branch ID |
| evaluation | 封印したprefixと独立した新しい会話 | 人格・楽しさ・反復・遅延の人手判定 |

## 5. 「実ログの流れをそのままRL」に近い初回案

**報酬付き実episodeを使うoffline RLは、モデル本体のPT/SFT比較後の研究候補にする。** 人間のbehavior logprobがなくても固定ログを学ぶ方式としてILQL/IQLがあるが、初回の既定とはしない。単純な報酬重み付きSFTとの比較、追加本体・Q/V headのparameter数とVRAMの検算が採用の前提。on-policyのRLOO/GRPOへ人間の旧発言をそのまま渡す方式とは区別する。[ILQL](https://arxiv.org/abs/2206.11871)、[IQL](https://arxiv.org/abs/2110.06169)。

学習は自前のSFT checkpointから行う。外部の学習済み重みは不要。入力は返信構造付きの実episode、actionは対象personaの実発言、transitionはその後に実際に観測された相手の発言。episode末に人手が会話の楽しさを0–4で付ける初期案とし、途中のrewardはラベルがない限り0。価値学習で先行した対象発言へ結果を伝播する。反応数からfun rewardを確定しない。

人格と文脈を明確に損なうepisodeは独立フラグを持ち、rubricに従って0とする。判断不能は除外する。点数の高低・普通の会話・短い会話を含め、独立したepisodeの数、人物別の被覆、報酬分布、評価者の一致を確認する。重なった窓を多数の独立reward例として数えない。

ILQLはtoken-level Q/V、target Q、dataset supportを保つ価値学習、価値を用いた生成等の追加経路を必要とする。小さいscalar headを足すだけで論文の実装と同等とは扱わない。32k語彙のQ headと保持する推論部品も総parameter数へ含め、257,632,640の上限を守る。training時のtarget copyとoptimizerのVRAMも別に計測する。初回は小型pilotでloss/mask・terminal処理・生成の正しさを確認する。

既存のSFT、同じepisode scoreによる単純なreward-weighted SFT、offline RLを同条件で比較する。ILQLが単純な重み付きSFTを上回らなければ、複雑な経路を採用しない。論文の測定可能な対話課題での結果は、Evexの楽しさ改善の証拠ではない。

ログが示すのは、**実際に起きた返答と結果**である。新しい返答を出したときに同じ人間の反応が起きる保証はない。offline RLの改善は新しく生成した会話で確かめる。

## 6. 現policyで会話を続けるonline RL

次の候補は、同じ開始文脈から、固定policyと実人間で短いepisodeを新規収集すること。各枝で人間が実際に返す。過去ログの人間発言を、新しい生成への反応として貼り付けない。

1. prefix、persona、policy revision、相手の条件と時間・発話上限を固定する。
2. 一つのprefixにつき2本程度のepisodeを独立に進める。各ターンで枝を倍増させない。
3. 各episodeを対象persona3回程度の発話または自然な終了まで続け、モデル発言のtoken/logprobと本当に起きた人間の返信を記録する。
4. GPUを止め、人手で会話全体を比較し、各episodeへ0–4の報酬を付ける。
5. 同じpolicyへ戻り、対象personaの全actionのlogprobへepisode advantageを掛けて少量更新する。相手の発言に勾配を掛けない。

初回は一つの収集batchにつき1回のoptimizer更新、固定参照SFTへのKLとpersona replayを使う。全episode同点の群は初回更新から外す。複数更新・sampling分布変更ではold/behavior policyの確率比と補正が必要。通常のsingle-completion trainerでmulti-turn処理が実現済みとは扱わない。

末尾の報酬を全対象actionへ帰属させる初期方式はcreditが粗い。滑った返しや修復の中間評価は、その評価を別途集めてから加える。返信数や会話時間の最大化には置き換えない。[会話全体の選好によるRL](https://arxiv.org/abs/2405.14655)。

人間が返す間のGPU停止・再開は、完全checkpointと収集中のepisode状態を保存して行う。応答latencyを測る本番同等の評価と、quota節約用の非同期収集は別に報告する。

## 7. episode DPOへ使える組と使えない組

同じ開始文脈・同じpersonaから別々に続いた会話を比べる。対象personaの各発話の条件付きlogprobを集計し、相手の発言はcontextとして扱う。multi-turn preference lossとmaskには独自実装と検証が必要であり、通常のDPOへ未加工の全会話を渡さない。

全く異なる実ログのepisodeを「高評価」と「低評価」で対にし、DPOのchosen/rejectedへ入れない。同じ親への返信でも、人物・時点・観測文脈が違えば同じ状態の代替行動ではない。既存episodeの単独scoreはoffline RLや重み付きSFTに使える。DPO用の真正な分岐ペアがなければ、初回は同文脈の単発DPOに留める。

## 8. 初回の計算枠と移行の完了条件

初週は[無料枠の実行仕様](evex-6-luna-kaggle-run.md)に従い、Kaggle v5で速度・全区分AMP勾配・最大長FP32評価を通過したPLE64込み89M級でPT 3 epoch、続いて更新DBの人物SFT 3 epochを優先する。初回sessionはPT上限7.5時間・全体上限10.5時間とし、実完了したPT `ckpt-e3.pt` のSHA-256確認後にSFTへ進む。15分間隔とepoch完了時に保存し、時間上限で停止した未完了分は次の無料sessionで完全再開する。PLE追加による会話品質や旧5.3への優越は未検証。残り最大2時間では、準備済みの選好学習または一経路のepisode RLを試す。ラベル・遷移・実装・流暢さが不足する場合はPT/SFTへ戻す。二つのRL経路と大きなRMの開発を同じ週に詰め込まない。

実データ移行の完了条件:

- 運用中archive snapshotの時点・hash・channel被覆・件数を記録し、空DBや旧rawを現行データと扱わない。
- source ID、exact reply、著者、時刻、scope、編集削除の扱いが再export後も追跡できる。
- 147人のspeaker対応を維持し、新しい人物と欠損を明示する。
- episodeの時系列と親の辺、因果的なprefix、対象persona-only mask、split独立を確認する。
- 独立episode数と反復量、unknown parent率、当時の版が不明な率、RL対象遷移数を報告する。
- 人格と会話全体の楽しさを、旧5.3・episode SFT・採用候補で比較する。

所有元は [archive DB](../src/archive/db.js)、[indexer](../src/archive/indexer.js)、[message envelope](../src/conversation/message.js)。今後の実装は新しいepisode exporterと学習view生成器へ置き、旧export/corpus生成を新形式の互換層として延命しない。旧経路は5.3の再現用に固定する。
