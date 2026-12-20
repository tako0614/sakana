# Evex-6-Luna v16 実行記録

2026-10-18。「全部やって」に基づく[次の学習方針](evex-6-luna-next-training-decision.md)の実行。現時点の進捗は末尾に記録する。公開・実運用採用は行わない。

## 固定した入力

- モデル: 89,179,328 parameters、12×640、GQA 10/2、FFN 1792、context 1024、PLE64。既存tokenizerとscratch重みを継続。
- 初期値: v14追加PT epoch2の完全checkpoint SHA-256 `5012fc6bd138e9ed158b56b44f07a44ae99957248331367ef057b5b39e55a7ea`。初回は新しい最適化段階として重みのみを初期値にする。元の完全checkpointは保持。
- 基礎教材: `corpus-v16-dense-pt`。初回PTとv14追加PTで選択したsourceを除外。train 969,306文書、979,008窓、記号mask後の正解69,949,521token。旧source割当を保ち、train/valのsource重複と過去に使用したsourceとの重複はいずれも0。
- 最低文書長80文字、最長発言40文字以上の会話を選択。会話順を維持し、本文を長文へ書き換えたり返信を捏造したりしない。16窓を固定乱数で点検した。掲示板の主張を事実確認済みの一般知識とは扱わない。
- 人格FT: `corpus-v16-persona`。本文の有効正解が0tokenだった36,860窓を教師から外し、994,418窓を保持。147人全員が残り、最少の人も161例。入力token列自体は変更せず、削除した教師発言も他の例の文脈としては残る。
- 元の会話DBは2026-10-15取得snapshotで、収録の最終発言は2026-10-16 05:13 JST。この実験に伴うDB再取得はしていない。

## 評価

人格評価の確定版は `corpus-v16-evaluation-reviewed`。準備中に作った `corpus-v16-evaluation` と `corpus-v16-evaluation-final` は採用しない。生成結果を見て選び直したものではなく、新規学習前に文脈が読めるかを点検し、画像・URLだけの正解や欠落本文を避けて確定した。

- 本文のある人物probe: 130人、3,496例、最大32例/人。32例かつ本文256token以上を満たすのは62人。
- 記号しかない本文: 別枠407例。本文NLLとEND NLLは分離する。
- clean valにない11人に加え、旧RL componentの除外・長さ・有効本文条件によって6人が本文probeに入らない。計17人を本文の人格保持確認済みとはしない。v14の悪化判定をこの変更で取り消さない。
- 追加生成: 実ログ32文脈×2seed。技術話、冗談を含む会話、連投、明示返信、相槌、短文の層から選ぶ。層のキーワード分類は、発言が面白いという評価ラベルではない。
- 既存66条件は引き続き過去比較用に保存。新しい64条件も既存holdoutからの選択で、独立した新時期testではない。
- 基礎PT評価: 旧holdoutと新holdoutから各512窓、生成は各16文脈。長さを限定した生成診断であり、全体の代表標本ではない。

## 学習・保存・継続

PTはbatch24、LR 1.5e-4、AdamW、warmup 2%、cosine、AMP、torch.compile。総目標100Mの**mask後の正解token提示数**でLRと終了を管理する。samplerは従来と同じ復元抽出で、100Mは異なる100Mtokenでも厳密な全件走査でもない。最初の25Mで一度Outputを確定し、生成をAI比較してから同一optimizer/RNG状態で次の区間へ進む。

15分・各epoch末・25Mごとの評価境界で完全状態を保存する。epochは従来同様、窓数÷batchから決まるnominal epoch。token進捗、token別評価履歴も保存し、データ・コード・総学習契約が一致しないresumeは拒否する。12時間のプラットフォーム制限に先立って保存するため、session開始後11.25時間を保存用の境界とする。

人格FTはbatch24、LR 1.8e-4、総予定最大3epochを固定し、まず1epochで保存・評価する。続ける場合はepoch契約を書き換えず、同じ状態から次epochへ進む。次の区間・人格FTへの移行には、AI比較結果と対象checkpoint SHAを結び付けた機械可読receiptを使う。これはユーザーへの再承認要求ではなく、既に許可された実験の品質確認記録である。

RLは追加64条件で文脈適合2点以上が32条件以上、旧モデルから改善、反復・空返答・明確な人格悪化が増えていないことを確認した後に実施する。旧IQL criticは再利用しない。不合格ならRLを実行済みと扱わず、原因と次の判断を記録する。

## 実装と検証

- `train.py`: 有効token進捗、token基準LR、評価境界での保存・停止、epoch境界停止、完全再開を追加。
- `prepare-next-evaluation.py`: ENDだけの教師の除外、人格probeと生成文脈の固定。
- `evaluate-next-run.py`: 本文/ENDのtoken加重NLL、記号例の別集計、固定seed生成。
- `run-next-experiment.py`: benchmark、初期値評価、学習、保存、比較出力。新しい段階と完全resumeを区別。
- `monitor-next-experiment.mjs`: ブラウザ障害を再試行し、固定versionのOutputとmanifestから重み・評価を回収する。学習後のnotebook表示例外だけで学習失敗とは判断しない。ログが空のままの停止も、pinned runのKaggle API状態から検知する。
- `verify-next-checkpoint.py`: 重み・optimizer等の有限性、厳密load、コード/tokenizer/進捗を確認。

学習関連13テスト、dense window 3テスト、データ選択2テスト、監視5テスト、RL入口条件3テストに合格。小型実学習で、token境界で中断した実行と連続実行のモデル・optimizer・乱数・token進捗が一致することを確認した。GPU最大長と実速度はKaggleの起動時benchmarkで確認する。

## 進捗

- 起動前の無料GPU残量: 55,982.617秒、約15時間33分。更新予定は2026-10-24 00:00 UTC。これは起動前snapshotであり、実行後の残量は再取得する。
- 入力package: `dist/evex6-next-run/dataset/plan.json`、SHA-256 `e2d39ba4a9e961a84646b2c78ab964d8de134e6468b40e48694a2c9d682ae24e`。
- 圧縮package: 523,515,928bytes、SHA-256 `6339f308d6e0cefe4a9dd56efa513e0602d6058336d275a02779a1d4ba09f41e`。
- Kaggle非公開dataset `shoutatomi/evex-6-luna-next-20261018`、dataset ID `12668495`、version ID `20884254`、33ファイルの展開完了とPrivateを読み返して確認。
- Version 15 (`359541183`) は約12分間ライブログが空のままで、実学習の開始・進捗が確認できなかったため停止した。UIのCancelledとActive Event 0を確認。checkpointは回収しておらず、学習完了とは扱わない。原因はworker起動待ちか標準出力捕捉か未確定。
- [Kaggle Version 16](https://www.kaggle.com/code/shoutatomi/evex-6-luna/log?scriptVersionId=359543291)、script version `359543291` をT4設定で起動。外側のnotebookのみ、子プロセスの出力を明示的に転送する形へ修正した。入力package・初期重み・学習コード・設定は同一。Private、draftコード一致、version番号を読み返して確認。benchmark→初期値評価→最初の25Mtoken→比較保存の順に実行する。01:30 UTCのAPI読み返しでversion16・Private・RUNNING・worker割当を確認した。commit済みnotebookも再取得し、コードSHA `3cab412145f7757c999c92c93b5778f0b1d99a21298448077c77b8b16065ffeb` の一致を確認。ライブログは0bytesで、実際のbenchmark/学習開始は未確認。同じログ取得APIから過去v14のログ1,603,507bytesを取得できたため、認証やAPI全体の取得不能ではない。
- 監視configは `dist/evex6-next-run/monitor-v16-config.json`、進捗は `corpus-v16-source/kaggle-v16-output/status.json`。完全checkpointと評価を回収・検証してAI比較待ちまで進める。監視プロセス自体がAI評価したり次のGPU runを起動したりはしない。
- 人格FTとRLはまだ実行していない。PT比較の結果に基づいて継続する。

### 起動確認時の制約

01:29 UTCの無料GPU使用量は52,551.497秒、総枠108,000秒、予約表示0秒。表示上の残りは約15時間24分で、進行中runの未精算分を含み得る。Version15の停止記録はAPIで `CANCEL_ACKNOWLEDGED`・exit137・Output 0bytes。Version16のGPU処理速度・学習済みtoken数はまだ分からず、1億tokenやFT/RLの完了時刻は実測まで確定しない。

01:32 UTC再確認: Version16のログは引き続き0bytes。監視プロセスの生存とRUNNINGの読取を確認。監視は保存物の回収・検証・AI比較資料作成まで行い、AI判定やFT/RLの起動を実行済みとはしない。現時点では追加PTのoptimizer更新自体も未確認である。

## Version16 完了・AI比較（2026-10-18）

Kaggle APIでVersion16 `359543291` の `COMPLETE` を確認。実行時間は2,512.97秒（約42分）、Outputは2,140,839,815bytes。最初の25,000,537有効token、14,341更新で予定した比較境界に到達した。1億token全体の完了ではない。benchmarkは最大長1024の学習・fp32評価を通過し、実測12,764 target token/s。学習終了付近は約11,607 target token/sだった。

`corpus-v16-source/kaggle-v16-output/selected-full-state.pt` を回収。SHA-256 `6b3695a52e42c3d09a3c08cba2185e210ed5051be06dd86e693a006d179555da` の一致、strict load、全状態の有限性、optimizer・scaler・RNG・token進捗を確認した。nominal epoch途中の完全checkpointであり、epoch履歴が0件なのは異常ではない。

| 指標 | 開始前 | 25M後 |
| --- | ---: | ---: |
| 固定1,024窓の本文NLL（token加重） | 4.9477 | 4.8399 |
| 旧holdoutの本文NLL | 4.8627 | 4.9244 |
| 新holdoutの本文NLL | 5.0003 | 4.7876 |
| 固定窓のEND NLL | 0.9812 | 1.5296 |
| 32生成の反復該当数 | 5 | 6 |
| AI文脈適合2点以上 | 10/32 | 4/32 |

別途、学習器の固定seed検証はtrain 4.5850 / val 4.6959。これは本文＋ENDの500 batch評価で、上表の固定1,024窓・本文のみのNLLと同じ数値ではない。

A/B対応表を開く前に全32生成をAI評価し、そのラベルを保存してから集計した。新候補が良い7、旧重みが良い15、同点10。文脈適合平均は1.0313→0.6563。これは長さ制約付きの32文脈・各1seed・AIによる主観評価で、一般的な会話性能や人格の悪化を断定するものではない。別の64条件による人格/RL入口評価は未実施で、FT/RLも未着手。

**判断: この25M候補は保存するが、同じ教材で残り75Mを継続することと、この候補からのFT/RLは見送る。** `AI-foundation-review-summary.json` に評価、`continuation-review.json` に `continue_training:false` と対象SHAを保存した。lossだけを理由に採用しない。

`dist/evex6-v16-review/data-mixture-audit.json` で教材を監査した。実際のmask後の正解token構成は、なんJ系39.27%→66.33%、VIP系36.26%→19.58%、roleplay23.85%→13.32%。短文選択条件と出典構成が変わっており、終端token比率も変化した。ただし、これを生成悪化の原因と確定はしない。旧重みからの[教材構成の修正実験](evex-6-luna-mixture-repair.md)で比較する。
