# Vex の RAG 切替

`/agentrag status` でサーバーの状態を確認できる。サーバー管理権限または `ARCHIVE_ADMIN_USERS` に登録された人は `/agentrag off` と `/agentrag on` で切り替えられる。設定はサーバーごとに SQLite に保存され、再起動後も残る。

OFF では記事の自動想起、記憶ツール、意味検索をエージェントに渡さない。返答には直近の会話と、閲覧権限で絞った元ログの `search` / `read` を使える。記憶の構築ジョブや保存済みデータは停止・削除しない。切替中の実行は設定の変更を検知して失効し、旧状態のチェックポイントを再利用しない。

設定行がまだないサーバーは `AGENT_RAG_ENABLED` に従う。未指定時は従来互換で ON、`0` で OFF。サーバーに保存した設定が環境変数より優先する。

## 2026-12-13 の稼働状態

- 対象 guild: `1255359848644608035`。`sakana.service` に `AGENT_RAG_ENABLED=0` を設定。対象 guild の保存済み設定行はなく、OFF の既定が適用される。
- 稼働リリース: `/root/sakana/releases/20261213T105542Z-vex-rag-off.QfPzXc`。直前のリリースをコピーし、RAG 切替に関わるファイルだけを更新した。
- `/agentrag` は新しい global command として単独登録した。既存コマンドの一括登録は行っていない。
- 現行リリースを基にした候補で `tsc --noEmit`、`check-agent-rag.mjs`、`check-agent-rag-tools.mjs` が通った。稼働ログには新しい起動の `Logged in as` を確認した。実際の人間の依頼による回答品質は未検証。

切戻しは `/etc/systemd/system/sakana.service.d/91-vex-rag-off.conf` を外して `systemctl daemon-reload` と `systemctl restart sakana.service` を行う。直前のリリースは `/root/sakana/releases/20261211T121317Z-vex-prompt.Wy9lCI`。Discord に登録した `/agentrag` はサービス切戻しとは別に扱う。
