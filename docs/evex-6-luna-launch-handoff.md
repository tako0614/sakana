# Evex-6-Luna ローンチ作業の引き継ぎ

## 2026-10-18 21:48 UTC — 正式版evex-6-lunaをbotとHugging Faceへ公開済み

ユーザーの「ローンチして」「previewじゃなくて正式版」「あとhfにも」により、完走V20を正式版として採用した。以下の「現previewを維持」「botだけ」は当時の判断で、この最新指示によって更新された。過去の品質評価を合格へ書き換えてはいない。

- **Hugging Face:** https://huggingface.co/tako080614/evex-6-luna 。public、revision `20a71109ce5cef6b7bd23e287880ba2be5a61f71`。V20 epoch3/step124305、元checkpoint SHA `b81927f8c1f1ae5fd89768eb4c058865008ff192698d0a8ee62556d7a04c0f11`。safetensors、tokenizer、推論コード、config、README、manifestの9ファイルだけを明示してuploadした（Hub自身の`.gitattributes`が追加され計10件）。raw会話、話者対応表、optimizerは公開していない。
- Hubから9ファイルを取り直して全SHA一致を確認し、ダウンロード版sample.pyの実推論も成功。認証なしのmodel API/manifest取得・weights HEAD 200を検証。モデルカードに実際の学習内容とAI評価、RL未実施、性能上の限界を記載。正式版という配布状態と性能評価の合格は区別する。
- **bot:** `/model` の選択肢は `evex-6-luna`。旧 `6-luna-preview` は削除し、保存済みpreview選択はprefsの読み替えで正式版へ引き継ぐ。`evex-3.5`は維持。Discord global command APIで7選択肢を読み戻し、ほか13 commandsの不変を確認した。人への試験メッセージは送っていない。
- 本番botは `/root/sakana/releases/20261018T213915Z-evex6-luna`、PID105910でDiscordログイン確認。直前の本番 `/root/sakana/releases/20261018T182947Z-recall` をコピーし、mimic関連9ファイルだけを差し替え、その他src117ファイルのbyte一致を確認した。**現在の既定はdeepseek**（別作業がすでに変更した実コードを維持）。古い記録のglmへ戻していない。
- 正式推論service `sakana-mimic-6-luna.service`、PID105471、127.0.0.1:8780。絶対ExecStartは上記release内 `src/mimic/server-6-luna.py`、modelは `/root/sakana/mimic-v6-luna`。89,179,328 params、epoch3、val6.212456993108203、protocol episode-v1。package manifest SHA `cf530d67bdd7dc06a3b06ebdbd05528074b8e75c9be949b2f9cf8d2eae21b3bc`。
- 旧preview service（8779）は切替成功後にdisable/stop。旧unit、モデル、releaseは切り戻し用に保持。3.5 serviceはPID256のままactive。非公開registry `/root/sakana/mimic-v6-luna-private/` も保持。
- 型検査は実際のstaged src/scriptsをローカルの開発依存で実行して成功。本番環境でmimic、非公開registry/人格prompt、strict serving HTTPの既存テスト成功。正式89M重みを使い、botと同じTSクライアントで人格指定・匿名会話の生成を確認した。
- 証跡は `dist/evex6-v20-launch/release-receipt.json` と同directory各receipt。本番保管先 `/root/sakana/evex6-training-archive/v20-formal-launch/`。適用した差分は `production-name.patch`。旧名の再構成patchではなく、実本番baseとの照合で作った差分を使用した。
- 切戻しは `/root/sakana/backups/before-evex6-formal-20261018T214527Z/90-release.conf` をbotのdrop-inに戻し、旧preview serviceをenable/startしてdaemon-reload・bot再起動する。`/model` の旧定義は保管先の `discord-model-before.json`。ほかのcommandsは書き戻さない。切戻し前にも現行ExecStartを確認し、その後の別作業を巻き戻さない。

追加学習やRLはこの公開では開始していない。HF公開とbot反映は完了しており、未完了の公開jobはない。

## 2026-10-18 21:21 UTC — V20総3epoch完走・回収・評価完了、現previewを維持

ユーザーの「おわったぽいぞ」を受け、Kaggle Version20/run359749302のCOMPLETEと、最終epoch3・step124305・21,579,758有効教師tokenを確認した。train5.914677 / val6.212457（keep+symbols+views）。完全checkpointのSHA、strict load、有限性、optimizer/scaler/RNG、コード・tokenizer、epoch1/2/3履歴を検証済み。

- 手元の回収monitorだけが20:15 UTCにENOSPCで終了していた。Kaggle学習は継続して完走していた。21:15 UTCに回収処理を再開し、PID1809432と既存比較準備PID998994はともに役目を終えて正常終了した。新しいGPU jobは開始していない。
- 最終checkpointは `corpus-v20-source/kaggle-v20-output/selected-full-state.pt`、SHA `b81927f8c1f1ae5fd89768eb4c058865008ff192698d0a8ee62556d7a04c0f11`。本番サーバーの `/root/sakana/evex6-training-archive/v20-selected-full-state-b81927f8c1f1.pt` にもSHA一致で保存した。epoch2も検証・保存済み（同archiveの `v20-epoch2-c87992cc54c4.pt`）。epoch1はV18として保持。旧previewのローカル完全checkpointは、既存remote保存のSHA・サイズを再確認して容量確保のため整理し、移動receiptを残した。
- [完了評価](evex-6-luna-v20-review.md): 本文NLLはepoch1の6.624311から6.202281へ改善。現previewは6.180449。現previewとの独立ブラインドAI比較は候補25勝・preview22勝・同点17、文脈適合2点以上は候補5/64・preview6/64。反復は4/64対1/64。会話品質の明確な改善と人格保持は確認できず、**既存V14のbot previewを維持する**。
- 既存RL入口条件も不合格。今回の学習・評価を完了扱いとし、追加学習・RL・差し替え・配布公開は開始しない。bot、preview、3.5のactiveをreadback済み。bot本体は別作業で更新され得るため、将来の変更時には現行ExecStartを読み直す。
- 判断と証跡は `dist/evex6-v20-completion/v20-review-decision.json`、最終job状態は `active-jobs.json`。今回の監視・評価に未完了jobはない。以下のV20実行中・V19キャンセルは過去の時点の記録。

## 2026-10-18 15:33 UTC — V19は実行前キャンセル、同じ状態でV20を再投入

ユーザーの「止まった？」を受けて確認。V19 run359706379は約2時間29分キュー待ち後、15:29:57 UTCにCANCEL_ACKNOWLEDGED。APIのrun_time_seconds=0、output_size_bytes=0、timeout_exceeded=false、out_of_memory=false。GPU使用量も67690.909秒のまま。キャンセルの操作元/原因はAPIから特定できない。こちらはKaggle停止操作を行っていない。

- 0 Bで新checkpointが存在しないため、旧runの回収・比較待ち監視PID497815/501649だけを終了し、`dist/evex6-v19-completion/cancellation-readback.json` とstatusへ記録。V18 epoch1完全checkpointは保持。
- 「完走して」の指示を引き継ぎ、同一notebook・同一dataset・同一V18 full-state入力で **Version20 / run359749302** を再投入。15:33 UTCにUIおよびAPIでRUNNINGを確認。前回と同じcontainer31481、T4 x2、Private。確定code SHA `d10ebbdbbc2f099eac55f70403a13a1bce81dc39208f41c86529015d9a298458` 一致。
- 新attempt `dist/evex6-v20-completion/`。`launch-plan.json` のexperiment名はV19のまま同じ学習契約を再利用し、`retry-plan.json`にattemptの違いを記録。元checkpointはV18 SHA `29d8a351013dfaf7fbf4a9dcaefd7cf85a6a8ceca56eb4c7b118d813b6b7a7c3`。epoch1/step41435から総3epoch/124305stepを目指す。
- 回収monitor PID998993、比較準備watcher PID998994。保存先 `corpus-v20-source/kaggle-v20-output/`。両config/script/log/statusは新attempt directory。途中の保存と最終評価準備は元の契約どおり。実際のoptimizer更新開始はログで別途確認する。新runを重複起動しない。
- 本番previewと3.5は変更していない。V18/V19の過去品質判断・失敗記録を修正して合格扱いにしない。
- 15:43 UTCの再確認: V20はAPI/UIでRUNNING、実行表示約613秒、学習ログはまだ0 B。ログAPI（実UIから観測した`GetKernelSessionLog` body `{sessionId:359749302}`）も空。実際のoptimizer再開/step41435超は未確認であり、学習再開済み・epoch2完了とは扱わない。両監視の生存、V18 checkpointのSHA再一致を確認。


## 2026-10-18 13:01 UTC — ユーザー指示で3epoch完走runを起動

ユーザーの「完走して」により、V18 epoch1の完全状態から元の総3epochまで続行する。前節の「新jobは開始しない」は当時の判断であり、この新しい明示指示で更新された。epoch1の品質評価は書き換えない。

- Kaggle **Version19 / run359706379**、Private、GPU T4 x2。13:01のUIでQueuedを確認。確定notebook code SHA `d10ebbdbbc2f099eac55f70403a13a1bce81dc39208f41c86529015d9a298458` をサーバーから読み戻して一致。
- 固定入力dataset version20892056とV18 notebook output359641620を接続。再開checkpoint SHA `29d8a351013dfaf7fbf4a9dcaefd7cf85a6a8ceca56eb4c7b118d813b6b7a7c3`。`--resume --pause-epoch 3`、最大epochs3・LR schedule・optimizer・scaler・RNGを保持。開始step41435、epoch2末82870、epoch3末124305。
- epoch2と3を別ファイルで保存。15分保存は`latest.pt`の原子的な置換であり、全15分snapshotを保持する意味ではない。起動前GPU残量は約11時間12分、前回速度に基づく残2epoch目安は約5時間30分＋準備/評価。
- 回収monitor PID497815、config `dist/evex6-v19-completion/monitor-config.json`、log同directory `monitor.log`、保存先 `corpus-v19-source/kaggle-v19-output/`。固定runtimeをコピー済み。新runを重複起動しない。
- 比較準備watcher PID501649、`dist/evex6-v19-completion/prepare-post-training-review.py`。14時間を上限に完了を待ち、manifestのfull_state・epoch1/2/3・step124305、重みSHA、固定評価SHAを検証し、現preview/V18 epoch1との各64条件のblind比較と通常雑談24条件を準備する。epoch2の保存先/SHAも記録。人手/AIの実際の比較判定・採用・公開は自動実行しない。起動済みで`waiting_for_verified_v19_checkpoint`を確認。
- 13:05 UTC時点はKaggle UIでQueued。学習更新の再開はまだ確認していない。両監視プロセスの生存を確認。GPU割り当てはKaggle側の待ちであり、重複runを起動しない。
- `dist/evex6-v19-completion/{continuation-review,launch-plan,package-receipt,prelaunch-readback,launch-readback,committed-readback}.json` に証跡。新receiptはユーザー指示による完走判断であり、epoch1の品質合格・自動採用ではない。
- 本番6-luna-previewは既存V14人格FT 3epochを維持。現行scopeはbotのみ。学習完了はmanifestのstatus、履歴epoch1/2/3、step124305、完全checkpointのhash・検証で確かめる。controller exit0だけでは完了判定しない。


## 2026-10-18 — V18の1epoch完了・評価済み、previewを維持

V18 run359641620は予定した1epoch境界で正常終了し、完全checkpointを回収・検証済み。回収monitorと比較準備monitorは役目を終えて終了している。新jobは開始していない。

[今回の評価](evex-6-luna-v18-review.md): 64条件のブラインドAI比較は候補25勝・現preview18勝・同点21。一方、同条件本文NLLは現preview6.180449に対して候補6.624311、十分な文脈適合は5/64対2/64。総合的な改善・人格保持は確認できず、**botの6-luna-previewは既存V14人格FT 3epochを維持**。候補は1epochなので、この比較だけでclean化の効果を断定しない。

完全checkpoint SHA `29d8a351013dfaf7fbf4a9dcaefd7cf85a6a8ceca56eb4c7b118d813b6b7a7c3` は `corpus-v18-source/kaggle-v18-output/selected-full-state.pt`。再開状態を保持。判断receipt `dist/evex6-v18-persona/v18-review-decision.json`。追加学習・RL・HF公開・本番差し替えは開始していない。以下の「V18実行中」は過去の時点の記録。


## 最新: 2026-10-18 09:34 UTC — bot限定 `6-luna-preview` リリース済み

ユーザーの最新指示は「6-luna-previewとしていったんリリースしてbotだけ」。**今回はbotだけ。Hugging Face等へのモデルダウンロード公開は行わない。** 以下の旧公開計画よりこの指示を優先する。

- `/model` に正確なキー・表示名 **`6-luna-preview`** を追加。Discordのglobal command APIから7選択肢と3.5の残存を読み戻し済み。全14 commandsのうち変更したのは `/model` だけ。人への試験メッセージは送っていない。
- 採用したのは **V14 persona FT3epoch**、SHA `5c59020e46c3d85ee22521b65a1b7d735e6d17158e410074e29c1aeadc00ea50`。今日10/18 00:14UTC（09:14JST）に完全checkpoint検証を終えていた候補。V18の途中checkpointを使ったものではない。
- 系譜: 共通V14 foundation → 以前の人格FT3epoch → preview。共通V14 foundation → clean教師で人格FT → 現在のV18。V18はpreview重みの継続ではない。初期preview採用と過去の研究用AI比較gateは別判断で、古い不合格記録を変更していない。
- bot実release `/root/sakana/releases/20261018T093157Z-6-luna-preview`、PID46644でDiscordログイン確認。別作業の09:27本番更新を検知し、その最新版をコピーしてmimicのみ上書きした。今後の変更は必ずこのreleaseを含む**現行serviceのExecStart**を起点にする。
- preview推論service `sakana-mimic-6-luna-preview.service`、PID46205、127.0.0.1:8779。runtimeはimmutable `/root/sakana/releases/20261018T092730Z-6-luna-preview` 内のserver/frozen modelコード。modeldir `/root/sakana/mimic-v6-luna-preview`。private registryは `/root/sakana/mimic-v6-luna-private/`。
- health: 89,179,328 params、epoch3、保存val_loss6.175844768598729。これは旧scope `keep+symbols+views` の値で、V18の新本文NLLや3.5のlossと同一指標と扱わない。
- 3.5 serviceはPID256のまま稼働。旧server.py/model.py/3.5checkpointのbytes hash一致。既定glmと既存設定を保持。previewはユーザーが選ぶ新選択肢。
- 配布候補の厳密ロード、実重みHTTP生成（人格と匿名）、botと同じTSクライアントでの生成、モデル選択・private registry・短文採用の回帰を確認。API登録の読み戻しも完了。ブラウザ上のDiscord選択UIのキャッシュ反映は直接確認していない。
- receipt: `dist/evex6-preview/release-receipt.json`。本番コピー `/root/sakana/evex6-training-archive/preview-release-receipt.json`。切戻しdropin `/root/sakana/backups/before-6-luna-preview-20261018T093217Z/90-release.conf`。元の `/model` 定義は同archive内 `before-preview-model-command.json`。
- Kaggle V18 run359641620 と回収monitor3571637、比較準備monitor3655036は継続中。完了後は比較まで行い、このpreviewを未評価の重みへ自動交換しない。新しい学習jobやHF公開も自動開始しない。

以下はpreview前の準備と過去の中断記録。現在のリリース先・名称・公開範囲は上記を優先。


## 2026-10-18 09:14 UTC — 通常Codexへ切替後、再開中

ユーザーが同じ履歴から再開を明示済み。以下の中断記録は履歴として残すが、現在は停止待ちではない。3.5を維持して6-lunaをSakanaとモデル配布へ追加する権限を引き継ぐ。未公開。

- Kaggle **Version18 / run359641620** が実行中。元V14 foundationからclean人格FTを1epoch行い、評価後に既存候補と選択する。最大3epochというscheduleを維持しつつ `--pause-epoch 1`。新しいPT/RLの必須実験は追加しない。
- 計画・notebook・review receipt・確定runの読み戻しは `dist/evex6-v18-persona/`。古いV16/V17不合格の記録は変更しない。
- 回収monitor PID3571637。config `dist/evex6-v18-persona/monitor-config.json`、log同ディレクトリ `monitor.log`。保存先 `corpus-v18-source/kaggle-v18-output/`。完全checkpointと固定比較を回収・検証し、AI評価待ちで停止する。新しい学習や公開は自動開始しない。
- V14人格checkpointの新固定評価は `corpus-v18-v14-persona-reference/`。macro本文NLL6.636610、token加重本文NLL6.180449、END0.956949、64生成で反復1/空0/END到達63。V13は同条件で本文NLL6.596213。一般雑談の24条件は `dist/evex6-v18-persona/v14-ordinary-reference.json`。文脈不一致や崩れがあり、万能チャット性能を宣伝しない。
- V16/V17完全checkpointは容量確保のため**検証済みで本番サーバーの非公開保管庫へ移動**。remote192.168.0.117 `/root/sakana/evex6-training-archive/`。SHA付き実パスと復元情報は `dist/evex6-v18-persona/checkpoint-storage-relocation.json` と元ディレクトリの `selected-full-state.remote.json`。モデル状態は破棄していない。
- Proxmox再ログイン済み。CT102へ `ssh root@192.168.0.117` が利用可能。既存3.5は8771でactive、PID256、18,880,896params。6-luna用8779は空き。
- 本番botの実コードは `sakana.service` の絶対ExecStartで確認する。09:01時点 `/root/sakana/releases/20261018T090103Z`。別作業のmemory変更を含むため、**現行releaseをコピーしてmimic所有ファイルだけ重ねる**。rootの旧server.py/model.pyを変更しない。準備先は `dist/evex6-v18-persona/deployment-stage.json`。
- 新6-luna serviceは新releaseの絶対serverパスへrenderし、runtimeも固定版を使う。新モデル `/root/sakana/mimic-v6-luna` と私有対応表 `/root/sakana/mimic-v6-luna-private/` は別配置。rawログ・speaker名/ID対応表を公開packageへ入れない。
- serving実装と独立review完了、一件の過去発話の話者誤帰属を修正中。新最終重みのpackage・HTTP実生成・匿名チャット比較は未完了。Discordコマンド登録と `/model` choiceの読み戻しも必要。
- Hugging Face配布先予定 `tako080614/evex-6-luna`。公開の承認は既にある。採用checkpointの実stage/epoch/SHAを確認し、実験版であることとRL未実施を正確に記載する。

### 09:24 UTC の準備完了状態

- 本番latestは09:13の `/root/sakana/releases/20261018T091305Z` に更新されていた。stageはその時点のlatestをコピーした `/root/sakana/releases/20261018T091344Z-evex6-luna`。切替時には再確認する。stageの全overlay hashと検証ログは `deployment-stage.json` / `remote-checks.log`。
- 同サーバーで新規6-luna packageの実89M重みをloadし、人格指定と相対話者のHTTP生成成功。これは保持V14 personaの**私有リハーサル**であり、最終候補の採用でも公開でもない。portはランダムloopbackで検証終了後close。3.5 PID256とbotの稼働を読み戻し済み。
- testsはbot DBとarchive DBを両方unique tempへ固定・実pathをassert。途中、archiveの分離不足によりown private check PID44262が本番archiveをopenしたため、そのtestだけ停止。optout操作はtemp bot DB、archive importはPRAGMA/schema初期化。メッセージ更新/削除を行うテスト操作はないが、完全なbefore snapshotは無くbyte不変は主張しない。詳細 `test-isolation-correction.json`。修正後のremote checksはすべて通過。
- 6-lunaは最初の使用可能な短文を採用し、3.5の8文字基準は維持。`/as` footerの名前も6用registry。過去例の質問者は匿名とし、現在の質問者へ誤帰属しない。persona metadataは非公開のまま。
- 第二monitor PID3655036、`dist/evex6-v18-persona/prepare-post-training-review.py`。V18回収・完全状態検証後、実epoch=1 / stage / SHAを検め、V14/V13とのblind64条件を用意し、固定24条件の通常雑談もCPU評価する。`post-training-review-status.json` が最終状態。これはデータ作成のみで、新学習・採用・公開・deployはしない。
- V18学習は1epoch41435 updates、ベンチマーク約2時間50分。09:21に2420step、正常継続。1epoch pauseで保存後に評価し、公開する候補を選択する。途中で3epochまで自動継続しない。

### 学習後の残作業

1. 既存monitorのstatusを読み、回収済みfull checkpointとverificationを確認する。jobを重複起動しない。
2. `v14-persona-blind-review.private.jsonl` と `v13-persona-blind-review.private.jsonl` をkeyを見る前にAI評価し、通常雑談24条件、本文/END NLLと人別悪化を合わせて候補を選ぶ。初回実験公開と研究用継続gateを混同しない。
3. 採用候補のSHA・実epoch・stage・評価artifact SHAをreceiptへ保存。`package-luna-release.py` はmetadataのaggregate値のみ受け取り、個人情報やrawprefixをmodelcardに渡さない。`trained_epoch/train_loss/val_loss/val_scope`は実checkpointから取る。
4. 私有の最終packageをexportし、厳密loadと公開sample CLIを確認。Hugging Face `tako080614/evex-6-luna`へ公開（ユーザー承認済み）。READMEには初回実験版・RL未実施・3.5優越性未評価を正確に記載。rawlogs/registry/optimizer/checkpoint.ptはアップロードしない。
5. 現在のbot releaseを再読取。変わっていれば、そのlatestへ同じowned overlayだけを適用し直す。6用serviceは絶対releasepathへrender（準備例 `.service.rendered`）、rootの旧model.py/server.py/3.5 unitは変更しない。private registryを専用dirへ配置。
6. 新service8779をstartしてhealth/HTTP生成を確認。bot release dropinをsnapshotして切替、既存deploy-commands.tsでモデル選択を登録、Discord RESTからchoice `evex-3.5` と `evex-6-luna`をreadback。人へメッセージを送らない。既定glmと既存3.5 serviceが残ることを確認。
7. 公開repoファイルSHA、本番modelmanifest SHA、3.5 health、bot activeとcommand選択肢を記録して最終報告する。

## 以下は切替直前の履歴（現状は上記を優先）


2026-10-18。ユーザーが全Codex agentを通常Codexへ切り替えるため、tool境界で明示的に中断。**既存の学習・checkを止めず、新jobを開始せず、同じ会話での再開待ち。** このターンではGPU学習・check・デプロイ・公開のjobを新規開始していない。

## 最新の依頼と決定

- ユーザー: 「そろそろ学習を完了してローンチしたい」。ローンチ先の回答は「両方だが3.5は残して6-lunaとして公開」。**既存evex-3.5を保持し、Sakanaに6-lunaを別選択肢として追加し、モデルのダウンロード公開も行う。** 既存モデルを置換しない。
- 助手が伝えた方針: アーキテクチャと追加PT実験を区切り、保持している基礎モデルから人格FTを仕上げる。RLは効果を確認できた場合に採用し、初回公開の必須条件から外す。
- これはVersion17を合格へ変更した意味ではない。V16/V17の評価不合格記録、保存重み、`continue_training: false` を保持する。元のV14 PTを使うFTの新しい実行計画・receipt・notebookはまだ作成していない。新しいローンチ方針に沿って、研究用PT継続の旧条件と初回リリース条件を文書上で明確に分ける必要がある。
- モデルはscratch 89,179,328 parameters、12 layers、d_model 640、FFN 1792、GQA 10Q/2KV、context 1024、vocab 24576、PLE64。人格模倣と会話の楽しさを優先。アーキテクチャの再探索をローンチの前提にしない。

## 保存済み状態・既存job

- 中断時のローカルprocess一覧とKaggle既知状態は `dist/evex6-launch-handoff/pause-state.json`。process調査は読取だけで、停止・再起動していない。
- agent一覧の生存agentは `/root` のみ。過去の環境表示に出る8個のsubagent名を、今も動いているagentと扱わない。
- Kaggle private kernel `shoutatomi/evex-6-luna`、ID `138921937`。最新の学習run Version17 `359590090` は08:18 UTCのAPI読取でCOMPLETE。約45分で25,000,902 supervised tokens、16,070 updatesを完了。
- このターンの無料枠API: reserved 0秒、used 57,217.360秒 / total 108,000秒、refresh `2026-10-24T00:00:00Z`。残り約14時間6分。次の実行前には再確認する。
- `corpus-v17-source/kaggle-v17-output/status.json` はAI比較済み・同条件の継続保留。monitorは保存物の回収・検証までを担当し、FT/RLを自動で開始しない。
- `hf auth whoami` は `tako080614`。CLIは `/root/.local/bin/hf`、ローカル版1.27.0。認証情報は表示・コピーしていない。HF repo作成・upload・公開はまだ実施していない。
- ローカル空き容量は最後の確認で約2.5GB。checkpointやpackageを増やす前に再確認する。既存のユーザーファイルを削除しない。

## 使う保存物

元のV14 PT完全checkpoint:

- `corpus-v14-source/kaggle-v14-output/selected-foundation.pt`
- SHA `5012fc6bd138e9ed158b56b44f07a44ae99957248331367ef057b5b39e55a7ea`
- 新しいstageの初期値として使う重みのみ版: `dist/evex6-v17-repair/dataset/initial-foundation.pt`
- 重みのみSHA `334d4a4892272c3c3ed428606dd044dd53342eb2558c06eb8ddd5ab207f92984`

V17完全checkpoint:

- `corpus-v17-source/kaggle-v17-output/selected-full-state.pt`
- SHA `dd07fe0a3d8b0ed86df720ccb24733010789a5b4f750b7d4b6813123b4e10885`
- 1,070,339,951bytes。重み・optimizer・scaler・RNG・token進捗を検証済み。採用も再開もしていない。

人格FTデータと比較基準:

- `corpus-v16-persona/`: 994,418 views、147人。本文の正解0tokenとなる36,860例を教師から除外。自然な短文・相槌は保持。
- `corpus-v16-evaluation-reviewed/`: 固定3,496本文probe、130人、十分な評価例のある人62人、記号のみ407例は別枠。生成32文脈×2seed = 64条件。
- `corpus-v16-reference-reviewed-eval/`: V13人格FT checkpointの同条件評価。macro body NLL 7.00944406、token weighted body NLL 6.59621324。metrics.jsonのpersonas全体をtool出力へdumpすると大量になるので、集計項目だけ抽出する。
- 旧V13人格重み: `corpus-v14-source/kaggle-v13-output/ckpt-e3.pt`、SHA `8f7449fdbe3e529171ba0f6bb6ec12321ebfee27172c5a552314f5294b331b8f`。
- V14人格重みも `corpus-v14-source/kaggle-v14-output/selected-persona.pt` に保持。SHA `5c59020e46c3d85ee22521b65a1b7d735e6d17158e410074e29c1aeadc00ea50`。旧66条件と新64条件を混同しない。

## V17評価と監査の結論

詳細は `docs/evex-6-luna-mixture-repair.md`。本文NLL全体4.947728→4.905592、旧holdout4.862679→4.915303、新holdout5.000344→4.899584。反復5→2。AI比較は学習後8勝・開始前13勝・同点11。改善済み・人格保持済みと宣伝しない。

抽選を再現した `dist/evex6-v17-review/audit-sampling.py` は、正解token数とcheckpointのsampling RNGに完全一致。データ読み飛ばしは確認されなかった。平均正解token/updateは1,555.75。roleplayは実提示token24.77%だが、各batchの平均CEを等しく更新する方式では平均loss係数が1.96%。これは勾配寄与や悪化原因を証明した数字ではない。token加重のgradient accumulation案は文書化済みだが、**未実装**。ユーザーのローンチ優先を受け、これを先に実装するかは再開後に必要性を判断する。PT実験を際限なく追加しない。

## 実コードで確認した提供経路

記憶にはevex-5.3が出てくるが、**現在のrepoはevex-3.5**。ユーザーの3.5指定は実装と一致している。

- `src/mimic/client.ts`: 現在は `MIMIC_V35_URL` default `http://127.0.0.1:8771`、label evex-3.5、ENDPOINTSのキーevex-3.5。
- `src/mimic/prefs.ts`: 旧evex-5.3等はevex-3.5へrename。`luna` は別の `DEFAULT_AGENT_ENGINE` を指すため、6-lunaを既存luna aliasへ混ぜない。
- `src/mimic/command.ts`, `respond.ts`, `impersonate.ts`, `serialize.ts`, `speakers.ts` が選択・人格・prompt経路。6-lunaのepisode形式と現行serializerの互換性は未調査。ここを確認せず既存serverへ重みだけ入れ替えない。
- `src/mimic/server.py` と `src/mimic/http_guard.py` がscratchモデル推論HTTP経路。モデル設定のloadやepisode入力対応は次に読む。
- 存在するserviceは `deploy/sakana-mimic-3.5.service`。メモリにある `deploy/sakana-mimic-53.service` は現repoには無い。
- `web/src/models.ts` はevex-1/evex-2/evex-ft-1のみで、Discordのmodel選択とは別経路。今回Sakana内への追加でどこまでwebを対象にするかは既存の運用経路を調べて判断する。Cloudflareの変更を行う場合は該当skillを読む。
- 公開準備に使える既存ファイル: `scripts/llm/to_safetensors.py`, `make-model-card.py`, `pack.mjs`。まだ中身を十分確認していない。
- `docs/deployment.md` はCT102 `/root/sakana` とreleaseディレクトリの運用を説明するが、日付別の過去記録。現在の本番配置は未読取。運用中の別変更を巻き込まず、新しい推論serviceと必要な選択追加を分離する。

## 接続・再開の実務情報

- 認証済みブラウザはCDP `http://127.0.0.1:9222`。Chrome MCPは別ブラウザなので使い分ける。
- このターンのKaggleタブID `E63E5F0DC696B50AE0F1E0D8A59B0E3B`。閉じられていればbackground targetを作り直せる。Proxmoxタブはこの時点の一覧には無い。URLはユーザー提供 `https://192.168.0.22:8006`。現在のログイン状態はまだ確認していない。
- `dist/evex-browser.mjs` の `evaluate`, `command`, `session` を利用できる。cookies・token・signed URLをtool出力に出さない。UI操作のbackground timerはthrottleされるので、一操作と読み戻しを分ける。
- private dataset `shoutatomi/evex-6-luna-mixture-20261018` (dataset ID12672398、version ID20892056) に33ファイルのV17packageがある。draftはこのdatasetのみが接続済みという前回確認。実行前に再読取する。
- package: `dist/evex6-v17-repair/dataset/plan.json`、SHA `874724c5d11b4da60c5fa7878f61a0da62420e7ee07b53b062fdc2756e508114`。原本は変更しない。
- `scripts/llm/run-next-experiment.py` は人格FT stageを持つが、元の研究計画ではcheckpoint/AI review receiptをpinし、1epochごとに停止する。ローンチ用の新計画は、過去の不合格receiptを書き換える方法で実装しない。
- 今回読んだskillは `hf-cli`。HF公開まで明示的に依頼されたが、有料GPU jobや有料hostingは依頼されていない。Kaggle無料枠を維持する。
- `.venv-llm/bin/python` を使用。CPU推論は `OMP_NUM_THREADS=4 MKL_NUM_THREADS=4`。`python` コマンドの存在を仮定しない。
- repoには広範囲の既存dirty/untrackedがある。無関係な変更をstage/deployしない。AGENTS.mdは親ディレクトリと関連範囲で見つかっていない。subagent新規起動は現在の指示では禁止。

## 再開後の順序

1. この会話の切替完了・再開指示を受けてから作業する。pause中は新jobを開始しない。
2. ローンチ用の有限な人格FT計画を確定し、元V14 PTとclean人格データ・固定評価を使う実行を準備する。保存・再開を維持し、全工程完了と起動だけを区別する。
3. 学習中に6-luna専用のモデル選択・episode prompt・推論service・配布形式を整え、既存3.5を保持する。
4. 保存された候補を人格と生成で比較し、実測結果を記載したモデルカードと推論重みを作る。raw会話アーカイブやoptimizerを配布物に混ぜない。
5. モデル公開と別service/選択肢のローンチを実施し、公開ファイルhash・実endpoint・既存3.5の維持を読み戻す。RL未実施なら明記する。

この文書は中断点の保存であり、FT・モデル公開・本番追加の完了報告ではない。
