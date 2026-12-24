import type { Client, Guild } from 'discord.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';
import type {
  GovernanceActionRecord,
  GovernanceCycleRecord,
  GovernanceUndoPayload,
  GovernanceVetoTally,
} from './api.js';
import { observerRoleIdFor } from './brake.js';

/**
 * Governance Cycle Persistence & Observer Veto Auto-Undo (`laws/governance/veto.ts`).
 * Keeps `cycle.ts` focused purely on the linear 4-step periodic pipeline.
 */

export function rowToCycleRun(r: Record<string, unknown>): GovernanceCycleRecord {
  const initiatedId = r.initiated_proposal_id ? String(r.initiated_proposal_id) : null;
  const actions = JSON.parse(String(r.actions_json || '[]')) as GovernanceActionRecord[];
  const ids = new Set<string>();
  if (initiatedId) ids.add(initiatedId);
  for (const act of actions) {
    if (act.tool === 'legislate_amendment' && typeof act.target === 'string' && act.target.trim()) {
      ids.add(act.target.trim());
    }
  }
  return {
    runId: String(r.run_id),
    guildId: String(r.guild_id),
    triggerId: String(r.trigger_id),
    triggerReason: String(r.trigger_reason),
    status: String(r.status) as GovernanceCycleRecord['status'],
    summary: String(r.summary ?? ''),
    actions,
    initiatedProposalId: initiatedId,
    initiatedProposalIds: [...ids],
    vetoTally: JSON.parse(String(r.veto_tally_json || '{"approve":0,"reject":0}')) as GovernanceVetoTally,
    startedAtMs: Number(r.started_at_ms),
    finishedAtMs: r.finished_at_ms ? Number(r.finished_at_ms) : null,
  };
}

export function persistCycleRun(ctx: LawExecutionContext, storage: PolityStorage, run: GovernanceCycleRecord): void {
  storage.polityDb
    .prepare(
      `INSERT INTO executive_runs (
        run_id, guild_id, trigger_id, trigger_reason, status, summary,
        actions_json, initiated_proposal_id, veto_tally_json, started_at_ms, finished_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET
        status = excluded.status,
        summary = excluded.summary,
        actions_json = excluded.actions_json,
        initiated_proposal_id = excluded.initiated_proposal_id,
        veto_tally_json = excluded.veto_tally_json,
        finished_at_ms = excluded.finished_at_ms`,
    )
    .run(
      run.runId,
      run.guildId,
      run.triggerId,
      run.triggerReason,
      run.status,
      run.summary,
      JSON.stringify(run.actions),
      run.initiatedProposalId,
      JSON.stringify(run.vetoTally),
      run.startedAtMs,
      run.finishedAtMs,
    );

  const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
  if (portal?.isConfigured()) {
    void portal
      .syncExecutiveRun({
        guildId: run.guildId,
        runId: run.runId,
        triggerId: run.triggerId,
        triggerReason: run.triggerReason,
        status: run.status,
        summary: run.summary,
        actions: run.actions,
        initiatedProposalId: run.initiatedProposalId,
        vetoTally: run.vetoTally,
        startedAtMs: run.startedAtMs,
        finishedAtMs: run.finishedAtMs,
      })
      .catch(() => {});
  }
}

const CHANNEL_DELETE_UNDO_WINDOW_MS = 72 * 60 * 60 * 1000;

async function executeUndo(guild: Guild | null, undo: GovernanceUndoPayload, actionAtMs: number, nowMs: number): Promise<boolean> {
  if (!guild) return false;
  try {
    if (undo.kind === 'delete_message') {
      const ch = await guild.channels.fetch(undo.channelId).catch(() => null);
      if (ch && ch.isTextBased() && 'messages' in ch) {
        const msg = await ch.messages.fetch(undo.messageId).catch(() => null);
        if (msg) await msg.delete();
      }
      return true;
    }
    if (undo.kind === 'delete_channel') {
      // Safety guard: never auto-delete a channel that has existed > 72h and accumulated history.
      if (nowMs - actionAtMs > CHANNEL_DELETE_UNDO_WINDOW_MS) return false;
      const ch = await guild.channels.fetch(undo.channelId).catch(() => null);
      if (ch && 'delete' in ch) {
        await ch.delete('Observer veto revert');
      }
      return true;
    }
    if (undo.kind === 'restore_topic') {
      const ch = await guild.channels.fetch(undo.channelId).catch(() => null);
      if (!ch || !('edit' in ch)) return false;
      await ch.edit({ topic: undo.previousTopic, reason: 'Observer veto revert' } as never);
      return true;
    }
    if (undo.kind === 'restore_name') {
      const ch = await guild.channels.fetch(undo.channelId).catch(() => null);
      if (!ch || !('edit' in ch)) return false;
      await ch.edit({ name: undo.previousName, reason: 'Observer veto revert' } as never);
      return true;
    }
    if (undo.kind === 'revert_role') {
      const member = await guild.members.fetch(undo.userId).catch(() => null);
      if (!member) return false;
      if (undo.undoAction === 'remove') await member.roles.remove(undo.roleId, 'Observer veto revert');
      else await member.roles.add(undo.roleId, 'Observer veto revert');
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export async function recordCycleObserverVetoVote(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  input: {
    readonly guildId: string;
    readonly runId: string;
    readonly actorUserId: string;
    readonly actorRoleIds: readonly string[];
    readonly choice: 'approve' | 'veto';
    readonly source: 'discord' | 'web_oauth';
  },
): Promise<{ readonly ok: boolean; readonly reverted: boolean; readonly tally: GovernanceVetoTally; readonly message: string }> {
  const obsRole = observerRoleIdFor();
  if (obsRole && !input.actorRoleIds.includes(obsRole)) {
    return { ok: false, reverted: false, tally: { approve: 0, reject: 0 }, message: 'Observer ロール保持者のみ拒否権を行使できます。' };
  }
  const row = storage.polityDb
    .prepare(`SELECT * FROM executive_runs WHERE guild_id = ? AND run_id = ?`)
    .get(input.guildId, input.runId) as Record<string, unknown> | undefined;
  if (!row) return { ok: false, reverted: false, tally: { approve: 0, reject: 0 }, message: '該当の統治記録が見つかりません。' };

  const run = rowToCycleRun(row);
  const votesKey = `cycle_veto_votes:${input.runId}`;
  const votesMap: Record<string, 'approve' | 'veto'> = {
    ...(storage.getLawKv<Record<string, 'approve' | 'veto'>>('governance', votesKey) ?? {}),
    [input.actorUserId]: input.choice,
  };
  storage.setLawKv('governance', votesKey, votesMap, ctx.now());

  let approve = 0;
  let reject = 0;
  for (const v of Object.values(votesMap)) {
    if (v === 'approve') approve += 1;
    else reject += 1;
  }
  const tally: GovernanceVetoTally = { approve, reject };

  let reverted = run.status === 'vetoed_reverted';
  let nextStatus = run.status;
  const nextActions = [...run.actions];

  if (!reverted && reject > approve) {
    const hasUndoableActions = run.actions.some((a) => Boolean(a.undo) && !a.reverted);
    const client = (ctx.host.discord as { client?: Client } | null)?.client;
    const guild = client?.isReady() ? await client.guilds.fetch(input.guildId).catch(() => null) : null;
    const nowMs = ctx.now();
    let allSucceeded = true;

    // Replay undo actions in REVERSE chronological order so repeated edits restore original state!
    for (let i = nextActions.length - 1; i >= 0; i -= 1) {
      const act = nextActions[i]!;
      if (act.undo && !act.reverted) {
        const undone = await executeUndo(guild, act.undo, act.atMs, nowMs);
        nextActions[i] = { ...act, reverted: undone };
        if (!undone) allSucceeded = false;
      }
    }

    if (!hasUndoableActions || allSucceeded) {
      reverted = true;
      nextStatus = 'vetoed_reverted';
      ctx.host.auditAppend?.({
        eventType: 'governance_cycle_vetoed_reverted',
        guildId: input.guildId,
        payload: { runId: run.runId, tally, revertedActions: nextActions.filter((a) => a.reverted).length },
      });
    } else {
      ctx.host.auditAppend?.({
        eventType: 'governance_cycle_veto_undo_incomplete',
        guildId: input.guildId,
        payload: { runId: run.runId, tally, revertedActions: nextActions.filter((a) => a.reverted).length },
      });
    }
  }

  persistCycleRun(ctx, storage, { ...run, status: nextStatus, actions: nextActions, vetoTally: tally });

  return {
    ok: true,
    reverted,
    tally,
    message: reverted
      ? `Observer 拒否権が成立（維持 ${approve} / 拒否 ${reject}）し、対象措置を自動取消しました。`
      : reject > approve
        ? `Observer 拒否権が成立（維持 ${approve} / 拒否 ${reject}）しましたが、一部の Discord 取消が未完了のため再試行可能です。`
        : `投票を記録しました（維持 ${approve} / 拒否 ${reject}）。`,
  };
}
