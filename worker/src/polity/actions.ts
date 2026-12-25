import { isProposalActive } from '../../../constitution/proposal-state.ts';
import type { Session } from './auth.ts';
import {
  clearSessionCookie,
  insertSignedWebActionStmt,
  isSameOriginPost,
  jsonResponse,
  loadPolityMeta,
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
const COURT_PETITION_COOLDOWN_MS = 5 * 60_000;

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

function prefersHtmlRedirect(request: Request): boolean {
  return (request.headers.get('accept') ?? '').includes('text/html');
}

function formErrorResponse(request: Request, redirectPath: string, errorCode: string, jsonMessage: string, status: number): Response {
  if (prefersHtmlRedirect(request)) {
    const sep = redirectPath.includes('?') ? '&' : '?';
    return redirectResponse(`${redirectPath}${sep}err=${encodeURIComponent(errorCode)}`, 303);
  }
  return jsonResponse({ error: jsonMessage }, status);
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

async function isCourtPetitionCoolingDown(env: PolityEnv, guildId: string, userId: string, nowMs: number): Promise<boolean> {
  const row = await env.LAWS.prepare(
    `SELECT timestamp_ms FROM polity_signed_web_actions
     WHERE guild_id = ?1 AND actor_user_id = ?2 AND kind = 'citizen_court_petition' AND timestamp_ms >= ?3
     ORDER BY timestamp_ms DESC LIMIT 1`,
  )
    .bind(guildId, userId, nowMs - COURT_PETITION_COOLDOWN_MS)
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
      return formErrorResponse(request, `/${guildId}/context`, 'rate_limit', 'too many requests; please wait a moment', 429);
    }

    const charterMeta = await loadPolityMeta<CharterMeta>(env, guildId, 'charter');
    const maxChars = Math.max(200, Math.min(10_000, Number(charterMeta?.maxCitizenContextChars ?? 2000) || 2000));
    const form = await safeFormData(request);
    if (!form) return jsonResponse({ error: 'invalid form body' }, 400);
    const action = String(form.get('action') ?? 'save');
    const text = String(form.get('humanText') ?? '').trim().slice(0, maxChars);
    const isAuto = action === 'auto';
    const isDelete = action === 'delete';
    const isLock = action === 'lock';
    if (!isAuto && !isDelete && !isLock && text.length === 0) {
      return formErrorResponse(
        request,
        `/${guildId}/context`,
        'empty_context',
        '本文が空です。内容を消去して棄権扱いにする場合は「棄権にする（空にする）」ボタンを使ってください。',
        400,
      );
    }
    let effectiveSaveText = text;
    if (isLock && effectiveSaveText.length === 0) {
      const existingCtx = await env.LAWS.prepare(
        `SELECT effective_text, human_text, auto_draft FROM polity_citizen_contexts WHERE guild_id = ?1 AND user_id = ?2`,
      )
        .bind(guildId, session.uid)
        .first<{ effective_text?: string; human_text?: string; auto_draft?: string }>();
      effectiveSaveText = (
        existingCtx?.effective_text?.trim() ||
        existingCtx?.human_text?.trim() ||
        existingCtx?.auto_draft?.trim() ||
        ''
      ).slice(0, maxChars);
      if (!effectiveSaveText) {
        return formErrorResponse(
          request,
          `/${guildId}/context`,
          'empty_context',
          '手動固定する内容がまだありません。文章を入力してから保存してください。',
          400,
        );
      }
    }
    const autoUpdateEnabled = isDelete || isLock
      ? false
      : isAuto
        ? true
        : form.has('autoUpdatePresent')
          ? form.get('autoUpdate') === '1'
          : form.get('autoUpdate') !== '0';
    if (isAuto && (await isAutoContextCoolingDown(env, guildId, session.uid, now))) {
      return formErrorResponse(
        request,
        `/${guildId}/context`,
        'auto_cooldown',
        '公開発言の反映は5分に1回までです。少し待ってから再度お試しください。',
        429,
      );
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
        data: isDelete ? {} : isAuto ? (text ? { text } : {}) : { text: effectiveSaveText, autoUpdateEnabled },
      },
      signingKey,
    );
    await env.LAWS.batch([
      insertSignedWebActionStmt(env, signed),
      isAuto
        ? env.LAWS.prepare(`
            INSERT INTO polity_citizen_contexts (guild_id, user_id, human_text, auto_draft, effective_text, auto_update_enabled, max_chars, updated_at_ms)
            VALUES (?1,?2,?3,'',?3,1,?4,?5)
            ON CONFLICT(guild_id, user_id) DO UPDATE SET
              human_text=CASE WHEN LENGTH(TRIM(excluded.human_text)) > 0 THEN excluded.human_text ELSE polity_citizen_contexts.human_text END,
              effective_text=CASE WHEN LENGTH(TRIM(excluded.effective_text)) > 0 THEN excluded.effective_text ELSE polity_citizen_contexts.effective_text END,
              auto_update_enabled=1,
              max_chars=excluded.max_chars,
              updated_at_ms=excluded.updated_at_ms
          `).bind(guildId, session.uid, text, maxChars, now)
        : isDelete
          ? env.LAWS.prepare(`
              INSERT INTO polity_citizen_contexts (guild_id, user_id, human_text, auto_draft, effective_text, auto_update_enabled, max_chars, updated_at_ms)
              VALUES (?1,?2,'','','',0,?3,?4)
              ON CONFLICT(guild_id, user_id) DO UPDATE SET
                human_text='',
                auto_draft='',
                effective_text='',
                auto_update_enabled=0,
                max_chars=excluded.max_chars,
                updated_at_ms=excluded.updated_at_ms
            `).bind(guildId, session.uid, maxChars, now)
          : env.LAWS.prepare(`
              INSERT INTO polity_citizen_contexts (guild_id, user_id, human_text, auto_draft, effective_text, auto_update_enabled, max_chars, updated_at_ms)
              VALUES (?1,?2,?3,'',?3,?4,?5,?6)
              ON CONFLICT(guild_id, user_id) DO UPDATE SET
                human_text=excluded.human_text,
                effective_text=excluded.effective_text,
                auto_update_enabled=excluded.auto_update_enabled,
                max_chars=excluded.max_chars,
                updated_at_ms=excluded.updated_at_ms
            `).bind(guildId, session.uid, effectiveSaveText, autoUpdateEnabled ? 1 : 0, maxChars, now),
    ]);
    return redirectResponse(`/${guildId}/context?${isAuto ? 'auto=1' : isDelete ? 'deleted=1' : isLock ? 'locked=1' : 'saved=1'}`, 303);
  }

  const voteMatch = subPath.match(/^\/(?:parliament|changes|proposal)\/([^/]+)\/vote$/);
  if (voteMatch) {
    if (!isSameOriginPost(request, url)) return jsonResponse({ error: 'invalid origin (CSRF check failed)' }, 403);
    const proposalId = safeDecodeUriComponent(voteMatch[1]!);
    if (!proposalId) return jsonResponse({ error: 'malformed proposal id' }, 400);
    const detailPath = `/${guildId}/parliament/${encodeURIComponent(proposalId)}`;
    if (!session) return redirectResponse(`/${guildId}/login?next=${encodeURIComponent(detailPath)}`);
    const signingKey = env.POLITY_SIGNING_KEY;
    if (!signingKey) return jsonResponse({ error: 'POLITY_SIGNING_KEY not configured' }, 503);

    const obsMeta = await loadPolityMeta<{ roleId?: string; userIds?: string[] }>(env, guildId, 'observers');
    if (!obsMeta?.userIds?.includes(session.uid)) return jsonResponse({ error: 'Observer ロール保持者のみ投票できます。' }, 403);

    const existingProp = await env.LAWS.prepare(`SELECT status FROM polity_proposals WHERE guild_id = ?1 AND proposal_id = ?2`)
      .bind(guildId, proposalId)
      .first<{ status: string }>();
    if (!existingProp) return jsonResponse({ error: 'proposal not found' }, 404);
    const propStatus = String(existingProp.status || '').toLowerCase();
    if (!isProposalActive(propStatus) || propStatus === 'rollback_conflict') {
      return formErrorResponse(request, detailPath, 'closed', 'この議案はすでに終了しているため投票できません。', 409);
    }

    const now = Date.now();
    if (await isUserPostRateLimited(env, guildId, session.uid, now)) {
      return formErrorResponse(request, detailPath, 'rate_limit', 'too many requests; please wait a moment', 429);
    }

    const form = await safeFormData(request);
    if (!form) return jsonResponse({ error: 'invalid form body' }, 400);
    const choice = String(form.get('choice') ?? '');
    if (!['approve', 'reject', 'rollback'].includes(choice)) return jsonResponse({ error: 'invalid choice' }, 400);
    if (choice === 'rollback' && propStatus !== 'enacted_post_veto') {
      return formErrorResponse(request, detailPath, 'invalid_choice', '事後ロールバック要請は施行済みの事後受付期間のみ選択できます。', 400);
    }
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
    await insertSignedWebActionStmt(env, signed).run();
    return redirectResponse(`${detailPath}?voted=1`, 303);
  }

  const courtDefenseMatch = subPath.match(/^\/court\/cases\/([^/]+)\/defense$/);
  if (courtDefenseMatch) {
    if (!isSameOriginPost(request, url)) return jsonResponse({ error: 'invalid origin (CSRF check failed)' }, 403);
    const caseId = safeDecodeUriComponent(courtDefenseMatch[1]!);
    if (!caseId) return jsonResponse({ error: 'malformed case id' }, 400);
    if (!session) return redirectResponse(`/${guildId}/login?next=${encodeURIComponent(`/${guildId}/court`)}`);
    const signingKey = env.POLITY_SIGNING_KEY;
    if (!signingKey) return jsonResponse({ error: 'POLITY_SIGNING_KEY not configured' }, 503);

    // Strictly verify ownership (`target_user_id = session.uid`) so zero IDOR is possible.
    const existingCase = await env.LAWS.prepare(
      `SELECT status, defense_text, created_at_ms, active_sanction_expires_at_ms
       FROM polity_police_cases WHERE guild_id = ?1 AND case_id = ?2 AND target_user_id = ?3`,
    )
      .bind(guildId, caseId, session.uid)
      .first<{ status: string; defense_text: string | null; created_at_ms: number; active_sanction_expires_at_ms: number | null }>();
    if (!existingCase) return jsonResponse({ error: 'case not found' }, 404);
    const alreadyAppealed = Boolean(existingCase.defense_text && existingCase.defense_text.trim().length > 0);
    const isPreTrial = existingCase.status === 'awaiting_defense';
    const appealableStatus = existingCase.status === 'sanctioned' || isPreTrial;
    const isIndefiniteActive = existingCase.active_sanction_expires_at_ms === 0;
    const now = Date.now();
    const withinWindow = now - Number(existingCase.created_at_ms || 0) <= 7 * 24 * 60 * 60 * 1000;
    if (!appealableStatus || alreadyAppealed || (!withinWindow && !isIndefiniteActive && !isPreTrial)) {
      return formErrorResponse(
        request,
        `/${guildId}/court`,
        'appeal_closed',
        'この案件はすでに審理済み・確定済み、または提出期限（7日）を過ぎています。',
        409,
      );
    }

    if (await isUserPostRateLimited(env, guildId, session.uid, now)) {
      return formErrorResponse(request, `/${guildId}/court`, 'rate_limit', 'too many requests; please wait a moment', 429);
    }

    const form = await safeFormData(request);
    if (!form) return jsonResponse({ error: 'invalid form body' }, 400);
    const defense = String(form.get('defense') ?? '').trim().slice(0, 1800);
    if (!defense) {
      return formErrorResponse(request, `/${guildId}/court`, 'empty_defense', '異議申し立て内容を入力してください。', 400);
    }

    const signed = await signWebAction(
      {
        actionId: `web-def-${now}-${crypto.randomUUID().slice(0, 8)}`,
        kind: 'citizen_case_defense',
        guildId,
        actorUserId: session.uid,
        actorRoleIds: [],
        targetId: caseId,
        source: 'web_oauth',
        timestampMs: now,
        data: { caseId, defense },
      },
      signingKey,
    );
    await env.LAWS.batch([
      insertSignedWebActionStmt(env, signed),
      env.LAWS.prepare(`
        UPDATE polity_police_cases
        SET status = 'adjudicating', defense_text = ?1, updated_at_ms = ?2
        WHERE guild_id = ?3 AND case_id = ?4 AND target_user_id = ?5
          AND status IN ('sanctioned', 'awaiting_defense')
          AND (defense_text IS NULL OR TRIM(defense_text) = '')
      `).bind(defense, now, guildId, caseId, session.uid),
    ]);
    return redirectResponse(`/${guildId}/court?${isPreTrial ? 'defended=1' : 'appealed=1'}`, 303);
  }

  if (subPath === '/court/petitions') {
    if (!isSameOriginPost(request, url)) return jsonResponse({ error: 'invalid origin (CSRF check failed)' }, 403);
    if (!session) return redirectResponse(`/${guildId}/login?next=${encodeURIComponent(`/${guildId}/court`)}`);
    const signingKey = env.POLITY_SIGNING_KEY;
    if (!signingKey) return jsonResponse({ error: 'POLITY_SIGNING_KEY not configured' }, 503);

    const now = Date.now();
    if (await isUserPostRateLimited(env, guildId, session.uid, now)) {
      return formErrorResponse(request, `/${guildId}/court`, 'rate_limit', 'too many requests; please wait a moment', 429);
    }
    if (await isCourtPetitionCoolingDown(env, guildId, session.uid, now)) {
      return formErrorResponse(
        request,
        `/${guildId}/court`,
        'petition_cooldown',
        '違憲審査の申立ては5分に1回までです。少し待ってから再度お試しください。',
        429,
      );
    }

    const form = await safeFormData(request);
    if (!form) return jsonResponse({ error: 'invalid form body' }, 400);
    const subject = String(form.get('subject') ?? '').trim().slice(0, 120);
    const reason = String(form.get('reason') ?? '').trim().slice(0, 1500);
    if (!subject || !reason) {
      return formErrorResponse(
        request,
        `/${guildId}/court`,
        'empty_petition',
        '違憲審査の対象と理由を両方入力してください。',
        400,
      );
    }

    const petitionId = `pet-${now}-${crypto.randomUUID().slice(0, 8)}`;
    const signed = await signWebAction(
      {
        actionId: `web-pet-${now}-${crypto.randomUUID().slice(0, 8)}`,
        kind: 'citizen_court_petition',
        guildId,
        actorUserId: session.uid,
        actorRoleIds: [],
        targetId: petitionId,
        source: 'web_oauth',
        timestampMs: now,
        data: { subject, reason },
      },
      signingKey,
    );
    await env.LAWS.batch([
      insertSignedWebActionStmt(env, signed),
      env.LAWS.prepare(`
        INSERT INTO polity_court_petitions (
          guild_id, petition_id, petitioner_user_id, subject, reason,
          verdict, tag_name, summary, notes, remediation_paths_json,
          remediation_pending, thread_url, created_at_ms, updated_at_ms
        ) VALUES (?1,?2,?3,?4,?5,'pending','審理中','独立司法による憲法適合性の審理を受け付けました。','', '[]', 0, NULL, ?6, ?6)
      `).bind(guildId, petitionId, session.uid, subject, reason, now),
    ]);
    return redirectResponse(`/${guildId}/court?petitioned=1`, 303);
  }

  return null;
}
