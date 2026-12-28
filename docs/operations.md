# Lexernel の運用

[導入に戻る](../README.md) · [行為規範](../laws/conduct/LAW.md) · [民意評価](context-democracy-implementation.md)

## Discord の準備

最初は実執行を停止し、テスト用サーバーで一般参加者と管理者の両方から表示を確認します。必要な機能だけにチャンネルを割り当ててください。設定を変更したら再起動します。

| 設定 | 用途 |
| --- | --- |
| `POLITY_RULES_CHANNEL_ID` | かんたんルールの案内を同じ投稿で更新 |
| `POLITY_PARLIAMENT_CHANNEL_ID` | 話し合い。スレッドを作成し、返信できる権限を確認 |
| `POLITY_VOTE_CHANNEL_ID`、`POLITY_OBSERVER_ROLE_ID` | 採決の案内と人間による承認・拒否 |
| `POLITY_COURT_CHANNEL_ID` | 裁判、弁明、異議の受付 |
| `POLITY_RECORD_CHANNEL_ID`、`POLITY_INTERNAL_CHANNEL_ID` | 記録と内部運用。閲覧者を確認 |
| `POLITY_PROMO_CHANNEL_ID` | 宣伝先。指定しなければ専用チャンネルへ誘導しない |

`POLITY_POLICE_DRY_RUN=0` は実際に投稿削除、制限ロール付与、通話切断を行える設定です。対象を1サーバーに絞り、裁判所と `POLITY_ARREST_SANCTION_ROLE_ID`（仮拘束）、`POLITY_MUTE_SANCTION_ROLE_ID`（有期）、`POLITY_BAN_SANCTION_ROLE_ID`（無期限）を指定します。3つは Bot より下に置き、管理権限のない異なるロールを使います。チャンネルごとの拒否設定と、制限中も裁判所で弁明できることをテストしてください。実行する操作に合わせてロール管理、メッセージ管理、メンバーの移動などの権限を確認します。無期限隔離もロールによる制限です。

AI の既定は OpenAI です。`OPENAI_API_KEY` と、構成で指定されたモデルへの利用権が必要です。OpenRouter を使う構成では `SAKANA_AI_PROVIDER=openrouter` と `OPENROUTER_API_KEY` を指定します。OpenAI の利用額は記録されますが、Bot 内の日次予算で停止しません。課金とモデルの利用条件を確認してください。画像の確認に加え GIF・動画の代表フレーム抽出には FFmpeg が必要です。全フレームや音声を確認できるとは限りません。

## 正式な施行を管理する

`npm start` は通常起動です。自律改正を有効にする場合は、独立した Linux 環境で次の準備をします。Watchdog は強い権限を持ちます。起動元のコードと依存関係を事前に確認し、Bot 用のユーザーから書き換えられないようにしてください。

1. Git、tar、Node.js 24、npm、Python 3、`/usr/bin/bwrap` とユーザー名前空間を用意します。Bot 用の非特権ユーザー（例 `polity-runtime`）を用意します。
2. [導入手順](../README.md#導入)で clone したリポジトリを使います。`git status --short` で未コミットの変更を、`git rev-parse HEAD` で初期法にするコミットを確認します。既存サーバーでは元の Git 履歴と Watchdog の状態を引き継いでください。
3. `npm ci`、`npm ci --prefix worker`、`npm run check:polity` を検証用の環境で実行します。Bot ユーザーに Node.js、ソース、依存関係とスロットの読み取り、親ディレクトリの通過、データ用ディレクトリの読み書きを許可します。署名鍵と管理用の設定は監督者だけが読めるようにします。
4. `setup` で作った設定に以下の項目を追加または上書きします。例のパスは実環境に合わせます。Bot のトークン、対象サーバー ID に加えて `DISCORD_CLIENT_ID` を指定します。`POLITY_RUNTIME_ROOT` はサーバーごとに独立させ、データはスロットの外に置きます。

```dotenv
POLITY_RUNTIME_USER=polity-runtime
POLITY_REPO_DIR=/opt/lexernel
POLITY_RUNTIME_ROOT=/var/lib/lexernel/runtime
POLITY_SIGNING_KEY_PATH=/var/lib/lexernel/keys/signing.key
POLITY_DB_PATH=/var/lib/lexernel/data/polity.sqlite
DATABASE_PATH=/var/lib/lexernel/data/database.sqlite
ARCHIVE_DB_PATH=/var/lib/lexernel/data/archive.sqlite
AGENT_RUNTIME_PATH=/var/lib/lexernel/data/agents.sqlite
MEMORY_DB_PATH=/var/lib/lexernel/data/memory.sqlite
```

5. 通常起動の Bot を止めます。親プロセスを root で `npm run start:watchdog` により起動します。初回は指定リポジトリの HEAD を初期法とし、次回から `state.json` の稼働スロットを再開します。子プロセスは別ユーザーで実行します。ログの `kind=ready` とコミット、`npm run history` の末尾、Discord の `/rules` で確認します。120秒以内に起動確認が取れず、直前のバージョンがある場合は復元処理が走ります。

## 記録の読み方

`npm run history` は Watchdog の状態を読みます。`--state` で別の保存先を選択できます。機械処理の例は `npm run --silent history -- --json --state /var/lib/lexernel/runtime/state.json` です。`--at` にはタイムゾーン付きの日時を指定します。該当記録なしは終了値 2、読取失敗・不整合は 1 です。履歴の連続する2つのコミットを `git diff 変更前 変更後` で比較できます。復元を含むため Git の親子関係と施行順が異なる場合があります。

- `sequence` が施行順、`atMs` が切り替えの記録時刻です。採決時刻や Git の作成日を、投稿への適用開始として代用しません。`kind=ready` は実際の起動確認です。
- 移行前の履歴は推測しません。`legacy_snapshot` は新しい Watchdog が初めて観測した時点を示します。投稿日時の履歴が欠けている場合や、当時の条文と現行の判断基準が一致せず適用を確認できない場合、新たな処分には進みません。過去のコードを起動して自動再審する機能はありません。
- `state.json` は運用情報を含みます。公開には履歴コマンドの出力を使い、ファイルごとの公開は避けてください。Git の保持用参照は `refs/polity-enactments/` 以下にあります。

## 更新・復旧

旧環境で固定パスを使っていた場合は、更新前に DB、Git、実行ディレクトリ、鍵の絶対パスを明示してください。従来の配置に限り一時的に `POLITY_LEGACY_PATHS=1` でも引き継げます。

更新前に停止し、`.env`、鍵、SQLite 一式（WAL を含む）、`POLITY_RUNTIME_ROOT`、Git リポジトリと保持用参照を同じ時点で別の保護された場所にバックアップします。通常の clone だけでは独自の参照を移せません。再起動前に対象サーバーと DB の保存先を確認してください。空の DB では過去の施行日を引き継げません。

通常起動の更新では `git fetch origin` で変更を取得し、`git diff HEAD..@{upstream}` で内容を確認します。ローカルの変更を保全したうえで `git pull --ff-only`、`npm ci --omit=dev`、`npm run health`、`npm run doctor` を順に実行して再起動します。Watchdog では稼働中のスロットを直接編集せず、改正手続きを使います。親プロセス自体の更新、公開ミラーの同期、Web の配備は個別に確認します。復旧時は Git と状態、データを一緒に戻し、履歴と稼働コミットを照合してから再開します。

## 検証と費用

`npm run check:polity` では隔離 Git、模擬の時計・AI・投票を使って改正、拒否権、起動失敗時の復元を検証します。`npm run estimate:ballot -- --people 100 --proposals 30` は実データや API を使わず個人評価の費用を試算します。`npm run compare:mandates -- tests/fixtures/mandate-replay.json` は同一の資料を用いた比較用です。詳細は[民意評価の実装と検証](context-democracy-implementation.md)を参照してください。

## 共通開発と施行

Lexernel と evex の共通変更は、両リポジトリの `shared/parallel-governance` に同じコミットを公開します。公開後に両方のブランチの SHA を照合します。運用設定、署名鍵、投票記録は各環境で管理します。

開発ブランチへの反映だけでは本番の法は変わりません。施行中の版を基点に審査し、先行案の施行で基点が変わった案は新しい基点で再検証します。先行適用には対応する Watchdog の起動も必要です。旧 Watchdog では通常の締切まで待ちます。
