# Lexernel

Lexernel（レクサーネル）は、統治の権限、判断、執行、法改正の手続きを、実行可能なコードとして定義するソフトウェアです。

このリポジトリ `lexernel-bot` は、Lexernel を Discord で運用するための Bot です。

## 構成

- **`constitution/`** — 憲法カーネル（Tier 3・完全閉包：外部 / `laws/` / `host/` への import 0 件）。憲法条文・権限分離表・実行時 Capability プロキシ・隔離 `H_old` 門番・静的セキュリティゲート。
- **`laws/`** — 議会が自己改正できる実行可能な法と社会実装（Tier 1 / Tier 2）。
  - `laws/democracy/` — コンテキスト民主主義（1人1票、無バイアス事実圧縮 `C(u)`、独立影響ブリーフ＋Jev 3択連続確率開票）。
  - `laws/governance/` — 自律型議会（基本方針の永続化・隔離開発環境での実装・提出）、独立裁判所（パッチ違憲審査・市民申立て審理）、コミュニティ白書・時代史編纂。
  - `laws/police/` — リアルタイム保護・30分巡回パトロール・可逆的ロール制裁（`刑務所` / `終身刑`）・公開裁判＆DM/Web 異議申し立て（ネイティブ BAN/Kick/Prune/Timeout は物理層・憲法・静的ゲートで 3 層禁止）。
  - `laws/society/` — 各社会機能（Archive・Community-Life・Vex ちゃん・Web ポータル）の法宣言・ポリシー・コマンド定義・`LAW.md` のみ。
- **`engines/`** — Vex ちゃん・アーカイブ検索・感情解析などの低レベル実行エンジン基盤（AI パッチ保護対象、`laws/society/` からポリシー制御される）。
- **`worker/`** — Cloudflare Workers＋D1 で動く公開統治コンソール（議会・裁判所・コンテキスト・白書・Git 稼働コード閲覧、厳格 CSP）。
- **`host/`**＋**`config.ts`** — AI パッチによる改変を永久禁止した物理層（Watchdog A/B スロット切替・`H_old` 隔離検証・HMAC 署名・OS 権限降格・Discord/AI 物理ブリッジ・日次予算上限）。
- **`tests/`**・**`scripts/`** — 憲法・Watchdog・民主主義・セキュリティ・社会機能の回帰テスト群。
- **`deploy/sakana-watchdog.service`** — 本番用 Watchdog systemd ユニット。

## 開発・検証

```bash
npm run check:polity
npm run precheck
```

## 起動

```bash
npm run start:watchdog
```
