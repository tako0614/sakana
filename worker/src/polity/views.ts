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

function tierTag(tier: string): string {
  const label =
    tier === 'constitutional'
      ? 'Tier 3 憲法'
      : tier === 'restricted'
        ? 'Tier 2 制限'
        : tier === 'forbidden'
          ? '改変禁止'
          : 'Tier 1 通常';
  return `<span class="tag tag-${esc(tier)}">${label}</span>`;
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
  const rules = input.modules
    .filter((m) => m.category === 'rule' && m.ruleSpec)
    .sort((a, b) => (a.ruleSpec?.ruleCode ?? '').localeCompare(b.ruleSpec?.ruleCode ?? ''));
  const ctxStats = input.telemetry?.contextStats ?? { humanCount: 0, autoDraftCount: 0, deletedUnknownCount: 0 };
  const totalContexts = ctxStats.humanCount + ctxStats.autoDraftCount;
  const subPolities = input.telemetry?.subPolities ?? [];
  const aiLedger = input.telemetry?.aiLedger ?? [];

  const graphNodes: ModuleGraphNode[] = input.modules.map((m) => ({
    domain: m.domain,
    category: m.category,
    title: m.title,
    dependsOn: m.dependsOn ?? [],
    health: m.health ?? 'healthy',
  }));

  const rulesListHtml = rules
    .map((m) => {
      const r = m.ruleSpec!;
      return `<li>
        <div class="row-top">
          <a class="row-title" href="${base}/rules#${esc(r.ruleCode)}"><span class="mono" style="margin-right:8px;color:var(--muted)">${esc(r.ruleCode)}</span>${esc(r.title)}</a>
          <span class="tag tag-${esc(r.severity)}">${esc(r.severity)}</span>
        </div>
        <div class="row-desc">${esc(r.summary)}</div>
      </li>`;
    })
    .join('');

  const articlesHtml = (input.charter?.articles ?? [])
    .map(
      (a) => `<li>
        <div class="article-num">第${a.article}条</div>
        <div>
          <div class="article-title">${esc(a.title)}</div>
          <div class="article-body">${esc(a.text)}</div>
        </div>
      </li>`,
    )
    .join('');

  const proposalsHtml =
    input.recentProposals.length > 0
      ? `<ul class="row-list">${input.recentProposals
          .map(
            (p) => `<li>
              <div class="row-top">
                <div>
                  ${tierTag(p.tier)}
                  <a class="row-title" href="${base}/proposal/${esc(p.proposal_id)}" style="margin-left:6px">${esc(p.title)}</a>
                </div>
                <span class="muted">${esc(p.status)} · ${formatJst(p.created_at_ms)}</span>
              </div>
              <div class="row-desc">${esc(p.summary)}</div>
            </li>`,
          )
          .join('')}</ul>`
      : '<p class="muted">まだ改正履歴はありません。</p>';

  const subPolityHtml =
    subPolities.length > 0
      ? `<ul class="row-list">${subPolities
          .map(
            (s) => `<li>
              <div class="row-top">
                <span class="row-title">${esc(s.title)} <code style="margin-left:6px">${esc(s.subPolityId)}</code></span>
                <span class="tag">${esc(s.status)}</span>
              </div>
              <div class="row-meta"><span>対象チャンネル ${s.scopeChannelIds.length}件</span><span>権限 ${esc(s.grantedCapabilities.join(', '))}</span></div>
            </li>`,
          )
          .join('')}</ul>`
      : '<p class="muted">設置済みのサブ国家はありません（Discord の <code>/subpolity create</code> で作成可能）。</p>';

  const ledgerRows = aiLedger
    .slice(0, 10)
    .map(
      (r) => `<tr>
        <td><code>${esc(r.role)}</code></td>
        <td><code>${esc(r.provider)}/${esc(r.model)}</code></td>
        <td>${r.calls}</td>
        <td class="mono">${Number(r.promptTokens).toLocaleString()} / ${Number(r.completionTokens).toLocaleString()}</td>
        <td class="mono">$${Number(r.estimatedUsd).toFixed(5)}</td>
      </tr>`,
    )
    .join('');

  return `
    <div class="narrow">
      <div class="page-head">
        <div class="page-head-row">
          <h1>Sakana</h1>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <a class="btn btn-sm" href="${base}/context">自分のコンテキストを編集</a>
            <a class="btn btn-secondary btn-sm" href="${base}/code">コードを読む</a>
          </div>
        </div>
        <p class="page-lead">このサーバーの法は、現行コミットの実行コードと単一の正本AI重みの結合体として定義されています。ルールや仕組みについて知りたいときは、Discord で <code>@Vexちゃん</code> に直接尋ねるか <code>/rules</code> を実行してください。</p>
        <div class="meta-line">
          <span>commit <code>${esc(activeCommit.slice(0, 8))}</code></span>
          <span>現行憲法 <code>${esc(input.charter?.version ?? '1.0.0-genesis')}</code></span>
          <span>正本AI <code>${esc(modelLabel)}</code></span>
          <span>法モジュール ${input.modules.length}件</span>
          <span>公開コード ${input.codeFileCount} ファイル</span>
          <span>市民枠 ${totalContexts}件</span>
          <span><a href="${base}/audit">監査 ${input.auditCount}件</a></span>
        </div>
      </div>

      <section class="section">
        <div class="section-head">
          <h2>サーバールール</h2>
          <a class="section-link" href="${base}/rules">詳細と保護境界 →</a>
        </div>
        <ul class="row-list">${rulesListHtml || '<li class="muted">同期待機中</li>'}</ul>
      </section>

      <section class="section">
        <div class="section-head">
          <h2>現行憲法</h2>
          <a class="section-link" href="${base}/code/constitution/charter.ts">constitution/charter.ts →</a>
        </div>
        ${articlesHtml ? `<ol class="articles">${articlesHtml}</ol>` : `<div class="prose">${renderSafeMarkdown(input.charter?.markdown ?? '')}</div>`}
      </section>

      <section class="section">
        <div class="section-head">
          <h2>最近の改正</h2>
          <a class="section-link" href="${base}/proposals">すべて見る →</a>
        </div>
        ${proposalsHtml}
      </section>
    </div>

    <section class="section">
      <details class="disclosure">
        <summary>モジュール依存関係（${input.modules.length} モジュール）</summary>
        <div class="disclosure-body">
          ${renderDependencyGraphSvg(input.guildId, graphNodes)}
        </div>
      </details>

      <details class="disclosure">
        <summary>サブ国家（${subPolities.length}）</summary>
        <div class="disclosure-body">${subPolityHtml}</div>
      </details>

      ${
        ledgerRows
          ? `<details class="disclosure">
              <summary>AI 利用台帳</summary>
              <div class="disclosure-body">
                <table class="data-table">
                  <thead><tr><th>役割</th><th>モデル</th><th>呼出</th><th>入力 / 出力 tokens</th><th>推定USD</th></tr></thead>
                  <tbody>${ledgerRows}</tbody>
                </table>
              </div>
            </details>`
          : ''
      }
    </section>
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

  const itemsHtml = ruleModules
    .map((m) => {
      const r = m.ruleSpec!;
      const statsForRule = caseStats.filter((c) => c.ruleId === r.domain);
      const totalCases = statsForRule.reduce((acc, s) => acc + Number(s.count ?? 0), 0);
      const acquitted = statsForRule.filter((s) => s.status === 'acquitted').reduce((acc, s) => acc + Number(s.count ?? 0), 0);
      const paramsText = Object.entries(r.liveParameters)
        .map(([k, v]) => `<code>${esc(k)}=${esc(String(v))}</code>`)
        .join(' ');

      return `<article id="${esc(r.ruleCode)}" class="rule-item">
        <div class="rule-head">
          <h2>
            <span class="mono" style="color:var(--muted);font-size:14px">${esc(r.ruleCode)}</span>
            <span>${esc(r.title)}</span>
            <span class="tag tag-${esc(r.severity)}">${esc(r.severity)}</span>
          </h2>
          <a class="section-link" href="${base}/code/laws/${esc(r.domain)}/index.ts">コードを見る →</a>
        </div>
        <p class="rule-summary">${esc(r.summary)}</p>
        <div class="rule-cols">
          <div class="rule-col">
            <h3>対象（禁止・即時保護）</h3>
            <ul>${r.prohibitedBehaviors.map((b) => `<li>${esc(b)}</li>`).join('')}</ul>
          </div>
          <div class="rule-col">
            <h3>明示的に保護される自由（対象外）</h3>
            <ul>${r.protectedBoundaries.map((b) => `<li>${esc(b)}</li>`).join('')}</ul>
          </div>
        </div>
        <div class="rule-ladder">
          <strong>執行手続</strong>
          <ul>${r.enforcementLadder.map((s) => `<li>${esc(s)}</li>`).join('')}</ul>
        </div>
        <div class="rule-foot">
          <div>パラメータ: ${paramsText}</div>
          <div>匿名統計: 累計 ${totalCases}件（解除・無罪 ${acquitted}件）</div>
        </div>
      </article>`;
    })
    .join('');

  return `
    <div class="narrow">
      <div class="page-head">
        <h1>サーバールール</h1>
        <p class="page-lead">実稼働コード（<code>laws/rules/*</code>）から直接生成されています。ルールの変更には Tier 2（24時間の Observer 事前拒否窓）が必要です。違反通知と弁明は憲法第6条によりすべて非公開DMで行われます。</p>
      </div>
      ${itemsHtml || '<p class="muted">ルールモジュールの同期待機中です。</p>'}
      <p class="muted" style="margin-top:28px">個別の境界や運用の疑問は、Discord で <code>@Vexちゃん</code> に尋ねるか <code>/rules</code> を実行してください。</p>
    </div>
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
    { title: 'constitution', items: input.files.filter((f) => f.path.startsWith('constitution/')) },
    { title: 'laws / organs', items: input.files.filter((f) => f.path.startsWith('laws/organs/')) },
    { title: 'laws / rules', items: input.files.filter((f) => f.path.startsWith('laws/rules/')) },
    { title: 'laws / society', items: input.files.filter((f) => f.path.startsWith('laws/society/')) },
    { title: 'laws', items: input.files.filter((f) => f.path.startsWith('laws/') && !f.path.startsWith('laws/organs/') && !f.path.startsWith('laws/rules/') && !f.path.startsWith('laws/society/')) },
  ].filter((g) => g.items.length > 0);

  const sidebarHtml = groups
    .map(
      (g) => `<div class="tree-group-title">${esc(g.title)}</div>${g.items
        .map((f) => {
          const shortName = f.path.replace(/^(?:constitution|laws\/(?:organs|rules|society))\//, '');
          const isActive = input.selectedFile?.path === f.path;
          return `<a class="tree-item${isActive ? ' active' : ''}" href="${base}/code/${esc(f.path)}">${esc(shortName)}</a>`;
        })
        .join('')}`,
    )
    .join('');

  let mainHtml = '<p class="muted">左のファイル一覧から選択してください。</p>';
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
      ? `<div class="module-summary-bar">
          <div class="row-top">
            <div style="display:flex;align-items:baseline;gap:8px;flex-wrap:wrap">
              <strong>${esc(input.moduleMeta.title)}</strong>
              <code>${esc(input.moduleMeta.domain)}</code>
              <span class="muted">v${esc(input.moduleMeta.version)}</span>
            </div>
            ${tierTag(f.tier)}
          </div>
          <div class="row-desc">${esc(input.moduleMeta.statuteSummary)}</div>
          <div class="row-meta">
            <span>権限: ${input.moduleMeta.capabilities.map((c) => `<code>${esc(c)}</code>`).join(' ')}</span>
            ${
              (input.moduleMeta.dependsOn?.length ?? 0) > 0
                ? `<span>依存先: ${input.moduleMeta.dependsOn!.map((d) => `<a href="${base}/code/laws/${esc(d)}/index.ts">${esc(d)}</a>`).join(', ')}</span>`
                : ''
            }
            ${
              input.dependents.length > 0
                ? `<span>参照元: ${input.dependents.map((d) => `<a href="${base}/code/laws/${esc(d)}/index.ts">${esc(d)}</a>`).join(', ')}</span>`
                : ''
            }
          </div>
        </div>`
      : '';

    const hasDual = Boolean(input.pairedLawMd && !isMd);
    const dualTabsHtml = hasDual
      ? `<div class="dual-tabs" role="tablist">
          <button type="button" class="dual-tab active" data-dual="split">並列</button>
          <button type="button" class="dual-tab" data-dual="code">コード</button>
          <button type="button" class="dual-tab" data-dual="md">概要</button>
        </div>`
      : '';

    mainHtml = `
      ${metaBanner}
      <div class="code-shell">
        <div class="code-toolbar">
          <div class="mono" style="font-size:12.5px">
            ${esc(f.path)}
            <span class="muted" style="margin-left:10px">${lines.length}行 · ${(f.size_bytes / 1024).toFixed(1)} KB · ${esc(f.sha256.slice(0, 10))}</span>
          </div>
          ${dualTabsHtml}
        </div>
        <div id="dual-pane" class="dual-pane${hasDual ? ' split' : ''}">
          ${hasDual ? `<div id="dual-md" class="dual-md prose">${renderSafeMarkdown(input.pairedLawMd!)}</div>` : ''}
          <div id="dual-code" class="code-scroll">
            ${
              isMd
                ? `<div class="prose" style="padding:18px 22px;background:var(--bg)">${renderSafeMarkdown(f.content)}</div>`
                : `<table class="code-table"><tbody>${codeRows}</tbody></table>`
            }
          </div>
        </div>
      </div>
    `;
  }

  return `
    <div class="page-head">
      <h1>憲法・法コード</h1>
      <p class="page-lead">現行コミットにおける <code>constitution/**</code>（Tier 3）および <code>laws/**</code>（Tier 2 / Tier 1）の実コードです。物理層（<code>host/**</code>）は公開対象外です。</p>
    </div>
    <div class="explorer-layout">
      <aside class="tree-sidebar" aria-label="公開法ファイル">${sidebarHtml || '<p class="muted">同期待機中</p>'}</aside>
      <section>${mainHtml}</section>
    </div>
  `;
}

export function renderProposalsListView(input: { readonly guildId: string; readonly proposals: readonly ProposalRow[] }): string {
  const base = `/${esc(input.guildId)}`;
  const rowsHtml =
    input.proposals.length > 0
      ? `<ul class="row-list">${input.proposals
          .map((p) => {
            const files = JSON.parse(p.changed_files_json || '[]') as string[];
            const score = JSON.parse(p.social_score_json || '{}') as { meanScore?: number; supportCount?: number; opposeCount?: number; severeHarmCount?: number };
            const tally = JSON.parse(p.tally_json || '{}') as { approve?: number; reject?: number };
            return `<li>
              <div class="row-top">
                <div>
                  ${tierTag(p.tier)}
                  <a class="row-title" href="${base}/proposal/${esc(p.proposal_id)}" style="margin-left:6px">${esc(p.title)}</a>
                </div>
                <span class="muted">${esc(p.status)} · ${formatJst(p.created_at_ms)}</span>
              </div>
              <div class="row-desc">${esc(p.summary)}</div>
              <div class="row-meta">
                <span>テスト ${p.test_passed ? 'PASS' : 'FAIL'}</span>
                <span>審査 ${p.court_approved ? '適合' : '却下'}</span>
                <span>市民評価 ${score.meanScore ?? '—'} (+${score.supportCount ?? 0}/-${score.opposeCount ?? 0})</span>
                <span>Observer +${tally.approve ?? 0}/-${tally.reject ?? 0}</span>
                <span>${files.map((f) => `<code>${esc(f)}</code>`).join(' ')}</span>
              </div>
            </li>`;
          })
          .join('')}</ul>`
      : '<p class="muted">まだ改正提案はありません。</p>';

  return `
    <div class="narrow">
      <div class="page-head">
        <h1>改正</h1>
        <p class="page-lead">自動テスト・静的セキュリティ検査・市民コンテキスト評価・独立審査を経た法改正コミットの一覧です。</p>
      </div>
      ${rowsHtml}
    </div>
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

  const myEvalSection = input.session
    ? `<section class="section">
        <div class="section-head"><h2>自分のコンテキスト評価と上書き</h2></div>
        ${
          input.myEval
            ? `<p>現在: <strong>${input.myEval.score > 0 ? '+' : ''}${input.myEval.score}</strong> <span class="tag">${input.myEval.overridden_by_human ? '本人上書き' : 'AI評価'}</span> — <span class="muted">${esc(input.myEval.reason)}</span></p>`
            : '<p class="muted">この改正案に対する個別評価はまだ記録されていません。</p>'
        }
        <form method="POST" action="${base}/proposal/${esc(p.proposal_id)}/override" class="form-row">
          <select name="score" style="max-width:220px">
            <option value="2">+2 強く賛成</option>
            <option value="1">+1 賛成寄り</option>
            <option value="0" selected>0 中立</option>
            <option value="-1">-1 反対寄り</option>
            <option value="-2">-2 強い反対・不利益</option>
          </select>
          <input type="text" name="reason" placeholder="理由（任意・300字以内）" maxlength="300" style="flex:1;min-width:200px">
          <button type="submit" class="btn">スコアを上書き</button>
        </form>
      </section>`
    : `<div class="note-strip"><a href="${esc(loginUrl)}">Discordでログイン</a>すると、あなたの <code>C(u)</code> に対する個別評価の確認と直接上書きができます。</div>`;

  const observerSection =
    input.session && input.isObserver
      ? `<section class="section">
          <div class="section-head"><h2>Observer 投票</h2><span class="muted">賛成 ${tally.approve ?? 0} / 反対 ${tally.reject ?? 0}</span></div>
          <p class="muted">${p.tier === 'constitutional' ? '憲法改正は明示的多数決（賛成 > 反対）が必須です。' : '単純多数決で反対 > 賛成の場合のみ却下・ロールバック、無投票は可決となります。'}</p>
          <form method="POST" action="${base}/proposal/${esc(p.proposal_id)}/vote" class="form-row">
            <button type="submit" name="choice" value="approve" class="btn">賛成 / 維持</button>
            <button type="submit" name="choice" value="reject" class="btn btn-danger">反対</button>
            <button type="submit" name="choice" value="rollback" class="btn btn-secondary">事後ロールバック</button>
          </form>
        </section>`
      : '';

  return `
    <div class="page-head">
      <div class="page-head-row">
        <div>
          <div style="margin-bottom:8px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            ${tierTag(p.tier)} <span class="tag">${esc(p.status)}</span> <code class="muted">${esc(p.proposal_id)}</code>
          </div>
          <h1>${esc(p.title)}</h1>
        </div>
        <a class="section-link" href="${base}/proposals">← 改正一覧</a>
      </div>
      <p class="page-lead">${esc(p.summary)}</p>
    </div>

    <div class="pipeline">
      <div class="pipeline-step done"><strong>1. 起草</strong><span class="mono">${esc((p.base_commit || '').slice(0, 7))} → ${esc((p.candidate_commit || 'pending').slice(0, 7))}</span></div>
      <div class="pipeline-step ${p.test_passed ? 'done' : 'fail'}"><strong>2. 静的検査・テスト</strong>${p.test_passed ? 'tsc / boot / security' : '失敗'}</div>
      <div class="pipeline-step ${p.court_approved ? 'done' : 'fail'}"><strong>3. 独立審査</strong>${esc(p.court_notes.slice(0, 48) || '待機中')}</div>
      <div class="pipeline-step ${['finalized', 'enacted_post_veto'].includes(p.status) ? 'done' : ''}"><strong>4. 隔離ゲート・ブレーキ</strong>Observer +${tally.approve ?? 0} / -${tally.reject ?? 0}</div>
    </div>

    <div class="grid-2">
      <div>
        <div class="section-head"><h2>市民コンテキスト集計</h2></div>
        <div class="muted">平均 ${score.meanScore ?? '—'} · 対象 ${score.totalActiveCitizens ?? 0}枠（賛成 ${score.supportCount ?? 0} / 中立 ${score.neutralCount ?? 0} / 反対 ${score.opposeCount ?? 0} / 深刻不利益 ${score.severeHarmCount ?? 0}）</div>
        <div class="score-bar">
          <div class="score-pos" style="width:${posPct}%"></div>
          <div class="score-neu" style="width:${neuPct}%"></div>
          <div class="score-neg" style="width:${negPct}%"></div>
        </div>
        <div class="muted" style="margin-top:10px">変更ファイル: ${files.map((f) => `<a href="${base}/code/${esc(f)}"><code>${esc(f)}</code></a>`).join(' ') || '—'}</div>
      </div>
      <div>
        <div class="section-head"><h2>審査所見</h2></div>
        <p style="font-size:13.5px;color:var(--ink-2)">${esc(p.court_notes || '審査待機中')}</p>
        ${p.test_summary ? `<div class="muted mono" style="margin-top:6px;word-break:break-word">${esc(p.test_summary.slice(0, 220))}</div>` : ''}
      </div>
    </div>

    ${myEvalSection}
    ${observerSection}

    <section class="section">
      <div class="section-head"><h2>差分（Git Diff）</h2></div>
      ${renderDiffLines(p.diff_text)}
    </section>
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
      <div class="narrow">
        <div class="page-head">
          <h1>コンテキスト枠 C(u)</h1>
          <p class="page-lead">すべてのメンバーが等しく最大 2,000 文字の枠を持ち、サーバーの方向性を直接記述できます。未記載や削除済みの余白は賛成とみなさず未知のまま残ります。</p>
        </div>
        <p class="muted">現在の登録状況（匿名）: 本人記述 ${ctxStats.humanCount}件 · 補助下書き ${ctxStats.autoDraftCount}件 · 削除済 ${ctxStats.deletedUnknownCount}件</p>
        <div style="margin-top:18px">
          <a class="btn" href="${esc(loginUrl)}">Discordでログインして編集する</a>
        </div>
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
              <td class="mono">${e.score > 0 ? '+' : ''}${e.score} <span class="tag" style="margin-left:4px">${e.overridden_by_human ? '本人上書き' : 'AI'}</span></td>
              <td>${esc(e.reason)}</td>
            </tr>`,
          )
          .join('')
      : '<tr><td colspan="3" class="muted">評価履歴はまだありません。</td></tr>';

  return `
    <div class="narrow">
      <div class="page-head">
        <h1>自分のコンテキスト枠 C(u)</h1>
        <p class="page-lead">${esc(input.session.name)}（<code>${esc(input.session.uid)}</code>）の枠です。本人の編集・削除が常に自動下書きに優先します。</p>
      </div>

      ${input.saved ? '<div class="note-strip ok">保存しました。HMAC署名付きで本体へ同期されます。</div>' : ''}

      <form method="POST" action="${base}/context">
        <div style="display:flex;justify-content:space-between;align-items:baseline;margin-bottom:6px">
          <label for="citizen-context-input" style="font-size:13.5px;font-weight:500">サーバーに望む方向性・価値観・避けたい制約</label>
          <span id="citizen-context-counter" class="muted mono">0 / ${maxChars}</span>
        </div>
        <textarea id="citizen-context-input" name="humanText" rows="10" maxlength="${maxChars}" placeholder="例：雑談や技術相談の自由さを保ってほしい。詐欺や連投荒らしだけ止め、細かい制約は最小限にしたい。">${esc(humanText)}</textarea>
        <div class="form-row">
          <button type="submit" name="action" value="save" class="btn">保存</button>
          <button type="submit" name="action" value="delete" class="btn btn-danger">削除して未知に戻す</button>
          <span class="muted">最終更新 ${formatJst(input.row?.updated_at_ms)}</span>
        </div>
      </form>

      ${
        autoDraft
          ? `<section class="section">
              <div class="section-head">
                <h2>補助自動下書き</h2>
                <button type="button" id="adopt-auto-draft" class="btn btn-secondary btn-sm">入力欄へコピー</button>
              </div>
              <p class="muted">直近の公開発言から自動生成された参考下書きです。上の欄を保存または削除すると即座に置き換わります。</p>
              <pre id="auto-draft-raw" class="md-code" style="white-space:pre-wrap;margin-top:8px">${esc(autoDraft)}</pre>
            </section>`
          : ''
      }

      <section class="section">
        <div class="section-head"><h2>改正案ごとの個別評価</h2></div>
        <table class="data-table">
          <thead><tr><th>改正案</th><th>スコア</th><th>理由</th></tr></thead>
          <tbody>${evalRowsHtml}</tbody>
        </table>
      </section>
    </div>
  `;
}

export function renderChronicleView(input: { readonly guildId: string; readonly docs: readonly ChronicleRow[] }): string {
  const whitepapers = input.docs.filter((d) => d.kind === 'whitepaper');
  const sunsets = input.docs.filter((d) => d.kind === 'sunset_review');
  const gaps = input.docs.filter((d) => d.kind === 'gap_report');
  const dossiers = input.docs.filter((d) => d.kind === 'dossier');
  const epochs = input.docs.filter((d) => d.kind === 'epoch').sort((a, b) => a.doc_key.localeCompare(b.doc_key));

  const renderSection = (title: string, items: readonly ChronicleRow[], emptyMsg: string) => `
    <section class="section">
      <div class="section-head"><h2>${title}</h2><span class="muted">${items.length}件</span></div>
      ${
        items.length > 0
          ? `<ul class="row-list">${items
              .map(
                (d) => `<li>
                  <div class="row-top" style="margin-bottom:6px">
                    <span class="row-title">${esc(d.title)}</span>
                    <span class="muted">v${d.version} · ${formatJst(d.updated_at_ms)}</span>
                  </div>
                  <div class="prose">${renderSafeMarkdown(d.content_md)}</div>
                </li>`,
              )
              .join('')}</ul>`
          : `<p class="muted">${emptyMsg}</p>`
      }
    </section>`;

  return `
    <div class="narrow">
      <div class="page-head">
        <h1>歴史</h1>
        <p class="page-lead">公開アーカイブ全体の層化サンプリングから編纂された白書・時代史・トピック資料・施行後サンセット検証です。</p>
      </div>
      ${renderSection('白書', whitepapers, '初回の白書編纂待ちです。')}
      ${renderSection('サンセット検証', sunsets, '施行後7日以上経過した改正の検証待ちです。')}
      ${renderSection('検出された課題', gaps, '現在記録されている課題はありません。')}
      ${renderSection('トピック資料', dossiers, 'トピック資料は順次編纂されます。')}
      ${renderSection('時代史', epochs, '全期間時代史は順次編纂されます。')}
    </div>
  `;
}

export function renderAuditView(input: { readonly guildId: string; readonly blocks: readonly AuditRow[] }): string {
  const rowsHtml =
    input.blocks.length > 0
      ? input.blocks
          .map(
            (b) => `<tr>
              <td class="mono">#${b.seq}</td>
              <td><code>${esc(b.event_type)}</code></td>
              <td class="muted">${formatJst(b.created_at_ms)}</td>
              <td class="mono">${esc((b.old_commit || '—').slice(0, 7))} → ${esc((b.new_commit || '—').slice(0, 7))}</td>
              <td class="mono">${esc(b.entry_hash.slice(0, 16))}…</td>
            </tr>`,
          )
          .join('')
      : '<tr><td colspan="5" class="muted">記録はまだありません。</td></tr>';

  return `
    <div class="page-head">
      <h1>監査</h1>
      <p class="page-lead">法改正・審査・サンセット・セキュリティ検知・署名済み人間操作の SHA-256 ハッシュ連鎖です。</p>
    </div>

    <div id="verify-banner" class="verify-bar">
      <span id="verify-status-text">ブラウザ内の Web Crypto API (SHA-256) で全ブロックの連鎖整合性を直接検証できます。</span>
      <button type="button" id="verify-chain-btn" class="btn btn-secondary btn-sm">SHA-256 を検証</button>
    </div>

    <table class="data-table">
      <thead><tr><th>Seq</th><th>イベント</th><th>日時</th><th>コミット</th><th>SHA-256</th></tr></thead>
      <tbody>${rowsHtml}</tbody>
    </table>
  `;
}
