# Evex-6-Luna 会話episodeのoffline RL試作

現在の状態（2026-10-17）: Kaggle v13のPT/SFT各3epochと、完了SFTからの重み付きSFT・IQL各3epochを完了した。自動処理は09:55 UTCに終了。その後66条件・198返答のAI比較も完了し、両RL候補は不採用。FT epoch3を次の学習・比較の基準として保存する。新モデルの公開・実運用への切り替えはしていない。

2026-10-17。ユーザーが人格FTに続けてRLまで進めること、報酬ラベルをAI評価で試作することを承認した。人手評価済み・楽しさ改善済みとは扱わない。SFT参照モデルを保存し、候補の比較後に採否を決める。初期の「RL最大2時間」という独自の時間配分は今回の実行上限にしない。Kaggleの無料枠・プラットフォーム上限はそのまま適用される。

## 今回の方法

実ログの同じ人物の3発話と、その間に実際に観測された他人物の返信を保持する。AIが短い会話全体を読み、楽しさ・文脈への応答・人物の話し方との整合を0–4で評価する。評価者はCodex、ラベルはAI評価と明記し、理由と対象データのSHAを残す。反応数・返信数・会話の長さから楽しさの点数を作らない。

比較対象は次の3つ。

| 候補 | 更新 |
| --- | --- |
| 元のSFT | 更新せず参照として保持 |
| reward-weighted SFT | 同じepisode評価を使い、報酬の高い実発言の尤度を重く学習 |
| utterance IQL | 実発言・実観測遷移からQ/Vを学び、advantageで実発言の尤度を重く学習 |

最後の方式は[IQL](https://arxiv.org/abs/2110.06169)を発話単位へ適用した小規模な近似実験。SFT本体を固定して得た状態・発言の特徴から二つのQとVを学ぶ。Vはexpectile 0.7、Qは実際の次観測のVへのTD回帰、target QはEMA、割引率0.99。actorは参照SFTへのKLと全人物のSFT replayを加える。語彙全体のtoken Qと価値を使うdecodeを持つ[ILQL](https://arxiv.org/abs/2206.11871)の再実装とは呼ばない。Q/Vは学習時のみ使い、推論モデルに追加しない。

3発話はこの評価タスクの有限horizonで、自然な会話終了ではない。残り発話数をcriticの入力へ加え、最後の評価タスク境界だけbootstrapを止める。途中報酬は0、末尾報酬は `(0.5*fun + 0.3*context + 0.2*persona)/4`。contextまたはpersonaが0なら報酬0。会話自体の自然な終端はunknownのまま保持し、窓の切れ目から会話終了の正解を追加しない。各実発言の `<|end|>` は元のSFTと同じ1返答の停止記号。

SFTの上位2層だけを小さい学習率1e-5で3epoch更新する。embedding、PLEの表、下位層、出力headは固定する。advantageを指数化する前に上限を取り、train全体で平均重みを1にする。sequence logprobを使い、共通の平均応答token数でlossの規模を揃える。相手の発言とprefixは尤度loss対象にしない。全147人のreplayを巡回して、少数の評価対象人物だけへ寄せすぎないようにする。

## データと限界

最初の抽出は独立94 component、16人物、train64 / dev16 / test14の3発話trajectory。削除・編集本文、取得不能な親、欠損発言の置換文、botのactionを除く。prefixに後続発言・reaction・評価を入れない。元のtrain/val割当を保ち、同じcomponentを複数用途へ使わない。元のvalからdev/testをcomponent単位で分ける。94件を直接読んでAI採点し、判定困難な例等14件を除外した。実採用は80件・240遷移、train55 / dev14 / test11、16人物。人手ラベルは0件。

replayは147人物の1,176 view。独立した人格probeは132人物の259 viewで、147人全員を検証できてはいない。両方ともRL対象の94 component全体を除外する。persona probeは最大2例/人の小さな退行検知で、人格保持の証明には使わない。

この規模では147人全体の好みや、実人間との会話改善を証明できない。固定SFT特徴、近似的な状態表現、少量ラベル、単一AI評価者の偏りがある。criticのdev選択指標は観測returnへのMSEで、最適価値の正解ではない。actorの生成品質は独立に評価する。真正な分岐会話のペアが無いため、異なるログをDPOのchosen/rejectedへ変換しない。

## 保存と評価

critic、各actor、optimizer、AMP scaler、乱数、epoch途中の順序・位置、データ・tokenizer・コードhashを保存する。同じ設定で再実行すると途中から再開する。actorは15分間隔とepochごとに原子的保存を行い、非有限値があれば正常checkpointを上書きしない。PT/SFTの厳密な再開コードとモデル本体は変更しない。

SFTと候補を同じheld-out入力・sampling seedで比較し、人物ごとの損失、反復、停止、元の文のコピー、AIによる文脈・楽しさ・話し方の比較を記録する。各返答の評価に実ログprefixを使う場合、過去の人間発言を生成への実際の反応だとは扱わない。単発の比較からmulti-turnの改善を宣言しない。

少数の人物別probeによる退行検知では、macro NLLの増加0.15または任意人物の増加0.5を超えた候補を保留する。この数値は品質の証明ではない。AIの生成比較で話し方・反復が悪化した候補も採用しない。学習が完了しただけでは自動的にSFT版を置き換えない。

私的データはgitignore対象の `corpus-v14-rl-pilot-v2/`、実行出力も `corpus-v14-*/` に保存する。Kaggleへ転送する場合も非公開dataset/notebookを使う。

## 2026-10-17 試作の実行結果

FT完了待ちの間に、検証済みv11 SFT step167,688を参照する暫定実験をローカルCPU 4 threadで実行した。89,179,328 parametersのうち上位2層9,014,016 parametersを更新した。重み付きSFTとIQLの両方で3epoch・126 optimizer stepを完了し、各epochと再開用の完全stateを保存した。元SFTは更新していない。関連21テストで実optimizer更新、固定層の不変、途中再開と連続実行のbit一致、未来の情報が特徴に入らないこと、response mask、tokenizer照合等を検証した。

| 指標 | SFT参照 | 重み付きSFT | IQL |
| --- | ---: | ---: | ---: |
| 132人物のmacro NLL | 6.3673 | 6.3324 | 6.3294 |
| 生成66件のうち参照と完全一致 | — | 54 | 55 |
| AI比較で参照より良い / 同点 / 悪い | — | 2 / 62 / 2 | 2 / 62 / 2 |

AIは11人物・11 test trajectoryの33観測prefixを2 seedで生成し、候補の順番と識別子をランダム化して66条件・198返答を確認した。比較は文脈適合を優先し、次に楽しさを評価した。短い相槌、意味の取れない文、反復が多く、実質的な楽しさの改善は確認できなかった。本人固有の声を判断できる文章が少なく、人格保持も未証明。

criticはepoch1がdevの最良点、epoch26でpatience停止。train lossは0.2890→0.0078と下がるが、選択したcriticのdev observed-return MSEは0.1712。train平均returnをhorizonごとに返す単純な予測器は0.0272で、criticの方が悪い。観測returnと最適価値は同一ではないが、この試作の価値予測に信頼を置く根拠は不足している。

**暫定候補はどちらも不採用、SFT参照を維持する。** lossの微改善だけを楽しさや人格保持の改善と呼ばない。詳細・AI判定・重みは `corpus-v14-rl-provisional-v11/` に保存した。テスト用の生成判定をtrainラベルへ混ぜない。

## FT完了後の自動継続

Kaggle v13の3epoch完了をローカルの監視プロセスで待ち、版固定Outputのmanifest・runner・plan・checkpoint SHAを照合してから同じRL比較を実行する。小規模RLはCPUで約数分〜十数分のためローカル4 threadで走らせ、Kaggle GPUはFTへ使う。有料計算資源は追加しない。FT後の実験は `--allow-provisional` を付けず、3epoch・元総step完了を必須とする。

実行パッケージは `dist/evex6-rl-final-v13/`、監視状態は `corpus-v14-source/rl-final-continuation-status.json`、出力先は `corpus-v14-rl-final-v13/`。コード・データを固定してhash照合する。認証切れ、ブラウザー停止、FT失敗、照合不一致はfailedとして記録し、別の重みへ切り替えない。CPU学習・数値比較・匿名化した生成比較票の作成までが自動実行範囲。最終候補のAI目視比較と採否は別工程で、モデルの公開・自動置換は行わない。

補助的にv11 SFTのtrain 1,176 view / val 259 viewを固定モデルで評価した。共通132人物のmacro NLLはtrain 6.5285 / val 6.3673。この小さい標本ではtrainだけが著しく良いという差は見られない。ただし難易度・時系列を揃えた全corpus比較ではない。生成の弱さは基礎的な言語学習不足やデータの偏りを疑う材料であり、epoch追加だけで解消すると断定しない。

## 完了SFTからの最終試作と採否

v13 SFTはepoch3・257,820/257,820 step完了。checkpoint SHAは `8f7449fdbe3e529171ba0f6bb6ec12321ebfee27172c5a552314f5294b331b8f`。ローカルへ取得し、manifestとの照合、model/optimizer等の数値状態、進捗を確認した。SFTのclean validation lossは6.724349→6.570630→6.489068、epoch3のtrain lossは6.312396。

この完了checkpointから重み付きSFT・IQLをCPUで各3epoch・126 optimizer update実行し、全epochと再開状態を保存した。両最終候補のmodel tensorも有限値。以下の132人物macro NLLは小さい独立probeの値で、上のfull clean validation lossと同じ評価集合ではない。

| 指標 | 完了SFT | 重み付きSFT | IQL |
| --- | ---: | ---: | ---: |
| 132人物のmacro NLL | 6.2699 | 6.2354 | 6.2272 |
| 同一seedでSFTと完全一致した返答 / 66 | — | 46 | 47 |
| AI比較で参照より良い / 同点 / 悪い | — | 2 / 61 / 3 | 3 / 59 / 4 |

11人物・33観測prefix×2 seedの198返答を、候補名を伏せてAIが読んだ。相槌、未完の文、技術語や猫語尾の反復が多く、楽しさの明確な改善は確認できない。表面的な語尾の一致から人格保持を証明することもできない。criticのdev observed-return MSEは0.1729で、train平均予測器の0.0272より悪い。

最終判断は**RL候補をどちらも不採用、FT epoch3を比較基準として保持**。FTも実用上の会話品質が十分だという意味ではない。今回の学習・生成比較の工程は完了し、自動継続待ちはない。テストの生成判定は追加学習へ混ぜていない。

FTは `corpus-v14-source/kaggle-v13-output/ckpt-e3.pt`、候補と判定は `corpus-v14-rl-final-v13/`、結論は同ディレクトリの `AI-review-summary.json`。checkpoint照合の記録は `corpus-v14-source/kaggle-v13-output/binary-verification.json`。
