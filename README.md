# Lexernel Bot

**Discord でルールを読み、話し合い、改正し、適用するための自己ホスト型 Bot です。** Lexernel（レクサーネル）では、何が禁止されるかに加えて、誰が調査できるか、どんな処分を選べるか、Bot 自身をどう変えるかもコードで定めます。

参加者は `/rules` から始められます。Web サイト、個人の方針登録、DM での手続きは不要です。運営者はサーバーごとに Bot と保存先を用意します。

[導入](#導入) · [初期ルール](#初期ルール) · [施行履歴](#施行履歴) · [運用と更新](docs/operations.md) · [開発](#開発)

## 導入

Git、Node.js 24、npm を用意します。Linux を推奨します。まずはテスト用の Discord サーバーで試してください。Web の設定は不要です。

```sh
git clone https://github.com/tako0614/lexernel-bot.git
cd lexernel-bot
npm ci --omit=dev
npm run health
```

`"ok":true` と `"trippedDomains":[]` が出れば Bot 本体の読み込みは成功です。ここまではトークン不要で、Discord に接続しません。SQLite のネイティブ依存をビルドする環境では Python 3、make、C++ コンパイラが必要になる場合があります。

1. [Discord Developer Portal](https://discord.com/developers/applications) でアプリを作り、Bot トークンを用意します。Bot の **Server Members Intent** と **Message Content Intent** を有効にします。
2. `bot` と `applications.commands` を選んでテスト用サーバーに追加します。最初に使うチャンネルで閲覧、履歴の閲覧、送信、埋め込みリンクを許可します。管理者権限を一括で与える必要はありません。
3. Discord の開発者モードで対象サーバーの ID をコピーし、次のコマンドでトークンとサーバー ID を入力します。Application ID は通常起動時に自動取得できます。AI キーは後から追加できます。

```sh
npm run setup
npm run doctor
npm start
```

起動すると対象サーバーにコマンドを同期します。Discord で **`/rules` → 「判断基準と対象外」 → 条文を選択** と進み、判断基準と処分の範囲を確認してください。`/rules` の既定の表示先は本人だけです。停止は Ctrl+C です。

`setup` は既存の `.env` を上書きしません。非対話環境では空のひな形を作るので、`DISCORD_TOKEN` と `DISCORD_GUILD_ID` を設定してください。`doctor` はファイルを検査します。トークンの有効性、Bot の実際の権限、モデルの利用可否は接続時に確認してください。[設定項目の一覧](.env.example)

> **初期状態でも、発言の記録、審査、Discord への通知は動きます。** `POLITY_POLICE_DRY_RUN=1` が止めるのは削除、処分ロール付与、通話切断です。AI を設定すると発言や添付資料などが外部に送られ、料金が発生し得ます。利用者に処理範囲を説明し、読み取ってよいチャンネルだけを Bot に許可してください。AI キーがない場合、AI を使う調査・審査・立案は利用できません。

## 初期ルール

| Discord でやりたいこと | 操作 |
| --- | --- |
| ルール、例外、処分の範囲を知る | `/rules` → 条文を選び「検知と処分の基準」 |
| 投稿を通報する | 対象の投稿に「@通報」と返信するか、投稿メニューの「このメッセージを通報」を使う |
| 弁明や異議を出す | 裁判所の該当案件のボタンを使う |
| 変更を提案・確認する | `/rules` の「議案を見る」や、設定された話し合いのスレッドを使う |
| 見直しの進行を確認する | 管理者用の `/govern` を使う |

初期の5項目は法令遵守、危険行為、会話の妨害、Bot の不正操作、宣伝です。「かんたんルール」は要約です。[行為規範](laws/conduct/LAW.md)と[条文の定義](laws/conduct/index.ts)で各違反の要件、対象外、一時制限、量刑を確認できます。相談や SOS は保護します。侮辱などの親告は宛先本人が明示的に裁判を求める場合に限ります。新設された禁止や重い処分を以前の投稿に遡って適用しません。

## 施行履歴

正式運用では **施行した Git コミットの対象ソース全体が、その時点の法** です。ある条文を定めたコミットが A、その後に調査手続きを改めたコミットが B なら、B の期間中の投稿には条文の由来 A と当時の法全体 B が記録されます。後から C に改正しても、投稿時点は変わりません。B に戻す場合も新たな施行として記録します。

| 起動方法 | 利用範囲 |
| --- | --- |
| `npm start` | Discord での通常利用。条文ごとの適用開始を SQLite に記録。開発中の HEAD は正式な施行履歴に入りません。 |
| `npm run start:watchdog` | Git と分離した実行環境での自律改正、署名付き操作、施行履歴、起動失敗時の復元。[準備手順](docs/operations.md)が必要です。 |

Watchdog では Discord のルール詳細に直近5件が表示されます。管理者は `npm run history` で全件を確認できます。過去の時点を指定する例は次のとおりです。

```sh
npm run history -- --at 2026-12-28T09:00:00+09:00
```

[憲法](constitution/charter.ts)が目的と権限を定め、[改正対象の定義](constitution/source-scope.ts)がソースと秘密情報・運用データを区別します。`constitution/`、`host/`、`engines/` は憲法の一部です。`laws/` には行為規範、警察、裁判、話し合い、社会機能があり、[Web](worker/README.md) も改正対象です。

[民意評価](laws/democracy/LAW.md)では直近30日の公開発言者について、原文と改正案を個別に照合します。一人につき 0〜100% の適合度を一つ求め、全員を等しく重み付けして平均します。基盤の変更には、現行法による審査、テスト、平均適合度 50% 超、24時間の投票と Observer の賛成多数などが必要です。制限法と憲法改正は、異なる Observer が2人以上賛成し反対を上回ると先行適用します。元の締切まで変更を受け付け、反対多数なら取り消します。憲法改正は締切時に同数でも取り消します。

定期審議は既定で12時間ごとです。独立した課題は最大6件ずつ起草・検証し、それぞれ審査と投票を同時に進めます。施行や取消で現行法が変わった場合は、古い審査や票を流用しません。進捗は Discord の `/govern status` で確認できます。

## 開発

```sh
npm ci
npm ci --prefix worker
npm run typecheck
npm run check:polity
```

自律改正の試験には Linux、Git、Python 3、ユーザー名前空間を利用できる Bubblewrap（`/usr/bin/bwrap`）が必要です。実データや秘密値のない検証用コピーで実行してください。

[運用・復旧・テストの詳細](docs/operations.md) · [民意評価と費用の検証](docs/context-democracy-implementation.md) · [MIT License](LICENSE)
