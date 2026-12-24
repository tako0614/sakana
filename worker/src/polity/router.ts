import { authConfigured, loginRedirect, siteOrigin } from '../wiki/auth.ts';
import { memoryGuilds } from '../wiki/links.ts';
import { accessFor } from '../wiki/router.ts';
import { POLITY_CLIENT_JS } from './client.ts';
import { renderPageShell, type ActiveTab, type KernelMeta } from './layout.ts';
import {
  clearSessionCookie,
  getAuthenticatedSession,
  htmlResponse,
  isSameOriginPost,
  jsonResponse,
  normalizeAllowedCodePath,
  redirectResponse,
  resolveDefaultGuildId,
  safePolityNext,
  signWebAction,
  type PolityEnv,
} from './security.ts';
import { POLITY_CSS } from './styles.ts';
import { handleHostSyncApi } from './sync-api.ts';
import {
  isProposalActive,
  renderAuditWorkspaceView,
  renderChangesView,
  renderChronicleWorkspaceView,
  renderCodeBlobView,
  renderContextView,
  renderProposalDetailView,
  renderRecordsWorkspaceView,
  type AuditRow,
  type CharterMeta,
  type ChronicleRow,
  type ChronicleSummary,
  type CitizenEvalRow,
  type CodeFileRow,
  type CodeFileSummary,
  type ExecutiveRunRow,
  type LawModuleMeta,
  type ProposalRow,
  type WorkspaceTreeData,
} from './views.ts';

const POST_RATE_LIMIT_WINDOW_MS = 60_000;
const POST_RATE_LIMIT_MAX = 10;
const AUTO_CONTEXT_COOLDOWN_MS = 5 * 60_000;

function safeDecodeUriComponent(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

async function safeFormData(request: Request): Promise<FormData | null> {
  try {
    return await request.formData();
  } catch {
    return null;
  }
}

async function isUserPostRateLimited(env: PolityEnv, guildId: string, userId: string, nowMs: number): Promise<boolean> {
  const row = await env.LAWS.prepare(
    `SELECT COUNT(*) AS cnt FROM polity_signed_web_actions WHERE guild_id = ?1 AND actor_user_id = ?2 AND timestamp_ms >= ?3`,
  )
    .bind(guildId, userId, nowMs - POST_RATE_LIMIT_WINDOW_MS)
    .first<{ cnt: number }>();
  return Number(row?.cnt ?? 0) >= POST_RATE_LIMIT_MAX;
}

async function isAutoContextCoolingDown(env: PolityEnv, guildId: string, userId: string, nowMs: number): Promise<boolean> {
  const row = await env.LAWS.prepare(
    `SELECT timestamp_ms FROM polity_signed_web_actions
     WHERE guild_id = ?1 AND actor_user_id = ?2 AND kind = 'citizen_context_auto' AND timestamp_ms >= ?3
     ORDER BY timestamp_ms DESC LIMIT 1`,
  )
    .bind(guildId, userId, nowMs - AUTO_CONTEXT_COOLDOWN_MS)
    .first<{ timestamp_ms: number }>();
  return Boolean(row?.timestamp_ms);
}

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
      `SELECT COUNT(*) AS cnt FROM polity_proposals
       WHERE guild_id = ?1
         AND LOWER(status) NOT IN (
           'enacted','finalized','rejected','rolled_back','boot_rollback',
           'ballot_rejected','court_rejected','sandbox_failed','forbidden',
           'stale_conflict','expired','failed'
         )`,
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
  const activeProposalCount = Number(activePropRow?.cnt ?? 0);
  return { kernel, charter, modules: lawsMeta?.modules ?? [], activeProposalCount };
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
  return {
    files: filesRes.results ?? [],
    docs: docsRes.results ?? [],
  };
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

  // 2. Host Sync APIs (/api/polity/*)
  if (url.pathname.startsWith('/api/polity/')) {
    return handleHostSyncApi(request, env, url);
  }

  // 3. Root `/` -> default guild
  const defaultGuildId = resolveDefaultGuildId(env);
  if (isRead && (url.pathname === '/' || url.pathname === '/polity')) {
    const qGuild = url.searchParams.get('guild');
    const target = qGuild && /^\d{16,22}$/.test(qGuild) ? qGuild : defaultGuildId;
    return redirectResponse(`/${target}`, 302);
  }

  // Redirect legacy `/<guildId>/polity/*` paths cleanly
  const oldPolity = url.pathname.match(/^\/(\d{16,22})\/polity(\/.*)?$/);
  if (oldPolity && isRead) {
    const gid = oldPolity[1]!;
    const tail = oldPolity[2] || '';
    if (tail === '/proposals') return redirectResponse(`/${gid}/changes`, 302);
    if (tail.startsWith('/proposal/')) return redirectResponse(`/${gid}/changes/${tail.slice(10)}`, 302);
    return redirectResponse(`/${gid}${tail}`, 302);
  }

  const match = url.pathname.match(/^\/(\d{16,22})(\/.*)?$/);
  if (!match) return jsonResponse({ error: 'not found' }, 404);
  const guildId = match[1]!;
  const subPath = (match[2] || '/').replace(/\/+$/, '') || '/';

  // Clean redirects for old aliases
  if (isRead) {
    if (subPath === '/rules') return redirectResponse(`/${guildId}`, 302);
    if (subPath === '/proposals') return redirectResponse(`/${guildId}/changes`, 302);
    if (subPath.startsWith('/proposal/')) return redirectResponse(`/${guildId}/changes/${subPath.slice(10)}`, 302);
    if (subPath === '/code') return redirectResponse(`/${guildId}/blob/constitution/charter.ts`, 302);
  }

  // Polity Discord OAuth Login & Logout (independent of Memory Wiki on/off setting)
  if (isRead && subPath === '/login') {
    const allowedGuilds = memoryGuilds(env);
    if (!allowedGuilds.includes(guildId) && guildId !== defaultGuildId) {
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
    if (request.method !== 'POST') return jsonResponse({ error: 'method not allowed' }, 405);
    if (!isSameOriginPost(request, url)) return jsonResponse({ error: 'invalid origin (CSRF check failed)' }, 403);
    return new Response(null, {
      status: 303,
      headers: {
        location: `/${guildId}`,
        'set-cookie': clearSessionCookie(url, guildId),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  }

  // Public Audit Chain JSON API for client-side Web Crypto SHA-256 verification.
  // Scoped strictly to `guild_id = ?1 OR guild_id IS NULL` so multi-guild deployments NEVER cross-leak audit payloads.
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

  const session = await getAuthenticatedSession(request, env, guildId);

  // Authenticated Human POST Actions (Same-Origin CSRF + Discord OAuth + HMAC-SHA256)
  if (request.method === 'POST' && subPath === '/context') {
    if (!isSameOriginPost(request, url)) return jsonResponse({ error: 'invalid origin (CSRF check failed)' }, 403);
    if (!session) return redirectResponse(`/${guildId}/login?next=${encodeURIComponent(`/${guildId}/context`)}`);
    const signingKey = env.POLITY_SIGNING_KEY;
    if (!signingKey) return jsonResponse({ error: 'POLITY_SIGNING_KEY not configured' }, 503);

    const now = Date.now();
    if (await isUserPostRateLimited(env, guildId, session.uid, now)) {
      return jsonResponse({ error: 'too many requests; please wait a moment' }, 429);
    }

    const charterMeta = await loadMeta<CharterMeta>(env, guildId, 'charter');
    const maxChars = Math.max(200, Math.min(10_000, Number(charterMeta?.maxCitizenContextChars ?? 2000) || 2000));
    const form = await safeFormData(request);
    if (!form) return jsonResponse({ error: 'invalid form body' }, 400);
    const action = String(form.get('action') ?? 'auto');
    const text = String(form.get('humanText') ?? '').trim().slice(0, maxChars);
    const isAuto = action === 'auto';
    const isDelete = !isAuto && (action === 'delete' || text.length === 0);
    if (isAuto && (await isAutoContextCoolingDown(env, guildId, session.uid, now))) {
      return jsonResponse({ error: '自動更新は5分に1回までです。少し待ってから再度お試しください。' }, 429);
    }
    const kind = isAuto ? 'citizen_context_auto' : isDelete ? 'citizen_context_delete' : 'citizen_context_edit';

    const signed = await signWebAction(
      {
        actionId: `web-ctx-${now}-${crypto.randomUUID().slice(0, 8)}`,
        kind,
        guildId,
        actorUserId: session.uid,
        actorRoleIds: [],
        targetId: session.uid,
        source: 'web_oauth',
        timestampMs: now,
        data: isAuto || isDelete ? {} : { text },
      },
      signingKey,
    );
    await env.LAWS.batch([
      env.LAWS.prepare(`
        INSERT INTO polity_signed_web_actions (action_id, kind, guild_id, actor_user_id, actor_role_ids_json, target_id, source, timestamp_ms, data_json, signature)
        VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)
      `).bind(
        signed.actionId,
        signed.kind,
        signed.guildId,
        signed.actorUserId,
        JSON.stringify(signed.actorRoleIds),
        signed.targetId,
        signed.source,
        signed.timestampMs,
        JSON.stringify(signed.data),
        signed.signature,
      ),
      isAuto
        ? env.LAWS.prepare(`
            INSERT INTO polity_citizen_contexts (guild_id, user_id, human_text, auto_draft, max_chars, updated_at_ms)
            VALUES (?1,?2,'','',?3,?4)
            ON CONFLICT(guild_id, user_id) DO UPDATE SET
              human_text='',
              max_chars=excluded.max_chars,
              updated_at_ms=excluded.updated_at_ms
          `).bind(guildId, session.uid, maxChars, now)
        : env.LAWS.prepare(`
            INSERT INTO polity_citizen_contexts (guild_id, user_id, human_text, auto_draft, max_chars, updated_at_ms)
            VALUES (?1,?2,?3,'',?4,?5)
            ON CONFLICT(guild_id, user_id) DO UPDATE SET
              human_text=excluded.human_text,
              auto_draft=CASE WHEN excluded.human_text='' THEN '' ELSE polity_citizen_contexts.auto_draft END,
              max_chars=excluded.max_chars,
              updated_at_ms=excluded.updated_at_ms
          `).bind(guildId, session.uid, isDelete ? '' : text, maxChars, now),
    ]);
    return redirectResponse(`/${guildId}/context?${isAuto ? 'auto=1' : isDelete ? 'deleted=1' : 'saved=1'}`, 303);
  }

  const voteMatch = subPath.match(/^\/(?:changes|proposal)\/([^/]+)\/vote$/);
  if (request.method === 'POST' && voteMatch) {
    if (!isSameOriginPost(request, url)) return jsonResponse({ error: 'invalid origin (CSRF check failed)' }, 403);
    const proposalId = safeDecodeUriComponent(voteMatch[1]!);
    if (!proposalId) return jsonResponse({ error: 'malformed proposal id' }, 400);
    if (!session) return redirectResponse(`/${guildId}/login?next=${encodeURIComponent(`/${guildId}/changes/${proposalId}`)}`);
    const signingKey = env.POLITY_SIGNING_KEY;
    if (!signingKey) return jsonResponse({ error: 'POLITY_SIGNING_KEY not configured' }, 503);

    const obsMeta = await loadMeta<{ roleId?: string; userIds?: string[] }>(env, guildId, 'observers');
    if (!obsMeta?.userIds?.includes(session.uid)) return jsonResponse({ error: 'Observer ロール保持者のみ投票できます。' }, 403);

    const existingProp = await env.LAWS.prepare(
      `SELECT status FROM polity_proposals WHERE guild_id = ?1 AND proposal_id = ?2`,
    )
      .bind(guildId, proposalId)
      .first<{ status: string }>();
    if (!existingProp) return jsonResponse({ error: 'proposal not found' }, 404);
    if (!isProposalActive(existingProp.status)) {
      return jsonResponse({ error: 'この改正案はすでに終了しているため投票できません。' }, 409);
    }

    const now = Date.now();
    if (await isUserPostRateLimited(env, guildId, session.uid, now)) {
      return jsonResponse({ error: 'too many requests; please wait a moment' }, 429);
    }

    const form = await safeFormData(request);
    if (!form) return jsonResponse({ error: 'invalid form body' }, 400);
    const choice = String(form.get('choice') ?? '');
    if (!['approve', 'reject', 'rollback'].includes(choice)) return jsonResponse({ error: 'invalid choice' }, 400);
    const kind = choice === 'approve' ? 'observer_vote_approve' : choice === 'rollback' ? 'observer_rollback' : 'observer_vote_reject';

    const signed = await signWebAction(
      {
        actionId: `web-vote-${now}-${crypto.randomUUID().slice(0, 8)}`,
        kind,
        guildId,
        actorUserId: session.uid,
        actorRoleIds: obsMeta?.roleId ? [obsMeta.roleId] : [],
        targetId: proposalId,
        source: 'web_oauth',
        timestampMs: now,
        data: { choice },
      },
      signingKey,
    );
    await env.LAWS.prepare(`
      INSERT INTO polity_signed_web_actions (action_id, kind, guild_id, actor_user_id, actor_role_ids_json, target_id, source, timestamp_ms, data_json, signature)
      VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)
    `)
      .bind(
        signed.actionId,
        signed.kind,
        signed.guildId,
        signed.actorUserId,
        JSON.stringify(signed.actorRoleIds),
        signed.targetId,
        signed.source,
        signed.timestampMs,
        JSON.stringify(signed.data),
        signed.signature,
      )
      .run();
    return redirectResponse(`/${guildId}/changes/${encodeURIComponent(proposalId)}?voted=1`, 303);
  }

  const execVetoMatch = subPath.match(/^\/executive\/([^/]+)\/veto$/);
  if (request.method === 'POST' && execVetoMatch) {
    if (!isSameOriginPost(request, url)) return jsonResponse({ error: 'invalid origin (CSRF check failed)' }, 403);
    const runId = safeDecodeUriComponent(execVetoMatch[1]!);
    if (!runId) return jsonResponse({ error: 'malformed run id' }, 400);
    if (!session) return redirectResponse(`/${guildId}/login?next=${encodeURIComponent(`/${guildId}/records`)}`);
    const signingKey = env.POLITY_SIGNING_KEY;
    if (!signingKey) return jsonResponse({ error: 'POLITY_SIGNING_KEY not configured' }, 503);

    const obsMeta = await loadMeta<{ roleId?: string; userIds?: string[] }>(env, guildId, 'observers');
    if (!obsMeta?.userIds?.includes(session.uid)) return jsonResponse({ error: 'Observer ロール保持者のみ拒否権を行使できます。' }, 403);

    const existingRun = await env.LAWS.prepare(
      `SELECT status FROM polity_executive_runs WHERE guild_id = ?1 AND run_id = ?2`,
    )
      .bind(guildId, runId)
      .first<{ status: string }>();
    if (!existingRun) return jsonResponse({ error: 'executive run not found' }, 404);
    if (existingRun.status === 'vetoed_reverted') {
      return jsonResponse({ error: 'この執行記録はすでに拒否・取消済みです。' }, 409);
    }

    const now = Date.now();
    if (await isUserPostRateLimited(env, guildId, session.uid, now)) {
      return jsonResponse({ error: 'too many requests; please wait a moment' }, 429);
    }

    const form = await safeFormData(request);
    if (!form) return jsonResponse({ error: 'invalid form body' }, 400);
    const choice = String(form.get('choice') ?? '');
    if (!['approve', 'veto'].includes(choice)) return jsonResponse({ error: 'invalid choice' }, 400);
    const signed = await signWebAction(
      {
        actionId: `web-exec-veto-${now}-${crypto.randomUUID().slice(0, 8)}`,
        kind: choice === 'veto' ? 'observer_executive_veto' : 'observer_executive_approve',
        guildId,
        actorUserId: session.uid,
        actorRoleIds: obsMeta?.roleId ? [obsMeta.roleId] : [],
        targetId: runId,
        source: 'web_oauth',
        timestampMs: now,
        data: { choice },
      },
      signingKey,
    );
    await env.LAWS.prepare(`
      INSERT INTO polity_signed_web_actions (action_id, kind, guild_id, actor_user_id, actor_role_ids_json, target_id, source, timestamp_ms, data_json, signature)
      VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)
    `)
      .bind(
        signed.actionId,
        signed.kind,
        signed.guildId,
        signed.actorUserId,
        JSON.stringify(signed.actorRoleIds),
        signed.targetId,
        signed.source,
        signed.timestampMs,
        JSON.stringify(signed.data),
        signed.signature,
      )
      .run();
    return redirectResponse(`/${guildId}/records?vetoed=1`, 303);
  }

  const overrideMatch = subPath.match(/^\/(?:changes|proposal)\/([^/]+)\/override$/);
  if (request.method === 'POST' && overrideMatch) {
    if (!isSameOriginPost(request, url)) return jsonResponse({ error: 'invalid origin (CSRF check failed)' }, 403);
    const proposalId = safeDecodeUriComponent(overrideMatch[1]!);
    if (!proposalId) return jsonResponse({ error: 'malformed proposal id' }, 400);
    if (!session) return redirectResponse(`/${guildId}/login?next=${encodeURIComponent(`/${guildId}/changes/${proposalId}`)}`);
    const signingKey = env.POLITY_SIGNING_KEY;
    if (!signingKey) return jsonResponse({ error: 'POLITY_SIGNING_KEY not configured' }, 503);

    const existingProp = await env.LAWS.prepare(
      `SELECT status FROM polity_proposals WHERE guild_id = ?1 AND proposal_id = ?2`,
    )
      .bind(guildId, proposalId)
      .first<{ status: string }>();
    if (!existingProp) return jsonResponse({ error: 'proposal not found' }, 404);
    if (!isProposalActive(existingProp.status)) {
      return jsonResponse({ error: 'この改正案はすでに終了しているため評価を上書きできません。' }, 409);
    }

    const now = Date.now();
    if (await isUserPostRateLimited(env, guildId, session.uid, now)) {
      return jsonResponse({ error: 'too many requests; please wait a moment' }, 429);
    }

    const form = await safeFormData(request);
    if (!form) return jsonResponse({ error: 'invalid form body' }, 400);
    const rawScore = Number(form.get('score') ?? 0);
    const score = Math.max(-2, Math.min(2, Math.round(Number.isFinite(rawScore) ? rawScore : 0)));
    const reason = String(form.get('reason') ?? '').trim().slice(0, 300);

    const signed = await signWebAction(
      {
        actionId: `web-ovr-${now}-${crypto.randomUUID().slice(0, 8)}`,
        kind: 'citizen_proposal_override',
        guildId,
        actorUserId: session.uid,
        actorRoleIds: [],
        targetId: proposalId,
        source: 'web_oauth',
        timestampMs: now,
        data: { score, reason },
      },
      signingKey,
    );
    await env.LAWS.batch([
      env.LAWS.prepare(`
        INSERT INTO polity_signed_web_actions (action_id, kind, guild_id, actor_user_id, actor_role_ids_json, target_id, source, timestamp_ms, data_json, signature)
        VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)
      `).bind(
        signed.actionId,
        signed.kind,
        signed.guildId,
        signed.actorUserId,
        JSON.stringify(signed.actorRoleIds),
        signed.targetId,
        signed.source,
        signed.timestampMs,
        JSON.stringify(signed.data),
        signed.signature,
      ),
      env.LAWS.prepare(`
        INSERT INTO polity_proposal_citizen_evals (guild_id, proposal_id, user_id, score, reason, overridden_by_human, updated_at_ms)
        VALUES (?1,?2,?3,?4,?5,1,?6)
        ON CONFLICT(guild_id, proposal_id, user_id) DO UPDATE SET
          score=excluded.score, reason=excluded.reason, overridden_by_human=1, updated_at_ms=excluded.updated_at_ms
      `).bind(guildId, proposalId, session.uid, score, reason || '本人による直接評価上書き', now),
    ]);
    return redirectResponse(`/${guildId}/changes/${encodeURIComponent(proposalId)}?overridden=1`, 303);
  }

  if (!isRead) return jsonResponse({ error: 'method not allowed' }, 405);

  const [{ kernel, charter, activeProposalCount }, wikiAccess] = await Promise.all([
    loadKernelAndLaws(env, guildId),
    accessFor(env, guildId),
  ]);
  const wikiEnabled = wikiAccess !== 'off';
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
        wikiEnabled,
      }),
      status,
    );

  // Tab 1: コード (`/<guildId>`, `/<guildId>/blob/<path>`, `/<guildId>/code/<path>`) — straight to live code!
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
        // Walk up directories under `laws/` to find the owning domain's `LAW.md`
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

    return page(
      selectedFile ? selectedFile.path : 'コード',
      'code',
      renderCodeBlobView({ guildId, tree, selectedFile, pairedLawMd }),
    );
  }

  // Tab 1 (Chronicle): 白書・歴史 (`/<guildId>/chronicle` & `/<guildId>/chronicle/<docKey>`)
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
      renderChronicleWorkspaceView({ guildId, tree, selectedDoc }),
    );
  }

  // Tab 1 (Audit): 監査ログ (`/<guildId>/audit`) — strictly scoped to guild_id OR global system events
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
    return page(
      '監査ログ',
      'code',
      renderAuditWorkspaceView({
        guildId,
        tree,
        auditBlocks: auditRes.results ?? [],
      }),
    );
  }

  // Tab 1 (Records): 国会記録 (`/<guildId>/records`)
  if (subPath === '/records') {
    const [tree, execRes, obsMeta] = await Promise.all([
      loadWorkspaceTree(env, guildId),
      env.LAWS.prepare(`SELECT * FROM polity_executive_runs WHERE guild_id = ?1 ORDER BY started_at_ms DESC LIMIT 30`)
        .bind(guildId)
        .all<ExecutiveRunRow>()
        .catch(() => ({ results: [] as ExecutiveRunRow[] })),
      loadMeta<{ roleId?: string; userIds?: string[] }>(env, guildId, 'observers'),
    ]);
    const isObserver = Boolean(session && obsMeta?.userIds?.includes(session.uid));
    return page(
      '国会記録',
      'code',
      renderRecordsWorkspaceView({
        guildId,
        tree,
        executiveRuns: execRes.results ?? [],
        isObserver,
        vetoed: url.searchParams.get('vetoed') === '1',
      }),
    );
  }

  // Tab 2: 改正・投票一覧 (`/<guildId>/changes`) — proposals & voting ONLY
  if (subPath === '/changes') {
    const propRes = await env.LAWS.prepare(`SELECT * FROM polity_proposals WHERE guild_id = ?1 ORDER BY created_at_ms DESC LIMIT 50`)
      .bind(guildId)
      .all<ProposalRow>();

    return page(
      '改正',
      'changes',
      renderChangesView({
        guildId,
        proposals: propRes.results ?? [],
      }),
    );
  }

  // Tab 2b: 改正詳細 (`/<guildId>/changes/<id>`)
  const propDetail = subPath.match(/^\/changes\/([^/]+)$/);
  if (propDetail) {
    const proposalId = safeDecodeUriComponent(propDetail[1]!);
    if (!proposalId) return jsonResponse({ error: 'malformed proposal id' }, 400);
    const proposal = await env.LAWS.prepare(`SELECT * FROM polity_proposals WHERE guild_id = ?1 AND proposal_id = ?2`)
      .bind(guildId, proposalId)
      .first<ProposalRow>();
    if (!proposal) {
      return page(
        '404',
        'changes',
        `<div class="wrap-home"><div class="surface surface-pad"><h1>404</h1><p class="page-lead">指定された改正案は存在しません。</p><div class="mt-md"><a class="btn btn-secondary btn-sm" href="/${guildId}/changes">改正一覧に戻る</a></div></div></div>`,
        404,
      );
    }
    const [obsMeta, myEval] = await Promise.all([
      loadMeta<{ roleId?: string; userIds?: string[] }>(env, guildId, 'observers'),
      session
        ? env.LAWS.prepare(
            `SELECT proposal_id, score, reason, overridden_by_human, updated_at_ms
             FROM polity_proposal_citizen_evals WHERE guild_id = ?1 AND proposal_id = ?2 AND user_id = ?3`,
          )
            .bind(guildId, proposalId, session.uid)
            .first<CitizenEvalRow>()
        : Promise.resolve(null),
    ]);
    const isObserver = Boolean(session && obsMeta?.userIds?.includes(session.uid));
    return page(
      proposal.title,
      'changes',
      renderProposalDetailView({
        guildId,
        proposal,
        session,
        isObserver,
        myEval,
        voted: url.searchParams.get('voted') === '1',
        overridden: url.searchParams.get('overridden') === '1',
        returnTo: url.pathname,
      }),
    );
  }

  // Tab 3: 自分の枠 (`/<guildId>/context`)
  if (subPath === '/context') {
    const charterMaxChars = Math.max(200, Math.min(10_000, Number(charter?.maxCitizenContextChars ?? 2000) || 2000));
    const [ctxRow, myEvalsRes] = session
      ? await Promise.all([
          env.LAWS.prepare(`SELECT human_text, auto_draft, max_chars, updated_at_ms FROM polity_citizen_contexts WHERE guild_id = ?1 AND user_id = ?2`)
            .bind(guildId, session.uid)
            .first<{ human_text: string; auto_draft: string; max_chars: number; updated_at_ms: number }>(),
          env.LAWS.prepare(`
            SELECT e.proposal_id, e.score, e.reason, e.overridden_by_human, e.updated_at_ms, p.title AS proposal_title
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
      '自分の枠',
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
