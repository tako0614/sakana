import { isProposalActive } from '../../../constitution/proposal-state.ts';
import type { Session } from './auth.ts';
import {
  clearSessionCookie,
  isSameOriginPost,
  jsonResponse,
  redirectResponse,
  signWebAction,
  type PolityEnv,
} from './security.ts';
import type { CharterMeta } from './views.ts';

/**
 * Authenticated Human POST Action Handlers (`worker/src/polity/actions.ts`).
 * Every state-changing POST enforces same-origin CSRF, Discord OAuth session,
 * per-user rate limiting, entity existence/status validation, and HMAC-SHA256 signing.
 */

const POST_RATE_LIMIT_WINDOW_MS = 60_000;
const POST_RATE_LIMIT_MAX = 10;
const AUTO_CONTEXT_COOLDOWN_MS = 5 * 60_000;

export function safeDecodeUriComponent(raw: string): string | null {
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

async function loadMetaJson<T>(env: PolityEnv, guildId: string, key: string): Promise<T | null> {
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

export function handleLogoutPost(request: Request, url: URL, guildId: string): Response {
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

export async function handleHumanPostAction(input: {
  readonly request: Request;
  readonly env: PolityEnv;
  readonly url: URL;
  readonly guildId: string;
  readonly subPath: string;
  readonly session: Session | null;
}): Promise<Response | null> {
  const { request, env, url, guildId, subPath, session } = input;
  if (request.method !== 'POST') return null;

  if (subPath === '/context') {
    if (!isSameOriginPost(request, url)) return jsonResponse({ error: 'invalid origin (CSRF check failed)' }, 403);
    if (!session) return redirectResponse(`/${guildId}/login?next=${encodeURIComponent(`/${guildId}/context`)}`);
    const signingKey = env.POLITY_SIGNING_KEY;
    if (!signingKey) return jsonResponse({ error: 'POLITY_SIGNING_KEY not configured' }, 503);

    const now = Date.now();
    if (await isUserPostRateLimited(env, guildId, session.uid, now)) {
      return jsonResponse({ error: 'too many requests; please wait a moment' }, 429);
    }

    const charterMeta = await loadMetaJson<CharterMeta>(env, guildId, 'charter');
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
  if (voteMatch) {
    if (!isSameOriginPost(request, url)) return jsonResponse({ error: 'invalid origin (CSRF check failed)' }, 403);
    const proposalId = safeDecodeUriComponent(voteMatch[1]!);
    if (!proposalId) return jsonResponse({ error: 'malformed proposal id' }, 400);
    if (!session) return redirectResponse(`/${guildId}/login?next=${encodeURIComponent(`/${guildId}/changes/${proposalId}`)}`);
    const signingKey = env.POLITY_SIGNING_KEY;
    if (!signingKey) return jsonResponse({ error: 'POLITY_SIGNING_KEY not configured' }, 503);

    const obsMeta = await loadMetaJson<{ roleId?: string; userIds?: string[] }>(env, guildId, 'observers');
    if (!obsMeta?.userIds?.includes(session.uid)) return jsonResponse({ error: 'Observer ロール保持者のみ投票できます。' }, 403);

    const existingProp = await env.LAWS.prepare(`SELECT status FROM polity_proposals WHERE guild_id = ?1 AND proposal_id = ?2`)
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
  if (execVetoMatch) {
    if (!isSameOriginPost(request, url)) return jsonResponse({ error: 'invalid origin (CSRF check failed)' }, 403);
    const runId = safeDecodeUriComponent(execVetoMatch[1]!);
    if (!runId) return jsonResponse({ error: 'malformed run id' }, 400);
    if (!session) return redirectResponse(`/${guildId}/login?next=${encodeURIComponent(`/${guildId}/records`)}`);
    const signingKey = env.POLITY_SIGNING_KEY;
    if (!signingKey) return jsonResponse({ error: 'POLITY_SIGNING_KEY not configured' }, 503);

    const obsMeta = await loadMetaJson<{ roleId?: string; userIds?: string[] }>(env, guildId, 'observers');
    if (!obsMeta?.userIds?.includes(session.uid)) return jsonResponse({ error: 'Observer ロール保持者のみ拒否権を行使できます。' }, 403);

    const existingRun = await env.LAWS.prepare(`SELECT status FROM polity_executive_runs WHERE guild_id = ?1 AND run_id = ?2`)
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
  if (overrideMatch) {
    if (!isSameOriginPost(request, url)) return jsonResponse({ error: 'invalid origin (CSRF check failed)' }, 403);
    const proposalId = safeDecodeUriComponent(overrideMatch[1]!);
    if (!proposalId) return jsonResponse({ error: 'malformed proposal id' }, 400);
    if (!session) return redirectResponse(`/${guildId}/login?next=${encodeURIComponent(`/${guildId}/changes/${proposalId}`)}`);
    const signingKey = env.POLITY_SIGNING_KEY;
    if (!signingKey) return jsonResponse({ error: 'POLITY_SIGNING_KEY not configured' }, 503);

    const existingProp = await env.LAWS.prepare(`SELECT status FROM polity_proposals WHERE guild_id = ?1 AND proposal_id = ?2`)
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

  return null;
}
