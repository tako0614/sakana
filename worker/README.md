# Lexernel Web（任意）

Discord だけで使う場合、Worker、D1、Web ログインの設定は不要です。Web は Bot から同期したルール、議案、裁判、コードなどを閲覧する追加の窓口です。Git の開発履歴には未施行の変更も含まれます。法の施行順は [Watchdog の記録](../docs/operations.md) で確認します。

## 別の環境に設置する場合

自分のアカウント、公開先、D1 を確認してから作業してください。設定例は以下です。`database_id` とサーバー ID は置き換えてください。

```json
{
  "name": "lexernel-web",
  "main": "src/index.js",
  "compatibility_date": "2026-08-13",
  "d1_databases": [{
    "binding": "LAWS",
    "database_name": "lexernel-web",
    "database_id": "YOUR_D1_ID",
    "migrations_dir": "migrations"
  }],
  "vars": { "POLITY_ALLOWED_GUILD_IDS": "YOUR_GUILD_ID" }
}
```

`worker/` で `npm ci` を実行し、設定を `wrangler.jsonc` として保存します。`npm run migrate:local` と `npm run dev` はローカル検証用です。`npm run migrate` はリモートの D1 を更新し、`npm run deploy` は Web を公開します。

- Bot と Worker の両方に同じ `GOVERNANCE_LAW_API_TOKEN` を秘密値として設定します。Bot 側の `GOVERNANCE_LAW_API_URL` に同期先を指定します。
- Discord ログインを使う場合は Worker に `DISCORD_CLIENT_ID`、`DISCORD_CLIENT_SECRET`、専用の `SESSION_SECRET` を設定します。秘密値をリポジトリに保存しないでください。
- 実データを同期する前に、未ログイン、一般メンバー、管理者のそれぞれで公開範囲を検証してください。試験用サーバーと本番は D1 と秘密値を分けます。
