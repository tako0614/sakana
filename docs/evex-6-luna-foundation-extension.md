# Evex-6-Luna 基礎学習の追加

2026-10-18確認。非公開の [Kaggle Version 14](https://www.kaggle.com/code/shoutatomi/evex-6-luna/log?scriptVersionId=359336965) で追加PT 2epochと人格SFT 3epochが完了した。両段階の選択checkpointを取得し、SHA・数値状態・tokenizer・完了stepを検査済み。旧FTとの数値比較と66条件のAI生成比較も完了した。人格SFTの検証lossは旧6.4891から新6.1758へ改善したが、楽しさと人格保持は未証明。小規模な人物別退行検知も未通過のため、候補は研究用に保存して採用を保留する。

次の実験方針は[基礎学習を優先する決定](evex-6-luna-next-training-decision.md)にまとめた。

## 完了結果と読み戻し

ユーザーの「やっといて」により2026-10-17に開始し、約11時間4分で両段階の学習・保存を終えた。追加PTは66,460/66,460 step、人格SFTは128,910/128,910 step。両方で `TRAIN_COMPLETE` と最終manifestを確認した。初回PT epoch3から追加PTを行い、その重みから人格SFTをやり直した実験であり、旧FTにそのまま3epoch追加したものではない。

| 段階 | epoch | train評価loss | 検証loss |
| --- | ---: | ---: | ---: |
| 追加PT | 1 | 4.7461 | 4.9274 |
| 追加PT | 2（選択） | 4.4968 | 4.7500 |
| 人格SFT | 1 | 6.2125 | 6.4249 |
| 人格SFT | 2 | 6.0680 | 6.2497 |
| 人格SFT | 3（選択） | 5.8043 | 6.1758 |

PTの検証集合は外部会話、SFTは従来のclean Evex集合。これらは別の尺度。epoch末は固定seedで2view×500batchを抽出したtoken加重平均で、全件評価ではない。SFTのtrainとvalの差はepoch2の0.1816からepoch3の0.3716へ広がったが、val自体は下がっているので、この差だけで過学習が支配的だとは判断しない。

ローカル `corpus-v14-source/kaggle-v14-output/` に以下を保存した。

- `selected-foundation.pt`: 1,070,340,015 bytes、SHA-256 `5012fc6bd138e9ed158b56b44f07a44ae99957248331367ef057b5b39e55a7ea`。
- `selected-persona.pt`: 1,070,340,079 bytes、SHA-256 `5c59020e46c3d85ee22521b65a1b7d735e6d17158e410074e29c1aeadc00ea50`。
- `extension-manifest.json`、`foundation-binary-verification.json`、`persona-binary-verification.json`。元のmodel・optimizer・scaler・RNG・historyを保持し、全保存tensorの有限性、strict model load、tokenizer hash、manifestとのhistory一致を確認した。各epochの保存記録もmanifestにある。

Kaggleは最後にエラー表示となったが、両段階の完了とcheckpoint保存の後、セル末尾の `runpy.run_path(...)` の戻り値をIPythonが表示する途中で `AttributeError: module 're' has no attribute 'TEMPLATE'` が発生した。学習処理中の例外ではない。元の実行Notebookは保持し、戻り値を変数へ代入するだけの修正版 `dist/evex6-foundation-extension/train-fixed-display.ipynb` を用意した。埋め込んだ学習packageは同一で、再学習は開始していない。

ローカルの監視は10月17日12:42 UTCにブラウザの応答timeoutで終了していた。10月18日にKaggle Outputから直接回収し、固定planとcheckpoint hashを検証して比較処理を再開した。元の監視ログは保存し、現在の状態は手動回収・比較完了として記録する。監視停止はKaggleの学習停止を意味しない。

## 旧FTとの比較結果

同一の132人物・259view、同じ33観測prefix×2 seedで比較した。人物別NLLの平均はtoken全体平均ではなく人物を同じ重みで平均した値。

| 指標 | 旧FT | 追加PT後のFT |
| --- | ---: | ---: |
| 人物別macro NLL | 6.2699 | 6.0400 |
| AI評価で文脈に沿う返答（2点以上）/66 | 8 | 13 |
| AI評価で明確な楽しさ（2点以上）/66 | 0 | 0 |
| 終端tokenで停止 /66 | 64 | 64 |

モデル名を伏せて132返答をAI（Codex）が読み、文脈を優先し次に楽しさで比較した結果、新候補が良い13・同点46・悪い7。同一返答は18件。少し応答が成立する例は増えた一方、短い相槌、未完の文、語句の反復が残り、目標の「楽しい会話」を満たすとは判断しない。人手評価は0件。66件は11人物・11trajectoryからの33prefixを2seedで生成したもので、66個の独立した会話ではない。固定テストの再利用であり、新しい最終holdoutでもない。

平均NLLは0.2299下がったが、事前に決めた「人物ごとの悪化0.5以内」を6人物で超えた。最大は1.4307。ただし悪化した6人物のprobeは各1〜2例、正解tokenは各2〜11個しかないため、これだけで人格が崩れたと断定もしない。基準を後から緩めず採用を保留し、人物別検証を増やす必要がある。生成文から個人固有の声を安定して評価できる例も不足している。

判定、各返答の理由、比較条件は `corpus-v15-foundation-comparison/AI-review-summary.json`、`blind-judgments.private.jsonl`、`review-rubric.json`、`comparison.json`、`persona-regressions.json` に記録した。教材・mask・batch等が同時に変わった実験なので、改善をepoch数またはbatchだけの効果とは解釈しない。新候補と旧FTを両方保持し、今回の生成テストを追加学習ラベルへ混ぜない。新候補からのRL追加実行や実運用切り替えは行っていない。

以下は2026-10-17の実行時に固定した計画と起動時の記録。完了状態と採否は上記の2026-10-18の結果を参照する。

## 変更点と比較の範囲

初回のSFT検証lossは6.7243 → 6.5706 → 6.4891と改善していたが、生成文の崩れが残った。初回事前学習の正解部分は1epoch約1,403万tokenであり、入力文脈のtoken数と区別する必要がある。今回、既存の外部生データから未採用だった会話を追加し、重複した文脈を何度も処理する方式を、会話本文全体を学ぶ方式へ変える。

- 本体、PLE64、tokenizer、147人の話者対応は維持する。`model.py` と `train.py` はv13の固定版と同一。
- 外部会話の各本文と各発言の終端にlossを掛け、匿名話者・ヘッダはloss対象にしない。同じ会話を非重複の窓へ分ける。正解の本文を途中で切らない。
- 外部データには正確なreply parentがないので、返信関係を作らない。人物SFTは従来の実返信先つき教材を使う。
- 追加PTでは外部会話のholdout、人格SFTでは従来のclean Evex validationを使う。両者のlossを直接比較しない。
- 旧FT完了版は別に保存する。追加学習後の比較が済むまで採用・公開・運用切り替えを行わない。

今回の実験は教材、loss対象、batchが変わるため、改善しても単にepoch増加だけの効果とは言えない。

## 教材

`corpus-v15-dense-pt/` に、同じopen2chとJapanese-Roleplay-Dialoguesの生ファイルから再構築した。

| 項目 | 値 |
| --- | ---: |
| 学習会話 | 789,654 |
| うち初回PTで未採用だったsource行 | 748,412 |
| 学習窓 | 797,499 |
| 入力token | 40,965,652 |
| loss対象token | 35,159,572 |
| 外部検証窓 | 16,294 |
| 外部検証loss対象token | 701,024 |

初回と同じsource-keyの2% holdoutを維持する。原ファイルのhashを照合し、初回train/val間でsourceが移らないことを確認した。内容重複がtrain/valをまたぐ3会話群は両側から除外し、最終的なtrain/valの完全一致窓は0。短い定型文や類似文まで独立であることを保証する検査ではない。

生テキストファイル・ユーザーID対応表・元DB・provenanceファイルは今回のKaggle入力に追加しない。非公開dataset `shoutatomi/evex-6-luna-foundation-20261017` version 1（dataset version ID `20855979`）へ、token配列、mask、窓、tokenizer、集計reportだけをアップロードした。

loss token数は記号maskを追加適用する前の値。epochのsamplingは従来どおり一様復元抽出なので、2epochの約7,032万tokenは名目値であり、全文章を厳密に2回ずつ学ぶ意味ではない。

## 実行と保存

| 段階 | 初期値 | epoch | batch | peak LR | 評価 |
| --- | --- | ---: | ---: | ---: | --- |
| 追加PT | 初回PT epoch3 | 2 | 24 | 1.5e-4 | 外部会話holdout |
| 人格SFT | 追加PTで検証lossが最良のepoch | 3 | 24 | 1.8e-4 | 従来のclean Evex validation |

各段階の前に指定batchのGPU benchmarkを通す。追加PTはbatch 24で188,813 virtual tok/s・24,664 pad tok/sを実測し、2epoch約2.40時間の見込み。これは学習対象token/sではなく、評価・保存・実際のbatch分布で所要時間は変わる。初期値は重みだけを引き継ぐ新しい学習段階で、optimizerとLR scheduleを新しく開始する。完了済みrunの総epoch契約を書き換えた完全再開ではない。

元PT checkpointはv13 Outputから取得し、1,070,340,207 bytes、SHA-256 `f1bf3da728a80add7fbf9a9289da4c6b35bf21e8047b88584d182a025a716891` と全保存tensorの有限性を確認した。元FT参照のSHA-256は `8f7449fdbe3e529171ba0f6bb6ec12321ebfee27172c5a552314f5294b331b8f`。

epochごとに `ckpt-eN.pt`、15分ごとに `latest.pt` を保存する。model、optimizer、scaler、乱数、進捗を保持する。途中から同じ段階を再開するときは、その段階の `resume-config.json` と同じ固定runner・教材・総epoch数を使い、`--resume` 相当の設定で読む。追加PTとSFTのcheckpointは別ディレクトリへ保存し、段階末に最良epochを明示する。

学習の独自時間制限は0。Kaggle側のsession制限・無料quotaは引き続き適用される。起動前にGPU枠の使用12,194.590秒 / 総108,000秒、残約26時間36分を確認した。途中保存は実行中の `/kaggle/working` にあり、保存版Outputの完成前に環境自体が失われると回収できる保証はない。

固定実行packageは `dist/evex6-foundation-extension/`。plan SHA-256は `05843d947386619f2f8b1eab4ac158eba7e87b27fe9c56c900f3eb6d2a9d18a9`。Kaggleが保持した実行セルのhash、T4設定、入力4datasetとnotebookの非公開状態を起動前に読み戻した。

## 完了後の比較

当初は `continue-foundation-comparison.mjs` を独立プロセスで起動し、対象script version `359336965` の完了を監視した。ブラウザtimeoutで終了したため、上記のとおり手動回収でplan hash・両段階の完了・選択checkpointのSHAを照合し、CPU4threadで元FTと候補の比較を完了した。

- 同じ132人・259viewのheldout persona NLL。
- 同じ66条件、temperature 0.8、top-k 40、固定seedでの生成比較。
- 候補名を隠した比較ファイルを作成。AIによる内容評価は、そのファイルができてから行う。
- macro NLL悪化0.15以内、人物別の最大悪化0.5以内を従来と同じ補助gateにする。lossだけで面白さ・人格維持の改善とは扱わない。

監視状態は `corpus-v14-source/foundation-continuation-status.json`、ログは同 `foundation-continuation.log`、最終比較は `corpus-v15-foundation-comparison/` に保存する。監視側は追加のRLやデプロイを実行しない。

## 検証

新しい教材窓の本文・終端coverage、ヘッダmask、長文の丸ごと除外、制御記号escape、入力hashの一意照合、最良epoch選択、偽の正常終了・数値異常の拒否、checkpoint hashの検証を8テストで確認した。実教材のdtype、token範囲、窓境界、最大長、mask位置も検査済み。本体と既存trainingコードのSHAはv13固定版と一致する。新しい比較処理を元FTで実行し、132人・259viewのmacro NLL 6.2698874307536が前回と一致し、66条件の生成が完了することも確認した。
