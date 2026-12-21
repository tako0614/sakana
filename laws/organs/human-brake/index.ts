import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  type ButtonInteraction,
  type Client,
} from 'discord.js';
import { INITIAL_CONSTITUTION } from '../../../constitution/charter.js';
import type { LawExecutionContext, LawModule, RuntimeEvent } from '../../../constitution/types.js';
import type { CloudflarePhysicsBridge } from '../../../host/physics/cloudflare.js';
import type { PolityStorage } from '../../../host/physics/storage.js';
import type { GateEvidence } from '../../../host/physics/types.js';
import type { PolityWatchdog } from '../../../host/watchdog/index.js';
import type { WebPortalSyncApi } from '../../society/web-portal/api.js';
import type { BrakeEvaluationOutcome, HumanBrakeLawApi } from './api.js';

function observerRoleIdFor(): string | null {
  const id = (process.env.POLITY_OBSERVER_ROLE_ID ?? process.env.GOVERNANCE_OBSERVER_ROLE_ID ?? '').trim();
  return id || null;
}

export function createHumanBrakeLaw(): LawModule<HumanBrakeLawApi> {
  let ctxRef: LawExecutionContext | null = null;
  let lastWebPollMs = 0;

  const getStorage = (): PolityStorage => {
    const s = ctxRef?.host.storage as PolityStorage | null | undefined;
    if (!s) throw new Error('PolityStorage not bound to human-brake');
    return s;
  };

  const buildEvidence = (row: Record<string, unknown>, mode: 'enact' | 'post_veto_check'): GateEvidence => {
    const storage = getStorage();
    const guildId = String(row.guild_id);
    const proposalId = String(row.proposal_id);
    const signedActions = storage.listSignedHumanActions(guildId, proposalId);
    return {
      proposalId,
      guildId,
      proposerDomain: String(row.proposer_domain ?? 'organs/parliament'),
      title: String(row.title ?? ''),
      summary: String(row.summary ?? ''),
      proposedAtMs: Number(row.created_at_ms ?? 0),
      evaluatedAtMs: ctxRef?.now() ?? Date.now(),
      testsPassed: Number(row.test_passed ?? 0) === 1,
      testSummary: String(row.test_summary ?? ''),
      courtApproved: Number(row.court_approved ?? 0) === 1,
      courtNotes: String(row.court_notes ?? ''),
      observerRoleId: observerRoleIdFor(),
      signedActions,
      mode,
    };
  };

  const syncProposalStatus = (
    proposalId: string,
    updates: {
      status: string;
      windowEndsAtMs?: number | null;
      enactedAtMs?: number | null;
      postVetoEndsAtMs?: number | null;
      resolvedAtMs?: number | null;
      tally?: unknown;
    },
  ): void => {
    const storage = getStorage();
    storage.polityDb
      .prepare(
        `UPDATE proposals
         SET status = ?,
             window_ends_at_ms = COALESCE(?, window_ends_at_ms),
             enacted_at_ms = COALESCE(?, enacted_at_ms),
             post_veto_ends_at_ms = COALESCE(?, post_veto_ends_at_ms),
             resolved_at_ms = COALESCE(?, resolved_at_ms)
         WHERE proposal_id = ?`,
      )
      .run(
        updates.status,
        updates.windowEndsAtMs ?? null,
        updates.enactedAtMs ?? null,
        updates.postVetoEndsAtMs ?? null,
        updates.resolvedAtMs ?? null,
        proposalId,
      );

    const row = storage.polityDb.prepare(`SELECT * FROM proposals WHERE proposal_id = ?`).get(proposalId) as
      | Record<string, unknown>
      | undefined;
    const portal = ctxRef?.services.get<WebPortalSyncApi>('society/web-portal');
    if (row && portal?.isConfigured()) {
      void portal
        .syncProposal({
          guildId: String(row.guild_id),
          proposalId,
          tier: String(row.tier),
          status: String(row.status),
          title: String(row.title),
          summary: String(row.summary),
          baseCommit: String(row.base_commit),
          candidateCommit: row.candidate_commit ? String(row.candidate_commit) : null,
          diffText: String(row.diff_text),
          changedFiles: JSON.parse(String(row.changed_files_json || '[]')),
          testPassed: Number(row.test_passed) === 1,
          testSummary: String(row.test_summary),
          courtApproved: Number(row.court_approved) === 1,
          courtNotes: String(row.court_notes),
          socialScore: JSON.parse(String(row.social_score_json || '{}')),
          tally: updates.tally ?? {},
          createdAtMs: Number(row.created_at_ms),
        })
        .catch(() => {});
    }
  };

  const publishToDiscord = async (row: Record<string, unknown>): Promise<void> => {
    const client = (ctxRef?.host.discord as { client?: Client } | null)?.client;
    const channelId = process.env.POLITY_PARLIAMENT_CHANNEL_ID?.trim();
    if (!client?.isReady() || !channelId) return;
    const ch = await client.channels.fetch(channelId).catch(() => null);
    if (!ch || !ch.isTextBased() || ch.isDMBased()) return;

    const proposalId = String(row.proposal_id);
    const guildId = String(row.guild_id);
    const tier = String(row.tier);
    const portal = ctxRef?.services.get<WebPortalSyncApi>('society/web-portal');
    const url = portal?.proposalUrl(guildId, proposalId);
    const diffSnippet = String(row.diff_text ?? '').slice(0, 900);

    const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`polity:vote:approve:${proposalId}`).setLabel('賛成 / 維持').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`polity:vote:reject:${proposalId}`).setLabel('反対 / 拒否').setStyle(ButtonStyle.Danger),
      ...(tier === 'ordinary'
        ? [new ButtonBuilder().setCustomId(`polity:vote:rollback:${proposalId}`).setLabel('事後ロールバック').setStyle(ButtonStyle.Secondary)]
        : []),
    );

    const tierLabel =
      tier === 'constitutional'
        ? '憲法改正 (Tier 3・Observer明示多数決必須)'
        : tier === 'restricted'
          ? '制約/権限法 (Tier 2・24h事前窓・無投票可決)'
          : '通常改善法 (Tier 1・自動施行＋72h事後拒否・無投票維持)';

    const msg = await ch
      .send({
        content: [
          `**[${tierLabel}] ${String(row.title)}** (\`${proposalId}\`)`,
          String(row.summary).slice(0, 350),
          url ? `Git diff & 審査詳細: ${url}` : '',
          `\`\`\`diff\n${diffSnippet}\n\`\`\``,
        ]
          .filter(Boolean)
          .join('\n'),
        components: [buttons],
      })
      .catch(() => null);

    if (msg) {
      getStorage()
        .polityDb.prepare(`UPDATE proposals SET discord_message_id = ?, discord_channel_id = ? WHERE proposal_id = ?`)
        .run(msg.id, ch.id, proposalId);
    }
  };

  const evaluateProposalRow = async (row: Record<string, unknown>): Promise<BrakeEvaluationOutcome> => {
    const proposalId = String(row.proposal_id);
    const tier = String(row.tier);
    const status = String(row.status);
    const candidateCommit = row.candidate_commit ? String(row.candidate_commit) : null;
    const now = ctxRef?.now() ?? Date.now();
    const watchdog = ctxRef?.host.watchdog as PolityWatchdog | null | undefined;

    if (!candidateCommit) {
      return { proposalId, status, enacted: false, rolledBack: false, reason: 'No candidate commit' };
    }

    // Already enacted Tier 1 inside 72h post-veto window -> check if Observer majority triggered rollback.
    if (status === 'enacted_post_veto') {
      const deadline = Number(row.post_veto_ends_at_ms ?? 0);
      const evidence = buildEvidence(row, 'post_veto_check');
      if (watchdog) {
        const rb = watchdog.evaluatePostVetoAndMaybeRollback(evidence);
        if (rb.rolledBack) {
          syncProposalStatus(proposalId, { status: 'rolled_back', resolvedAtMs: now, tally: rb.verdict.tally });
          ctxRef?.host.auditAppend?.({
            eventType: 'proposal_rolled_back',
            guildId: String(row.guild_id),
            oldCommit: candidateCommit,
            newCommit: rb.state.activeCommit,
            payload: { proposalId, reason: rb.verdict.reason, tally: rb.verdict.tally },
          });
          return { proposalId, status: 'rolled_back', enacted: false, rolledBack: true, reason: rb.verdict.reason };
        }
        if (deadline > 0 && now >= deadline) {
          syncProposalStatus(proposalId, { status: 'finalized', resolvedAtMs: now, tally: rb.verdict.tally });
          return { proposalId, status: 'finalized', enacted: true, rolledBack: false, reason: 'Post-veto window elapsed with no majority rejection' };
        }
        return { proposalId, status, enacted: true, rolledBack: false, reason: 'Post-veto window open' };
      }
      return { proposalId, status, enacted: true, rolledBack: false, reason: 'Watchdog unavailable in test mode' };
    }

    // Newly approved by Court or waiting in Tier 2/3 pre-window.
    const evidence = buildEvidence(row, 'enact');
    if (status === 'reviewed_approved') {
      await publishToDiscord(row);
      if (tier === 'restricted' || tier === 'constitutional') {
        const windowMs =
          tier === 'constitutional'
            ? INITIAL_CONSTITUTION.constitutionalApprovalWindowMs
            : INITIAL_CONSTITUTION.restrictedPreVetoWindowMs;
        syncProposalStatus(proposalId, { status: 'voting_window', windowEndsAtMs: Number(row.created_at_ms) + windowMs });
        if (now < Number(row.created_at_ms) + windowMs) {
          return { proposalId, status: 'voting_window', enacted: false, rolledBack: false, reason: 'Pre-enactment window opened' };
        }
      }
    }

    if (!watchdog) {
      return { proposalId, status: 'awaiting_watchdog', enacted: false, rolledBack: false, reason: 'No watchdog attached' };
    }

    const activation = watchdog.activateProposal(candidateCommit, evidence);
    if (activation.ok) {
      const nextStatus = activation.verdict.requiresPostVetoWindowMs > 0 ? 'enacted_post_veto' : 'finalized';
      syncProposalStatus(proposalId, {
        status: nextStatus,
        enactedAtMs: now,
        postVetoEndsAtMs: activation.verdict.requiresPostVetoWindowMs > 0 ? now + activation.verdict.requiresPostVetoWindowMs : null,
        resolvedAtMs: nextStatus === 'finalized' ? now : null,
        tally: activation.verdict.tally,
      });
      ctxRef?.host.auditAppend?.({
        eventType: 'proposal_enacted',
        guildId: String(row.guild_id),
        oldCommit: String(row.base_commit),
        newCommit: candidateCommit,
        payload: { proposalId, tier: activation.verdict.tier, tally: activation.verdict.tally },
      });
      return { proposalId, status: nextStatus, enacted: true, rolledBack: false, reason: activation.verdict.reason };
    }

    // Keep waiting if window simply hasn't elapsed yet; otherwise finalize as rejected/failed.
    const windowEnds = Number(row.window_ends_at_ms ?? 0);
    if ((tier === 'restricted' || tier === 'constitutional') && windowEnds > 0 && now < windowEnds && !activation.verdict.reason.includes('vetoed')) {
      return { proposalId, status: 'voting_window', enacted: false, rolledBack: false, reason: activation.verdict.reason };
    }

    const failStatus = activation.rolledBack ? 'boot_rollback' : 'rejected';
    syncProposalStatus(proposalId, { status: failStatus, resolvedAtMs: now, tally: activation.verdict.tally });
    return { proposalId, status: failStatus, enacted: false, rolledBack: activation.rolledBack, reason: activation.verdict.reason };
  };

  const api: HumanBrakeLawApi = {
    async publishAndAdvanceProposal(proposalId) {
      const row = getStorage().polityDb.prepare(`SELECT * FROM proposals WHERE proposal_id = ?`).get(proposalId) as
        | Record<string, unknown>
        | undefined;
      if (!row) {
        return { proposalId, status: 'missing', enacted: false, rolledBack: false, reason: 'Proposal not found' };
      }
      return evaluateProposalRow(row);
    },

    async advanceOpenProposals(guildId) {
      const storage = getStorage();
      const bridge = ctxRef?.host.cloudflare as CloudflarePhysicsBridge | null | undefined;
      if (bridge?.isConfigured() && guildId) {
        const actions = await bridge.pullPendingWebActions(guildId, lastWebPollMs).catch(() => []);
        for (const a of actions) {
          lastWebPollMs = Math.max(lastWebPollMs, a.timestampMs);
        }
      }

      const rows = guildId
        ? (storage.polityDb
            .prepare(`SELECT * FROM proposals WHERE guild_id = ? AND status IN ('reviewed_approved', 'voting_window', 'enacted_post_veto') ORDER BY created_at_ms ASC`)
            .all(guildId) as Array<Record<string, unknown>>)
        : (storage.polityDb
            .prepare(`SELECT * FROM proposals WHERE status IN ('reviewed_approved', 'voting_window', 'enacted_post_veto') ORDER BY created_at_ms ASC`)
            .all() as Array<Record<string, unknown>>);

      const outcomes: BrakeEvaluationOutcome[] = [];
      for (const row of rows) {
        outcomes.push(await evaluateProposalRow(row));
      }
      return outcomes;
    },
  };

  return {
    manifest: {
      domain: 'organs/human-brake',
      category: 'organ',
      title: '人間ブレーキ・Observer拒否権機関',
      version: '1.0.0',
      statuteSummary: '実Git diff公開、Observer単純多数決（無投票可決）、および72h事後1クリックロールバックを実行。',
      capabilities: ['db.polity.read', 'db.polity.write', 'discord.send', 'discord.commands', 'web.sync', 'watchdog.propose', 'watchdog.rollback', 'audit.append'],
      schedules: [{ id: 'advance-proposals', intervalMs: 60_000, timeoutMs: 60_000 }],
      eventTimeoutMs: 15_000,
    },
    api,
    onReconcile(ctx) {
      ctxRef = ctx;
    },
    async onEvent(event: RuntimeEvent, ctx: LawExecutionContext) {
      ctxRef = ctx;
      if (event.type === 'interaction' && event.kind === 'button') {
        const btn = event.raw as ButtonInteraction | undefined;
        if (!btn || !btn.customId.startsWith('polity:vote:')) return;
        const obsRole = observerRoleIdFor();
        const roleIds = (event.roleIds as readonly string[] | undefined) ?? [];
        if (obsRole && !roleIds.includes(obsRole)) {
          await btn.reply({ content: 'この投票ボタンは Observer ロール保持者のみ操作できます。', flags: MessageFlags.Ephemeral });
          return;
        }
        const parts = btn.customId.split(':');
        const proposalId = parts.slice(3).join(':');
        const outcome = await api.publishAndAdvanceProposal(proposalId);
        await btn.reply({
          content: `物理署名付きで記録しました（状態: \`${outcome.status}\` / ${outcome.reason}）。`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      if (event.type === 'webAction') {
        const action = event.action as { kind?: string; targetId?: string } | undefined;
        if (
          action?.targetId &&
          (action.kind === 'observer_vote_approve' || action.kind === 'observer_vote_reject' || action.kind === 'observer_rollback')
        ) {
          await api.publishAndAdvanceProposal(action.targetId);
        }
      }
    },
    async onSchedule(scheduleId, ctx) {
      ctxRef = ctx;
      if (scheduleId !== 'advance-proposals') return;
      const guildId = process.env.POLITY_PRIMARY_GUILD_ID ?? process.env.ALLOWED_GUILD_IDS?.split(',')[0]?.trim();
      await api.advanceOpenProposals(guildId);
    },
  };
}
