# Evex-6-Luna 教材構成の修正実験

2026-10-18。Version16の25M追加PTは保存まで完了したが、固定生成32例のAI比較では改善を確認できなかった。新候補からの残り75M・人格FT・RLへの移行を保留し、元の追加PT epoch2から教材構成だけを変えた分岐を比較する。

## 固定する条件

89M、PLE64、tokenizer、初期重み、train.py、controller、batch24、LR 1.5e-4、100Mを全期間とするwarmup/cosine、最初の25Mで保存・比較する境界、評価集合・生成seedはVersion16と同じ。新しい分岐なのでoptimizerは初期化し、悪化候補の完全resumeとは扱わない。controllerの内部stage-id文字列は従来のままだが、planのexperimentとデータhashが分岐を識別する。元の完全checkpointとVersion16候補は両方保持する。

教材はmask後の正解tokenで合計約42M。新教材70%（約29.4M）・旧教材30%（約12.6M）とし、全体の出典構成を旧教材の比率へ戻す。既存trainの完全な窓を固定hash順で選び、同一窓の重複、train/valのsource重複、train/valの窓重複を拒否する。本文の書換えや返信の追加は行わない。valはVersion16と同一。旧holdout評価も維持する。実際の学習samplerは窓の復元抽出で、上記比率はコーパス中のtoken構成であり、有限のrun内で必ず同じ提示比率になる保証ではない。

出典構成の変更と旧教材replayをまとめて試す実験であり、片方だけの因果効果は特定できない。32条件は既に分析に使ったholdoutなので、修正候補の独立test成績とは扱わない。人格用の64条件へ進む前の診断である。

## 比較後の判断

新旧holdout双方の本文NLL、終端NLL、32条件の文脈適合・反復・本文のない返答を、開始前とVersion16候補の両方に対して比較する。開始前に対し両holdoutの本文NLLが悪化せず、文脈適合平均と2点以上の件数が下がらず、候補を好む件数が旧重みを好む件数以上で、反復・本文のない返答が増えていない場合だけ追加PT継続を検討する。旧holdoutのEND NLLが開始前から0.15を超えて上がる場合は警戒とし、無条件継続はしない。この閾値は今回の運用上の警戒値であり、科学的な最適値ではない。

完全checkpointと出力を回収してからAI比較する。人格FTとRLの入口は従来の条件を維持し、この分岐を作っただけで通過したことにはしない。公開・実運用採用は行わない。

## 進捗

教材 `corpus-v17-balanced-pt` の構築・実データ検証が完了。653,623窓、mask後41,999,953正解token。train/valのsource・窓重複0、train内の窓重複0、元token列の完全一致、窓境界、prefix/header mask、実token総数を確認した。33ファイルの非公開packageをKaggleへ投入し、Private・READYを読み返した。旧入力の接続を外し、今回のpackageのみをdraftに接続した。

入力plan SHA-256: `874724c5d11b4da60c5fa7878f61a0da62420e7ee07b53b062fdc2756e508114`。package 486,553,517bytes、SHA-256 `787addcc6191b80ce5fc136d7ff2e3b33138034efd4cd3af52d027e035ba2489`。学習・推論コード、初期重み、人格データ、固定評価はVersion16 packageとbyte単位で同一。変更した学習入力は基礎PTのtrainとその来歴レポートのみ。

2026-10-18 05:31 UTC: [Kaggle Version17](https://www.kaggle.com/code/shoutatomi/evex-6-luna/log?scriptVersionId=359590090) (`359590090`) をSave & Run Allで起動。kernelとdatasetのPrivate、コードSHA一致、T4設定、入力versionを実行前に確認。dataset ID `12672398`、version ID `20892056`。外側のnotebookコードSHA `ed027d1894b85eceb5c545cd061ef1d06d06a81830022d94f9e584313ea74d85`。起動時点ではRunning表示だけを確認し、その後のログと保存物で学習完了を確認した。

監視config: `dist/evex6-v17-repair/monitor-config.json`。状態: `corpus-v17-source/kaggle-v17-output/status.json`。保存物を回収・検証してAI比較資料を作成するまで監視する。比較のA/B順はrunごとに変える。監視自体がAIラベルを作ったり、追加PT・FT・RLへ進めたりはしない。無料GPUの起動前残量は53,469.646秒（約14時間51分）というAPI表示で、進行中runの未精算分は含み得る。

## 完了・評価結果

2026-10-18 08:18 UTCにKaggle APIで対象runの `COMPLETE` とPrivateを確認。実行時間2,687秒（約45分）。追加PTの最初の25,000,902正解token、16,070更新を完了した。計画全体の100M、人格FT、RLの完了ではない。06:29 UTCまでに完全checkpointをローカルへ回収し、サイズ・SHA・finite・モデルのstrict load・optimizer・scaler・RNGを検証済み。

保存先: `corpus-v17-source/kaggle-v17-output/selected-full-state.pt`。1,070,339,951 bytes、SHA-256 `dd07fe0a3d8b0ed86df720ccb24733010789a5b4f750b7d4b6813123b4e10885`。再開できる状態を保持するが、継続を許す評価receiptは発行していない。

固定1,024窓の評価は以下。開始前のmetricsはVersion16の開始前metricsと完全一致した。

| 指標 | 開始前 | Version16 | Version17 |
| --- | ---: | ---: | ---: |
| 本文NLL・全体token加重 | 4.947728 | 4.839910 | 4.905592 |
| 旧holdout本文NLL | 4.862679 | 4.924427 | 4.915303 |
| 新holdout本文NLL | 5.000344 | 4.787624 | 4.899584 |
| 旧holdout END NLL | 1.032563 | 1.896344 | 1.290549 |
| 32生成中の反復検出 | 5 | 6 | 2 |
| 32生成中の表示本文なし | 0 | 0 | 0 |

学習器の境界評価はtrain 4.686186、val 4.788523。これは抽選した窓で本文とENDを含めて測る値であり、上表の固定窓・本文だけのNLLとは別指標。直近1バッチのtraining lossとも混同しない。

32例を読み、A/Bの対応表を開く前にAIラベルを保存した。Version17を好む8件、開始前を好む13件、同点11件。今回の再採点で文脈適合平均は1.0625→0.9375、2点以上は9→5件。楽しさ平均は0.3125→0.1875。開始前の出力は過去にも見ているので、独立した二重盲検とは扱わない。開始前を再採点しているため、Version16レビューの絶対点数とは判定の揺れも含む。事実問題の正確さや人間の楽しさを確認したものでもない。

**判断: 教材構成の修正で反復とEND NLLはVersion16より改善したが、開始前を維持する継続条件は不合格。同設定での追加PT、人格FT、RLへの移行を保留し、元の重みと両候補を保持する。** 旧本文NLLの悪化、文脈適合と選好の悪化に加え、旧END NLLの差+0.258は事前の警戒値+0.15を超えた。評価後に閾値を変えて合格とはしない。

根拠ファイルは同出力ディレクトリの `AI-foundation-judgments.private.jsonl`、`AI-foundation-review-summary.json`、`continuation-review.json`（`continue_training: false`）、`platform-completion-readback.json`。生成条件は修正に使用済みの診断集合であり、人格用64条件の入口とは別である。

## 学習時の重みづけの点検

`dist/evex6-v17-review/audit-sampling.py` で、保存した教材・seed・batch24・length bucketsから実行時の抽選を再現した。記号maskも含めた総正解token 25,000,902と、checkpointのsampling RNG状態が完全一致した。教材の読み飛ばしや進捗集計の不一致はこの検査では見つからなかった。

一回の更新に含む正解tokenは平均1,555.75、中央値1,157、最小676、最大22,507。表示上の24×1024は固定context換算の計算量であり、毎回24,576個の正解を使っているわけではない。旧/新tokenの実提示比率は29.76%/70.24%で予定に近い。

ただし各batchでCEを平均して一回ずつ更新するため、token構成と更新ごとの平均loss係数は異なる。

| 出典 | 実提示token比率 | 各更新のloss係数を平均した比率 |
| --- | ---: | ---: |
| livejupiter | 38.84% | 50.90% |
| news4vip | 35.77% | 46.33% |
| newsplus | 0.62% | 0.81% |
| roleplay | 24.77% | 1.96% |

長い窓を多く含むroleplayがこの集計では小さな係数になる。実際の勾配の大きさ、clip、AdamWの更新寄与を測った数字ではなく、生成悪化の原因が確定したわけではない。全16,070更新のうち15,507回が128長bucketだった。監査結果は `sampling-audit.json` に保存した。

次に比較する対象は、データ構成を再び変更する前に、複数の小batchを正解tokenで加重してまとめる学習方式とする。総和lossを蓄積し、実際に蓄積した正解token数で正規化してからclip・optimizer更新を行う。可変長の各batch平均を単純に平均してはならない。LRのscheduleと評価境界は正解token基準を維持し、checkpointは更新の完了位置で保存する。epoch進捗には消費した窓数、完全再開にはmicrobatch進捗とRNGも必要になる。

これは次回の設計対象であり、Version17の学習コードを事後変更したり、新方式のGPU学習を開始したりした記録ではない。実装・再開検証・短い対照実験を経るまで、バッチの大きさや学習率が原因だったとは断定しない。
