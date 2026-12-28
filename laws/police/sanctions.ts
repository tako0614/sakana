import { effectRule, timingForCase } from '../conduct/effect.js';
import { caseCharge } from '../conduct/complaints.js';
import { recoverStaleTrials } from './trial-state.js';
import { TRIAL_DEFENSE_WINDOW_MS, detentionCriterion } from '../conduct/procedure.js';
import { randomUUID } from 'node:crypto';
import { resolvePoliceDryRun } from '../../config.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { getReadyDiscordClient } from '../shared/discord.js';
import type { PoliceCase, PoliceSanction, PoliceSanctionTier } from './api.js';
import { syncPoliceCaseCourtThread } from './court-channel.js';
import { canAssignRestriction, resolveConfiguredSanctionRoleId, resolveSanctionRoleIdForGuild } from './roles-sync.js';
import { holdDurationMs, permitsSentence, resolveStatuteForRuleId } from '../conduct/index.js';
import { activeSanctionRoles, unsupportedSanctions, pickHighestPrioritySanctionRoleId, stripAndSaveOtherMemberRoles, hasStrippedRoles, reconcileDiscordSanctionOnClear } from './role-state.js';
import { syncPoliceCaseToWeb } from './case-notifications.js';

const MAX_FINITE_SANCTION_MS = 365 * 24 * 60 * 60 * 1000;
export function hasActivePoliceSanction(
  storage: PolityStorage,
  guildId: string,
  userId: string,
  nowMs: number,
  atMs = nowMs,
): boolean {
  return activeSanctionRoles(storage, guildId, userId, nowMs, atMs).length > 0;
}

type SanctionInput = Parameters<import('./api.js').PoliceLawApi['applySanction']>[0];

const inFlight = new WeakMap<PolityStorage, Map<string, Promise<PoliceSanction>>>();

export async function applyPoliceSanction(
  ctx: LawExecutionContext, storage: PolityStorage, input: SanctionInput, sentenceDeadline?: number,
): Promise<PoliceSanction> {
  // Coalesce identical Discord writes while allowing a new verdict to supersede one in flight.
  const snapshot = storage.polityDb.prepare('SELECT status, verdict_json FROM law_cases WHERE case_id = ?')
    .get(input.caseId);
  const key = JSON.stringify([input.guildId, input.targetUserId, input.caseId, input.sanctionTier,
    input.roleId, input.indefinite, snapshot]);
  const pending = inFlight.get(storage) ?? new Map<string, Promise<PoliceSanction>>();
  const prior = pending.get(key);
  if (prior) return prior;
  inFlight.set(storage, pending);
  const work = applyRole(ctx, storage, input, null, sentenceDeadline);
  pending.set(key, work);
  try {
    return await work;
  } finally {
    pending.delete(key);
  }
}

// Only the Watchdog registration handler uses this temporary administrative hold.
// It is not exposed through PoliceLawApi and cannot select a role or an indefinite term.
export function holdPendingObserverBan(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  request: { requestId: string; guildId: string; targetUserId: string; requesterUserId: string; reason: string; expiresAtMs: number },
) {
  return applyRole(ctx, storage, {
    guildId: request.guildId, caseId: request.requestId, targetUserId: request.targetUserId,
    sanctionTier: 'mute', durationMs: request.expiresAtMs - ctx.now(),
    reason: `Observer /ban 承認待ち仮制限（申請者: ${request.requesterUserId}）: ${request.reason.slice(0, 140)}`,
  }, request.expiresAtMs);
}

async function applyRole(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  input: SanctionInput,
  observerDeadline: number | null,
  sentenceDeadline?: number,
): Promise<PoliceSanction> {
  const now = ctx.now();
  const tier: PoliceSanctionTier =
    input.sanctionTier ?? (input.indefinite ? 'ban' : 'mute');
  const isIndefinite = Boolean(input.indefinite || tier === 'ban');
  const clampedDuration = isIndefinite
    ? 0
    : Math.max(60_000, Math.min(MAX_FINITE_SANCTION_MS, input.durationMs ?? 30 * 60_000));
  let expiresAtMs = isIndefinite ? 0 : Math.min(now + clampedDuration, sentenceDeadline ?? Infinity);
  const sanctionId = `sanc-${now}-${randomUUID().slice(0, 6)}`;

  const configuredRoleId = input.roleId?.trim() || resolveConfiguredSanctionRoleId(tier) || null;

  const existingCase = storage.polityDb
    .prepare(`SELECT case_id, guild_id, channel_id, target_user_id, status, rule_id, severity, message_id, created_at_ms, verdict_json FROM law_cases
              WHERE case_id = ? AND guild_id = ? AND target_user_id = ?`)
    .get(input.caseId, input.guildId, input.targetUserId) as
      { case_id: string; guild_id: string; channel_id: string | null; target_user_id: string; status: string; rule_id: string; severity: string; message_id: string | null; created_at_ms: number; verdict_json: string | null } | undefined;
  const refuse = (status: 'failed' | 'revoked'): PoliceSanction => ({
    sanctionId, guildId: input.guildId, caseId: input.caseId, targetUserId: input.targetUserId,
    kind: 'role', sanctionTier: tier, roleId: configuredRoleId, reason: input.reason.slice(0, 300),
    expiresAtMs: now, status,
  });
  if ((isIndefinite && (tier !== 'ban' || input.indefinite !== true || input.roleId || observerDeadline !== null)) ||
      (!isIndefinite && configuredRoleId && configuredRoleId === resolveConfiguredSanctionRoleId('ban'))) {
    return refuse('failed');
  }
  if (observerDeadline !== null) {
    if (!Number.isFinite(observerDeadline) || observerDeadline <= now || existingCase) return refuse('failed');
    expiresAtMs = Math.min(observerDeadline, now + TRIAL_DEFENSE_WINDOW_MS);
  } else if (!existingCase) {
    return refuse('failed');
  } else if (existingCase.status === 'acquitted' || existingCase.status === 'revoked') {
    return refuse('revoked');
  }

  let decision;
  try { decision = JSON.parse(existingCase?.verdict_json ?? '{}') ?? {}; }
  catch { return refuse('failed'); }
  const charge = existingCase && caseCharge(existingCase, decision);
  const stillApplicable = () => !existingCase || !!(charge && timingForCase(storage, existingCase, decision, charge.ruleId));
  if (!stillApplicable()) return refuse('failed');
  if (charge && (charge.needsComplaint || (tier === 'arrest' && !charge.mayDetain))) return refuse('failed');

  // Only a completed judgment for this target post can authorize an exceptional role.
  if (existingCase && tier !== 'arrest') {
    if (existingCase.status !== 'sanctioned') return refuse('failed');
    const law = charge && resolveStatuteForRuleId(charge.ruleId);
    if (!law || decision?.warningOnly) return refuse('failed');
    if (!permitsSentence(law, existingCase, decision, isIndefinite, clampedDuration)) return refuse('failed');
  }

  if (resolvePoliceDryRun()) {
    const dryReason = `[テスト運用・実執行停止中] ${input.reason}`.slice(0, 300);
    const record: PoliceSanction = {
      sanctionId,
      guildId: input.guildId,
      caseId: input.caseId,
      targetUserId: input.targetUserId,
      kind: 'role',
      sanctionTier: tier,
      roleId: configuredRoleId,
      reason: dryReason,
      expiresAtMs: now,
      status: 'expired',
    };
    storage.polityDb
      .prepare(
        `INSERT INTO law_sanctions (
          sanction_id, guild_id, case_id, target_user_id, kind, role_id, reason, expires_at_ms, status, created_at_ms, updated_at_ms
        ) VALUES (?, ?, ?, ?, 'role', ?, ?, ?, 'expired', ?, ?)`,
      )
      .run(
        record.sanctionId,
        record.guildId,
        record.caseId,
        record.targetUserId,
        record.roleId,
        record.reason,
        record.expiresAtMs,
        now,
        now,
      );
    ctx.host.auditAppend?.({
      eventType: 'sanction_dry_run_skipped',
      guildId: input.guildId,
      payload: {
        sanctionId: record.sanctionId,
        caseId: record.caseId,
        tier,
        plannedDurationMs: clampedDuration,
        indefinite: isIndefinite,
      },
    });
    syncPoliceCaseToWeb(ctx, storage, record.caseId);
    return record;
  }

  if (existingCase && tier === 'arrest') {
    if (existingCase.status !== 'awaiting_defense' || isIndefinite || input.roleId) return refuse('failed');
    try {
      const decision = JSON.parse(existingCase.verdict_json ?? '{}');
      const rule = existingCase.rule_id === 'police/member-report' ? decision.arrestRuleId : existingCase.rule_id;
      if (typeof rule !== 'string' || decision.arrestRuleId !== rule || typeof decision.arrestEvidence !== 'string' ||
          decision.arrested !== true || !decision.arrestEvidence.trim() || !decision.arrestReason ||
          decision.arrestReason !== detentionCriterion(rule, decision.arrestCriterionIndex)) return refuse('failed');
      expiresAtMs = Math.min(expiresAtMs, existingCase.created_at_ms + holdDurationMs(rule),
        Number(decision.defenseDeadlineMs ?? Infinity));
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) return refuse('failed');
    } catch {
      return refuse('failed');
    }
  }

  const current = () => stillApplicable() && (!expiresAtMs || expiresAtMs > ctx.now()) && (!existingCase ||
    Boolean(storage.polityDb.prepare(
      'SELECT 1 FROM law_cases WHERE case_id = ? AND status = ? AND verdict_json IS ?',
    ).get(input.caseId, existingCase.status, existingCase.verdict_json)));
  const activeForCase = (): PoliceSanction | undefined => {
    const active = storage.polityDb.prepare(
      `SELECT sanction_id, role_id, reason, expires_at_ms, status FROM law_sanctions
       WHERE guild_id = ? AND case_id = ? AND target_user_id = ? AND status = 'active'
         AND (expires_at_ms = 0 OR expires_at_ms > ?) ORDER BY created_at_ms ASC LIMIT 1`,
    ).get(input.guildId, input.caseId, input.targetUserId, now) as
      { sanction_id: string; role_id: string | null; reason: string; expires_at_ms: number; status: 'active' } | undefined;
    if (!active) return undefined;
    return {
      sanctionId: active.sanction_id, guildId: input.guildId, caseId: input.caseId,
      targetUserId: input.targetUserId, kind: 'role', sanctionTier: tier, roleId: active.role_id,
      reason: active.reason, expiresAtMs: active.expires_at_ms, status: 'active',
    };
  };
  if (!current()) return refuse('revoked');
  const prior = activeForCase();
  if (prior) return prior;

  const client = getReadyDiscordClient(ctx);
  let resolvedRoleId = configuredRoleId;
  let finalStatus: PoliceSanction['status'] = 'active';
  // Only an explicitly absent gateway denotes an offline simulation.
  let applied = ctx.host.discord === null;

  if (client) {
    try {
      const guild = await client.guilds.fetch(input.guildId).catch(() => null);
      resolvedRoleId = guild ? resolveSanctionRoleIdForGuild(guild, tier, input.roleId) : null;
      const member = guild ? await guild.members.fetch(input.targetUserId).catch(() => null) : null;
      if (!current()) return refuse('revoked');
      const concurrent = activeForCase();
      if (concurrent) return concurrent;
      if (guild && member && resolvedRoleId && !resolvePoliceDryRun() && getReadyDiscordClient(ctx) === client) {
        // Security invariant: never downgrade a member already serving `刑務所` / `終身刑` to `逮捕`!
        const activeRows = storage.polityDb
          .prepare(
            `SELECT role_id, expires_at_ms FROM law_sanctions
             WHERE guild_id = ? AND target_user_id = ? AND kind = 'role' AND status = 'active'
               AND (expires_at_ms = 0 OR expires_at_ms > ?)`,
          )
          .all(input.guildId, input.targetUserId, now) as Array<{ role_id?: string | null; expires_at_ms?: number | null }>;
        const existingHighest = pickHighestPrioritySanctionRoleId(activeRows);
        const banRoleId = resolveConfiguredSanctionRoleId('ban');
        const muteRoleId = resolveConfiguredSanctionRoleId('mute');
        const alreadyHigherSentence =
          tier === 'arrest' &&
          existingHighest &&
          (existingHighest === banRoleId || existingHighest === muteRoleId);

        if (!alreadyHigherSentence) {
          await member.roles.add(resolvedRoleId, `Lexernel (${input.caseId}): ${input.reason.slice(0, 200)}`);
          if (current() && !resolvePoliceDryRun()) await stripAndSaveOtherMemberRoles(
            storage,
            input.guildId,
            input.targetUserId,
            guild,
            member,
            new Set([resolvedRoleId]),
            now,
            `Lexernel (${input.caseId}): ${tier === 'arrest' ? '逮捕ロール適用に伴う他ロール一時剥奪' : '制裁ロール適用に伴う他ロール全剥奪'}`,
          );
        }
        if (current() && !resolvePoliceDryRun() && member.voice?.channelId && typeof member.voice.disconnect === 'function') {
          await member.voice.disconnect(`Lexernel (${input.caseId}): 制裁ロール適用`).catch(() => {});
        }
        applied = true;
      }
    } catch (error) {
      ctx.log('warn', 'Discord role sanction enforcement failed (e.g. missing permission/higher role); marking sanction failed', {
        sanctionId,
        caseId: input.caseId,
        tier,
        roleId: resolvedRoleId,
        error: String(error),
      });
    }
  }
  if (!applied) finalStatus = 'failed';

  // A lift or a new judgment can arrive while Discord is applying the role.
  if (!current()) {
    if (client && resolvedRoleId) {
      const key = queueRelease(storage, input.guildId, input.targetUserId, resolvedRoleId, ctx.now());
      await flushRelease(ctx, storage, key, '処分変更に伴うロールの再確認');
    }
    return refuse('revoked');
  }
  const concurrent = activeForCase();
  if (concurrent) return concurrent;

  const record: PoliceSanction = {
    sanctionId,
    guildId: input.guildId,
    caseId: input.caseId,
    targetUserId: input.targetUserId,
    kind: 'role',
    sanctionTier: tier,
    roleId: resolvedRoleId,
    reason: input.reason.slice(0, 300),
    expiresAtMs,
    status: finalStatus,
  };

  storage.polityDb
    .prepare(
      `INSERT INTO law_sanctions (
        sanction_id, guild_id, case_id, target_user_id, kind, role_id, reason, expires_at_ms, status, created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, 'role', ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      record.sanctionId,
      record.guildId,
      record.caseId,
      record.targetUserId,
      record.roleId,
      record.reason,
      record.expiresAtMs,
      record.status,
      now,
      now,
    );

  ctx.host.auditAppend?.({
    eventType: finalStatus === 'active' ? 'sanction_applied' : 'sanction_apply_failed',
    guildId: record.guildId,
    payload: {
      sanctionId: record.sanctionId,
      caseId: record.caseId,
      kind: 'role',
      sanctionTier: tier,
      roleId: record.roleId,
      status: finalStatus,
      expiresAtMs: record.expiresAtMs,
      indefinite: isIndefinite,
    },
  });
  syncPoliceCaseToWeb(ctx, storage, record.caseId);
  return record;
}

// Commit the release request with the legal state change, before any Discord I/O.
// A fresh key prevents an old acknowledgement from deleting a newer request.
function queueRelease(storage: PolityStorage, guildId: string, userId: string, roleId: string | null, now: number) {
  const key = 'release:' + randomUUID();
  storage.setLawKv('police', key, { guildId, userId, roleId }, now);
  return key;
}

export function endPoliceSanction(storage: PolityStorage, sanctionId: string, status: 'expired' | 'revoked', now: number, dueOnly = false) {
  const db = storage.polityDb;
  return db.transaction(() => {
    const row = db.prepare(
      `UPDATE law_sanctions SET status=?, updated_at_ms=? WHERE sanction_id=? AND status='active'
       AND (?=0 OR (expires_at_ms>0 AND expires_at_ms<=?)) RETURNING guild_id, target_user_id, role_id, case_id`,
    ).get(status, now, sanctionId, Number(dueOnly), now) as { guild_id: string; target_user_id: string; role_id: string | null; case_id: string } | undefined;
    if (!row) return null;
    const key = row.role_id ? queueRelease(storage, row.guild_id, row.target_user_id, row.role_id, now) : null;
    return { ...row, key };
  })();
}

const releasing = new WeakMap<PolityStorage, Set<string>>();
export async function flushRelease(ctx: LawExecutionContext | null, storage: PolityStorage, key: string | null, reason: string) {
  const client = ctx && getReadyDiscordClient(ctx);
  if (!client || !key) return;
  const work = storage.getLawKv<{ guildId: string; userId: string; roleId: string | null }>('police', key);
  if (!work) return;
  const busy = releasing.get(storage) ?? new Set<string>();
  const member = JSON.stringify([work.guildId, work.userId]);
  if (busy.has(member)) return;
  releasing.set(storage, busy);
  busy.add(member);
  try {
    const done = await reconcileDiscordSanctionOnClear(client, storage, work.guildId, work.userId,
      work.roleId, () => ctx.now(), reason);
    if (done) storage.polityDb.prepare("DELETE FROM law_kv WHERE domain='police' AND key=?").run(key);
    else ctx.log('warn', 'Discord sanction release pending', { key });
  } catch (error) {
    ctx.log('warn', 'Discord sanction release pending', { key, error: String(error) });
  } finally {
    busy.delete(member);
  }
}

function pendingReleases(storage: PolityStorage) {
  return storage.polityDb.prepare(
    "SELECT key FROM law_kv WHERE domain='police' AND key GLOB 'release:*' ORDER BY updated_at_ms",
  ).all() as Array<{ key: string }>;
}

export async function retryPoliceReleases(ctx: LawExecutionContext | null, storage: PolityStorage, pending = pendingReleases(storage)) {
  if (!ctx || !getReadyDiscordClient(ctx)) return;
  for (const { key } of pending) await flushRelease(ctx, storage, key, '未完了の制限解除を再確認');
}

export async function revokePoliceSanction(
  ctx: LawExecutionContext | null,
  storage: PolityStorage,
  sanctionId: string,
  reason = '再審・取消により解除',
): Promise<boolean> {
  const row = endPoliceSanction(storage, sanctionId, 'revoked', ctx?.now() ?? Date.now());
  if (!row) return false;
  await flushRelease(ctx, storage, row.key, reason);

  ctx?.host.auditAppend?.({
    eventType: 'sanction_revoked',
    guildId: String(row.guild_id),
    payload: { sanctionId, roleId: row.role_id ? String(row.role_id) : null, reason },
  });
  syncPoliceCaseToWeb(ctx, storage, String(row.case_id));
  return true;
}

/**
 * Observer-authorized pardon / sanction lift for any active `刑務所` or `終身刑` case.
 */
export async function liftPoliceCaseSanctions(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  input: {
    readonly guildId: string;
    readonly caseId: string;
    readonly actorUserId: string;
    readonly reason?: string;
  },
): Promise<{ readonly lifted: boolean; readonly revokedCount: number }> {
  const row = storage.polityDb
    .prepare(`SELECT * FROM law_cases WHERE guild_id = ? AND case_id = ?`)
    .get(input.guildId, input.caseId) as Record<string, unknown> | undefined;
  if (!row) return { lifted: false, revokedCount: 0 };

  const liftReason = (input.reason?.trim() || `Observer (<@${input.actorUserId}>) による恩赦・解除`).slice(0, 350);
  const now = ctx.now();
  const lifted = storage.polityDb
    .prepare(`UPDATE law_cases SET status = 'revoked', verdict_json = ?, updated_at_ms = ? WHERE case_id = ? AND status != 'revoked'`)
    .run(JSON.stringify({ status: 'revoked', liftedBy: input.actorUserId, reason: liftReason }), now, input.caseId);

  if (!lifted.changes) return { lifted: false, revokedCount: 0 };
  const activeSanctions = storage.polityDb
    .prepare(`SELECT sanction_id FROM law_sanctions WHERE guild_id = ? AND case_id = ? AND status = 'active'`)
    .all(input.guildId, input.caseId) as Array<{ sanction_id: string }>;

  let revokedCount = 0;
  for (const s of activeSanctions) {
    if (await revokePoliceSanction(ctx, storage, s.sanction_id, liftReason)) {
      revokedCount += 1;
    }
  }

  ctx.host.auditAppend?.({
    eventType: 'sanction_lifted_by_observer',
    guildId: input.guildId,
    payload: { caseId: input.caseId, actorUserId: input.actorUserId, revokedCount, reason: liftReason },
  });
  syncPoliceCaseToWeb(ctx, storage, input.caseId);

  await syncPoliceCaseCourtThread(
    ctx,
    storage,
    {
      caseId: input.caseId,
      guildId: input.guildId,
      ruleId: String(row.rule_id),
      targetUserId: String(row.target_user_id),
      channelId: row.channel_id ? String(row.channel_id) : null,
      messageId: row.message_id ? String(row.message_id) : null,
      status: 'revoked',
      severity: String(row.severity) as PoliceCase['severity'],
      evidenceSummary: String(row.evidence_summary ?? ''),
      defenseText: row.defense_text ? String(row.defense_text) : null,
      verdictReason: liftReason,
    },
    { liftedByObserver: true },
  );

  return { lifted: true, revokedCount };
}

export async function expireDuePoliceSanctions(ctx: LawExecutionContext | null, storage: PolityStorage): Promise<number> {
  const now = ctx?.now() ?? Date.now();

  for (const caseId of recoverStaleTrials(storage, now, resolveConfiguredSanctionRoleId('arrest') ?? null)) {
    syncPoliceCaseToWeb(ctx, storage, caseId);
  }

  const rows = storage.polityDb
    .prepare(`SELECT * FROM law_sanctions WHERE status = 'active' AND expires_at_ms > 0 AND expires_at_ms <= ?`)
    .all(now) as Array<Record<string, unknown>>;
  // Process newly due cases first and retry each earlier request at most once per sweep.
  const pending = pendingReleases(storage);
  let expiredCount = 0;
  for (const id of unsupportedSanctions(storage, now)) {
    if (await revokePoliceSanction(ctx, storage, id, effectRule.release)) expiredCount++;
  }

  for (const row of rows) {
    const ended = endPoliceSanction(storage, String(row.sanction_id), 'expired', now, true);
    if (!ended) continue;
    await flushRelease(ctx, storage, ended.key, 'Sanction expired');
    expiredCount += 1;
    syncPoliceCaseToWeb(ctx, storage, String(row.case_id));
  }

  await retryPoliceReleases(ctx, storage, pending);
  return expiredCount;
}

export async function restorePoliceSanctionsOnJoin(
  ctx: LawExecutionContext | null,
  storage: PolityStorage,
  guildId: string,
  userId: string,
): Promise<number> {
  const now = ctx?.now() ?? Date.now();
  const activeRoles = () => activeSanctionRoles(storage, guildId, userId, ctx?.now() ?? now);
  const rows = activeRoles();
  if (rows.length === 0) {
    if (hasStrippedRoles(storage, guildId, userId)) {
      const key = queueRelease(storage, guildId, userId, null, now);
      await flushRelease(ctx, storage, key, 'Restore original roles on rejoin after sentence expired');
    }
    return 0;
  }

  if (resolvePoliceDryRun()) return 0;
  // Always enforce strictly ONE active role following priority: `終身刑` > `刑務所` > `逮捕`.
  const highestRoleId = pickHighestPrioritySanctionRoleId(rows);
  if (!highestRoleId) return 0;
  const client = ctx ? getReadyDiscordClient(ctx) : null;
  if (!client) return ctx?.host.discord === null ? 1 : 0;
  const guild = await client.guilds.fetch(guildId).catch(() => null);
  const member = guild ? await guild.members.fetch(userId).catch(() => null) : null;
  if (!guild || !member) return 0;

  const roleId = pickHighestPrioritySanctionRoleId(activeRoles());
  if (!roleId || resolvePoliceDryRun() || !canAssignRestriction(guild, roleId)) return 0;
  const applied = await member.roles.add(roleId, 'Restore active sanction role on rejoin')
    .then(() => true).catch(() => false);
  if (!applied) return 0;
  const stillActive = () => pickHighestPrioritySanctionRoleId(activeRoles()) === roleId;
  if (stillActive() && !resolvePoliceDryRun()) {
    await stripAndSaveOtherMemberRoles(storage, guildId, userId, guild, member, new Set([roleId]),
      ctx?.now() ?? now, 'Strip other roles on rejoin while sanction role is active');
  }
  if (stillActive()) return 1;
  const key = queueRelease(storage, guildId, userId, roleId, ctx?.now() ?? now);
  await flushRelease(ctx, storage, key, '再参加中の処分変更に伴うロールの再確認');
  return 0;
}
