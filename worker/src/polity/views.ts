import type { Session } from '../wiki/types.ts';
import { esc, formatJst, renderSafeMarkdown } from './security.ts';

export interface CharterMeta {
  readonly version: string;
  readonly activeCommit?: string;
  readonly canonicalLawModel?: { readonly provider: string; readonly model: string };
  readonly maxCitizenContextChars?: number;
  readonly articles?: readonly { readonly article: number; readonly title: string; readonly text: string }[];
  readonly markdown?: string;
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
  readonly lawMd?: string;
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

function tierLabel(tier: string): string {
  if (tier === 'constitutional') return '憲法改正';
  if (tier === 'restricted') return '制限法 (事前24h)';
  if (tier === 'forbidden') return '改変不可';
  return '通常法 (事後72h)';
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

/** Screen 1: 法（憲法 ＋ いま動いている法コード） */
export function renderLawsHomeView(input: {
  readonly guildId: string;
  readonly charter: CharterMeta | null;
  readonly modules: readonly LawModuleMeta[];
  readonly codeFileCount: number;
}): string {
  const base = `/${esc(input.guildId)}`;
  const activeCommit = input.charter?.activeCommit ?? 'genesis';
  const modelLabel = input.charter?.canonicalLawModel
    ? `${input.charter.canonicalLawModel.provider}/${input.charter.canonicalLawModel.model}`
    : 'openai/gpt-6-luna';

  const ruleModules = input.modules.filter((m) => m.category === 'rule');
  const systemModules = input.modules.filter((m) => m.category !== 'rule');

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

  const renderModuleRow = (m: LawModuleMeta) => `<li>
    <div class="item-top">
      <div>
        <a class="item-title" href="${base}/code/laws/${esc(m.domain)}/index.ts">${esc(m.title)}</a>
        <span class="muted mono ml-sm">${esc(m.domain)}</span>
      </div>
      <a class="quiet-link" href="${base}/code/laws/${esc(m.domain)}/index.ts">コード →</a>
    </div>
    <div class="item-desc">${esc(m.statuteSummary)}</div>
  </li>`;

  const rulesSectionHtml =
    ruleModules.length > 0
      ? `<ul class="list">${ruleModules.map(renderModuleRow).join('')}</ul>`
      : '<p class="muted">まだ制定されていません。市民のコンテキスト枠と公開ログから必要なものだけがコードとして制定されます。</p>';

  return `
    <div class="col">
      <div class="page-head">
        <h1>法</h1>
        <p class="page-lead">このサーバーの法は、いま稼働しているコードと単一の正本AI重みで定義されています。法や仕組みについて疑問があれば、Discord で <code>@Vexちゃん</code> にそのまま尋ねてください。</p>
        <div class="meta-line">
          <span>commit <code>${esc(activeCommit.slice(0, 8))}</code></span>
          <span>憲法 <code>${esc(input.charter?.version ?? '1.0.0-genesis')}</code></span>
          <span>正本AI <code>${esc(modelLabel)}</code></span>
          <span>公開コード ${input.codeFileCount} ファイル</span>
        </div>
      </div>

      <section class="section">
        <div class="section-head">
          <h2>憲法</h2>
          <a class="quiet-link" href="${base}/code/constitution/charter.ts">constitution/charter.ts →</a>
        </div>
        ${articlesHtml ? `<ol class="articles">${articlesHtml}</ol>` : `<div class="prose">${renderSafeMarkdown(input.charter?.markdown ?? '')}</div>`}
      </section>

      <section class="section">
        <div class="section-head">
          <h2>行為規範（ルール）</h2>
          <span class="muted">${ruleModules.length}件</span>
        </div>
        ${rulesSectionHtml}
      </section>

      <section class="section">
        <div class="section-head">
          <h2>稼働中の法コード</h2>
          <a class="quiet-link" href="${base}/code">全ファイル一覧 →</a>
        </div>
        <ul class="list">${systemModules.map(renderModuleRow).join('') || '<li class="muted">同期待機中</li>'}</ul>
      </section>
    </div>
  `;
}

/** Screen 1b: 公開コード閲覧（2B: constitution/** と laws/** のみ） */
export function renderCodeView(input: {
  readonly guildId: string;
  readonly files: readonly CodeFileRow[];
  readonly selectedFile: CodeFileRow | null;
  readonly pairedLawMd: string | null;
}): string {
  const base = `/${esc(input.guildId)}`;
  const groups: Array<{ title: string; items: CodeFileRow[] }> = [
    { title: 'constitution', items: input.files.filter((f) => f.path.startsWith('constitution/')) },
    { title: 'laws / rules', items: input.files.filter((f) => f.path.startsWith('laws/rules/')) },
    { title: 'laws / organs', items: input.files.filter((f) => f.path.startsWith('laws/organs/')) },
    { title: 'laws / society', items: input.files.filter((f) => f.path.startsWith('laws/society/')) },
    {
      title: 'laws',
      items: input.files.filter(
        (f) =>
          f.path.startsWith('laws/') &&
          !f.path.startsWith('laws/rules/') &&
          !f.path.startsWith('laws/organs/') &&
          !f.path.startsWith('laws/society/'),
      ),
    },
  ].filter((g) => g.items.length > 0);

  const sidebarHtml = groups
    .map(
      (g) => `<div class="tree-group">${esc(g.title)}</div>${g.items
        .map((f) => {
          const short = f.path.replace(/^(?:constitution|laws\/(?:organs|rules|society))\//, '');
          const isActive = input.selectedFile?.path === f.path;
          return `<a class="tree-link${isActive ? ' active' : ''}" href="${base}/code/${esc(f.path)}">${esc(short)}</a>`;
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
      .map((line, i) => `<tr><td class="ln" id="L${i + 1}">${i + 1}</td><td class="lc" data-lang="${lang}">${esc(line)}</td></tr>`)
      .join('');

    const hasDual = Boolean(input.pairedLawMd && !isMd);
    const dualTabsHtml = hasDual
      ? `<div class="dual-tabs" role="tablist">
          <button type="button" class="dual-tab active" data-dual="split">並列</button>
          <button type="button" class="dual-tab" data-dual="code">コード</button>
          <button type="button" class="dual-tab" data-dual="md">概要</button>
        </div>`
      : '';

    mainHtml = `
      <div class="code-shell">
        <div class="code-bar">
          <div class="mono">${esc(f.path)} <span class="muted ml-sm">${lines.length}行 · ${esc(tierLabel(f.tier))}</span></div>
          ${dualTabsHtml}
        </div>
        <div id="dual-pane" class="dual-pane${hasDual ? ' split' : ''}">
          ${hasDual ? `<div id="dual-md" class="dual-md prose">${renderSafeMarkdown(input.pairedLawMd!)}</div>` : ''}
          <div id="dual-code" class="code-scroll">
            ${
              isMd
                ? `<div class="prose md-pad">${renderSafeMarkdown(f.content)}</div>`
                : `<table class="code-table"><tbody>${codeRows}</tbody></table>`
            }
          </div>
        </div>
      </div>
    `;
  }

  return `
    <div class="page-head">
      <div class="page-head-row">
        <h1>公開コード</h1>
        <a class="quiet-link" href="${base}">← 法へ戻る</a>
      </div>
      <p class="page-lead">現行コミットの <code>constitution/**</code> および <code>laws/**</code> をそのまま公開しています（<code>host/**</code> は非公開）。</p>
    </div>
    <div class="code-layout">
      <aside class="file-tree" aria-label="公開ファイル">${sidebarHtml || '<p class="muted">同期待機中</p>'}</aside>
      <section>${mainHtml}</section>
    </div>
  `;
}

/** Screen 2: 改正（提案一覧 ＋ 白書・歴史 ＋ 監査ハッシュ連鎖） */
export function renderChangesView(input: {
  readonly guildId: string;
  readonly proposals: readonly ProposalRow[];
  readonly docs: readonly ChronicleRow[];
  readonly auditBlocks: readonly AuditRow[];
}): string {
  const base = `/${esc(input.guildId)}`;

  const proposalsHtml =
    input.proposals.length > 0
      ? `<ul class="list">${input.proposals
          .map((p) => {
            const tally = JSON.parse(p.tally_json || '{}') as { approve?: number; reject?: number };
            const files = JSON.parse(p.changed_files_json || '[]') as string[];
            return `<li>
              <div class="item-top">
                <a class="item-title" href="${base}/changes/${esc(p.proposal_id)}">${esc(p.title)}</a>
                <span class="muted">${esc(p.status)} · ${formatJst(p.created_at_ms)}</span>
              </div>
              <div class="item-desc">${esc(p.summary)}</div>
              <div class="item-meta">
                <span>${esc(tierLabel(p.tier))}</span>
                <span>テスト ${p.test_passed ? 'PASS' : 'FAIL'}</span>
                <span>審査 ${p.court_approved ? '適合' : '却下'}</span>
                <span>Observer +${tally.approve ?? 0}/-${tally.reject ?? 0}</span>
                <span>${files.map((f) => `<code>${esc(f)}</code>`).join(' ')}</span>
              </div>
            </li>`;
          })
          .join('')}</ul>`
      : '<p class="muted">まだ改正案は提出されていません。</p>';

  const whitepapers = input.docs.filter((d) => d.kind === 'whitepaper');
  const otherDocs = input.docs.filter((d) => d.kind !== 'whitepaper');

  const whitepaperHtml =
    whitepapers.length > 0
      ? whitepapers
          .map(
            (d) => `<div class="muted">${esc(d.title)} · v${d.version} · ${formatJst(d.updated_at_ms)}</div><div class="prose mt-sm">${renderSafeMarkdown(d.content_md)}</div>`,
          )
          .join('')
      : '<p class="muted">初回の白書編纂待ちです。</p>';

  const otherDocsHtml =
    otherDocs.length > 0
      ? `<details class="fold">
          <summary>時代史・トピック資料・サンセット検証（${otherDocs.length}件）</summary>
          <ul class="list mt-sm">${otherDocs
            .map(
              (d) => `<li>
                <div class="item-top">
                  <span class="item-title">${esc(d.title)}</span>
                  <span class="muted">${esc(d.kind)} · ${formatJst(d.updated_at_ms)}</span>
                </div>
                <div class="prose mt-sm">${renderSafeMarkdown(d.content_md)}</div>
              </li>`,
            )
            .join('')}</ul>
        </details>`
      : '';

  const auditRowsHtml =
    input.auditBlocks.length > 0
      ? input.auditBlocks
          .map(
            (b) => `<tr>
              <td class="mono">#${b.seq}</td>
              <td><code>${esc(b.event_type)}</code></td>
              <td class="muted">${formatJst(b.created_at_ms)}</td>
              <td class="mono">${esc(b.entry_hash.slice(0, 14))}…</td>
            </tr>`,
          )
          .join('')
      : '<tr><td colspan="4" class="muted">監査記録はまだありません。</td></tr>';

  return `
    <div class="col">
      <div class="page-head">
        <h1>改正</h1>
        <p class="page-lead">法コードの改正案（Git diff・審査・Observer 投票）と、その根拠となる白書・監査連鎖です。</p>
      </div>

      <section class="section">
        <div class="section-head">
          <h2>改正案</h2>
          <span class="muted">${input.proposals.length}件</span>
        </div>
        ${proposalsHtml}
      </section>

      <section id="chronicle" class="section">
        <div class="section-head"><h2>白書・歴史</h2></div>
        ${whitepaperHtml}
        ${otherDocsHtml}
      </section>

      <section id="audit" class="section">
        <div class="section-head"><h2>監査ハッシュ連鎖</h2></div>
        <div id="verify-banner" class="verify-row">
          <span id="verify-status-text" class="muted">ブラウザ内の Web Crypto API で SHA-256 連鎖整合性を直接検証できます。</span>
          <button type="button" id="verify-chain-btn" class="btn btn-secondary btn-sm">SHA-256 を検証</button>
        </div>
        <table class="data-table">
          <thead><tr><th>Seq</th><th>イベント</th><th>日時</th><th>SHA-256</th></tr></thead>
          <tbody>${auditRowsHtml}</tbody>
        </table>
      </section>
    </div>
  `;
}

/** Screen 2b: 改正案詳細（Git Diff ＋ 本人上書き ＋ Observer投票） */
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
    severeHarmCount?: number;
  };
  const tally = JSON.parse(p.tally_json || '{}') as { approve?: number; reject?: number };
  const loginUrl = `/auth/login?g=${encodeURIComponent(input.guildId)}&next=${encodeURIComponent(input.returnTo)}`;

  const myEvalBlock = input.session
    ? `<section class="section">
        <div class="section-head"><h2>自分の評価</h2></div>
        ${
          input.myEval
            ? `<p>現在: <strong class="mono">${input.myEval.score > 0 ? '+' : ''}${input.myEval.score}</strong>（${input.myEval.overridden_by_human ? '本人上書き' : 'AI評価'}）— <span class="muted">${esc(input.myEval.reason)}</span></p>`
            : '<p class="muted">個別評価はまだありません。必要なら下から直接スコアを指定できます。</p>'
        }
        <form method="POST" action="${base}/changes/${esc(p.proposal_id)}/override" class="form-row">
          <select name="score" class="select-score">
            <option value="2">+2 強く賛成</option>
            <option value="1">+1 賛成寄り</option>
            <option value="0" selected>0 中立</option>
            <option value="-1">-1 反対寄り</option>
            <option value="-2">-2 強い反対</option>
          </select>
          <input type="text" name="reason" class="input-reason" placeholder="理由（任意・300字以内）" maxlength="300">
          <button type="submit" class="btn btn-sm">上書き送信</button>
        </form>
      </section>`
    : `<p class="muted mt-md"><a href="${esc(loginUrl)}">Discordでログイン</a>すると、自分のコンテキストに対する個別評価の確認や直接上書きができます。</p>`;

  const observerBlock =
    input.session && input.isObserver
      ? `<section class="section">
          <div class="section-head"><h2>Observer 投票</h2><span class="muted">賛成 ${tally.approve ?? 0} / 反対 ${tally.reject ?? 0}</span></div>
          <p class="muted">${p.tier === 'constitutional' ? '憲法改正には明示的多数決（賛成 > 反対）が必要です。' : '反対 > 賛成 で却下・ロールバック、無投票は可決となります。'}</p>
          <form method="POST" action="${base}/changes/${esc(p.proposal_id)}/vote" class="form-row">
            <button type="submit" name="choice" value="approve" class="btn btn-sm">賛成 / 維持</button>
            <button type="submit" name="choice" value="reject" class="btn btn-danger btn-sm">反対</button>
            <button type="submit" name="choice" value="rollback" class="btn btn-secondary btn-sm">事後ロールバック</button>
          </form>
        </section>`
      : '';

  return `
    <div class="page-head">
      <div class="page-head-row">
        <h1>${esc(p.title)}</h1>
        <a class="quiet-link" href="${base}/changes">← 改正一覧</a>
      </div>
      <p class="page-lead">${esc(p.summary)}</p>
      <div class="meta-line">
        <span>${esc(tierLabel(p.tier))}</span>
        <span>状態: ${esc(p.status)}</span>
        <span>テスト: ${p.test_passed ? 'PASS' : 'FAIL'}</span>
        <span>審査: ${p.court_approved ? '適合' : '却下'}</span>
        <span>市民評価: ${score.meanScore ?? '—'} (+${score.supportCount ?? 0}/-${score.opposeCount ?? 0}, 深刻不利益 ${score.severeHarmCount ?? 0})</span>
        <span>Observer: +${tally.approve ?? 0}/-${tally.reject ?? 0}</span>
      </div>
      ${p.court_notes ? `<p class="muted mt-sm">審査所見: ${esc(p.court_notes)}</p>` : ''}
      ${files.length > 0 ? `<div class="muted mt-sm">変更: ${files.map((f) => `<a href="${base}/code/${esc(f)}"><code>${esc(f)}</code></a>`).join(' ')}</div>` : ''}
    </div>

    <section class="section">
      <div class="section-head"><h2>差分（Git Diff）</h2><span class="muted mono">${esc((p.base_commit || '').slice(0, 7))} → ${esc((p.candidate_commit || 'pending').slice(0, 7))}</span></div>
      ${renderDiffLines(p.diff_text)}
    </section>

    <div class="col">
      ${myEvalBlock}
      ${observerBlock}
    </div>
  `;
}

/** Screen 3: 自分の枠（コンテキスト民主主義 C(u)） */
export function renderContextView(input: {
  readonly guildId: string;
  readonly session: Session | null;
  readonly row: { readonly human_text: string; readonly auto_draft: string; readonly max_chars: number; readonly updated_at_ms: number } | null;
  readonly myEvals: readonly CitizenEvalRow[];
  readonly saved: boolean;
  readonly returnTo: string;
}): string {
  const base = `/${esc(input.guildId)}`;
  const loginUrl = `/auth/login?g=${encodeURIComponent(input.guildId)}&next=${encodeURIComponent(input.returnTo)}`;

  if (!input.session) {
    return `
      <div class="col">
        <div class="page-head">
          <h1>自分の枠</h1>
          <p class="page-lead">すべてのメンバーが等しく最大 2,000 文字のコンテキスト枠 C(u) を持ち、このサーバーに望む方向性を直接記述できます。未記載や削除済みの余白は賛成とみなさず未知のまま残ります。</p>
        </div>
        <a class="btn" href="${esc(loginUrl)}">Discord でログイン</a>
      </div>
    `;
  }

  const maxChars = input.row?.max_chars ?? 2000;
  const humanText = input.row?.human_text ?? '';
  const autoDraft = input.row?.auto_draft ?? '';

  const evalRowsHtml =
    input.myEvals.length > 0
      ? `<section class="section">
          <div class="section-head"><h2>改正案ごとの個別評価</h2></div>
          <table class="data-table">
            <thead><tr><th>改正案</th><th>スコア</th><th>理由</th></tr></thead>
            <tbody>${input.myEvals
              .map(
                (e) => `<tr>
                  <td><a href="${base}/changes/${esc(e.proposal_id)}">${esc(e.proposal_title || e.proposal_id)}</a></td>
                  <td class="mono">${e.score > 0 ? '+' : ''}${e.score}</td>
                  <td>${esc(e.reason)}</td>
                </tr>`,
              )
              .join('')}</tbody>
          </table>
        </section>`
      : '';

  return `
    <div class="col">
      <div class="page-head">
        <h1>自分の枠</h1>
        <p class="page-lead">${esc(input.session.name)} のコンテキスト枠 C(u) です。本人の編集・削除は常に自動下書きに優先します。</p>
      </div>

      ${input.saved ? '<div class="notice ok">保存しました。署名付きで本体へ反映されます。</div>' : ''}

      <form method="POST" action="${base}/context">
        <div class="label-row">
          <label for="citizen-context-input" class="muted">このサーバーに望む方向性・大事にしたいこと・避けたい制約</label>
          <span id="citizen-context-counter" class="muted mono">0 / ${maxChars}</span>
        </div>
        <textarea id="citizen-context-input" name="humanText" rows="10" maxlength="${maxChars}" placeholder="自由に記述してください。">${esc(humanText)}</textarea>
        <div class="form-row">
          <button type="submit" name="action" value="save" class="btn">保存</button>
          <button type="submit" name="action" value="delete" class="btn btn-danger">削除して未知に戻す</button>
          <span class="muted">最終更新 ${formatJst(input.row?.updated_at_ms)}</span>
        </div>
      </form>

      ${
        autoDraft
          ? `<details class="fold mt-lg">
              <summary>補助自動下書きを見る</summary>
              <p class="muted mt-sm">直近の公開発言から推測された参考下書きです。</p>
              <pre id="auto-draft-raw" class="md-code mt-sm">${esc(autoDraft)}</pre>
              <button type="button" id="adopt-auto-draft" class="btn btn-secondary btn-sm mt-sm">入力欄へコピー</button>
            </details>`
          : ''
      }

      ${evalRowsHtml}
    </div>
  `;
}
