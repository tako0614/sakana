import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  type ForumChannel,
  type ThreadChannel,
} from 'discord.js';
import {
  POLITY_CONFIG,
  resolveCourtChannelId,
  resolveObserverRoleId,
  resolveParliamentChannelId,
  resolveRecordChannelId,
  resolveVoteChannelId,
} from '../../config.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import { computeUnifiedDiffStat } from '../../host/physics/public-code.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { getReadyDiscordClient, NO_MENTIONS, resolveForumTagIds } from '../shared/discord.js';
import {
  formatGateReasonJa,
  formatJstShort,
  formatProposalStatusJa,
  formatTierJa,
  safeJsonParse,
  sha256Short,
} from '../shared/polity-utils.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';
import type { PublicDeliberationRecord } from './api.js';

export { resolveForumTagIds };

/**
 * Public Governance Discord Channels (`laws/governance/channels.ts`) — 1 Channel = 1 Responsibility:
 *   - `#議会` (Forum): Pre-draft public discussion threads only (preserves original discussion starter; links cleanly to `#投票`).
 *   - `#投票` (Text): Observer decision inbox — 3-second scannable color-coded Embeds with explicit default-on-no-vote rules.
 *   - `#記録` (Text): Final settled outcomes only (enacted/finalized/rolled back/rejected — never double-posts Tier 1).
 */

export function voteChannelIdFor(): string | null {
  if (process.env.POLITY_VOTE_CHANNEL_ID !== undefined || process.env.POLITY_NOTICE_CHANNEL_ID !== undefined) {
    return resolveVoteChannelId();
  }
  if (process.env.GOVERNANCE_CHANNEL_ID !== undefined) {
    return process.env.GOVERNANCE_CHANNEL_ID.trim() || null;
  }
  return resolveVoteChannelId();
}

export function parliamentChannelIdFor(): string | null {
  return resolveParliamentChannelId();
}

export function courtChannelIdFor(): string | null {
  return resolveCourtChannelId();
}

export function recordChannelIdFor(): string | null {
  return resolveRecordChannelId();
}

function statusBadgeLabel(status: string, tier?: string): string {
  return formatProposalStatusJa(status, tier);
}

function resolveParliamentTagName(status: string): string {
  if (status === 'voting_window' || status === 'enacted_post_veto') return '投票中';
  if (status === 'finalized') return '成立';
  if (
    status === 'rolled_back' ||
    status === 'boot_rollback' ||
    status === 'rollback_conflict' ||
    status === 'rejected' ||
    status === 'ballot_rejected' ||
    status === 'court_rejected' ||
    status === 'sandbox_failed' ||
    status === 'forbidden' ||
    status === 'stale_conflict'
  ) {
    return '不成立';
  }
  return '議論中';
}

function computeLiveObserverTally(
  storage: PolityStorage,
  guildId: string,
  proposalId: string,
  fallbackTally?: { approve?: number; reject?: number },
): { approve: number; reject: number } {
  const observerRoleId = resolveObserverRoleId();
  const actions = storage.listSignedHumanActions(guildId, proposalId);
  const latestByUser = new Map<string, 'approve' | 'reject'>();
  for (const a of actions) {
    if (a.kind !== 'observer_vote_approve' && a.kind !== 'observer_vote_reject' && a.kind !== 'observer_rollback') continue;
    if (observerRoleId && !a.actorRoleIds.includes(observerRoleId)) continue;
    latestByUser.set(a.actorUserId, a.kind === 'observer_vote_approve' ? 'approve' : 'reject');
  }
  if (latestByUser.size === 0 && fallbackTally && ((fallbackTally.approve ?? 0) > 0 || (fallbackTally.reject ?? 0) > 0)) {
    return { approve: Number(fallbackTally.approve ?? 0), reject: Number(fallbackTally.reject ?? 0) };
  }
  let approve = 0;
  let reject = 0;
  for (const choice of latestByUser.values()) {
    if (choice === 'approve') approve += 1;
    else reject += 1;
  }
  return { approve, reject };
}

function formatBallotSummaryLine(socialScoreJson: unknown): string {
  const s = safeJsonParse<Record<string, unknown>>(String(socialScoreJson || '{}'), {});
  if (typeof s.approvalRatePct === 'number') {
    const sup = Number(s.supportCount ?? 0);
    const opp = Number(s.opposeCount ?? 0);
    return `市民投票: **賛成 ${Math.round(s.approvalRatePct)}%**（賛成 ${sup} / 反対 ${opp}）`;
  }
  return '';
}

function extractImpactLead(socialScoreJson: unknown): string {
  const s = safeJsonParse<Record<string, unknown>>(String(socialScoreJson || '{}'), {});
  if (typeof s.impactBrief !== 'string' || !s.impactBrief.trim()) return '';
  const brief = s.impactBrief.trim();
  const m = brief.match(/【変わ(?:ること|る挙動)】([\s\S]*?)(?=【|$)/);
  const picked = (m?.[1] ?? brief).replace(/\s+/g, ' ').trim();
  return picked.length > 220 ? `${picked.slice(0, 219)}…` : picked;
}

function parseChangedFiles(rawJson: unknown): string[] {
  const parsed = safeJsonParse<unknown>(String(rawJson || '[]'), []);
  return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : [];
}

export function buildProposalVoteComponents(input: {
  readonly proposalId: string;
  readonly status: string;
  readonly tally: { readonly approve: number; readonly reject: number };
  readonly webUrl: string;
  readonly threadUrl?: string | null;
}): ActionRowBuilder<ButtonBuilder>[] {
  const buttons: ButtonBuilder[] = [];
  if (input.status === 'voting_window') {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(`polity:vote:approve:${input.proposalId}`)
        .setLabel(`賛成 (${input.tally.approve})`)
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`polity:vote:reject:${input.proposalId}`)
        .setLabel(`反対 (${input.tally.reject})`)
        .setStyle(ButtonStyle.Danger),
    );
  } else if (input.status === 'enacted_post_veto') {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(`polity:vote:approve:${input.proposalId}`)
        .setLabel(`維持 (${input.tally.approve})`)
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`polity:vote:rollback:${input.proposalId}`)
        .setLabel(`戻す (${input.tally.reject})`)
        .setStyle(ButtonStyle.Danger),
    );
  }
  if (input.threadUrl) {
    buttons.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('議論スレッド').setURL(input.threadUrl));
  }
  buttons.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('詳細を見る').setURL(input.webUrl));
  return [new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons.slice(0, 5))];
}

interface StoredThreadRef {
  readonly threadId: string;
  readonly starterMessageId?: string | null;
  readonly lastHash?: string;
  readonly lastStatus?: string;
}

interface StoredMessageRef {
  readonly messageId: string;
  readonly lastHash?: string;
}

function threadUrlFor(guildId: string, threadId: string | null | undefined): string | null {
  if (!threadId) return null;
  return `https://discord.com/channels/${encodeURIComponent(guildId)}/${encodeURIComponent(threadId)}`;
}

async function fetchForumChannel(ctx: LawExecutionContext, channelId: string | null): Promise<ForumChannel | null> {
  const client = getReadyDiscordClient(ctx);
  if (!client || !channelId) return null;
  const ch = await client.channels?.fetch?.(channelId).catch((err) => {
    ctx.log('warn', 'Failed to fetch forum channel', { channelId, error: String(err) });
    return null;
  });
  if (!ch || ch.type !== ChannelType.GuildForum) return null;
  return ch as ForumChannel;
}

export async function postGovernanceChannelNotice(
  ctx: LawExecutionContext,
  payload: {
    readonly content?: string;
    readonly embeds?: readonly EmbedBuilder[];
    readonly components?: readonly ActionRowBuilder<ButtonBuilder>[];
  },
  explicitChannelId?: string | null,
): Promise<boolean> {
  const client = getReadyDiscordClient(ctx);
  const channelId = explicitChannelId ?? voteChannelIdFor();
  if (!client || !channelId) return false;
  const ch = await client.channels?.fetch?.(channelId).catch((err) => {
    ctx.log('warn', 'Failed to fetch governance text channel', { channelId, error: String(err) });
    return null;
  });
  if (!ch || !ch.isTextBased() || ch.isDMBased()) {
    ctx.log('warn', 'Configured governance text channel is missing or not text-based', { channelId });
    return false;
  }
  return await ch
    .send({
      ...(payload.content !== undefined ? { content: payload.content } : {}),
      ...(payload.embeds && payload.embeds.length > 0 ? { embeds: [...payload.embeds] } : {}),
      ...(payload.components ? { components: [...payload.components] } : {}),
      allowedMentions: NO_MENTIONS,
    })
    .then(() => true)
    .catch((err) => {
      ctx.log('warn', 'Failed to send governance channel message', { channelId, error: String(err) });
      return false;
    });
}

function buildVoteCardEmbed(input: {
  readonly title: string;
  readonly summary: string;
  readonly impactLead: string;
  readonly diffMeta: string;
  readonly tier: string;
  readonly status: string;
  readonly deadlineMs: number;
  readonly courtApproved: boolean;
  readonly courtNotes: string;
  readonly socialScoreJson: unknown;
  readonly cleanNote: string;
}): { readonly embed: EmbedBuilder; readonly plainTextFallback: string } {
  const isVotingWindow = input.status === 'voting_window';
  const isPostVeto = input.status === 'enacted_post_veto';
  const isOpen = isVotingWindow || isPostVeto;
  const isPassed = input.status === 'finalized' || input.status === 'enacted';

  const color = isVotingWindow ? '#f59e0b' : isPostVeto ? '#3b82f6' : isPassed ? '#22c55e' : '#6b7280';

  const headingBadge = isVotingWindow
    ? input.tier === 'constitutional'
      ? '[要承認]'
      : '[確認中]'
    : isPostVeto
      ? '[反映済み]'
      : `[${statusBadgeLabel(input.status, input.tier)}]`;

  const relDeadline = input.deadlineMs > 0 ? `<t:${Math.floor(input.deadlineMs / 1000)}:R>` : '';
  const stateAndRule = isVotingWindow
    ? input.tier === 'constitutional'
      ? `${relDeadline ? `${relDeadline} まで` : '投票中'}（賛成過半数で成立）`
      : `${relDeadline ? `${relDeadline} に自動反映` : '確認中'}（反対多数で中止）`
    : isPostVeto
      ? `反映済み${relDeadline ? `・${relDeadline} に確定` : ''}（反対多数で戻す）`
      : `${statusBadgeLabel(input.status, input.tier)}${input.cleanNote ? `\n${input.cleanNote.slice(0, 140)}` : ''}`;

  const parsedScore = safeJsonParse<{
    approvalRatePct?: number;
    supportCount?: number;
    opposeCount?: number;
  }>(String(input.socialScoreJson || '{}'), {});
  const ballotStatus =
    typeof parsedScore.approvalRatePct === 'number'
      ? `市民投票: **賛成 ${Math.round(parsedScore.approvalRatePct)}%**（賛成 ${parsedScore.supportCount ?? 0} / 反対 ${parsedScore.opposeCount ?? 0}）`
      : '市民投票: 集計なし';

  const cleanEval = input.courtNotes.replace(/\s+/g, ' ').trim();
  const isCaution = cleanEval.includes('要注意');
  const evalStatus = !cleanEval
    ? '法案評価: 未実施'
    : !input.courtApproved
      ? `法案評価: 差戻し（${cleanEval.slice(0, 72)}${cleanEval.length > 72 ? '…' : ''}）`
      : isCaution
        ? `法案評価: 要注意（${cleanEval.slice(0, 72)}${cleanEval.length > 72 ? '…' : ''}）`
        : '法案評価: 問題なし';

  const whatChangesParts: string[] = [];
  if (input.summary) whatChangesParts.push(input.summary.slice(0, 300));
  if (input.impactLead && !input.summary.includes(input.impactLead.slice(0, 30))) {
    whatChangesParts.push(`> ${input.impactLead}`);
  }
  const description = whatChangesParts.join('\n');

  const footerParts = [formatTierJa(input.tier)];
  if (input.diffMeta) footerParts.push(input.diffMeta);
  if (isOpen) footerParts.push('Observer 専用');
  const footerText = footerParts.join(' ｜ ');

  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(`${headingBadge} ${input.title}`.slice(0, 250))
    .setDescription(description.slice(0, 3900) || null)
    .addFields(
      { name: '期限・ルール', value: stateAndRule.slice(0, 1000), inline: true },
      { name: '事前チェック', value: `${ballotStatus}\n${evalStatus}`.slice(0, 1000), inline: true },
    )
    .setFooter({ text: footerText });

  const plainTextFallback = `${headingBadge} ${input.title}\n${description}\n${stateAndRule}\n${ballotStatus}\n${evalStatus}\n${footerText}`;
  return { embed, plainTextFallback };
}

/**
 * Synchronizes a proposal across public Discord governance channels (1 channel = 1 responsibility):
 *   1. `#議会` Forum thread (deliberated bills only — preserves original discussion prompt & links to `#投票`)
 *   2. `#投票` Text channel card (color-coded Observer decision Embed + live buttons)
 *   3. `#記録` Text channel log (final settled outcomes only — zero Tier 1 double posting)
 */
export async function syncProposalPublicChannels(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  row: Record<string, unknown>,
  options: {
    readonly tally?: { approve?: number; reject?: number };
    readonly eventNote?: string;
    readonly emitRecordLog?: boolean;
  } = {},
): Promise<{ readonly parliamentThreadUrl: string | null; readonly courtThreadUrl: string | null }> {
  const client = getReadyDiscordClient(ctx);
  if (!client) return { parliamentThreadUrl: null, courtThreadUrl: null };

  const guildId = String(row.guild_id ?? '');
  const proposalId = String(row.proposal_id ?? '');
  if (!guildId || !proposalId) return { parliamentThreadUrl: null, courtThreadUrl: null };

  const tier = String(row.tier ?? 'ordinary');
  const status = String(row.status ?? 'draft');
  const title = String(row.title ?? proposalId);
  const summary = String(row.summary ?? '').replace(/\s+/g, ' ').trim();
  const changedFiles = parseChangedFiles(row.changed_files_json);
  const diffStat = computeUnifiedDiffStat(String(row.diff_text ?? ''));
  const diffMeta =
    changedFiles.length > 0
      ? `+${diffStat.additions} / -${diffStat.deletions}（${changedFiles.length}ファイル）`
      : '';
  const courtApproved = Number(row.court_approved ?? 0) === 1;
  const courtNotes = String(row.court_notes ?? '').trim();
  const tally = computeLiveObserverTally(storage, guildId, proposalId, options.tally);
  const ballotLine = formatBallotSummaryLine(row.social_score_json);
  const impactLead = extractImpactLead(row.social_score_json);
  const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
  const webUrl =
    portal?.proposalUrl(guildId, proposalId) ??
    `${POLITY_CONFIG.web.publicUrl.replace(/\/+$/, '')}/${encodeURIComponent(guildId)}/parliament/${encodeURIComponent(proposalId)}`;

  const deadlineMs =
    status === 'voting_window'
      ? Number(row.window_ends_at_ms ?? 0)
      : status === 'enacted_post_veto'
        ? Number(row.post_veto_ends_at_ms ?? 0)
        : 0;
  const isVotingOpen = status === 'voting_window' || status === 'enacted_post_veto';
  const cleanNote = options.eventNote ? formatGateReasonJa(options.eventNote) : '';
  const voteChId = voteChannelIdFor();
  const voteMention = voteChId ? `<#${voteChId}>` : '`#投票`';

  // 1. `#投票` Text Channel Card first so `#議会` thread updates can link directly to the `#投票` card!
  const voteKvKey = voteChId ? `voting_card:${proposalId}:${voteChId}` : '';
  const existingVoteCard = voteKvKey ? storage.getLawKv<StoredMessageRef>('governance', voteKvKey) : null;
  const shouldHaveVoteCard =
    status === 'voting_window' || status === 'enacted_post_veto' || Boolean(existingVoteCard?.messageId);

  const parlKvKey = `parliament_thread:${proposalId}`;
  const existingParl = storage.getLawKv<StoredThreadRef>('governance', parlKvKey);
  const parliamentThreadUrl: string | null = existingParl?.threadId ? threadUrlFor(guildId, existingParl.threadId) : null;
  let voteCardUrl: string | null =
    voteChId && existingVoteCard?.messageId
      ? `https://discord.com/channels/${encodeURIComponent(guildId)}/${encodeURIComponent(voteChId)}/${encodeURIComponent(existingVoteCard.messageId)}`
      : null;

  if (voteChId && shouldHaveVoteCard) {
    const voteCh = await client.channels?.fetch?.(voteChId).catch(() => null);
    if (voteCh && voteCh.isTextBased() && !voteCh.isDMBased()) {
      const { embed: voteEmbed, plainTextFallback } = buildVoteCardEmbed({
        title,
        summary,
        impactLead,
        diffMeta,
        tier,
        status,
        deadlineMs,
        courtApproved,
        courtNotes,
        socialScoreJson: row.social_score_json,
        cleanNote,
      });
      const voteComponents = buildProposalVoteComponents({
        proposalId,
        status,
        tally,
        webUrl,
        threadUrl: parliamentThreadUrl,
      });
      const voteHash = sha256Short(`${status}|${tally.approve}|${tally.reject}|${parliamentThreadUrl ?? ''}|${plainTextFallback}`);

      if (!existingVoteCard?.messageId) {
        try {
          const sent = await voteCh.send({
            content: '',
            embeds: [voteEmbed],
            components: voteComponents,
            allowedMentions: NO_MENTIONS,
          });
          storage.setLawKv('governance', voteKvKey, { messageId: sent.id, lastHash: voteHash }, ctx.now());
          voteCardUrl = `https://discord.com/channels/${encodeURIComponent(guildId)}/${encodeURIComponent(voteChId)}/${encodeURIComponent(sent.id)}`;
        } catch (err) {
          ctx.log('warn', 'Failed to send #投票 card', { proposalId, voteChId, error: String(err) });
        }
      } else if (existingVoteCard.lastHash !== voteHash) {
        try {
          const msg = await voteCh.messages.fetch(existingVoteCard.messageId).catch(() => null);
          if (msg && typeof msg.edit === 'function') {
            await msg.edit({ content: '', embeds: [voteEmbed], components: voteComponents, allowedMentions: NO_MENTIONS });
            storage.setLawKv(
              'governance',
              voteKvKey,
              { messageId: existingVoteCard.messageId, lastHash: voteHash },
              ctx.now(),
            );
          }
        } catch (err) {
          ctx.log('warn', 'Failed to edit #投票 card', { proposalId, voteChId, error: String(err) });
        }
      }
    }
  }

  // 2. `#議会` Forum Thread (discussion only: NEVER overwrite original citizen discussion starter & NEVER duplicate voting buttons)
  if (existingParl?.threadId) {
    const parlForum = await fetchForumChannel(ctx, parliamentChannelIdFor());
    if (parlForum) {
      const parlTagName = resolveParliamentTagName(status);
      const parlTagIds = resolveForumTagIds(parlForum, [parlTagName, '議題']);
      const parlHash = sha256Short(`${status}|${parlTagName}|${cleanNote}`);

      if (existingParl.lastHash !== parlHash) {
        try {
          const thread = (await client.channels?.fetch?.(existingParl.threadId).catch(() => null)) as ThreadChannel | null;
          if (thread && thread.isThread()) {
            if (typeof thread.name === 'string' && thread.name.startsWith('【議論】') && typeof thread.setName === 'function') {
              await thread.setName(title.slice(0, 96)).catch(() => {});
            }
            if (parlTagIds.length > 0 && 'setAppliedTags' in thread && typeof thread.setAppliedTags === 'function') {
              await thread.setAppliedTags(parlTagIds).catch(() => {});
            }
            if (existingParl.lastStatus !== status) {
              const replyLines = isVotingOpen
                ? [
                    `**改正案が提出されました（${statusBadgeLabel(status, tier)}）**`,
                    summary ? summary.slice(0, 320) : '',
                    ballotLine,
                    `Observer の投票は ${voteMention} または Web 議会で行えます。`,
                  ]
                : [
                    `**${statusBadgeLabel(status, tier)}**`,
                    cleanNote ? cleanNote.slice(0, 360) : '',
                    `Observer 集計: 賛成 ${tally.approve} / 反対 ${tally.reject}`,
                  ];
              const parlButtons: ButtonBuilder[] = [];
              if (voteCardUrl) {
                parlButtons.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('投票カード').setURL(voteCardUrl));
              }
              parlButtons.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('詳細・差分').setURL(webUrl));
              await thread
                .send({
                  content: replyLines.filter(Boolean).join('\n').slice(0, 1980),
                  components: [new ActionRowBuilder<ButtonBuilder>().addComponents(...parlButtons)],
                  allowedMentions: NO_MENTIONS,
                })
                .catch(() => {});
            }
            storage.setLawKv(
              'governance',
              parlKvKey,
              {
                threadId: existingParl.threadId,
                starterMessageId: existingParl.starterMessageId ?? null,
                lastHash: parlHash,
                lastStatus: status,
              },
              ctx.now(),
            );
          }
        } catch (err) {
          ctx.log('warn', 'Failed to update #議会 forum thread', { proposalId, error: String(err) });
        }
      }
    }
  }

  // 3. `#裁判所` does NOT intervene in pre-ballot legislation (strict separation of powers).
  const courtKvKey = `court_review_thread:${proposalId}`;
  const existingCourt = storage.getLawKv<StoredThreadRef>('governance', courtKvKey);
  const courtThreadUrl: string | null = existingCourt?.threadId ? threadUrlFor(guildId, existingCourt.threadId) : null;

  // 4. `#記録` Text Channel Log (Final settled outcomes ONLY — color-coded Embed!)
  const recordChId = recordChannelIdFor();
  const isFinalArchivalOutcome =
    status === 'finalized' ||
    status === 'rolled_back' ||
    status === 'boot_rollback' ||
    status === 'rollback_conflict' ||
    status === 'rejected' ||
    status === 'stale_conflict';
  if (recordChId && (options.emitRecordLog || isFinalArchivalOutcome) && status !== 'enacted_post_veto') {
    const recKey = `record_notice:${status}:${proposalId}:${recordChId}`;
    if (!storage.getLawKv<number>('governance', recKey)) {
      const recColor =
        status === 'finalized' || status === 'enacted'
          ? '#22c55e'
          : status === 'rolled_back' || status === 'boot_rollback' || status === 'rollback_conflict'
            ? '#ef4444'
            : '#6b7280';
      const recEmbed = new EmbedBuilder()
        .setColor(recColor)
        .setTitle(`[${statusBadgeLabel(status, tier)}] ${title}`.slice(0, 250))
        .setDescription((cleanNote || summary).slice(0, 300) || null)
        .setFooter({
          text: `${formatTierJa(tier)} ｜ Observer ${tally.approve}/${tally.reject}${diffMeta ? ` ｜ ${diffMeta}` : ''}`,
        });
      const sent = await postGovernanceChannelNotice(
        ctx,
        {
          embeds: [recEmbed],
          components: [
            new ActionRowBuilder<ButtonBuilder>().addComponents(
              ...(parliamentThreadUrl
                ? [new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('議論スレッド').setURL(parliamentThreadUrl)]
                : []),
              ...(courtThreadUrl
                ? [new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('裁判スレッド').setURL(courtThreadUrl)]
                : []),
              new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('詳細・差分').setURL(webUrl),
            ),
          ],
        },
        recordChId,
      );
      if (sent) {
        storage.setLawKv('governance', recKey, ctx.now(), ctx.now());
      }
    }
  }

  return { parliamentThreadUrl, courtThreadUrl };
}

const MAX_STORED_DELIBERATIONS = 40;

export function listPublicDeliberations(storage: PolityStorage, guildId: string): PublicDeliberationRecord[] {
  const raw = storage.getLawKv<unknown>('governance', `public_deliberations:${guildId}`);
  return Array.isArray(raw) ? (raw as PublicDeliberationRecord[]) : [];
}

function savePublicDeliberations(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  records: readonly PublicDeliberationRecord[],
): void {
  storage.setLawKv('governance', `public_deliberations:${guildId}`, records.slice(-MAX_STORED_DELIBERATIONS), ctx.now());
}

export async function openPublicDeliberationThread(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  input: {
    readonly guildId: string;
    readonly title: string;
    readonly topicSummary: string;
    readonly questions: readonly string[];
    readonly targetPaths: readonly string[];
    readonly durationHours?: number;
  },
): Promise<PublicDeliberationRecord | null> {
  const forum = await fetchForumChannel(ctx, parliamentChannelIdFor());
  if (!forum) return null;

  const now = ctx.now();
  const hours = Math.max(6, Math.min(72, Math.round(input.durationHours ?? 24)));
  const closesAtMs = now + hours * 60 * 60_000;
  const deliberationId = `delib-${now}-${sha256Short(`${input.title}:${now}`, 6)}`;
  const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
  const origin = POLITY_CONFIG.web.publicUrl.replace(/\/+$/, '');
  const contextUrl = portal?.contextUrl?.(input.guildId) ?? `${origin}/${encodeURIComponent(input.guildId)}/context`;
  const parliamentUrl = `${origin}/${encodeURIComponent(input.guildId)}/parliament`;

  const tagIds = resolveForumTagIds(forum, ['議論中', '議題']);
  const qLines = input.questions.slice(0, 5).map((q, idx) => `${idx + 1}. ${q.slice(0, 200)}`);
  const content = [
    `### ${input.title}`,
    `募集期限: <t:${Math.floor(closesAtMs / 1000)}:R>`,
    `\n${input.topicSummary.slice(0, 700)}`,
    qLines.length > 0 ? `\n**聞きたいこと**\n${qLines.join('\n')}` : '',
    '\n-# ここで出た意見は次回の改正案づくりに反映します。',
  ]
    .filter(Boolean)
    .join('\n')
    .slice(0, 1980);

  const components = [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('マイ方針を編集').setURL(contextUrl),
      new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Web 議会').setURL(parliamentUrl),
    ),
  ];

  try {
    const created = await forum.threads.create({
      name: input.title.slice(0, 96),
      ...(tagIds.length > 0 ? { appliedTags: tagIds } : {}),
      message: {
        content,
        components,
        allowedMentions: NO_MENTIONS,
      },
    });
    const starter = await created.fetchStarterMessage().catch(() => null);
    const rec: PublicDeliberationRecord = {
      deliberationId,
      guildId: input.guildId,
      threadId: created.id,
      starterMessageId: starter?.id ?? null,
      title: input.title.slice(0, 120),
      topicSummary: input.topicSummary.slice(0, 700),
      questions: input.questions.slice(0, 5),
      targetPaths: input.targetPaths.slice(0, 8),
      status: 'open',
      openedAtMs: now,
      closesAtMs,
      linkedProposalId: null,
      closingSummary: null,
    };
    const existing = listPublicDeliberations(storage, input.guildId);
    savePublicDeliberations(ctx, storage, input.guildId, [...existing, rec]);
    return rec;
  } catch (err) {
    ctx.log('warn', 'Failed to open #議会 public deliberation thread', { title: input.title, error: String(err) });
    return null;
  }
}

export async function readPublicDeliberationMessages(
  ctx: LawExecutionContext,
  threadId: string,
  limit = 40,
): Promise<{
  readonly ok: boolean;
  readonly error?: string;
  readonly threadName?: string;
  readonly messages: readonly { readonly authorId: string; readonly content: string; readonly createdAtMs: number }[];
}> {
  const client = getReadyDiscordClient(ctx);
  const parliamentChId = parliamentChannelIdFor();
  if (!client || !parliamentChId) {
    return { ok: false, error: 'Discord または #議会 チャンネルが未接続です。', messages: [] };
  }
  const ch = await client.channels?.fetch?.(threadId).catch(() => null);
  if (!ch || !ch.isThread() || ch.parentId !== parliamentChId) {
    return { ok: false, error: '#議会 フォーラム配下の公開スレッド以外は閲覧できません。', messages: [] };
  }
  const capped = Math.max(1, Math.min(60, limit));
  const fetched = await ch.messages.fetch({ limit: capped }).catch(() => null);
  if (!fetched) return { ok: true, threadName: ch.name, messages: [] };
  const humanMsgs = [...fetched.values()]
    .filter((m) => !m.author?.bot && String(m.content ?? '').trim().length > 0)
    .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
    .map((m) => ({
      authorId: m.author.id,
      content: String(m.content ?? '').trim().slice(0, 400),
      createdAtMs: m.createdTimestamp,
    }));
  return { ok: true, threadName: ch.name, messages: humanMsgs };
}

export async function closePublicDeliberationThread(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  deliberationId: string,
  outcome: 'drafting' | 'closed',
  closingSummary: string,
): Promise<PublicDeliberationRecord | null> {
  const list = listPublicDeliberations(storage, guildId);
  const idx = list.findIndex((d) => d.deliberationId === deliberationId);
  if (idx < 0) return null;
  const current = list[idx]!;
  const updated: PublicDeliberationRecord = {
    ...current,
    status: outcome,
    closingSummary: closingSummary.slice(0, 600),
  };
  const nextList = [...list];
  nextList[idx] = updated;
  savePublicDeliberations(ctx, storage, guildId, nextList);

  const client = getReadyDiscordClient(ctx);
  if (client && current.threadId) {
    const thread = (await client.channels?.fetch?.(current.threadId).catch(() => null)) as ThreadChannel | null;
    if (thread && thread.isThread() && outcome === 'closed') {
      const forum = await fetchForumChannel(ctx, parliamentChannelIdFor());
      if (forum && 'setAppliedTags' in thread && typeof thread.setAppliedTags === 'function') {
        const tagIds = resolveForumTagIds(forum, ['不成立']);
        if (tagIds.length > 0) await thread.setAppliedTags(tagIds).catch(() => {});
      }
      await thread
        .send({
          content: `**今回は見送り**\n${closingSummary.slice(0, 800)}`,
          allowedMentions: NO_MENTIONS,
        })
        .catch(() => {});
    }
  }
  return updated;
}

/**
 * Links an existing `#議会` pre-draft deliberation thread to its drafted proposal so
 * `syncProposalPublicChannels` evolves the same thread from `議論中` -> `投票中`.
 */
export function bindDeliberationThreadToProposal(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  deliberationId: string,
  proposalId: string,
): boolean {
  const list = listPublicDeliberations(storage, guildId);
  const idx = list.findIndex((d) => d.deliberationId === deliberationId);
  if (idx < 0) return false;
  const current = list[idx]!;
  const nextList = [...list];
  nextList[idx] = { ...current, status: 'drafting', linkedProposalId: proposalId };
  savePublicDeliberations(ctx, storage, guildId, nextList);

  if (current.threadId) {
    storage.setLawKv(
      'governance',
      `parliament_thread:${proposalId}`,
      {
        threadId: current.threadId,
        starterMessageId: current.starterMessageId ?? null,
        lastHash: '',
        lastStatus: 'deliberating',
      },
      ctx.now(),
    );
    return true;
  }
  return false;
}
