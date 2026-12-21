import type { Session } from '../wiki/types.ts';
import { renderDependencyGraphSvg, type ModuleGraphNode } from './layout.ts';
import { esc, formatJst, renderSafeMarkdown } from './security.ts';

export interface CharterMeta {
  readonly version: string;
  readonly activeCommit?: string;
  readonly canonicalLawModel?: { readonly provider: string; readonly model: string };
  readonly maxCitizenContextChars?: number;
  readonly articles?: readonly { readonly article: number; readonly title: string; readonly text: string }[];
  readonly markdown?: string;
}

export interface RuleSpecView {
  readonly ruleCode: string;
  readonly domain: string;
  readonly title: string;
  readonly summary: string;
  readonly severity: 'low' | 'medium' | 'high';
  readonly detectionMode: string;
  readonly prohibitedBehaviors: readonly string[];
  readonly protectedBoundaries: readonly string[];
  readonly enforcementLadder: readonly string[];
  readonly liveParameters: Record<string, string | number | boolean>;
}

export interface LawModuleMeta {
  readonly domain: string;
  readonly category: 'organ' | 'society' | 'rule';
  readonly title: string;
  readonly version: string;
  readonly tier?: string;
  readonly statuteSummary: string;
  readonly capabilities: readonly string[];
  readonly dependsOn?: readonly string[];
  readonly schedules?: readonly { readonly id: string; readonly intervalMs: number }[];
  readonly health?: string;
  readonly ruleSpec?: RuleSpecView | null;
  readonly lawMd?: string;
}

export interface TelemetryMeta {
  readonly activeCommit?: string;
  readonly loadedDomains?: number;
  readonly trippedDomains?: readonly string[];
  readonly caseStats?: readonly { readonly ruleId: string; readonly status: string; readonly count: number }[];
  readonly contextStats?: { readonly humanCount: number; readonly autoDraftCount: number; readonly deletedUnknownCount: number };
  readonly aiLedger?: readonly {
    readonly role: string;
    readonly provider: string;
    readonly model: string;
    readonly calls: number;
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly estimatedUsd: number;
  }[];
  readonly subPolities?: readonly {
    readonly subPolityId: string;
    readonly title: string;
    readonly scopeChannelIds: readonly string[];
    readonly grantedCapabilities: readonly string[];
    readonly status: string;
    readonly createdAtMs: number;
  }[];
}

export interface CodeFileRow {
  readonly path: string;
  readonly commit_sha: string;
  readonly tier: string;
  readonly sha256: string;
  readonly size_bytes: number;
  readonly content: string;
  readonly updated_at_ms: number;
}

export interface ProposalRow {
  readonly proposal_id: string;
  readonly tier: string;
  readonly status: string;
  readonly title: string;
  readonly summary: string;
  readonly base_commit: string;
  readonly candidate_commit: string | null;
  readonly diff_text: string;
  readonly changed_files_json: string;
  readonly test_passed: number;
  readonly test_summary: string;
  readonly court_approved: number;
  readonly court_notes: string;
  readonly social_score_json: string;
  readonly tally_json: string;
  readonly created_at_ms: number;
  readonly updated_at_ms: number;
}

export interface ChronicleRow {
  readonly doc_key: string;
  readonly kind: string;
  readonly title: string;
  readonly content_md: string;
  readonly version: number;
  readonly updated_at_ms: number;
}

export interface AuditRow {
  readonly seq: number;
  readonly guild_id: string | null;
  readonly created_at_ms: number;
  readonly event_type: string;
  readonly old_commit: string | null;
  readonly new_commit: string | null;
  readonly payload_json: string;
  readonly prev_hash: string;
  readonly entry_hash: string;
}

export interface CitizenEvalRow {
  readonly proposal_id: string;
  readonly score: number;
  readonly reason: string;
  readonly overridden_by_human: number;
  readonly updated_at_ms: number;
  readonly proposal_title?: string;
}

function tierBadge(tier: string): string {
  const label =
    tier === 'constitutional'
      ? 'Tier 3 憲法'
      : tier === 'restricted'
        ? 'Tier 2 制限法'
        : tier === 'forbidden'
          ? '改変禁止'
          : 'Tier 1 通常法';
  return `<span class="badge badge-${esc(tier)}">${label}</span>`;
}

function renderDiffLines(diffText: string): string {
  const lines = String(diffText || '(差分なし)').split('\n');
  return `<div class="diff-box">${lines
    .map((line) => {
      let cls = 'diff-line';
      if (line.startsWith('+') && !line.startsWith('+++')) cls += ' diff-add';
      else if (line.startsWith('-') && !line.startsWith('---')) cls += ' diff-del';
      else if (line.startsWith('@@') || line.startsWith('diff --git')) cls += ' diff-hunk';
      return `<div class="${cls}">${esc(line)}</div>`;
    })
    .join('')}</div>`;
}

export function renderDashboardView(input: {
  readonly guildId: string;
  readonly charter: CharterMeta | null;
  readonly modules: readonly LawModuleMeta[];
  readonly telemetry: TelemetryMeta | null;
  readonly recentProposals: readonly ProposalRow[];
  readonly codeFileCount: number;
  readonly auditCount: number;
}): string {
  const base = `/${esc(input.guildId)}`;
  const activeCommit = input.charter?.activeCommit ?? input.telemetry?.activeCommit ?? 'genesis';
  const modelLabel = input.charter?.canonicalLawModel
    ? `${input.charter.canonicalLawModel.provider}/${input.charter.canonicalLawModel.model}`
    : 'openai/gpt-6-luna';
  const rules = input.modules.filter((m) => m.category === 'rule' && m.ruleSpec);
  const ctxStats = input.telemetry?.contextStats ?? { humanCount: 0, autoDraftCount: 0, deletedUnknownCount: 0 };
  const totalContexts = ctxStats.humanCount + ctxStats.autoDraftCount;
  const subPolities = input.telemetry?.subPolities ?? [];
  const aiLedger = input.telemetry?.aiLedger ?? [];
  const totalUsd = aiLedger.reduce((acc, r) => acc + Number(r.estimatedUsd ?? 0), 0);

  const graphNodes: ModuleGraphNode[] = input.modules.map((m) => ({
    domain: m.domain,
    category: m.category,
    title: m.title,
    dependsOn: m.dependsOn ?? [],
    health: m.health ?? 'healthy',
  }));

  const articlesHtml = (input.charter?.articles ?? [])
    .map(
      (a) => `<div class="card" style="margin-bottom:10px;padding:13px 15px">
        <div style="font-weight:700;margin-bottom:4px">第${a.article}条（${esc(a.title)}）</div>
        <div class="muted" style="color:var(--text)">${esc(a.text)}</div>
      </div>`,
    )
    .join('');

  const quickRulesHtml = rules
    .map((m) => {
      const r = m.ruleSpec!;
      return `<a href="${base}/rules#${esc(r.ruleCode)}" class="stat-card" style="display:block;color:inherit">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
          <strong>${esc(r.ruleCode)} ${esc(r.title)}</strong>
          <span class="badge badge-${esc(r.severity)}">${esc(r.severity)}</span>
        </div>
        <div class="stat-sub" style="margin-top:6px">${esc(r.summary)}</div>
      </a>`;
    })
    .join('');

  const proposalsHtml =
    input.recentProposals.length > 0
      ? input.recentProposals
          .map(
            (p) => `<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:9px 0;border-bottom:1px solid var(--border);flex-wrap:wrap">
              <div>
                ${tierBadge(p.tier)} <span class="badge">${esc(p.status)}</span>
                <a href="${base}/proposal/${esc(p.proposal_id)}" style="font-weight:600;margin-left:4px">${esc(p.title)}</a>
              </div>
              <span class="muted">${formatJst(p.created_at_ms)}</span>
            </div>`,
          )
          .join('')
      : '<p class="muted">まだ改正PRは提出されていません。</p>';

  const subPolityHtml =
    subPolities.length > 0
      ? subPolities
          .map(
            (s) => `<div style="padding:8px 0;border-bottom:1px solid var(--border)">
              <strong>${esc(s.title)}</strong> <code>${esc(s.subPolityId)}</code>
              <span class="badge ${s.status === 'active' ? 'badge-ok' : ''}">${esc(s.status)}</span>
              <div class="muted">対象チャンネル: ${s.scopeChannelIds.length}件 / 付与権限: ${esc(s.grantedCapabilities.join(', '))}</div>
            </div>`,
          )
          .join('')
      : '<p class="muted">設置済みのサブ国家はありません（Discord の <code>/subpolity create</code> で設置可能）。</p>';

  const ledgerRows = aiLedger
    .slice(0, 8)
    .map(
      (r) => `<tr>
        <td><code>${esc(r.role)}</code></td>
        <td><code>${esc(r.provider)}/${esc(r.model)}</code></td>
        <td>${r.calls}</td>
        <td>${Number(r.promptTokens).toLocaleString()} / ${Number(r.completionTokens).toLocaleString()}</td>
        <td>$${Number(r.estimatedUsd).toFixed(5)}</td>
      </tr>`,
    )
    .join('');

  return `
    <div class="page-header">
      <div>
        <h1>Sakana Polity OS — 現行国家コンソール</h1>
        <p>このサーバーの法は「自然言語の条文集」ではなく、いま稼働中の Git コミット <code>${esc(activeCommit.slice(0, 12))}</code> のコードと単一の正本AI重み <code>${esc(modelLabel)}</code> の結合体です。</p>
      </div>
      <div class="form-row" style="margin-top:0">
        <a class="btn btn-primary" href="${base}/rules">🛡️ サーバールール</a>
        <a class="btn" href="${base}/context">✍️ 自分の枠 C(u) を編集</a>
        <a class="btn btn-secondary" href="${base}/code">📄 憲法・法コード</a>
      </div>
    </div>

    <div class="callout">
      <strong>🤖 法律やルールについて質問したいとき：</strong> Discord で <code>@Vexちゃん</code> にそのまま聞いてください（例：「このサーバーのルール教えて」「連投って何件まで大丈夫？」「憲法改正の仕組みは？」）。Vexちゃんは現行稼働コードとルール正本を直接参照して回答します。コマンド <code>/rules</code> や <code>/mycontext</code> も使えます。
    </div>

    <div class="grid-4" style="margin-bottom:18px">
      <div class="stat-card">
        <div class="stat-label">稼働法モジュール</div>
        <div class="stat-val">${input.modules.length}</div>
        <div class="stat-sub">公開コード ${input.codeFileCount} ファイル（2B限定）</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">コンテキスト枠 C(u)</div>
        <div class="stat-val">${totalContexts}</div>
        <div class="stat-sub">本人記述 ${ctxStats.humanCount} / 補助下書き ${ctxStats.autoDraftCount}</div>
      </div>
      <div class="stat-card">
        <div class="stat-label">監査ハッシュ連鎖</div>
        <div class="stat-val">${input.auditCount}</div>
        <div class="stat-sub"><a href="${base}/audit">ブラウザ側 SHA-256 検証 →</a></div>
      </div>
      <div class="stat-card">
        <div class="stat-label">累計AIコスト台帳</div>
        <div class="stat-val">$${totalUsd.toFixed(4)}</div>
        <div class="stat-sub">正本重み: ${esc(modelLabel)}</div>
      </div>
    </div>

    <div class="card">
      <div class="card-title">
        <span>🛡️ 実稼働サーバールール（Code-as-Statute）</span>
        <a class="btn btn-secondary btn-sm" href="${base}/rules">すべての詳細・保護境界を見る →</a>
      </div>
      <div class="grid-2">${quickRulesHtml || '<p class="muted">ルール同期待機中…</p>'}</div>
    </div>

    <div class="card">
      <div class="card-title">
        <span>🕸️ 憲法カーネル & 法モジュール依存関係グラフ（クリックで実コード閲覧）</span>
        <a class="btn btn-secondary btn-sm" href="${base}/code">ファイルツリーを開く →</a>
      </div>
      ${renderDependencyGraphSvg(input.guildId, graphNodes)}
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-title">
          <span>🔀 最近の自己改変 PR</span>
          <a class="muted" href="${base}/proposals">すべて見る →</a>
        </div>
        ${proposalsHtml}
      </div>
      <div class="card">
        <div class="card-title">
          <span>🏛️ 再帰的サブ国家（地方分権）</span>
          <span class="badge">${subPolities.length} 自治体</span>
        </div>
        ${subPolityHtml}
      </div>
    </div>

    <div class="card">
      <div class="card-title">
        <span>📜 現行憲法（Version ${esc(input.charter?.version ?? '1.0.0-genesis')}）</span>
        <a class="btn btn-secondary btn-sm" href="${base}/code/constitution/charter.ts">constitution/charter.ts を読む →</a>
      </div>
      ${articlesHtml || renderSafeMarkdown(input.charter?.markdown ?? '')}
    </div>

    ${
      ledgerRows
        ? `<div class="card">
            <div class="card-title"><span>⚡ AI コスト・利用台帳（役割別）</span></div>
            <table class="data-table">
              <thead><tr><th>役割</th><th>モデル</th><th>呼出</th><th>入力 / 出力 tokens</th><th>推定USD</th></tr></thead>
              <tbody>${ledgerRows}</tbody>
            </table>
          </div>`
        : ''
    }
  `;
}

export function renderRulesView(input: {
  readonly guildId: string;
  readonly modules: readonly LawModuleMeta[];
  readonly telemetry: TelemetryMeta | null;
}): string {
  const base = `/${esc(input.guildId)}`;
  const ruleModules = input.modules
    .filter((m) => m.category === 'rule' && m.ruleSpec)
    .sort((a, b) => (a.ruleSpec?.ruleCode ?? '').localeCompare(b.ruleSpec?.ruleCode ?? ''));
  const caseStats = input.telemetry?.caseStats ?? [];

  const cardsHtml = ruleModules
    .map((m) => {
      const r = m.ruleSpec!;
      const statsForRule = caseStats.filter((c) => c.ruleId === r.domain);
      const totalCases = statsForRule.reduce((acc, s) => acc + Number(s.count ?? 0), 0);
      const acquitted = statsForRule.filter((s) => s.status === 'acquitted').reduce((acc, s) => acc + Number(s.count ?? 0), 0);
      const paramsHtml = Object.entries(r.liveParameters)
        .map(([k, v]) => `<span class="param-pill">${esc(k)}=<strong>${esc(String(v))}</strong></span>`)
        .join('');

      return `<article id="${esc(r.ruleCode)}" class="rule-card sev-${esc(r.severity)}">
        <div class="card-title">
          <span>
            <span class="badge badge-restricted">${esc(r.ruleCode)}</span>
            <span class="badge badge-${esc(r.severity)}">重要度: ${esc(r.severity)}</span>
            <strong>${esc(r.title)}</strong>
          </span>
          <a class="btn btn-secondary btn-sm" href="${base}/code/laws/${esc(r.domain)}/index.ts">実コードを読む (${esc(r.domain)}) →</a>
        </div>
        <p style="margin:6px 0 10px">${esc(r.summary)}</p>
        <div class="rule-split">
          <div class="rule-box prohibit">
            <h4>🚫 禁止・即時保護対象</h4>
            <ul>${r.prohibitedBehaviors.map((b) => `<li>${esc(b)}</li>`).join('')}</ul>
          </div>
          <div class="rule-box protect">
            <h4>✅ 明示的に保護される自由（対象外）</h4>
            <ul>${r.protectedBoundaries.map((b) => `<li>${esc(b)}</li>`).join('')}</ul>
          </div>
        </div>
        <div class="rule-box" style="margin-bottom:10px">
          <h4 style="color:var(--accent)">⚖️ 執行ステップと非公開DM弁明の権利</h4>
          <ul>${r.enforcementLadder.map((s) => `<li>${esc(s)}</li>`).join('')}</ul>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
          <div class="param-pills">${paramsHtml}</div>
          <span class="muted">匿名処理統計: 累計 ${totalCases}件（弁明による解除・無罪 ${acquitted}件）</span>
        </div>
      </article>`;
    })
    .join('');

  return `
    <div class="page-header">
      <div>
        <h1>🛡️ サーバールール（Code-as-Statute 行為規範）</h1>
        <p>ここに表示されているルールとしきい値はすべて、実稼働コード（<code>laws/rules/*</code>）から自動同期されています。ルール変更には <strong>Tier 2（24時間 Observer 事前拒否窓）</strong> が必須です。</p>
      </div>
      <a class="btn btn-secondary" href="${base}/code">コードブラウザへ →</a>
    </div>

    <div class="callout">
      <strong>🔒 非公開保護と対話ガイド：</strong>
      違反検知時の通知・弁明（DM返信）は憲法第6条によりすべて<strong>完全非公開</strong>で行われ、公開チャンネルでの晒し上げは禁止されています。ルールの細かい境界が気になる場合は Discord で <code>@Vexちゃん</code> に聞くか <code>/rules</code> を実行してください。
    </div>

    ${cardsHtml || '<div class="card"><p class="muted">ルールモジュールの同期を待機しています。</p></div>'}
  `;
}

export function renderCodeExplorerView(input: {
  readonly guildId: string;
  readonly files: readonly CodeFileRow[];
  readonly selectedFile: CodeFileRow | null;
  readonly pairedLawMd: string | null;
  readonly moduleMeta: LawModuleMeta | null;
  readonly dependents: readonly string[];
}): string {
  const base = `/${esc(input.guildId)}`;
  const groups: Array<{ title: string; items: CodeFileRow[] }> = [
    { title: 'Constitution Kernel (Tier 3)', items: input.files.filter((f) => f.path.startsWith('constitution/')) },
    { title: 'Laws / Organs (統治機関)', items: input.files.filter((f) => f.path.startsWith('laws/organs/')) },
    { title: 'Laws / Rules (行為規範 Tier 2)', items: input.files.filter((f) => f.path.startsWith('laws/rules/')) },
    { title: 'Laws / Society (社会実装)', items: input.files.filter((f) => f.path.startsWith('laws/society/')) },
    { title: 'Laws / Root', items: input.files.filter((f) => f.path.startsWith('laws/') && !f.path.startsWith('laws/organs/') && !f.path.startsWith('laws/rules/') && !f.path.startsWith('laws/society/')) },
  ].filter((g) => g.items.length > 0);

  const sidebarHtml = groups
    .map(
      (g) => `<div class="tree-group-title">${esc(g.title)}</div>${g.items
        .map((f) => {
          const shortName = f.path.replace(/^(?:constitution|laws\/(?:organs|rules|society))\//, '');
          const isActive = input.selectedFile?.path === f.path;
          return `<a class="tree-item${isActive ? ' active' : ''}" href="${base}/code/${esc(f.path)}">
            <span>${esc(shortName)}</span>
          </a>`;
        })
        .join('')}`,
    )
    .join('');

  let mainHtml = '<div class="card"><p class="muted">左のツリーからファイルを選択してください。</p></div>';
  if (input.selectedFile) {
    const f = input.selectedFile;
    const isMd = f.path.endsWith('.md');
    const lang = isMd ? 'md' : 'ts';
    const lines = f.content.split('\n');
    const codeRows = lines
      .map(
        (line, i) => `<tr><td class="ln" id="L${i + 1}">${i + 1}</td><td class="lc" data-lang="${lang}">${esc(line)}</td></tr>`,
      )
      .join('');

    const metaBanner = input.moduleMeta
      ? `<div class="card" style="margin-bottom:14px">
          <div class="card-title">
            <span>${tierBadge(f.tier)} <strong>${esc(input.moduleMeta.title)}</strong> <code>${esc(input.moduleMeta.domain)}</code> v${esc(input.moduleMeta.version)}</span>
            <span class="badge ${input.moduleMeta.health === 'tripped' ? 'badge-high' : 'badge-ok'}">${input.moduleMeta.health === 'tripped' ? '⚠️ 回路遮断中' : '✓ 健全稼働'}</span>
          </div>
          <p style="margin:4px 0 10px">${esc(input.moduleMeta.statuteSummary)}</p>
          <div class="muted">
            <strong>付与権限 (Capabilities):</strong> ${input.moduleMeta.capabilities.map((c) => `<code>${esc(c)}</code>`).join(' ')}
          </div>
          ${
            (input.moduleMeta.dependsOn?.length ?? 0) > 0
              ? `<div class="muted" style="margin-top:6px"><strong>依存先:</strong> ${input.moduleMeta.dependsOn!.map((d) => `<a href="${base}/code/laws/${esc(d)}/index.ts"><code>${esc(d)}</code></a>`).join(' ')}</div>`
              : ''
          }
          ${
            input.dependents.length > 0
              ? `<div class="muted" style="margin-top:6px"><strong>被依存（この法を使う機関）:</strong> ${input.dependents.map((d) => `<a href="${base}/code/laws/${esc(d)}/index.ts"><code>${esc(d)}</code></a>`).join(' ')}</div>`
              : ''
          }
        </div>`
      : '';

    const hasDual = Boolean(input.pairedLawMd && !isMd);
    const dualTabsHtml = hasDual
      ? `<div class="dual-tabs" role="tablist">
          <button type="button" class="dual-tab active" data-dual="split">並べて表示 (LAW.md × Code)</button>
          <button type="button" class="dual-tab" data-dual="code">コードのみ</button>
          <button type="button" class="dual-tab" data-dual="md">要約のみ</button>
        </div>`
      : '';

    mainHtml = `
      ${metaBanner}
      <div class="code-shell">
        <div class="code-toolbar">
          <div>
            ${tierBadge(f.tier)} <code>${esc(f.path)}</code>
            <span class="muted" style="margin-left:8px">${lines.length}行 · ${(f.size_bytes / 1024).toFixed(1)} KB · sha256 <code>${esc(f.sha256.slice(0, 12))}</code></span>
          </div>
          ${dualTabsHtml}
        </div>
        <div id="dual-pane" class="dual-pane${hasDual ? ' split' : ''}">
          ${hasDual ? `<div id="dual-md" class="dual-md prose">${renderSafeMarkdown(input.pairedLawMd!)}</div>` : ''}
          <div id="dual-code" class="code-scroll">
            ${
              isMd
                ? `<div class="prose" style="padding:14px 20px">${renderSafeMarkdown(f.content)}</div>`
                : `<table class="code-table"><tbody>${codeRows}</tbody></table>`
            }
          </div>
        </div>
      </div>
    `;
  }

  return `
    <div class="page-header">
      <div>
        <h1>📄 憲法・法コードブラウザ（Live Codebase）</h1>
        <p>現在本番を動かしている <code>constitution/**</code>（Tier 3）および <code>laws/**</code>（Tier 2/1）の実ソースコードをそのまま閲覧できます（<code>host/**</code> 物理層は 2B ポリシーにより非公開）。</p>
      </div>
    </div>
    <div class="explorer-layout">
      <aside class="tree-sidebar" aria-label="公開法ファイル一覧">${sidebarHtml || '<p class="muted">コード同期待機中…</p>'}</aside>
      <section>${mainHtml}</section>
    </div>
  `;
}

export function renderProposalsListView(input: { readonly guildId: string; readonly proposals: readonly ProposalRow[] }): string {
  const base = `/${esc(input.guildId)}`;
  const rowsHtml =
    input.proposals.length > 0
      ? input.proposals
          .map((p) => {
            const files = JSON.parse(p.changed_files_json || '[]') as string[];
            const score = JSON.parse(p.social_score_json || '{}') as { meanScore?: number; supportCount?: number; opposeCount?: number; severeHarmCount?: number };
            const tally = JSON.parse(p.tally_json || '{}') as { approve?: number; reject?: number };
            return `<article class="card">
              <div class="card-title">
                <span>
                  ${tierBadge(p.tier)}
                  <span class="badge">${esc(p.status)}</span>
                  <a href="${base}/proposal/${esc(p.proposal_id)}" style="margin-left:4px">${esc(p.title)}</a>
                </span>
                <span class="muted">${formatJst(p.created_at_ms)}</span>
              </div>
              <p style="margin:4px 0 10px">${esc(p.summary)}</p>
              <div class="muted" style="display:flex;gap:14px;flex-wrap:wrap">
                <span>テスト: <strong>${p.test_passed ? '✓ PASS' : '✗ FAIL'}</strong></span>
                <span>裁判所: <strong>${p.court_approved ? '✓ 適合' : '✗ 却下'}</strong></span>
                <span>市民評価平均: <strong>${score.meanScore ?? '—'}</strong> (+${score.supportCount ?? 0}/-${score.opposeCount ?? 0}, 地雷:${score.severeHarmCount ?? 0})</span>
                <span>Observer: 賛成 <strong>${tally.approve ?? 0}</strong> / 反対 <strong>${tally.reject ?? 0}</strong></span>
                <span>変更: ${files.map((f) => `<code>${esc(f)}</code>`).join(' ') || '—'}</span>
              </div>
            </article>`;
          })
          .join('')
      : '<div class="card"><p class="muted">まだ改正PRは提出されていません。</p></div>';

  return `
    <div class="page-header">
      <div>
        <h1>🔀 自己改変パッチ（Amendments / Pull Requests）</h1>
        <p>議会AIがサンドボックスで起草・自動テスト・市民 <code>{C(u)}</code> 比較・裁判所審査を経たすべての法改正コミット履歴です。</p>
      </div>
    </div>
    ${rowsHtml}
  `;
}

export function renderProposalDetailView(input: {
  readonly guildId: string;
  readonly proposal: ProposalRow;
  readonly session: Session | null;
  readonly isObserver: boolean;
  readonly myEval: CitizenEvalRow | null;
  readonly returnTo: string;
}): string {
  const base = `/${esc(input.guildId)}`;
  const p = input.proposal;
  const files = JSON.parse(p.changed_files_json || '[]') as string[];
  const score = JSON.parse(p.social_score_json || '{}') as {
    totalActiveCitizens?: number;
    meanScore?: number;
    supportCount?: number;
    opposeCount?: number;
    neutralCount?: number;
    severeHarmCount?: number;
  };
  const tally = JSON.parse(p.tally_json || '{}') as { approve?: number; reject?: number };
  const totalCit = Math.max(1, Number(score.totalActiveCitizens ?? 0));
  const posPct = Math.round(((score.supportCount ?? 0) / totalCit) * 100);
  const negPct = Math.round(((score.opposeCount ?? 0) / totalCit) * 100);
  const neuPct = Math.max(0, 100 - posPct - negPct);

  const loginUrl = `/auth/login?g=${encodeURIComponent(input.guildId)}&next=${encodeURIComponent(input.returnTo)}`;

  const myEvalPanel = input.session
    ? `<div class="card">
        <div class="card-title"><span>🎯 あなたのコンテキスト枠 C(u) に対するこの改正案の評価</span></div>
        ${
          input.myEval
            ? `<p>現在のスコア: <strong>${input.myEval.score > 0 ? '+' : ''}${input.myEval.score}</strong> ${input.myEval.overridden_by_human ? '<span class="badge badge-ok">本人直接上書き済</span>' : '<span class="badge">AI自動評価</span>'}<br><span class="muted">理由: ${esc(input.myEval.reason)}</span></p>`
            : '<p class="muted">この改正案に対するあなた個人の評価記録はまだありません。直接スコアを上書き指定できます。</p>'
        }
        <form method="POST" action="${base}/proposal/${esc(p.proposal_id)}/override">
          <div class="form-row">
            <select name="score" style="max-width:260px">
              <option value="2">+2（強く賛成・望む方向）</option>
              <option value="1">+1（賛成寄り）</option>
              <option value="0" selected>0（中立・どちらでもない）</option>
              <option value="-1">-1（反対寄り）</option>
              <option value="-2">-2（深刻な不利益・絶対反対）</option>
            </select>
            <input type="text" name="reason" placeholder="理由（任意・300字以内）" maxlength="300" style="flex:1;min-width:200px">
            <button type="submit" class="btn btn-primary">本人スコアを上書き送信</button>
          </div>
        </form>
      </div>`
    : `<div class="callout">Discordで <a href="${esc(loginUrl)}">ログイン</a> すると、あなたの <code>C(u)</code> に対する個別評価の確認と直接スコア上書き（人間オーバーライド）ができます。</div>`;

  const observerPanel =
    input.session && input.isObserver
      ? `<div class="card" style="border-color:var(--amber)">
          <div class="card-title"><span>⚖️ Observer 多数決ブレーキ（HMAC署名付き・サーバー側ロール再検証）</span></div>
          <p class="muted">現在の集計: 賛成 <strong>${tally.approve ?? 0}</strong> / 反対 <strong>${tally.reject ?? 0}</strong>（${p.tier === 'constitutional' ? '憲法改正は明示的多数決 賛成 > 反対 が必須' : '反対 > 賛成 で却下/ロールバック、無投票は可決'}）</p>
          <form method="POST" action="${base}/proposal/${esc(p.proposal_id)}/vote" class="form-row">
            <button type="submit" name="choice" value="approve" class="btn">✓ 賛成 / 維持</button>
            <button type="submit" name="choice" value="reject" class="btn btn-danger">✕ 反対（拒否）</button>
            <button type="submit" name="choice" value="rollback" class="btn btn-secondary">↩ 事後ロールバック要求</button>
          </form>
        </div>`
      : '';

  return `
    <div class="page-header">
      <div>
        <div style="margin-bottom:6px">${tierBadge(p.tier)} <span class="badge">${esc(p.status)}</span> <code>${esc(p.proposal_id)}</code></div>
        <h1>${esc(p.title)}</h1>
        <p>${esc(p.summary)}</p>
      </div>
      <a class="btn btn-secondary" href="${base}/proposals">← 改正PR一覧へ</a>
    </div>

    <div class="stepper">
      <div class="step done"><strong>1. コード起草</strong><code>${esc((p.base_commit || '').slice(0, 8))} → ${esc((p.candidate_commit || 'pending').slice(0, 8))}</code></div>
      <div class="step ${p.test_passed ? 'done' : 'fail'}"><strong>2. 静的検査 & 自動テスト</strong>${p.test_passed ? 'PASS (tsc + boot + security)' : 'FAIL'}</div>
      <div class="step ${p.court_approved ? 'done' : 'fail'}"><strong>3. 独立司法審査</strong>${p.court_approved ? '合憲・適合' : '差戻し/却下'}</div>
      <div class="step ${['finalized', 'enacted_post_veto'].includes(p.status) ? 'done' : ''}"><strong>4. H_old 隔離ゲート & ブレーキ</strong>Observer +${tally.approve ?? 0} / -${tally.reject ?? 0}</div>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-title"><span>📊 コンテキスト民主主義 {C(u)} 集計</span></div>
        <div class="muted">平均スコア <strong>${score.meanScore ?? '—'}</strong> / 対象 ${score.totalActiveCitizens ?? 0}枠（賛成 +${score.supportCount ?? 0} · 中立 ${score.neutralCount ?? 0} · 反対 -${score.opposeCount ?? 0} · 深刻不利益 ${score.severeHarmCount ?? 0}）</div>
        <div class="score-bar">
          <div class="score-pos" style="width:${posPct}%"></div>
          <div class="score-neu" style="width:${neuPct}%"></div>
          <div class="score-neg" style="width:${negPct}%"></div>
        </div>
        <div class="muted" style="margin-top:8px">変更ファイル: ${files.map((f) => `<a href="${base}/code/${esc(f)}"><code>${esc(f)}</code></a>`).join(' ') || '—'}</div>
      </div>
      <div class="card">
        <div class="card-title"><span>⚖️ 裁判所審査所見</span></div>
        <p style="margin:4px 0">${esc(p.court_notes || '（審査待ち）')}</p>
        <div class="muted">テスト出力抜粋: <code>${esc((p.test_summary || '').slice(0, 220))}</code></div>
      </div>
    </div>

    ${myEvalPanel}
    ${observerPanel}

    <div class="card">
      <div class="card-title"><span>🔍 実コード差分（Git Diff）</span></div>
      ${renderDiffLines(p.diff_text)}
    </div>
  `;
}

export function renderContextConsoleView(input: {
  readonly guildId: string;
  readonly session: Session | null;
  readonly row: { readonly human_text: string; readonly auto_draft: string; readonly max_chars: number; readonly updated_at_ms: number } | null;
  readonly myEvals: readonly CitizenEvalRow[];
  readonly telemetry: TelemetryMeta | null;
  readonly saved: boolean;
  readonly returnTo: string;
}): string {
  const base = `/${esc(input.guildId)}`;
  const loginUrl = `/auth/login?g=${encodeURIComponent(input.guildId)}&next=${encodeURIComponent(input.returnTo)}`;
  const ctxStats = input.telemetry?.contextStats ?? { humanCount: 0, autoDraftCount: 0, deletedUnknownCount: 0 };

  if (!input.session) {
    return `
      <div class="page-header">
        <div>
          <h1>✍️ コンテキスト民主主義：1人1枠 C(u)</h1>
          <p>すべての市民が等しい最大容量（2,000文字）のコンテキスト枠を持ち、コミュニティの方向性を直接定義できます。</p>
        </div>
      </div>
      <div class="card">
        <p>あなたのコンテキスト枠 <code>C(u)</code> を閲覧・編集・削除するには、Discord でログインしてください。</p>
        <p class="muted">現在のサーバー統計（匿名）: 本人記述 <strong>${ctxStats.humanCount}枠</strong> / 補助自動下書き <strong>${ctxStats.autoDraftCount}枠</strong> / 削除済（未知） <strong>${ctxStats.deletedUnknownCount}枠</strong></p>
        <a class="btn btn-primary" href="${esc(loginUrl)}">Discord でログインして自分の枠を編集</a>
      </div>
    `;
  }

  const maxChars = input.row?.max_chars ?? 2000;
  const humanText = input.row?.human_text ?? '';
  const autoDraft = input.row?.auto_draft ?? '';

  const evalRowsHtml =
    input.myEvals.length > 0
      ? input.myEvals
          .map(
            (e) => `<tr>
              <td><a href="${base}/proposal/${esc(e.proposal_id)}">${esc(e.proposal_title || e.proposal_id)}</a></td>
              <td><strong>${e.score > 0 ? '+' : ''}${e.score}</strong> ${e.overridden_by_human ? '<span class="badge badge-ok">本人上書き</span>' : '<span class="badge">AI評価</span>'}</td>
              <td>${esc(e.reason)}</td>
              <td><a class="btn btn-secondary btn-sm" href="${base}/proposal/${esc(e.proposal_id)}">確認・上書き →</a></td>
            </tr>`,
          )
          .join('')
      : '<tr><td colspan="4" class="muted">まだあなたの C(u) が評価された改正PRはありません。</td></tr>';

  return `
    <div class="page-header">
      <div>
        <h1>✍️ 自分のコンテキスト枠 C(u)</h1>
        <p>ログイン中: <strong>${esc(input.session.name)}</strong>（ID: <code>${esc(input.session.uid)}</code>） — 本人の編集・削除は常に自動下書きに絶対優先します。未記載や削除済みの余白は賛成とみなさず「未知」として扱われます。</p>
      </div>
    </div>

    ${input.saved ? '<div class="verify-banner ok">✓ あなたのコンテキスト枠 C(u) へのHMAC署名付き変更を受理しました（数秒以内にボット本体へ反映されます）。</div>' : ''}

    <div class="card">
      <form method="POST" action="${base}/context">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
          <label for="citizen-context-input"><strong>このサーバーに望む文化・方向性・大事にしたい価値観・避けてほしい制約</strong></label>
          <span id="citizen-context-counter" class="muted">0 / ${maxChars} 文字</span>
        </div>
        <textarea id="citizen-context-input" name="humanText" rows="9" maxlength="${maxChars}" placeholder="例：雑談や技術相談がしやすい自由な空気を守ってほしい。スパムや詐欺だけしっかり止めて、細かい表現規制は最小限がいい。">${esc(humanText)}</textarea>
        <div class="form-row">
          <button type="submit" name="action" value="save" class="btn">💾 保存する（署名送信）</button>
          <button type="submit" name="action" value="delete" class="btn btn-danger">🗑️ 空にする（削除・未知に戻す）</button>
          <span class="muted">最終更新: ${formatJst(input.row?.updated_at_ms)}</span>
        </div>
      </form>
    </div>

    ${
      autoDraft
        ? `<div class="card">
            <div class="card-title">
              <span>🤖 補助自動下書き（任意のおまけ機能）</span>
              <button type="button" id="adopt-auto-draft" class="btn btn-secondary btn-sm">入力欄へコピーして編集</button>
            </div>
            <p class="muted">直近の公開発言から推測された参考下書きです。あなたが自分の文章を保存または削除すると即座に優先上書きされます。</p>
            <pre id="auto-draft-raw" class="md-code" style="white-space:pre-wrap">${esc(autoDraft)}</pre>
          </div>`
        : ''
    }

    <div class="card">
      <div class="card-title"><span>🎯 あなたの C(u) に対する改正PRの個別評価履歴</span></div>
      <p class="muted">AIがあなたの意図を誤解して採点している場合は、詳細画面から1クリックで本人スコアを上書きできます。</p>
      <table class="data-table">
        <thead><tr><th>改正PR</th><th>スコア</th><th>AI / 本人理由</th><th>操作</th></tr></thead>
        <tbody>${evalRowsHtml}</tbody>
      </table>
    </div>
  `;
}

export function renderChronicleView(input: { readonly guildId: string; readonly docs: readonly ChronicleRow[] }): string {
  const whitepapers = input.docs.filter((d) => d.kind === 'whitepaper');
  const sunsets = input.docs.filter((d) => d.kind === 'sunset_review');
  const dossiers = input.docs.filter((d) => d.kind === 'dossier');
  const epochs = input.docs.filter((d) => d.kind === 'epoch').sort((a, b) => a.doc_key.localeCompare(b.doc_key));
  const gaps = input.docs.filter((d) => d.kind === 'gap_report');

  const renderSection = (title: string, items: readonly ChronicleRow[], emptyMsg: string) => `
    <section class="card">
      <div class="card-title"><span>${title}</span><span class="badge">${items.length} 件</span></div>
      ${
        items.length > 0
          ? items
              .map(
                (d) => `<article style="padding:12px 0;border-bottom:1px solid var(--border)">
                  <div style="display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:6px">
                    <strong>${esc(d.title)}</strong>
                    <span class="muted">v${d.version} · ${formatJst(d.updated_at_ms)}</span>
                  </div>
                  <div class="prose">${renderSafeMarkdown(d.content_md)}</div>
                </article>`,
              )
              .join('')
          : `<p class="muted">${emptyMsg}</p>`
      }
    </section>`;

  return `
    <div class="page-header">
      <div>
        <h1>📚 全期間歴史・白書・サンセット観測所</h1>
        <p>204万件超の公開アーカイブを全期間層化サンプリングし、個人情報ゼロで編纂した歴史白書・時代史・トピック資料・施行後サンセット審査です。</p>
      </div>
    </div>
    ${renderSection('📘 現行コミュニティ白書（Whitepaper）', whitepapers, '初回サイクルの白書編纂を待機中です。')}
    ${renderSection('🌅 施行済み法の事後効果検証・サンセット審査', sunsets, '施行後7日経過した改正のサンセット検証待ちです。')}
    ${renderSection('🎯 検出された方向性 vs 現実ギャップ', gaps, '現在の未解消ギャップ報告はありません。')}
    ${renderSection('🗂️ トピック別ドシエ', dossiers, 'トピック別ドシエは順次編纂されます。')}
    ${renderSection('🕰️ 全期間時代史タイムライン（Epochs）', epochs, '全期間時代史は1時間サイクルごとに順次編纂されます。')}
  `;
}

export function renderAuditView(input: { readonly guildId: string; readonly blocks: readonly AuditRow[] }): string {
  const rowsHtml =
    input.blocks.length > 0
      ? input.blocks
          .map(
            (b) => `<tr>
              <td><code>#${b.seq}</code></td>
              <td><span class="badge">${esc(b.event_type)}</span></td>
              <td class="muted">${formatJst(b.created_at_ms)}</td>
              <td><code>${esc((b.old_commit || '—').slice(0, 8))}</code> → <code>${esc((b.new_commit || '—').slice(0, 8))}</code></td>
              <td><code>${esc(b.entry_hash.slice(0, 16))}…</code></td>
            </tr>`,
          )
          .join('')
      : '<tr><td colspan="5" class="muted">監査レコードはまだありません。</td></tr>';

  return `
    <div class="page-header">
      <div>
        <h1>⛓️ 暗号学的監査ハッシュ連鎖（Zero-Trust Audit）</h1>
        <p>すべての法改正・審査・サンセット・プロンプトインジェクション検知・人間ブレーキ操作は SHA-256 ハッシュ連鎖として追記されます。</p>
      </div>
    </div>

    <div id="verify-banner" class="verify-banner">
      <span id="verify-status-text">ボタンを押すと、このブラウザ内の Web Crypto API (SHA-256) でサーバーを信用せず全ブロックの連鎖整合性を直接検証します。</span>
      <button type="button" id="verify-chain-btn" class="btn btn-primary">🔐 このブラウザで SHA-256 検証を実行</button>
    </div>

    <div class="card">
      <table class="data-table">
        <thead><tr><th>Seq</th><th>イベント種別</th><th>日時</th><th>コミット遷移</th><th>Entry SHA-256</th></tr></thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
  `;
}
