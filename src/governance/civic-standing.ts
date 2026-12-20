import { randomUUID } from 'node:crypto';
import { db } from '../db.js';
import { countPendingAutonomousSignals, lastAutonomousLegislativeRun } from './autonomous-loop.js';
import { getCivicRestartAt } from './civic-sources.js';
import { dueProblems, dueRetries, recoverIncompleteInquiries } from './civic-problems.js';
import type { CivicDay } from './civic-store.js';
import type { CivicPolicy } from './types.js';

const MINUTE = 60_000;
const HOUR = 3_600_000;
const AUTONOMOUS_COOLDOWN_MS = 2 * MINUTE;

/** Claim one hourly batch (or an immediate event-driven batch under autonomousLoop). */
export function claimStandingReview(
  guildId: string,
  now: number,
  policy: CivicPolicy,
  options: { autonomous?: boolean } = {},
): CivicDay | null {
  if (!Number.isFinite(now) || !guildId) return null;
  const autonomous = options.autonomous === true;
  const hourStart = Math.floor(now / HOUR) * HOUR;
  const jst = new Date(hourStart + 9 * HOUR);
  const localDay = jst.toISOString().slice(0, 10);
  const localHour = jst.getUTCHours();

  const restart = getCivicRestartAt(guildId) ?? 0;
  const outstanding = db.prepare<[string], { local_day: string; due_at: number; lease_until: number }>(`
    SELECT local_day,due_at,lease_until FROM governance_civic_days
    WHERE guild_id=? AND (local_day LIKE '%:standing-%' OR local_day LIKE '%:resume-%') AND session_id IS NULL
    ORDER BY due_at LIMIT 1
  `).get(guildId);
  if (outstanding) {
    if (outstanding.lease_until > now) return null;
    const owner = randomUUID();
    const saved = db.prepare(`UPDATE governance_civic_days SET owner=?,claimed_at=?,lease_until=?
      WHERE guild_id=? AND local_day=? AND session_id IS NULL AND lease_until<=?`)
      .run(owner, now, now + 15 * 60_000, guildId, outstanding.local_day, now);
    return saved.changes ? { guildId, day: outstanding.local_day, dueAt: outstanding.due_at, owner } : null;
  }

  // The existing daily scan owns its scheduled hour unless autonomousLoop handles events continuously.
  if (!autonomous && localHour === policy.hourJst) return null;

  const previous = db.prepare<[string], { latest: number | null }>(`
    SELECT max(claimed_at) AS latest FROM governance_civic_days
    WHERE guild_id=? AND session_id IS NOT NULL AND local_day NOT LIKE '%:resume-%'
  `).get(guildId)!.latest;
  const since = Math.max(previous ?? hourStart - HOUR, restart);
  const until = now;
  const proposalCount = db.prepare<[string, number, number], { count: number }>(`
    SELECT count(*) AS count FROM governance_proposals
    WHERE guild_id=? AND created_at>? AND created_at<=? AND kind='law' AND source NOT IN ('civic_review','founding','owner_restart')
      AND status IN ('pending','agenda')
  `).get(guildId, since, until)!.count;
  // A still-unread consultation can combine with a later one across daily scans.
  // Require a new arrival as well so a deleted or skipped pair cannot loop hourly.
  const consultWindowStart = autonomous
    ? now - (policy.recentDays ?? 7) * 24 * HOUR
    : Math.max(restart, now - (policy.recentDays ?? 7) * 24 * HOUR);
  const consultationCount = db.prepare<[number,string,number,number], { count: number }>(`
    SELECT CASE WHEN max(recorded_at)>? THEN count(*) ELSE 0 END AS count
    FROM governance_civic_forum_intakes
    WHERE guild_id=? AND accepted=1 AND reviewed_at IS NULL AND created_at>=? AND recorded_at<=?
  `).get(since,guildId,consultWindowStart,until)!.count;
  const judgmentCount = db.prepare<[string, number, number], { count: number }>(`
    SELECT count(*) AS count FROM governance_cases
    WHERE guild_id=? AND public_thread_id IS NOT NULL AND finalized_at>? AND finalized_at<=?
  `).get(guildId, since, until)!.count;

  if (autonomous) {
    recoverIncompleteInquiries(guildId, restart);
    const retries = dueRetries(guildId, now, restart);
    const dueObs = dueProblems(guildId, now, restart);
    const pendingSignals = countPendingAutonomousSignals(guildId, now);
    const hasFullTrigger =
      pendingSignals > 0 ||
      proposalCount > 0 ||
      consultationCount >= 1 ||
      judgmentCount >= 1 ||
      dueObs.length > 0;
    const resumeOnly = !hasFullTrigger;
    if (resumeOnly && !retries.length) return null;
    const lastAuto = Math.max(previous ?? 0, lastAutonomousLegislativeRun(guildId));
    if (!retries.length && lastAuto > 0 && now - lastAuto < AUTONOMOUS_COOLDOWN_MS) return null;
    const owner = randomUUID();
    const bucket = Math.floor(now / MINUTE);
    const day = `${localDay}:${resumeOnly ? 'resume' : 'standing'}-auto-${bucket}`;
    const claim = db.prepare(`INSERT INTO governance_civic_days
      (guild_id, local_day, due_at, claimed_at, lease_until, owner) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (guild_id,local_day) DO UPDATE SET owner=excluded.owner, lease_until=excluded.lease_until,
        claimed_at=excluded.claimed_at WHERE session_id IS NULL AND lease_until<=excluded.claimed_at`)
      .run(guildId, day, Math.floor(now / MINUTE) * MINUTE, now, now + 15 * 60_000, owner);
    return claim.changes ? { guildId, day, dueAt: Math.floor(now / MINUTE) * MINUTE, owner } : null;
  }

  // A single proposal is actionable on the next tick. Accepted consultations
  // and finalized public court records wait for batches.
  const resumeOnly = proposalCount === 0 && consultationCount < 2 && judgmentCount < 3;
  if (resumeOnly) {
    recoverIncompleteInquiries(guildId,restart);
    if (!dueRetries(guildId,now,restart).length) return null;
  }

  const owner = randomUUID();
  const day = `${localDay}:${resumeOnly ? 'resume' : 'standing'}-${String(localHour).padStart(2, '0')}`;
  const claim = db.prepare(`INSERT INTO governance_civic_days
    (guild_id, local_day, due_at, claimed_at, lease_until, owner) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (guild_id,local_day) DO UPDATE SET owner=excluded.owner, lease_until=excluded.lease_until,
      claimed_at=excluded.claimed_at WHERE session_id IS NULL AND lease_until<=excluded.claimed_at`)
    .run(guildId, day, hourStart, now, now + 15 * 60_000, owner);
  return claim.changes ? { guildId, day, dueAt: hourStart, owner } : null;
}
