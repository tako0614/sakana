import { CLOSED_PROPOSAL_STATUSES_LIST } from '../../../constitution/proposal-state.ts';
import { handleHumanPostAction, handleLogoutPost, safeDecodeUriComponent } from './actions.ts';
import { allowedGuildIds, authConfigured, finishLogin, loginRedirect, siteOrigin } from './auth.ts';
import { POLITY_CLIENT_JS, POLITY_THEME_INIT_JS } from './client.ts';
import { renderPageShell, type ActiveTab, type KernelMeta } from './layout.ts';
import {
  esc,
  getAuthenticatedSession,
  htmlResponse,
  jsonResponse,
  loadPolityMeta,
  normalizeAllowedCodePath,
  redirectResponse,
  resolveDefaultGuildId,
  safeJsonParse,
  safePolityNext,
  type PolityEnv,
} from './security.ts';
import { POLITY_CSS } from './styles.ts';
import { handleHostSyncApi } from './sync-api.ts';
import {
  renderAuditWorkspaceView,
  renderChronicleWorkspaceView,
  renderCodeBlobView,
  renderCodeSearchView,
  renderCodeTreeView,
  renderContextView,
  renderCourtView,
  renderGitCommitDetailView,
  renderGitCommitsView,
  renderLawsDirectoryView,
  renderParliamentView,
  renderProposalDetailView,
  renderRulesView,
  type AnonymousBallotEvalRow,
  type AuditRow,
  type CharterMeta,
  type ChronicleRow,
  type ChronicleSummary,
  type CitizenEvalRow,
  type CodeFileRow,
  type CodeFileSummary,
  type CodeSearchHit,
  type CourtPetitionRow,
  type DeliberationMeta,
  type ExecutiveRunRow,
  type GitCommitRow,
  type LawModuleMeta,
  type PoliceCaseRow,
  type PoliceCaseStatRow,
  type ProposalRow,
  type RuleGuideItemMeta,
  type TelemetryMeta,
  type WorkspaceTreeData,
} from './views.ts';

const CLOSED_STATUS_SQL = CLOSED_PROPOSAL_STATUSES_LIST.map((s) => `'${s}'`).join(',');
const ALLOWED_TREE_ROOTS = ['constitution', 'laws', 'worker/src/polity'] as const;
const ALLOWED_TREE_ANCESTORS = new Set(['worker', 'worker/src']);

function normalizeAllowedDirPath(raw: string): string | null {
  const clean = String(raw ?? '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!clean) return '';
  if (clean.includes('..') || clean.includes('\0') || !/^[a-zA-Z0-9._/-]+$/.test(clean)) return null;
  if (ALLOWED_TREE_ANCESTORS.has(clean)) return clean;
  if (ALLOWED_TREE_ROOTS.some((root) => clean === root || clean.startsWith(`${root}/`))) return clean;
  return null;
}

async function loadKernel(
  env: PolityEnv,
  guildId: string,
): Promise<{
  readonly kernel: KernelMeta;
  readonly charter: CharterMeta | null;
  readonly activeProposalCount: number;
}> {
  const [charter, activePropRow] = await Promise.all([
    loadPolityMeta<CharterMeta>(env, guildId, 'charter'),
    env.LAWS.prepare(
      `SELECT COUNT(*) AS cnt FROM polity_proposals WHERE guild_id = ?1 AND LOWER(status) NOT IN (${CLOSED_STATUS_SQL})`,
    )
      .bind(guildId)
      .first<{ cnt: number }>(),
  ]);
  const kernel: KernelMeta = {
    activeCommit: charter?.activeCommit ?? 'genesis',
    ...(charter?.activeVersion ? { activeVersion: charter.activeVersion } : {}),
    ...(charter?.gitBranch ? { gitBranch: charter.gitBranch } : { gitBranch: 'polity-active' }),
    ...(typeof charter?.gitCommitCount === 'number' ? { gitCommitCount: charter.gitCommitCount } : {}),
    ...(charter?.publicRepoUrl ? { publicRepoUrl: charter.publicRepoUrl } : {}),
    constitutionVersion: charter?.version ?? '4.0.0-clean-batch-polity',
    canonicalModel: charter?.canonicalLawModel
      ? `${charter.canonicalLawModel.provider}/${charter.canonicalLawModel.model}`
      : 'openai/gpt-6-luna',
  };
  return { kernel, charter, activeProposalCount: Number(activePropRow?.cnt ?? 0) };
}

async function loadWorkspaceTree(env: PolityEnv, guildId: string): Promise<WorkspaceTreeData> {
  const [filesRes, docsRes] = await Promise.all([
    env.LAWS.prepare(`SELECT path, tier, size_bytes FROM polity_code_files WHERE guild_id = ?1 ORDER BY path ASC`)
      .bind(guildId)
      .all<CodeFileSummary>(),
    env.LAWS.prepare(
      `SELECT doc_key, kind, title FROM polity_chronicles WHERE guild_id = ?1
       ORDER BY CASE WHEN kind = 'whitepaper' THEN 0 WHEN kind = 'dossier' THEN 1 ELSE 2 END,
                CASE WHEN kind = 'epoch' THEN doc_key ELSE '' END ASC,
                updated_at_ms DESC LIMIT 30`,
    )
      .bind(guildId)
      .all<ChronicleSummary>(),
  ]);
  return { files: filesRes.results ?? [], docs: docsRes.results ?? [] };
}

async function loadRecentGitCommits(env: PolityEnv, guildId: string, limit = 40): Promise<GitCommitRow[]> {
  return await env.LAWS.prepare(
    `SELECT sha, parent_sha, tag_name, subject, body, author_name, committed_at_ms, files_json, '' AS diff_text, proposal_id
     FROM polity_git_commits WHERE guild_id = ?1 ORDER BY committed_at_ms DESC LIMIT ?2`,
  )
    .bind(guildId, limit)
    .all<GitCommitRow>()
    .then((r) => r.results ?? [])
    .catch(() => []);
}

async function searchCodeInD1(env: PolityEnv, guildId: string, rawQuery: string, limit = 40): Promise<CodeSearchHit[]> {
  const query = rawQuery.trim();
  if (!query) return [];
  const lower = query.toLowerCase();
  const escaped = query.replace(/[\\%_]/g, '\\$&');
  const likePattern = `%${escaped}%`;
  const rows = await env.LAWS.prepare(
    `SELECT path, tier, content FROM polity_code_files
     WHERE guild_id = ?1 AND (path LIKE ?2 ESCAPE '\\' OR content LIKE ?2 ESCAPE '\\')
     ORDER BY CASE WHEN path LIKE ?2 ESCAPE '\\' THEN 0 ELSE 1 END, path ASC
     LIMIT 60`,
  )
    .bind(guildId, likePattern)
    .all<{ path: string; tier: string; content: string }>()
    .then((r) => r.results ?? [])
    .catch(() => []);

  const hits: CodeSearchHit[] = [];
  for (const r of rows) {
    const pathMatched = r.path.toLowerCase().includes(lower);
    const lines = r.content.split('\n');
    const matches: Array<{ line: number; text: string }> = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i]!.toLowerCase().includes(lower)) {
        matches.push({ line: i + 1, text: lines[i]!.trim().slice(0, 180) });
        if (matches.length >= 4) break;
      }
    }
    if (pathMatched || matches.length > 0) {
      hits.push({ path: r.path, tier: r.tier, pathMatched, matches });
      if (hits.length >= limit) break;
    }
  }
  return hits;
}

export async function handlePolityNativeRequest(
  request: Request,
  env: PolityEnv,
  url: URL,
  ctx?: { waitUntil?(promise: Promise<unknown>): void },
): Promise<Response> {
  const isRead = request.method === 'GET' || request.method === 'HEAD';

  // 1. Static CSP-strict assets & minimal favicon
  if (isRead && url.pathname === '/favicon.ico') {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#111827"/><text x="16" y="22" text-anchor="middle" fill="#ffffff" font-family="system-ui,sans-serif" font-size="18" font-weight="700">S</text></svg>`;
    return new Response(svg, {
      headers: { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff' },
    });
  }
  if (isRead && url.pathname === '/assets/polity.css') {
    return new Response(POLITY_CSS, {
      headers: { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'public, max-age=300', 'x-content-type-options': 'nosniff' },
    });
  }
  if (isRead && url.pathname === '/assets/theme-init.js') {
    return new Response(POLITY_THEME_INIT_JS, {
      headers: { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff' },
    });
  }
  if (isRead && url.pathname === '/assets/polity.js') {
    return new Response(POLITY_CLIENT_JS, {
      headers: { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'public, max-age=300', 'x-content-type-options': 'nosniff' },
    });
  }

  // 2. Host Sync APIs (`/api/polity/*`)
  if (url.pathname.startsWith('/api/polity/')) {
    return handleHostSyncApi(request, env, url);
  }

  // 3. Global Discord OAuth entrypoints (`/auth/login`, `/auth/callback`)
  if (isRead && url.pathname === '/auth/login') {
    const g = url.searchParams.get('g') ?? '';
    const next = url.searchParams.get('next') ?? '';
    if (!/^\d{16,22}$/.test(g)) return jsonResponse({ error: 'invalid guild' }, 404);
    const safeNext = safePolityNext(next, g);
    return redirectResponse(`/${g}/login?next=${encodeURIComponent(safeNext)}`, 302);
  }
  if (isRead && url.pathname === '/auth/callback') {
    const result = await finishLogin(request, env, undefined, ctx);
    if (result.ok) return result.response;
    const defaultG = resolveDefaultGuildId(env);
    const { kernel, activeProposalCount } = await loadKernel(env, defaultG);
    return htmlResponse(
      renderPageShell({
        guildId: defaultG,
        title: 'ログイン失敗',
        activeTab: 'parliament',
        kernel,
        session: null,
        returnTo: `/${defaultG}`,
        activeProposalCount,
        bodyHtml: `<div class="wrap-home"><div class="surface surface-pad"><h1>ログインできませんでした</h1><p class="page-lead">${esc(result.reason)}</p><div class="btn-row mt-md"><a class="btn btn-sm" href="/${esc(defaultG)}/login">もう一度ログインする</a><a class="btn btn-secondary btn-sm" href="/${esc(defaultG)}">議会へ戻る</a></div></div></div>`,
      }),
      result.status,
    );
  }

  // 4. Root `/` -> default guild (議会) & legacy redirects
  const defaultGuildId = resolveDefaultGuildId(env);
  if (isRead && (url.pathname === '/' || url.pathname === '/polity')) {
    const qGuild = url.searchParams.get('guild');
    const target = qGuild && /^\d{16,22}$/.test(qGuild) ? qGuild : defaultGuildId;
    return redirectResponse(`/${target}`, 302);
  }
  const oldPolity = url.pathname.match(/^\/(\d{16,22})\/polity(\/.*)?$/);
  if (oldPolity && isRead) {
    const gid = oldPolity[1]!;
    const tail = oldPolity[2] || '';
    if (tail === '/proposals' || tail === '/changes') return redirectResponse(`/${gid}/parliament`, 302);
    if (tail.startsWith('/proposal/')) return redirectResponse(`/${gid}/parliament/${tail.slice(10)}`, 302);
    if (tail.startsWith('/changes/')) return redirectResponse(`/${gid}/parliament/${tail.slice(9)}`, 302);
    return redirectResponse(`/${gid}${tail}`, 302);
  }

  const match = url.pathname.match(/^\/(\d{16,22})(\/.*)?$/);
  if (!match) return jsonResponse({ error: 'not found' }, 404);
  const guildId = match[1]!;
  const subPath = (match[2] || '/').replace(/\/+$/, '') || '/';

  if (isRead) {
    if (subPath === '/proposals' || subPath === '/changes') return redirectResponse(`/${guildId}/parliament`, 302);
    if (subPath === '/records') return redirectResponse(`/${guildId}/parliament#sessions`, 302);
    if (subPath.startsWith('/proposal/')) return redirectResponse(`/${guildId}/parliament/${subPath.slice(10)}`, 302);
    if (subPath.startsWith('/changes/')) return redirectResponse(`/${guildId}/parliament/${subPath.slice(9)}`, 302);
  }

  // 5. Guild Login / Logout
  if (isRead && subPath === '/login') {
    const allowed = allowedGuildIds(env);
    if (allowed.length > 0 && !allowed.includes(guildId) && guildId !== defaultGuildId) {
      return jsonResponse({ error: 'unknown guild' }, 404);
    }
    const canonicalOrigin = siteOrigin(env, url);
    if (canonicalOrigin !== url.origin) {
      return redirectResponse(`${canonicalOrigin}${url.pathname}${url.search}`, 302);
    }
    if (!authConfigured(env)) {
      const { kernel, activeProposalCount } = await loadKernel(env, guildId);
      return htmlResponse(
        renderPageShell({
          guildId,
          title: 'ログイン未設定',
          activeTab: 'parliament',
          kernel,
          session: null,
          returnTo: `/${guildId}`,
          activeProposalCount,
          bodyHtml: `<div class="wrap-home"><div class="surface surface-pad"><h1>Discord ログイン設定が未完了です</h1><p class="page-lead">環境変数（DISCORD_CLIENT_ID / DISCORD_CLIENT_SECRET / SESSION_SECRET）を確認してください。</p><div class="mt-md"><a class="btn btn-secondary btn-sm" href="/${esc(guildId)}">議会へ戻る</a></div></div></div>`,
        }),
        503,
      );
    }
    const nextPath = safePolityNext(url.searchParams.get('next'), guildId);
    const loginUrl = new URL(url.toString());
    loginUrl.searchParams.set('next', nextPath);
    return loginRedirect(new Request(loginUrl.toString()), env, guildId);
  }

  if (subPath === '/logout') {
    return handleLogoutPost(request, url, guildId);
  }

  // 6. Public JSON & Raw Endpoints
  if (isRead && subPath.startsWith('/raw/')) {
    const requestedRaw = safeDecodeUriComponent(subPath.slice(5));
    if (requestedRaw === null) return jsonResponse({ error: 'malformed path encoding' }, 400);
    const normalized = normalizeAllowedCodePath(requestedRaw);
    if (!normalized) return new Response('Forbidden\n', { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    const row = await env.LAWS.prepare(`SELECT content FROM polity_code_files WHERE guild_id = ?1 AND path = ?2`)
      .bind(guildId, normalized)
      .first<{ content: string }>();
    if (!row) return new Response('Not Found\n', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    return new Response(row.content, {
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'cache-control': 'public, max-age=60',
      },
    });
  }

  if (isRead && subPath === '/api/code-search') {
    const q = (url.searchParams.get('q') ?? '').trim().slice(0, 120);
    const hits = q.length >= 2 ? await searchCodeInD1(env, guildId, q, 25) : [];
    return jsonResponse({ query: q, hits });
  }

  const propApiMatch = isRead ? subPath.match(/^\/api\/proposal\/([^/]+)$/) : null;
  if (propApiMatch) {
    const proposalId = safeDecodeUriComponent(propApiMatch[1]!);
    if (!proposalId) return jsonResponse({ error: 'malformed proposal id' }, 400);
    const row = await env.LAWS.prepare(
      `SELECT proposal_id, status, tier, tally_json, window_ends_at_ms, updated_at_ms
       FROM polity_proposals WHERE guild_id = ?1 AND proposal_id = ?2`,
    )
      .bind(guildId, proposalId)
      .first<{
        proposal_id: string;
        status: string;
        tier: string;
        tally_json: string;
        window_ends_at_ms: number | null;
        updated_at_ms: number;
      }>();
    if (!row) return jsonResponse({ error: 'not found' }, 404);
    const tally = safeJsonParse<{ approve?: number; reject?: number }>(row.tally_json, {});
    return jsonResponse({
      proposalId: row.proposal_id,
      status: row.status,
      tier: row.tier,
      approve: Number(tally.approve ?? 0),
      reject: Number(tally.reject ?? 0),
      windowEndsAtMs: row.window_ends_at_ms ?? null,
      updatedAtMs: Number(row.updated_at_ms ?? 0),
    });
  }

  if (isRead && subPath === '/api/court-petitions') {
    const res = await env.LAWS.prepare(
      `SELECT petition_id, verdict, updated_at_ms FROM polity_court_petitions WHERE guild_id = ?1 ORDER BY updated_at_ms DESC LIMIT 20`,
    )
      .bind(guildId)
      .all<{ petition_id: string; verdict: string; updated_at_ms: number }>()
      .catch(() => ({ results: [] as Array<{ petition_id: string; verdict: string; updated_at_ms: number }> }));
    const rows = res.results ?? [];
    const latestUpdatedAtMs = rows.reduce((mx, r) => Math.max(mx, Number(r.updated_at_ms || 0)), 0);
    return jsonResponse({
      count: rows.length,
      latestUpdatedAtMs,
      hasPending: rows.some((r) => r.verdict === 'pending'),
    });
  }

  if (isRead && subPath === '/api/audit-chain') {
    const afterSeqRaw = url.searchParams.get('afterSeq');
    const hasAfterSeq = afterSeqRaw !== null && /^\d+$/.test(afterSeqRaw);
    const { results } = hasAfterSeq
      ? await env.LAWS.prepare(
          `SELECT seq, guild_id, created_at_ms, event_type, old_commit, new_commit, payload_json, prev_hash, entry_hash
           FROM polity_audit_chain WHERE (guild_id = ?1 OR guild_id IS NULL) AND seq > ?2 ORDER BY seq ASC LIMIT 500`,
        )
          .bind(guildId, Number(afterSeqRaw))
          .all<AuditRow>()
      : await env.LAWS.prepare(
          `SELECT seq, guild_id, created_at_ms, event_type, old_commit, new_commit, payload_json, prev_hash, entry_hash
           FROM (
             SELECT seq, guild_id, created_at_ms, event_type, old_commit, new_commit, payload_json, prev_hash, entry_hash
             FROM polity_audit_chain WHERE guild_id = ?1 OR guild_id IS NULL ORDER BY seq DESC LIMIT 500
           ) ORDER BY seq ASC`,
        )
          .bind(guildId)
          .all<AuditRow>();
    return jsonResponse({
      hasMore: (results ?? []).length === 500,
      blocks: (results ?? []).map((b) => ({
        seq: Number(b.seq),
        guildId: b.guild_id,
        createdAtMs: Number(b.created_at_ms),
        eventType: b.event_type,
        oldCommit: b.old_commit,
        newCommit: b.new_commit,
        payload: safeJsonParse<Record<string, unknown>>(b.payload_json, {}),
        prevHash: b.prev_hash,
        entryHash: b.entry_hash,
      })),
    });
  }

  // 6b. Authenticated Citizen Context Status JSON API
  const session = await getAuthenticatedSession(request, env, guildId);
  if (isRead && subPath === '/api/my-context') {
    if (!session) return jsonResponse({ error: 'unauthorized' }, 401);
    const row = await env.LAWS.prepare(
      `SELECT human_text, auto_draft, effective_text, auto_update_enabled, is_active_voter, active_voter_reason, updated_at_ms
       FROM polity_citizen_contexts WHERE guild_id = ?1 AND user_id = ?2`,
    )
      .bind(guildId, session.uid)
      .first<{
        human_text: string;
        auto_draft: string;
        effective_text: string;
        auto_update_enabled: number;
        is_active_voter: number;
        active_voter_reason: string;
        updated_at_ms: number;
      }>();
    const effective = (row?.effective_text ?? '').trim() || (row?.human_text ?? '').trim() || (row?.auto_draft ?? '').trim();
    return jsonResponse({
      updatedAtMs: Number(row?.updated_at_ms ?? 0),
      hasHumanText: Boolean(row?.human_text && row.human_text.trim().length > 0),
      hasAutoDraft: Boolean(row?.auto_draft && row.auto_draft.trim().length > 0),
      hasEffectiveText: effective.length > 0,
      autoUpdateEnabled: row?.auto_update_enabled === 0 ? false : true,
      isActiveVoter: row ? row.is_active_voter !== 0 && effective.length > 0 : false,
      activeVoterReason: row?.active_voter_reason ?? '',
    });
  }

  // 6c. Authenticated Personal Court Cases Status API (strictly `target_user_id = session.uid`)
  if (isRead && subPath === '/api/my-cases') {
    if (!session) return jsonResponse({ error: 'unauthorized' }, 401);
    const res = await env.LAWS.prepare(
      `SELECT case_id, status, updated_at_ms FROM polity_police_cases
       WHERE guild_id = ?1 AND target_user_id = ?2 ORDER BY updated_at_ms DESC LIMIT 20`,
    )
      .bind(guildId, session.uid)
      .all<{ case_id: string; status: string; updated_at_ms: number }>()
      .catch(() => ({ results: [] as Array<{ case_id: string; status: string; updated_at_ms: number }> }));
    const rows = res.results ?? [];
    const latestUpdatedAtMs = rows.reduce((mx, r) => Math.max(mx, Number(r.updated_at_ms || 0)), 0);
    return jsonResponse({
      latestUpdatedAtMs,
      hasPending: rows.some((r) => r.status === 'adjudicating'),
    });
  }

  // 7. Authenticated Human POST Actions
  const postResp = await handleHumanPostAction({ request, env, url, guildId, subPath, session });
  if (postResp) return postResp;
  if (!isRead) return jsonResponse({ error: 'method not allowed' }, 405);

  // 8. Public / Session-Aware HTML Console Pages
  const { kernel, charter, activeProposalCount } = await loadKernel(env, guildId);
  const page = (title: string, activeTab: ActiveTab, bodyHtml: string, status = 200) =>
    htmlResponse(
      renderPageShell({
        guildId,
        title,
        activeTab,
        bodyHtml,
        kernel,
        session,
        returnTo: url.pathname + url.search,
        activeProposalCount,
      }),
      status,
    );

  // Tab: ルール (`/<guildId>/rules`)
  if (subPath === '/rules') {
    const [rulesMeta, delibMeta, telemetry] = await Promise.all([
      loadPolityMeta<{ items?: RuleGuideItemMeta[] }>(env, guildId, 'rules'),
      loadPolityMeta<{ open?: DeliberationMeta[] }>(env, guildId, 'deliberations'),
      loadPolityMeta<TelemetryMeta>(env, guildId, 'telemetry'),
    ]);
    return page(
      'ルール',
      'rules',
      renderRulesView({
        guildId,
        kernel,
        rules: Array.isArray(rulesMeta?.items) ? rulesMeta.items : [],
        activeProposalCount,
        openDeliberations: Array.isArray(delibMeta?.open) ? delibMeta.open : [],
        activeVoterCount: Number(telemetry?.contextStats?.activeVoterCount ?? 0),
      }),
    );
  }

  // Tab 4-alt: 稼働中の法律モジュール一覧 (`/<guildId>/laws`)
  if (subPath === '/laws') {
    const lawsMeta = await loadPolityMeta<{ modules?: LawModuleMeta[]; commandNames?: string[] }>(env, guildId, 'laws');
    return page(
      '法律一覧',
      'code',
      renderLawsDirectoryView({
        guildId,
        kernel,
        modules: Array.isArray(lawsMeta?.modules) ? lawsMeta.modules : [],
        commandNames: Array.isArray(lawsMeta?.commandNames) ? lawsMeta.commandNames : [],
      }),
    );
  }

  // Tab 1 (Default Landing): 議会 (`/<guildId>` and `/<guildId>/parliament`)
  if (subPath === '/' || subPath === '/parliament') {
    const [propRes, execRes, delibMeta] = await Promise.all([
      env.LAWS.prepare(`SELECT * FROM polity_proposals WHERE guild_id = ?1 ORDER BY created_at_ms DESC LIMIT 60`)
        .bind(guildId)
        .all<ProposalRow>(),
      env.LAWS.prepare(`SELECT * FROM polity_executive_runs WHERE guild_id = ?1 ORDER BY started_at_ms DESC LIMIT 30`)
        .bind(guildId)
        .all<ExecutiveRunRow>()
        .catch(() => ({ results: [] as ExecutiveRunRow[] })),
      loadPolityMeta<{ open?: DeliberationMeta[] }>(env, guildId, 'deliberations'),
    ]);
    return page(
      '議会',
      'parliament',
      renderParliamentView({
        guildId,
        kernel,
        proposals: propRes.results ?? [],
        executiveRuns: execRes.results ?? [],
        openDeliberations: Array.isArray(delibMeta?.open) ? delibMeta.open : [],
      }),
    );
  }

  // Tab 1b: 議案詳細 (`/<guildId>/parliament/<proposalId>`)
  const propDetail = subPath.match(/^\/parliament\/([^/]+)$/);
  if (propDetail) {
    const proposalId = safeDecodeUriComponent(propDetail[1]!);
    if (!proposalId) return jsonResponse({ error: 'malformed proposal id' }, 400);
    const proposal = await env.LAWS.prepare(`SELECT * FROM polity_proposals WHERE guild_id = ?1 AND proposal_id = ?2`)
      .bind(guildId, proposalId)
      .first<ProposalRow>();
    if (!proposal) {
      return page(
        '404',
        'parliament',
        `<div class="wrap-home"><div class="surface surface-pad"><h1>404</h1><p class="page-lead">指定された議案は存在しません。</p><div class="mt-md"><a class="btn btn-secondary btn-sm" href="/${guildId}">議会に戻る</a></div></div></div>`,
        404,
      );
    }
    const [obsMeta, myEval, myLastVoteRow, anonEvals] = await Promise.all([
      loadPolityMeta<{ roleId?: string; userIds?: string[] }>(env, guildId, 'observers'),
      session
        ? env.LAWS.prepare(
            `SELECT proposal_id, score, weight, reason, updated_at_ms
             FROM polity_proposal_citizen_evals WHERE guild_id = ?1 AND proposal_id = ?2 AND user_id = ?3`,
          )
            .bind(guildId, proposalId, session.uid)
            .first<CitizenEvalRow>()
        : Promise.resolve(null),
      session
        ? env.LAWS.prepare(
            `SELECT kind, timestamp_ms FROM polity_signed_web_actions
             WHERE guild_id = ?1 AND actor_user_id = ?2 AND target_id = ?3
               AND kind IN ('observer_vote_approve', 'observer_vote_reject', 'observer_rollback')
             ORDER BY timestamp_ms DESC LIMIT 1`,
          )
            .bind(guildId, session.uid, proposalId)
            .first<{ kind: string; timestamp_ms: number }>()
            .catch(() => null)
        : Promise.resolve(null),
      env.LAWS.prepare(
        `SELECT score, weight, reason FROM polity_proposal_citizen_evals
         WHERE guild_id = ?1 AND proposal_id = ?2
         ORDER BY CASE WHEN score >= 0 THEN 0 ELSE 1 END, COALESCE(weight, 1.0) DESC, score DESC
         LIMIT 120`,
      )
        .bind(guildId, proposalId)
        .all<AnonymousBallotEvalRow>()
        .then((r) => r.results ?? [])
        .catch(() => []),
    ]);
    const isObserver = Boolean(session && obsMeta?.userIds?.includes(session.uid));
    const myVoteChoice =
      myLastVoteRow?.kind === 'observer_vote_approve'
        ? 'approve'
        : myLastVoteRow?.kind === 'observer_rollback'
          ? 'rollback'
          : myLastVoteRow?.kind === 'observer_vote_reject'
            ? 'reject'
            : null;
    return page(
      proposal.title,
      'parliament',
      renderProposalDetailView({
        guildId,
        kernel,
        proposal,
        session,
        isObserver,
        myEval,
        anonEvals,
        myVoteChoice,
        voted: url.searchParams.get('voted') === '1',
        errorCode: url.searchParams.get('err') ?? undefined,
        returnTo: url.pathname,
      }),
    );
  }

  // Tab 2: 裁判所 (`/<guildId>/court`)
  if (subPath === '/court') {
    const [rulingsRes, statsRes, petitionsRes, myCasesRes] = await Promise.all([
      env.LAWS.prepare(
        `SELECT * FROM polity_proposals
         WHERE guild_id = ?1
           AND LOWER(status) NOT IN ('sandbox_failed', 'forbidden')
           AND (court_approved = 1 OR LOWER(status) = 'court_rejected' OR LENGTH(TRIM(COALESCE(court_notes, ''))) > 0)
         ORDER BY created_at_ms DESC LIMIT 40`,
      )
        .bind(guildId)
        .all<ProposalRow>(),
      env.LAWS.prepare(
        `SELECT rule_id, status, COUNT(*) AS cnt FROM polity_police_cases WHERE guild_id = ?1 GROUP BY rule_id, status`,
      )
        .bind(guildId)
        .all<PoliceCaseStatRow>()
        .catch(() => ({ results: [] as PoliceCaseStatRow[] })),
      env.LAWS.prepare(
        `SELECT petition_id, petitioner_user_id, subject, reason, verdict, tag_name, summary, notes,
                remediation_paths_json, remediation_pending, thread_url, created_at_ms, updated_at_ms
         FROM polity_court_petitions WHERE guild_id = ?1 ORDER BY created_at_ms DESC LIMIT 40`,
      )
        .bind(guildId)
        .all<CourtPetitionRow>()
        .catch(() => ({ results: [] as CourtPetitionRow[] })),
      session
        ? env.LAWS.prepare(
            `SELECT case_id, rule_id, status, severity, evidence_summary, defense_text, verdict_reason,
                    defense_deadline_ms, active_sanction_summary, active_sanction_expires_at_ms, court_thread_url, created_at_ms, updated_at_ms
             FROM polity_police_cases
             WHERE guild_id = ?1 AND target_user_id = ?2
             ORDER BY created_at_ms DESC LIMIT 20`,
          )
            .bind(guildId, session.uid)
            .all<PoliceCaseRow>()
            .catch(() => ({ results: [] as PoliceCaseRow[] }))
        : Promise.resolve({ results: [] as PoliceCaseRow[] }),
    ]);
    return page(
      '裁判所',
      'court',
      renderCourtView({
        guildId,
        session,
        myCases: myCasesRes.results ?? [],
        petitions: petitionsRes.results ?? [],
        courtRulings: rulingsRes.results ?? [],
        caseStats: statsRes.results ?? [],
        appealed: url.searchParams.get('appealed') === '1',
        defended: url.searchParams.get('defended') === '1',
        petitioned: url.searchParams.get('petitioned') === '1',
        errorCode: url.searchParams.get('err') ?? undefined,
        returnTo: url.pathname,
      }),
    );
  }

  // Tab 3: コンテキスト (`/<guildId>/context`)
  if (subPath === '/context') {
    const charterMaxChars = Math.max(200, Math.min(10_000, Number(charter?.maxCitizenContextChars ?? 2000) || 2000));
    const [telemetry, ctxRow, myEvalsRes] = await Promise.all([
      loadPolityMeta<TelemetryMeta>(env, guildId, 'telemetry'),
      session
        ? env.LAWS.prepare(
            `SELECT human_text, auto_draft, effective_text, auto_update_enabled, is_active_voter, active_voter_reason, max_chars, updated_at_ms
             FROM polity_citizen_contexts WHERE guild_id = ?1 AND user_id = ?2`,
          )
            .bind(guildId, session.uid)
            .first<{
              human_text: string;
              auto_draft: string;
              effective_text: string;
              auto_update_enabled: number;
              is_active_voter: number;
              active_voter_reason: string;
              max_chars: number;
              updated_at_ms: number;
            }>()
        : Promise.resolve(null),
      session
        ? env.LAWS.prepare(`
            SELECT e.proposal_id, e.score, e.weight, e.reason, e.updated_at_ms,
                   p.title AS proposal_title, p.status AS proposal_status
            FROM polity_proposal_citizen_evals e
            LEFT JOIN polity_proposals p ON p.guild_id = e.guild_id AND p.proposal_id = e.proposal_id
            WHERE e.guild_id = ?1 AND e.user_id = ?2
            ORDER BY e.updated_at_ms DESC LIMIT 20
          `)
            .bind(guildId, session.uid)
            .all<CitizenEvalRow>()
        : Promise.resolve({ results: [] as CitizenEvalRow[] }),
    ]);
    return page(
      'マイ方針',
      'context',
      renderContextView({
        guildId,
        session,
        row: ctxRow,
        charterMaxChars,
        activeVoterCount: Number(telemetry?.contextStats?.activeVoterCount ?? 0),
        contextStats: telemetry?.contextStats,
        myEvals: myEvalsRes.results ?? [],
        saved: url.searchParams.get('saved') === '1',
        locked: url.searchParams.get('locked') === '1',
        deleted: url.searchParams.get('deleted') === '1',
        autoTriggered: url.searchParams.get('auto') === '1',
        errorCode: url.searchParams.get('err') ?? undefined,
        returnTo: url.pathname,
      }),
    );
  }

  // Tab 4: コード — Git-native Repository Root (`/code`) & Directory Browser (`/tree/<dir>`)
  if (subPath === '/code' || subPath === '/tree' || subPath.startsWith('/tree/')) {
    const rawDir = subPath.startsWith('/tree/') ? safeDecodeUriComponent(subPath.slice(6)) : '';
    if (rawDir === null) return jsonResponse({ error: 'malformed path encoding' }, 400);
    const dirPath = normalizeAllowedDirPath(rawDir);
    if (dirPath === null) {
      return page(
        '閲覧制限',
        'code',
        `<div class="wrap-home"><div class="surface surface-pad"><h1>閲覧できません</h1><p class="page-lead">公開対象は <code>constitution/**</code>・<code>laws/**</code>・<code>worker/src/polity/**</code> のみです。物理層（<code>host/**</code>）や非公開ファイルは閲覧できません。</p><div class="mt-md"><a class="btn btn-secondary btn-sm" href="/${guildId}/code">コードへ戻る</a></div></div></div>`,
        403,
      );
    }

    const [tree, commits] = await Promise.all([
      loadWorkspaceTree(env, guildId),
      loadRecentGitCommits(env, guildId, 40),
    ]);

    const readmeCandidate =
      dirPath === ''
        ? 'constitution/CONSTITUTION.md'
        : dirPath === 'constitution'
          ? 'constitution/CONSTITUTION.md'
          : `${dirPath}/LAW.md`;
    const readmeRow = await env.LAWS.prepare(`SELECT path, content FROM polity_code_files WHERE guild_id = ?1 AND path = ?2`)
      .bind(guildId, readmeCandidate)
      .first<{ path: string; content: string }>();

    return page(
      dirPath ? `${dirPath}/ — コード` : 'コード',
      'code',
      renderCodeTreeView({
        guildId,
        kernel,
        tree,
        dirPath,
        commits,
        readmeMd: readmeRow?.content ?? null,
        readmePath: readmeRow?.path ?? null,
      }),
    );
  }

  // Tab 4b: Git Blob Viewer (`/blob/<path>` and `/code/<path>`)
  if (subPath.startsWith('/blob/') || subPath.startsWith('/code/')) {
    const requestedRaw = safeDecodeUriComponent(subPath.slice(6));
    if (requestedRaw === null) return jsonResponse({ error: 'malformed path encoding' }, 400);
    const normalized = normalizeAllowedCodePath(requestedRaw);
    if (!normalized) {
      return page(
        '閲覧制限',
        'code',
        `<div class="wrap-home"><div class="surface surface-pad"><h1>閲覧できません</h1><p class="page-lead">公開対象は <code>constitution/**</code>・<code>laws/**</code>・<code>worker/src/polity/**</code> のみです。物理層（<code>host/**</code>）や非公開ファイルは閲覧できません。</p><div class="mt-md"><a class="btn btn-secondary btn-sm" href="/${guildId}/code">コードへ戻る</a></div></div></div>`,
        403,
      );
    }

    const [tree, selectedFile, allCommits, recentProposals] = await Promise.all([
      loadWorkspaceTree(env, guildId),
      env.LAWS.prepare(
        `SELECT path, commit_sha, tier, sha256, size_bytes, content, updated_at_ms
         FROM polity_code_files WHERE guild_id = ?1 AND path = ?2`,
      )
        .bind(guildId, normalized)
        .first<CodeFileRow>(),
      loadRecentGitCommits(env, guildId, 40),
      env.LAWS.prepare(
        `SELECT proposal_id, tier, status, title, changed_files_json, created_at_ms
         FROM polity_proposals WHERE guild_id = ?1 ORDER BY created_at_ms DESC LIMIT 40`,
      )
        .bind(guildId)
        .all<Pick<ProposalRow, 'proposal_id' | 'tier' | 'status' | 'title' | 'changed_files_json' | 'created_at_ms'>>(),
    ]);
    if (!selectedFile) {
      return page(
        '404',
        'code',
        `<div class="wrap-home"><div class="surface surface-pad"><h1>404</h1><p class="page-lead">該当ファイルは現在のスナップショットに存在しません。</p><div class="mt-md"><a class="btn btn-secondary btn-sm" href="/${guildId}/code">コードへ戻る</a></div></div></div>`,
        404,
      );
    }

    const fileCommits = allCommits
      .filter((c) => safeJsonParse<string[]>(c.files_json, []).includes(selectedFile.path))
      .slice(0, 8);
    const relatedProposals = (recentProposals.results ?? [])
      .filter((p) => safeJsonParse<string[]>(p.changed_files_json, []).includes(selectedFile.path))
      .slice(0, 6);

    let pairedLawMd: string | null = null;
    let pairedLawDir = '';
    if (!selectedFile.path.endsWith('.md')) {
      if (selectedFile.path.startsWith('constitution/')) {
        const mdRow = await env.LAWS.prepare(`SELECT content FROM polity_code_files WHERE guild_id = ?1 AND path = ?2`)
          .bind(guildId, 'constitution/CONSTITUTION.md')
          .first<{ content: string }>();
        pairedLawMd = mdRow?.content ?? null;
        pairedLawDir = 'constitution';
      } else if (selectedFile.path.startsWith('laws/')) {
        let dir = selectedFile.path.slice(0, selectedFile.path.lastIndexOf('/'));
        while (dir && dir !== 'laws') {
          const mdRow = await env.LAWS.prepare(`SELECT content FROM polity_code_files WHERE guild_id = ?1 AND path = ?2`)
            .bind(guildId, `${dir}/LAW.md`)
            .first<{ content: string }>();
          if (mdRow?.content) {
            pairedLawMd = mdRow.content;
            pairedLawDir = dir;
            break;
          }
          const slash = dir.lastIndexOf('/');
          dir = slash > 0 ? dir.slice(0, slash) : '';
        }
      }
    }

    return page(
      selectedFile.path,
      'code',
      renderCodeBlobView({
        guildId,
        kernel,
        tree,
        selectedFile,
        pairedLawMd,
        pairedLawDir,
        fileCommits,
        relatedProposals,
      }),
    );
  }

  // Tab 4c: Code Search (`/search?q=...`)
  if (subPath === '/search') {
    const query = (url.searchParams.get('q') ?? '').trim().slice(0, 120);
    const [tree, hits] = await Promise.all([
      loadWorkspaceTree(env, guildId),
      query ? searchCodeInD1(env, guildId, query, 50) : Promise.resolve([] as CodeSearchHit[]),
    ]);
    return page(
      query ? `検索: ${query}` : 'コード検索',
      'code',
      renderCodeSearchView({ guildId, kernel, tree, query, hits }),
    );
  }

  // Tab 4d: Git Commits History (`/commits`)
  if (subPath === '/commits') {
    const pathFilter = (url.searchParams.get('path') ?? '').trim();
    const [tree, allCommits] = await Promise.all([
      loadWorkspaceTree(env, guildId),
      loadRecentGitCommits(env, guildId, pathFilter ? 150 : 50),
    ]);
    const commits = pathFilter
      ? allCommits.filter((c) => safeJsonParse<string[]>(c.files_json, []).some((f) => f === pathFilter || f.startsWith(`${pathFilter}/`)))
      : allCommits;
    return page(
      'コミット履歴',
      'code',
      renderGitCommitsView({ guildId, kernel, tree, commits, pathFilter }),
    );
  }

  // Tab 4e: Git Commit Detail (`/commit/<sha>`)
  const commitMatch = subPath.match(/^\/commit\/([0-9a-fA-F]{7,40})$/);
  if (commitMatch) {
    const shaPrefix = commitMatch[1]!.toLowerCase();
    const [tree, commit] = await Promise.all([
      loadWorkspaceTree(env, guildId),
      env.LAWS.prepare(
        `SELECT sha, parent_sha, tag_name, subject, body, author_name, committed_at_ms, files_json, diff_text, proposal_id
         FROM polity_git_commits WHERE guild_id = ?1 AND LOWER(sha) LIKE ?2 LIMIT 1`,
      )
        .bind(guildId, `${shaPrefix}%`)
        .first<GitCommitRow>()
        .catch(() => null),
    ]);
    if (!commit) {
      return page(
        '404',
        'code',
        `<div class="wrap-home"><div class="surface surface-pad"><h1>404</h1><p class="page-lead">指定されたコミットは現在の履歴スナップショットに見つかりませんでした。</p><div class="mt-md"><a class="btn btn-secondary btn-sm" href="/${guildId}/commits">コミット履歴へ戻る</a></div></div></div>`,
        404,
      );
    }
    const linkedProposal = commit.proposal_id
      ? await env.LAWS.prepare(`SELECT proposal_id, title, status, tier FROM polity_proposals WHERE guild_id = ?1 AND proposal_id = ?2`)
          .bind(guildId, commit.proposal_id)
          .first<Pick<ProposalRow, 'proposal_id' | 'title' | 'status' | 'tier'>>()
      : null;
    return page(
      `${commit.sha.slice(0, 7)} — コミット`,
      'code',
      renderGitCommitDetailView({ guildId, kernel, tree, commit, linkedProposal }),
    );
  }

  // Tab 4f: 白書・歴史 (`/chronicle`)
  if (subPath === '/chronicle' || subPath.startsWith('/chronicle/')) {
    const requestedKey = subPath.startsWith('/chronicle/') ? safeDecodeUriComponent(subPath.slice(11)) : '';
    if (requestedKey === null) return jsonResponse({ error: 'malformed chronicle key' }, 400);
    const tree = await loadWorkspaceTree(env, guildId);
    const targetKey = requestedKey || tree.docs[0]?.doc_key || '';
    const selectedDoc = targetKey
      ? await env.LAWS.prepare(
          `SELECT doc_key, kind, title, content_md, version, updated_at_ms
           FROM polity_chronicles WHERE guild_id = ?1 AND doc_key = ?2`,
        )
          .bind(guildId, targetKey)
          .first<ChronicleRow>()
      : null;

    if (requestedKey && !selectedDoc) {
      return page(
        '404',
        'code',
        `<div class="wrap-home"><div class="surface surface-pad"><h1>404</h1><p class="page-lead">指定された白書・資料は見つかりませんでした。</p><div class="mt-md"><a class="btn btn-secondary btn-sm" href="/${guildId}/chronicle">白書へ戻る</a></div></div></div>`,
        404,
      );
    }
    return page(
      selectedDoc ? selectedDoc.title : '白書',
      'code',
      renderChronicleWorkspaceView({ guildId, kernel, tree, selectedDoc }),
    );
  }

  // Tab 4g: 監査ログ (`/audit` with filter & pagination)
  if (subPath === '/audit') {
    const eventFilter = (url.searchParams.get('event') ?? '').trim().slice(0, 40);
    const queryFilter = (url.searchParams.get('q') ?? '').trim().slice(0, 80);
    const beforeSeqRaw = url.searchParams.get('beforeSeq');
    const beforeSeq = beforeSeqRaw && /^\d+$/.test(beforeSeqRaw) ? Number(beforeSeqRaw) : null;
    const PAGE_SIZE = 50;

    const eventCategories: Record<string, readonly string[]> = {
      legislation: ['proposal_created', 'proposal_enacted', 'proposal_rolled_back', 'proposal_rollback_conflict', 'proposal_draft_aborted'],
      court: ['court_patch_review', 'court_petition_adjudicated'],
      cycle: ['governance_cycle_completed'],
      police: ['rule_case_filed', 'rule_case_adjudicated', 'sanction_applied', 'sanction_apply_failed', 'sanction_revoked', 'police_patrol_completed', 'police_severe_escalation'],
      security: ['prompt_injection_flagged', 'prompt_injection_quarantined', 'law_circuit_tripped', 'departed_member_web_action_ignored', 'unhandled_rejection'],
    };

    const whereParts: string[] = ['(guild_id = ?1 OR guild_id IS NULL)'];
    const params: unknown[] = [guildId];
    if (beforeSeq !== null) {
      params.push(beforeSeq);
      whereParts.push(`seq < ?${params.length}`);
    }
    const catEvents = eventFilter ? eventCategories[eventFilter] : undefined;
    if (catEvents && catEvents.length > 0) {
      const ph = catEvents.map((ev) => {
        params.push(ev);
        return `?${params.length}`;
      });
      whereParts.push(`event_type IN (${ph.join(',')})`);
    }
    if (queryFilter) {
      const escQ = `%${queryFilter.replace(/[\\%_]/g, '\\$&')}%`;
      params.push(escQ);
      const pIdx = params.length;
      whereParts.push(`(event_type LIKE ?${pIdx} ESCAPE '\\' OR payload_json LIKE ?${pIdx} ESCAPE '\\' OR COALESCE(new_commit, '') LIKE ?${pIdx} ESCAPE '\\')`);
    }
    params.push(PAGE_SIZE + 1);
    const limitIdx = params.length;

    const auditRes = await env.LAWS.prepare(
      `SELECT seq, guild_id, created_at_ms, event_type, old_commit, new_commit, payload_json, prev_hash, entry_hash
       FROM polity_audit_chain
       WHERE ${whereParts.join(' AND ')}
       ORDER BY seq DESC LIMIT ?${limitIdx}`,
    )
      .bind(...params)
      .all<AuditRow>();
    const fetched = auditRes.results ?? [];
    const hasMore = fetched.length > PAGE_SIZE;
    const auditBlocks = hasMore ? fetched.slice(0, PAGE_SIZE) : fetched;
    const nextBeforeSeq = hasMore && auditBlocks.length > 0 ? Number(auditBlocks[auditBlocks.length - 1]!.seq) : null;

    return page(
      '監査ログ',
      'code',
      renderAuditWorkspaceView({
        guildId,
        kernel,
        tree: { files: [], docs: [] },
        auditBlocks,
        eventFilter,
        queryFilter,
        hasMore,
        nextBeforeSeq,
      }),
    );
  }

  return page(
    '404',
    'parliament',
    `<div class="wrap-home"><div class="surface surface-pad"><h1>404</h1><p class="page-lead">指定されたページは存在しません。</p><div class="mt-md"><a class="btn btn-secondary btn-sm" href="/${guildId}">議会へ戻る</a></div></div></div>`,
    404,
  );
}
