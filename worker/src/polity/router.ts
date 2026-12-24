import { CLOSED_PROPOSAL_STATUSES_LIST } from '../../../constitution/proposal-state.ts';
import { handleHumanPostAction, handleLogoutPost, safeDecodeUriComponent } from './actions.ts';
import { allowedGuildIds, authConfigured, finishLogin, loginRedirect, siteOrigin } from './auth.ts';
import { POLITY_CLIENT_JS } from './client.ts';
import { renderPageShell, type ActiveTab, type KernelMeta } from './layout.ts';
import {
  esc,
  getAuthenticatedSession,
  htmlResponse,
  jsonResponse,
  normalizeAllowedCodePath,
  redirectResponse,
  resolveDefaultGuildId,
  safePolityNext,
  type PolityEnv,
} from './security.ts';
import { POLITY_CSS } from './styles.ts';
import { handleHostSyncApi } from './sync-api.ts';
import {
  renderAuditWorkspaceView,
  renderChronicleWorkspaceView,
  renderCodeBlobView,
  renderContextView,
  renderCourtView,
  renderParliamentView,
  renderProposalDetailView,
  type AuditRow,
  type CharterMeta,
  type ChronicleRow,
  type ChronicleSummary,
  type CitizenEvalRow,
  type CodeFileRow,
  type CodeFileSummary,
  type ExecutiveRunRow,
  type LawModuleMeta,
  type PoliceCaseRow,
  type PoliceCaseStatRow,
  type ProposalRow,
  type WorkspaceTreeData,
} from './views.ts';

const CLOSED_STATUS_SQL = CLOSED_PROPOSAL_STATUSES_LIST.map((s) => `'${s}'`).join(',');

async function loadMeta<T>(env: PolityEnv, guildId: string, key: string): Promise<T | null> {
  const row = await env.LAWS.prepare(`SELECT value_json FROM polity_meta WHERE guild_id = ?1 AND meta_key = ?2`)
    .bind(guildId, key)
    .first<{ value_json: string }>();
  if (!row?.value_json) return null;
  try {
    return JSON.parse(row.value_json) as T;
  } catch {
    return null;
  }
}

async function loadKernelAndLaws(
  env: PolityEnv,
  guildId: string,
): Promise<{
  readonly kernel: KernelMeta;
  readonly charter: CharterMeta | null;
  readonly modules: LawModuleMeta[];
  readonly activeProposalCount: number;
}> {
  const [charter, lawsMeta, activePropRow] = await Promise.all([
    loadMeta<CharterMeta>(env, guildId, 'charter'),
    loadMeta<{ activeCommit?: string; modules?: LawModuleMeta[] }>(env, guildId, 'laws'),
    env.LAWS.prepare(
      `SELECT COUNT(*) AS cnt FROM polity_proposals WHERE guild_id = ?1 AND LOWER(status) NOT IN (${CLOSED_STATUS_SQL})`,
    )
      .bind(guildId)
      .first<{ cnt: number }>(),
  ]);
  const kernel: KernelMeta = {
    activeCommit: charter?.activeCommit ?? lawsMeta?.activeCommit ?? 'genesis',
    ...(charter?.activeVersion ? { activeVersion: charter.activeVersion } : {}),
    ...(charter?.publicRepoUrl ? { publicRepoUrl: charter.publicRepoUrl } : {}),
    constitutionVersion: charter?.version ?? '2.0.0-unified-code',
    canonicalModel: charter?.canonicalLawModel
      ? `${charter.canonicalLawModel.provider}/${charter.canonicalLawModel.model}`
      : 'openai/gpt-6-luna',
  };
  return { kernel, charter, modules: lawsMeta?.modules ?? [], activeProposalCount: Number(activePropRow?.cnt ?? 0) };
}

async function loadWorkspaceTree(env: PolityEnv, guildId: string): Promise<WorkspaceTreeData> {
  const [filesRes, docsRes] = await Promise.all([
    env.LAWS.prepare(`SELECT path, tier FROM polity_code_files WHERE guild_id = ?1 ORDER BY path ASC`)
      .bind(guildId)
      .all<CodeFileSummary>(),
    env.LAWS.prepare(
      `SELECT doc_key, kind, title FROM polity_chronicles WHERE guild_id = ?1
       ORDER BY CASE WHEN kind = 'whitepaper' THEN 0 ELSE 1 END, updated_at_ms DESC LIMIT 40`,
    )
      .bind(guildId)
      .all<ChronicleSummary>(),
  ]);
  return { files: filesRes.results ?? [], docs: docsRes.results ?? [] };
}

export async function handlePolityNativeRequest(request: Request, env: PolityEnv, url: URL): Promise<Response> {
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
    const result = await finishLogin(request, env);
    if (result.ok) return result.response;
    return htmlResponse(
      `<!doctype html><html lang="ja"><meta charset="utf-8"><title>ログイン失敗 — Sakana</title><body><h1>ログインできませんでした</h1><p>${esc(result.reason)}</p></body></html>`,
      result.status,
    );
  }

  // 4. Root `/` -> default guild & legacy `/<guildId>/polity/*` redirects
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
    if (subPath === '/rules') return redirectResponse(`/${guildId}`, 302);
    if (subPath === '/proposals' || subPath === '/changes') return redirectResponse(`/${guildId}/parliament`, 302);
    if (subPath === '/records') return redirectResponse(`/${guildId}/parliament#sessions`, 302);
    if (subPath.startsWith('/proposal/')) return redirectResponse(`/${guildId}/parliament/${subPath.slice(10)}`, 302);
    if (subPath.startsWith('/changes/')) return redirectResponse(`/${guildId}/parliament/${subPath.slice(9)}`, 302);
    if (subPath === '/code') return redirectResponse(`/${guildId}/blob/constitution/charter.ts`, 302);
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
      return htmlResponse(
        '<!doctype html><html lang="ja"><meta charset="utf-8"><title>ログイン未設定 — Sakana</title><body><h1>Discord ログイン設定が未完了です</h1><p>環境変数（DISCORD_CLIENT_ID / DISCORD_CLIENT_SECRET / SESSION_SECRET）を確認してください。</p></body></html>',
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

  // 6. Public Audit Chain JSON API for client-side Web Crypto SHA-256 verification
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
        payload: JSON.parse(b.payload_json || '{}'),
        prevHash: b.prev_hash,
        entryHash: b.entry_hash,
      })),
    });
  }

  // 6b. Authenticated Citizen Context Status JSON API (used by `/context?auto=1` auto-polling)
  const session = await getAuthenticatedSession(request, env, guildId);
  if (isRead && subPath === '/api/my-context') {
    if (!session) return jsonResponse({ error: 'unauthorized' }, 401);
    const row = await env.LAWS.prepare(
      `SELECT human_text, auto_draft, effective_text, auto_update_enabled, updated_at_ms
       FROM polity_citizen_contexts WHERE guild_id = ?1 AND user_id = ?2`,
    )
      .bind(guildId, session.uid)
      .first<{
        human_text: string;
        auto_draft: string;
        effective_text: string;
        auto_update_enabled: number;
        updated_at_ms: number;
      }>();
    const effective = (row?.effective_text ?? '').trim() || (row?.human_text ?? '').trim() || (row?.auto_draft ?? '').trim();
    return jsonResponse({
      updatedAtMs: Number(row?.updated_at_ms ?? 0),
      hasHumanText: Boolean(row?.human_text && row.human_text.trim().length > 0),
      hasAutoDraft: Boolean(row?.auto_draft && row.auto_draft.trim().length > 0),
      hasEffectiveText: effective.length > 0,
      autoUpdateEnabled: row?.auto_update_enabled === 0 ? false : true,
    });
  }

  // 6c. Authenticated Private Court Cases Status API (strictly `target_user_id = session.uid`)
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
  const { kernel, charter, activeProposalCount } = await loadKernelAndLaws(env, guildId);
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

  // Tab 1: コード (`/<guildId>`, `/<guildId>/blob/<path>`, `/<guildId>/code/<path>`)
  if (subPath === '/' || subPath.startsWith('/blob/') || subPath.startsWith('/code/')) {
    const isRoot = subPath === '/';
    const requestedRaw = isRoot ? 'constitution/charter.ts' : safeDecodeUriComponent(subPath.slice(6));
    if (requestedRaw === null) return jsonResponse({ error: 'malformed path encoding' }, 400);
    const normalized = normalizeAllowedCodePath(requestedRaw);
    if (!normalized) {
      return page(
        '閲覧制限',
        'code',
        `<div class="wrap-home"><div class="surface surface-pad"><h1>閲覧できません</h1><p class="page-lead">公開対象は <code>constitution/**</code>・<code>laws/**</code>・<code>worker/src/polity/**</code> のみです。物理層（<code>host/**</code>）や非公開ファイルは閲覧できません。</p><div class="mt-md"><a class="btn btn-secondary btn-sm" href="/${guildId}">コードへ戻る</a></div></div></div>`,
        403,
      );
    }

    const [tree, exactFile] = await Promise.all([
      loadWorkspaceTree(env, guildId),
      env.LAWS.prepare(
        `SELECT path, commit_sha, tier, sha256, size_bytes, content, updated_at_ms
         FROM polity_code_files WHERE guild_id = ?1 AND path = ?2`,
      )
        .bind(guildId, normalized)
        .first<CodeFileRow>(),
    ]);
    let selectedFile = exactFile;
    if (isRoot && !selectedFile && tree.files[0]) {
      selectedFile = await env.LAWS.prepare(
        `SELECT path, commit_sha, tier, sha256, size_bytes, content, updated_at_ms
         FROM polity_code_files WHERE guild_id = ?1 AND path = ?2`,
      )
        .bind(guildId, tree.files[0].path)
        .first<CodeFileRow>();
    }
    if (!isRoot && !selectedFile) {
      return page(
        '404',
        'code',
        `<div class="wrap-home"><div class="surface surface-pad"><h1>404</h1><p class="page-lead">該当ファイルは現在のスナップショットに存在しません。</p><div class="mt-md"><a class="btn btn-secondary btn-sm" href="/${guildId}">コードへ戻る</a></div></div></div>`,
        404,
      );
    }

    let pairedLawMd: string | null = null;
    if (selectedFile && !selectedFile.path.endsWith('.md')) {
      if (selectedFile.path.startsWith('constitution/')) {
        const mdRow = await env.LAWS.prepare(`SELECT content FROM polity_code_files WHERE guild_id = ?1 AND path = ?2`)
          .bind(guildId, 'constitution/CONSTITUTION.md')
          .first<{ content: string }>();
        pairedLawMd = mdRow?.content ?? null;
      } else if (selectedFile.path.startsWith('laws/')) {
        let dir = selectedFile.path.slice(0, selectedFile.path.lastIndexOf('/'));
        while (dir && dir !== 'laws') {
          const mdRow = await env.LAWS.prepare(`SELECT content FROM polity_code_files WHERE guild_id = ?1 AND path = ?2`)
            .bind(guildId, `${dir}/LAW.md`)
            .first<{ content: string }>();
          if (mdRow?.content) {
            pairedLawMd = mdRow.content;
            break;
          }
          const slash = dir.lastIndexOf('/');
          dir = slash > 0 ? dir.slice(0, slash) : '';
        }
      }
    }

    return page(selectedFile ? selectedFile.path : 'コード', 'code', renderCodeBlobView({ guildId, tree, selectedFile, pairedLawMd }));
  }

  // Tab 1 (Chronicle): 白書・歴史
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
    return page(selectedDoc ? selectedDoc.title : '白書', 'code', renderChronicleWorkspaceView({ guildId, tree, selectedDoc }));
  }

  // Tab 1 (Audit): 監査ログ
  if (subPath === '/audit') {
    const [tree, auditRes] = await Promise.all([
      loadWorkspaceTree(env, guildId),
      env.LAWS.prepare(
        `SELECT seq, guild_id, created_at_ms, event_type, old_commit, new_commit, payload_json, prev_hash, entry_hash
         FROM polity_audit_chain WHERE guild_id = ?1 OR guild_id IS NULL ORDER BY seq DESC LIMIT 60`,
      )
        .bind(guildId)
        .all<AuditRow>(),
    ]);
    return page('監査ログ', 'code', renderAuditWorkspaceView({ guildId, tree, auditBlocks: auditRes.results ?? [] }));
  }

  // Tab 2: 国会 (`/<guildId>/parliament`) — unified legislative proposals + periodic governance records
  if (subPath === '/parliament') {
    const [propRes, execRes, obsMeta] = await Promise.all([
      env.LAWS.prepare(`SELECT * FROM polity_proposals WHERE guild_id = ?1 ORDER BY created_at_ms DESC LIMIT 50`)
        .bind(guildId)
        .all<ProposalRow>(),
      env.LAWS.prepare(`SELECT * FROM polity_executive_runs WHERE guild_id = ?1 ORDER BY started_at_ms DESC LIMIT 30`)
        .bind(guildId)
        .all<ExecutiveRunRow>()
        .catch(() => ({ results: [] as ExecutiveRunRow[] })),
      loadMeta<{ roleId?: string; userIds?: string[] }>(env, guildId, 'observers'),
    ]);
    const isObserver = Boolean(session && obsMeta?.userIds?.includes(session.uid));
    return page(
      '国会',
      'parliament',
      renderParliamentView({
        guildId,
        proposals: propRes.results ?? [],
        executiveRuns: execRes.results ?? [],
        isObserver,
        vetoed: url.searchParams.get('vetoed') === '1',
      }),
    );
  }

  // Tab 2b: 議案詳細 (`/<guildId>/parliament/<proposalId>`)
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
        `<div class="wrap-home"><div class="surface surface-pad"><h1>404</h1><p class="page-lead">指定された議案は存在しません。</p><div class="mt-md"><a class="btn btn-secondary btn-sm" href="/${guildId}/parliament">国会に戻る</a></div></div></div>`,
        404,
      );
    }
    const [obsMeta, myEval] = await Promise.all([
      loadMeta<{ roleId?: string; userIds?: string[] }>(env, guildId, 'observers'),
      session
        ? env.LAWS.prepare(
            `SELECT proposal_id, score, reason, updated_at_ms
             FROM polity_proposal_citizen_evals WHERE guild_id = ?1 AND proposal_id = ?2 AND user_id = ?3`,
          )
            .bind(guildId, proposalId, session.uid)
            .first<CitizenEvalRow>()
        : Promise.resolve(null),
    ]);
    const isObserver = Boolean(session && obsMeta?.userIds?.includes(session.uid));
    return page(
      proposal.title,
      'parliament',
      renderProposalDetailView({
        guildId,
        proposal,
        session,
        isObserver,
        myEval,
        voted: url.searchParams.get('voted') === '1',
        returnTo: url.pathname,
      }),
    );
  }

  // Tab 3: 裁判所 (`/<guildId>/court`) — constitutional review rulings, anonymized enforcement stats & private personal appeals
  if (subPath === '/court') {
    const [rulingsRes, statsRes, myCasesRes] = await Promise.all([
      env.LAWS.prepare(`SELECT * FROM polity_proposals WHERE guild_id = ?1 ORDER BY created_at_ms DESC LIMIT 40`)
        .bind(guildId)
        .all<ProposalRow>(),
      env.LAWS.prepare(
        `SELECT rule_id, status, COUNT(*) AS cnt FROM polity_police_cases WHERE guild_id = ?1 GROUP BY rule_id, status`,
      )
        .bind(guildId)
        .all<PoliceCaseStatRow>()
        .catch(() => ({ results: [] as PoliceCaseStatRow[] })),
      session
        ? env.LAWS.prepare(
            `SELECT case_id, rule_id, status, severity, evidence_summary, defense_text, verdict_reason,
                    active_sanction_summary, active_sanction_expires_at_ms, created_at_ms, updated_at_ms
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
        courtRulings: rulingsRes.results ?? [],
        caseStats: statsRes.results ?? [],
        appealed: url.searchParams.get('appealed') === '1',
        returnTo: url.pathname,
      }),
    );
  }

  // Tab 4: コンテキスト
  if (subPath === '/context') {
    const charterMaxChars = Math.max(200, Math.min(10_000, Number(charter?.maxCitizenContextChars ?? 2000) || 2000));
    const [ctxRow, myEvalsRes] = session
      ? await Promise.all([
          env.LAWS.prepare(
            `SELECT human_text, auto_draft, effective_text, auto_update_enabled, max_chars, updated_at_ms
             FROM polity_citizen_contexts WHERE guild_id = ?1 AND user_id = ?2`,
          )
            .bind(guildId, session.uid)
            .first<{
              human_text: string;
              auto_draft: string;
              effective_text: string;
              auto_update_enabled: number;
              max_chars: number;
              updated_at_ms: number;
            }>(),
          env.LAWS.prepare(`
            SELECT e.proposal_id, e.score, e.reason, e.updated_at_ms, p.title AS proposal_title
            FROM polity_proposal_citizen_evals e
            LEFT JOIN polity_proposals p ON p.guild_id = e.guild_id AND p.proposal_id = e.proposal_id
            WHERE e.guild_id = ?1 AND e.user_id = ?2
            ORDER BY e.updated_at_ms DESC LIMIT 20
          `)
            .bind(guildId, session.uid)
            .all<CitizenEvalRow>(),
        ])
      : [null, { results: [] }];
    return page(
      'コンテキスト',
      'context',
      renderContextView({
        guildId,
        session,
        row: ctxRow,
        charterMaxChars,
        myEvals: myEvalsRes.results ?? [],
        saved: url.searchParams.get('saved') === '1',
        deleted: url.searchParams.get('deleted') === '1',
        autoTriggered: url.searchParams.get('auto') === '1',
        returnTo: url.pathname,
      }),
    );
  }

  return page(
    '404',
    'code',
    `<div class="wrap-home"><div class="surface surface-pad"><h1>404</h1><p class="page-lead">指定されたページは存在しません。</p><div class="mt-md"><a class="btn btn-secondary btn-sm" href="/${guildId}">コード概要へ戻る</a></div></div></div>`,
    404,
  );
}
