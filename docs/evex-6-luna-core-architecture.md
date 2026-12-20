# Evex-6-Luna — モデル本体の設計

2026-10-18実行状況: v14の追加PT 2epochと人格SFT 3epoch、旧FTとの数値・66条件のAI生成比較まで完了した。人格SFTの検証lossは旧6.4891から新6.1758、132人物macro NLLは6.2699から6.0400へ改善。一方、楽しさと人格保持は未証明で、小規模な人物別退行検知も未通過のため採用保留。両段階の選択checkpointを取得・検証して保存した。[追加学習の結果](evex-6-luna-foundation-extension.md)、[実行履歴](evex-6-luna-kaggle-run.md)、[初回RL試作](evex-6-luna-rl-pilot.md)。

2026-10-15改訂。Kaggle v5でPLE64構成の実行可能性を確認して初回に採用した。GQAと完全checkpoint再開を実装、CPU検証済み。本学習は起動済み。現在の評価状況は上記の実行記録を参照。この文書を層構成・Attention・FFN・人物条件の設計元とする。[全体構成](evex-6-luna-architecture.md)と[開発計画](evex-6-luna-plan.md)から参照する。

## 1. 設計判断

**初回に採用した構成は12層×640、FFN1792、Q10/KV2、語彙24,576、context1024、PLE64有効の共有decoder。** QK RMSNorm込み **89,179,328 parameters**。PLEなしの同じ本体 **68,830,336** は計測基準。PLE32 **79,004,832** は未採用の中間候補、12層×512・FFN1408・Q8/KV2・PLEなし **46,413,824** は最終fallback。Kaggle v5で全4長さ区分のAMP勾配と最大長FP32評価を通過し、PTの1epoch所要時間は安全側batch12で約120分と見積もる。

147人の模倣、scratch初期化、257,632,640以下、1週間の無料枠を守る。旧5.3 checkpointでPLE有効・d_ple=64・QK norm有効を確認した。継承するのはPLEの機構で、異なる語彙・形の旧重みは使わない。初回の人格条件は話者prefixと本人の発言だけへのlossで扱う。上位6層の人物rank16枝は69M基準への追加138,598、込み68,968,934となるが、まだ実装・品質確認していないため初回の必須部品にしない。

PLE64の追加20,348,992のうち18,874,368はtoken×層のlookup表であり、追加parameterの大半を占める。単体の計算費が小さくてもoptimizer・checkpoint・帯域は増える。69M基準よりPT epochは約18%長い。会話品質や旧5.3への優越は未検証。以下の126M・30層案、人物枝、Attention gate、返信biasは次の無料枠以降の研究設計として残す。初週に複数scratch runの構造比較は行わない。[実行と再開の手順](evex-6-luna-kaggle-run.md)を初回の実行仕様とする。

## 2. 本体の容量をどこへ置くか

以下は将来の126M級の比較案で、初回の89M/69M判定とは別の実験。研究候補間で同一32,768語彙・同一tokenizer、head dimension 64、入出力embedding共有、biasなしの主行列、各層2個と最終段のRMSNormを使う。表の数はQK norm・人物枝・Attention出力gateを含まない。

| 候補 | 層×幅 | FFN | Q/KV | unique parameters | 比較したいこと |
| --- | --- | --- | --- | --- | --- |
| A: 基準 | 16×768 | 2,048 | 12/4 | 125,854,464 | 学習速度と容量の基準 |
| B: 深い対抗 | 30×576 | 1,536 | 9/3 | 125,077,824 | GQA比率・FFN倍率を揃えて深さへ配分 |
| C: 中間候補 | 24×640 | 1,792 | 10/2 | 127,171,200 | A/Bの速度差が大きい場合の折衷 |

BはAより0.62%小さく、GQA比率3、FFN倍率8/3を共通にする。ただし埋め込み容量・head数・深さも変わるので、深さだけの因果効果ではなく容量配分全体の比較。CはGQA比率5とFFN倍率2.8も変わる複合案であり、初週に3構成とも本学習しない。

[MobileLLM](https://arxiv.org/html/2402.14905)には125M級のscratchモデルで深い構成、SwiGLU、embedding共有、GQAを比較した結果がある。一方、探索自体が0.25T、完成版は1T tokensであり、Evexの1週間枠へ結果を直接移せない。[SmolLM2-135Mの公式設定](https://huggingface.co/HuggingFaceTB/SmolLM2-135M/blob/main/config.json)にも30×576、FFN1536、Q9/KV3の実例があるが、語彙数は49,152で異なる。いずれも構造の参考にし、外部重みは使用しない。

Aのパラメータ配分はembedding約25.17M、Attention行列約25.17M、FFN約75.50M。FFNは総数の約60%、block内行列の75%を占める。Attentionだけを改良対象にせず、FFNの条件付けと深さへの配分を重点にする。

Bは層数が87.5%増える。単純なAttention演算の係数L×dもAより40.6%大きく、行列以外の演算やkernel起動も増える。parameter数が同じでも同じ速度ではない。共有重みで層を反復する案も計算回数を減らさないため、初回は通常の独立した層を使う。

## 3. Decoder block

```text
token embedding（出力headと共有）
  ↓
各層:
  h ← h + GQA(QK RMSNorm + RoPE; RMSNorm(h))
  z ← RMSNorm(h)
  h ← h + SwiGLU(z) + 人物条件付きの小さな枝(z, persona)
  ↓
final RMSNorm → 共有LM head → 次のtoken
```

人物枝は上位半分の層だけに置く。下位は言語、上位は人格、と能力が厳密に分かれるとは仮定しない。まず追加の計算箇所を絞る設計上の選択である。標準残差経路、RoPE、RMSNorm、SwiGLU、embedding共有を比較の共通部分にする。

QK RMSNormは現行Evexにもある方式で、各層にhead dimensionサイズの共有Q/K scaleを持つ。Aでは2×64×16＝2,048 parameters。RoPE前に適用し、Attentionの1/√64 scalingを残す。[元のQKNorm論文](https://arxiv.org/abs/2010.04245)のL2正規化＋学習scaleとは異なる。初期は有効に揃え、損失・勾配・logitの安定性を確認する。人格や楽しさの改善をQK normだけから期待しない。

初期文脈は1,024、2,048への延長は実際の返信が収まるかと速度で判断する。RoPE baseは既存の10,000を出発点とし、長文脈用の大きなbaseや位置補間を無条件に移植しない。Attention dropoutと残差dropoutは別設定にして全候補で揃える。

## 4. 本命の工夫: 人物条件付きFFN枝

人物IDはprefixにも残す。そのうえで、共有の小さい経路を人物の表現で変調する。

```text
e_s ∈ R^64                         # 147人 + unknownの表
z = RMSNorm(h)                     # FFNのnormを共用
g_l(s) = 1 + tanh(A_l e_s + b_l)    # 16次元
delta_l = m_s α_l U_l[(D_l z) ⊙ g_l(s)]
h_next = h + SwiGLU_l(z) + delta_l

D_l: 16×768    U_l: 768×16    A_l: 16×64
m_s: 既知の対象人物なら1、unknownなら0
```

同じ人物条件でも、入力zによって追加出力が変わる。狙いは語尾の固定付加ではなく、文脈を受けた特徴の使い分け。これは**独自の適用仮説**で、楽しい返しを保証する機構ではない。従来案の定数加算も後続の非線形層を通じて文脈に作用するため、それが文脈を扱えないと主張しない。

[IA³](https://arxiv.org/abs/2205.05638)の内部表現の乗算調整や[LoRA](https://arxiv.org/abs/2106.09685)の低ランク変換を参考にする。ただしこれは既製モデルを凍結して行うLoRAではなく、自前scratch本体とともに学習する条件付き残差枝。既存研究の精度・省メモリ率をそのまま主張しない。

Aの追加数は、上位8層×(2×768×16 + 64×16 + 16 + 1) + 148×64＝**214,408**。人物ごとに別のU/Dを持たず、147人で共有する。rank32では419,336。専用枝が全体の0.17%でも、人物情報はprefix経由で本体にも作用するため「人格全体を21万parameterに隔離する」設計ではない。

事前学習では枝を無効にし、同じscratch checkpointからSFT比較を分岐させる。Uをゼロ、D/Aと人物embeddingを小さい非ゼロ乱数、bをゼロ、αを0.1に初期化する。Uとαを同時にゼロにしない。最初は元の関数を保ち、Uへ最初の勾配が届くことを検査する。本体も更新し、adapterだけで147人を習得できるとは仮定しない。

対象personaは1例のprefill/decodeで固定する。異なるpersonaのepisodeを同じ系列へpackする場合、persona条件をepisode単位で選び、Attentionもepisode間で遮断する。過去発言の著者は入力metadataで区別し、過去tokenごとに生成対象をその著者へ切り替えない。相手・返信先も初回は本文とmetadataで与え、推測した親密度や相手別の学習embeddingを増やさない。personaを変えると上位層のKVも変わるため、cache再利用のキーにpersonaと文脈を含める。

人物条件の比較は、同じcheckpointからのprefixのみ、人物に依存しない同rankの枝、人物条件付き枝とする。単なる容量追加の利益と条件付けの利益を分ける。余裕がある次回には、FFN入力のscale/shiftを人物から生成するFiLM型とも比較できる。[FiLM論文](https://arxiv.org/abs/1709.07871)は視覚推論での根拠であり、Evexでの優位性は未確認。A全16層・biasなしの64→2×768射影と148人表なら追加1,582,336。初週に両方式の全面探索はしない。

## 5. Attentionで追う工夫

GQAはAのQ12/KV4から始める。KV6では129,000,192、MHA相当のKV12では138,437,376 parametersとなる（いずれも追加norm・人物枝なし）。KV削減は主に射影とcacheを減らす。Q側のAttention行列の大きさが1/3になるわけではない。[GQA原論文](https://arxiv.org/abs/2305.13245)と小型で検証したMobileLLMを参考にし、Kaggleの実装経路と品質で判断する。

追加研究の第1候補は、SDPA出力へ入力依存のhead単位gateを置くこと。

```text
o = SDPA(q, k, v)                         # [batch, heads, time, head_dim]
g = sigmoid(W_gate RMSNorm(h) + b_gate)   # tokenごとにQ heads個
attention_output = W_o concat_heads(o ⊙ g)
```

Aで16×(768×12 + 12)＝147,648 parameters。各headの取り出した情報をどの程度通すかを調整する。QK norm・人物枝込みで126,218,568。全要素gateなら行列だけで9,437,184増えるため同じ費用ではない。[Gated Attention研究](https://arxiv.org/abs/2505.06708)には改善例があるが、主な検証は1.7B dense／15B MoEであり、このhead単位版・126M・日本語チャットでの効果は未実証。人物枝と同時投入せず、独立に比較する。checkpointへ後付けする場合は元のAttentionのscaleを急に半減させない初期化と比較方法も決める。

返信関係biasは第2候補。Attention scoreへ「同一発言・直接の返信親・祖先・同じ著者・その他」の5種類の学習biasを加える。Aなら16×12×5＝960 scalarsだが、2,048 token・12 head・fp16の全bias行列は1例あたり96 MiBになる。小さいparameter数を理由に安い方式と扱わない。[相対位置Attention](https://arxiv.org/abs/1803.02155)は構造をscoreへ与える参考であり、返信関係への効果は独自仮説。

まず著者・返信先tokenを使う対照と比較する。生成開始時に既知のedgeだけを使用し、未来の返信を特徴にしない。因果maskとepisode間の遮断を維持し、関係の重複時は同一発言→直接親→祖先→同著者→その他の順で決定する。欠損親はunknownとして扱う。長い親がkey数だけで優遇される傾向も検査する。

## 6. PLEの費用と初回の容量配分から外すもの

PLE64は今回の実行可能性の検査を通過して採用した。旧5.3での採用実績や今回の速度・安定性は品質比較の代わりにならない。同じ12層×640本体でPLE32なら追加10,174,496、PLE64なら追加20,348,992。後者のlookup表だけで18,874,368を占める。PLEなし69Mとの生成品質は、同条件の会話評価まで未判定とする。

| 部品 | 判断と理由 |
| --- | --- |
| 将来126M案へのPLE追加 | Aにd_ple64を追加すると35,913,792増、合計約161.77M。今回の89M採用判断から自動で拡大しない |
| 大きい語彙・別々の入出力embedding | Aでは共有embeddingだけで25.17M。語彙変更はtoken化効率と出力計算まで比較する |
| embeddingの低ランク分解 | V×256 + 256×768なら8.59Mに減るが、共有出力を通す表現を制限する。日本語・固有語の品質を未検証 |
| MoE・人物別expert | 少ない人物例にexpertを分割する利益、routingとGPU効率を未確認。共有の人物枝を先に比較 |
| SSMとの混合・局所Attention | 1–2kの会話で現行Attentionが律速か未確認。実装・kernel変更を伴うため別実験 |
| 共有blockの反復・MTP head | 保存parameter数と学習FLOPsは別。追加計算を初週に割く根拠ができてから比較 |

PLEの検算は `V*L*d_ple + d*L*d_ple + d_ple + L*2*d*d_ple`。現行実装のtable・入力射影・norm・各層gate/outを含む。[Gemma 3n](https://ai.google.dev/gemma/docs/gemma-3n)のPLE cachingは主に推論時の実効メモリを抑える仕組みで、scratch学習のoptimizer状態や帯域が無料になる証拠ではない。

## 7. 1週間の枠で決める方法

初週の仮配分は環境・速度・再開確認1h、PT上限18h、人格SFT上限6h、準備済みの選好/RL上限2h、評価1h、保存・予備2h、合計30h。実アカウント残量を確認し、その範囲へ縮める。GPU起動前にsnapshot・tokenizer・split・maskを作る。

1. CPUでshape、因果mask、話者loss、checkpoint再開を確認する。
2. Kaggle v5で69M基準とPLE64を実データ・mask付きで測り、PLE64のbatch24全4区分AMPと最大長FP32評価を通過した。安全側batch12は107,490 virtual tok/s・20,557 padding込みtok/s・8.75 step/sで、PT約120分/epoch。69M基準batch12の126,798 virtual tok/sより1epochが約18%長い。30層案や大量のshape sweepは初週に実行しない。
3. 採用したPLE64を時間上限付きでPT 3 epoch、次に人物SFT 3 epoch学習する。初回sessionのPT上限は7.5時間、全体上限は10.5時間。実完了したPT `ckpt-e3.pt` のSHA-256を確認してからSFTへ進み、15分間隔とepoch完了時にcheckpointを保存し、時間上限で停止した未完了の段階は次の無料sessionで完全再開する。
4. SFT前checkpointを保持し、本人発言だけにlossを掛けて仕上げる。人物macro・少数人物・混同・コピー・会話選好を見る。
5. ラベルと遷移が準備済みの場合だけ、残りの最大2hで小さい選好/RLを比較する。未準備ならPT/SFTまたは予備へ戻す。ILQLの追加本体や大規模rolloutは初回に含めない。

各epochの `ckpt-eN.pt` と15分ごとの `latest.pt` を原子的に保存し、元の総epoch数を保って `--resume` する。保存/読戻し確認ができない状態で次の長時間sessionへ進まない。

実際のGPU/kernel選択は構造の一部。[PyTorch SDPA](https://docs.pytorch.org/docs/stable/generated/torch.nn.functional.scaled_dot_product_attention.html)のGQA/backend対応はversionとdeviceに依存する。今回のT4・FP16・長さ1,024・B2のAttention単体では、native GQAの13.11ms/360.75MiBに対し、SDPA直前にK/Vを展開する経路は2.81ms/58.33MiBだった。後者はmemory-efficient backendを使い、compactなK/V射影とcacheは維持する。この差をPLE込みモデル全体の利益とは扱わない。maskを付けると必ず全融合kernelが無効になる、とも決め付けない。[FlashAttention公式実装](https://github.com/Dao-AILab/flash-attention#nvidia-cuda-support)のFA2 CUDA対象はAmpere/Ada/Hopperで、T4は別実装への案内になる。Kaggleで新しい高速kernelを当然使える前提にしない。

## 8. 数の再現と採用条件

baseの式は `V*d + L*(2*d*d + 2*d*(kv*d/q) + 3*d*f + 2*d) + d`。Q/K head数の整除、embedding/headの共有を確認する。人物枝・QK norm・追加gate・配信時に残すRL部品は別途加算する。Adam状態・勾配・activation・一時logits・checkpointはparameter数とは別にVRAM見積もりへ入れる。

設計の採用には「同じ学習token量」と「同じGPU時間」の両方を報告する。前者で改善しても後者で悪化する構造は、今回の予算には適さない可能性がある。sampling、tokenizer、データ、RLの差をarchitectureの利益と混同しない。複数seedが予算に入らない場合は単一runの結果と明記し、小差を確定しない。

初週の到達点は、現行archiveを使って採用した1構成の再開可能な学習と人格・会話評価。形状探索は次の無料枠へ分ける。学習を実行できることと、旧5.3より楽しい会話になることは別に検証する。
