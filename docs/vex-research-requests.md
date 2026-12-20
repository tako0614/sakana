# Vexの調査依頼への応答修正

2026-12-12。ユーザー指示でこの作業は停止。ローカル修正・検証済みだが本番反映と実モデル比較は未完了。接続が復旧しても、再開の指示なしに反映しない。

## 原因と変更

通常プロンプトと検索の再試行ヒントに「作業を丸ごと頼まれたら調査を始めず一言で返す」と明示され、調査依頼をツッコミだけで断っていた。テストもこの動作を固定していた。

- 調査・比較・一覧化は、範囲を区切って実際に資料を読み、確認範囲と未確認部分を示す。
- 具体的な事実対象を伴う明示的な調査依頼を複数文・末尾の補足にも対応させ、ツールなしの回答には一度だけ再試行する。雑談、過去の調査への言及、引用された依頼、創作は強制検索しない。
- 人物や事件について、冗談・自称・引用と確認できた行為、疑い・審理中・確定判断を分ける。順位の基準と根拠を示し、調べた資料だけで全件を網羅したとは言わない。

自前モデルを明示選択した場合のツールなし経路、権限・HistoryGuard・予算・送信形式は変更していない。自前モデルに検索能力を追加した変更ではない。

## 検証

旧プロンプトでは新しい回帰チェックが失敗することを確認後、`npm run typecheck`、`scripts/check-answer.mjs`、`scripts/check-agent-coach.mjs` が成功。模擬runtimeでは、一言だけの初回回答から再試行、search、read、根拠付き回答まで進み、再試行は一度に限る。

実モデル比較はローカルにAPI認証がなく未実施。途中まで接続できた本番SSHも、その後timeout/No route to hostとなった。共有Chrome MCPも127.0.0.1:9222へのECONNREFUSEDを確認。本番serviceへの変更は行っていない。

## 反映時の引継ぎ

作業記録・元の4ファイル・検証ログ・差分は `/root/dev/tmp/vex-research-fix-v68wzy7t/`。`production-edits.json` は通常プロンプトの文字列置換と新lookupを保持し、`verification.json` は検証結果とSHAを保持する。

最後に読めた本番は `root@192.168.0.117` の `sakana.service`、releaseは `/root/sakana/releases/20261211T121317Z-vex-prompt.Wy9lCI`。接続復旧後も現行ExecStartを再取得する。本番promptとローカルの変更前promptのSHAは異なっているため、dirty checkoutを丸ごと載せず、現行releaseを基底に本件の文字列変更とlookupだけを適用する。

元drop-inを保存し、変更箇所が2ソースだけであること、型・prompt・lookupを確認してから切り替える。実モデル比較は合成資料・隔離DBで行い、Discordへテスト投稿しない。切替後は新releaseのExecStart、active/running、新しいInvocationIDのDiscord readyを確認する。
