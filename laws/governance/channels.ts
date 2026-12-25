import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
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
import { formatGateReasonJa, formatJstShort, safeJsonParse, sha256Short } from '../shared/polity-utils.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';
import type { PublicDeliberationRecord } from './api.js';

export { resolveForumTagIds };

/**
 * Public Governance Discord Channels (`laws/governance/channels.ts`):
 *   - `#議会` (Forum): Public deliberation threads (`議論中` -> `投票中` -> `成立`/`不成立`).
 *   - `#投票` (Text): Observer voting cards with direct interactive voting buttons + live tally.
 *   - `#裁判所` (Forum): Public constitutional review threads tagged `合憲` / `違憲`.
 *   - `#記録` (Text): Concise archival log for enactments, finalizations, rollbacks, and rejections.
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

function tierBadgeLabel(tier: string): string {
  if (tier === 'constitutional') return '憲法改正（24時間投票・Observer 過半数承認）';
  if (tier === 'restricted') return '重要改正（24時間事前投票・過半数反対で否決）';
  return '通常改正（即時発効・72時間事後ロールバック受付）';
}

function statusBadgeLabel(status: string, tier?: string): string {
  switch (status) {
    case 'voting_window':
      return tier === 'constitutional' ? '憲法改正の投票受付中' : '投票受付中';
    case 'enacted_post_veto':
      return 'ルール反映（72時間ロールバック受付中）';
    case 'finalized':
      return '成立・確定';
    case 'rolled_back':
    case 'boot_rollback':
      return 'ロールバック済み';
    case 'rollback_conflict':
      return 'ロールバック要確認';
    case 'court_rejected':
      return '違憲判断により不成立';
    case 'ballot_rejected':
      return '市民開票により不成立';
    case 'rejected':
      return '否決（不成立）';
    case 'sandbox_failed':
      return '自動検証失敗（不成立）';
    case 'forbidden':
      return '編集禁止領域のため却下';
    case 'stale_conflict':
      return '差分競合により失効';
    default:
      return '審議中';
  }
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
    const total = Number(s.totalActiveCitizens ?? 0);
    const sup = Number(s.supportCount ?? 0);
    const opp = Number(s.opposeCount ?? 0);
    const neu = Number(s.neutralCount ?? 0);
    const abs = Number(s.abstainCount ?? 0);
    const neutralSeg = neu > 0 ? ` / 中立 ${neu}` : '';
    const abstainSeg = abs > 0 ? ` / 関与薄 ${abs}` : '';
    return `市民開票（Jev 連続確率）: 賛成率 **${s.approvalRatePct.toFixed(1)}%**（賛成寄り ${sup}${neutralSeg} / 反対寄り ${opp}${abstainSeg}・対象 ${total} 名）`;
  }
  return '';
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
        .setLabel(`ロールバック要請 (${input.tally.reject})`)
        .setStyle(ButtonStyle.Danger),
    );
  }
  if (input.threadUrl) {
    buttons.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('議会スレッド').setURL(input.threadUrl));
  }
  buttons.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('詳細・差分を見る').setURL(input.webUrl));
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
  payload: { readonly content: string; readonly components?: readonly ActionRowBuilder<ButtonBuilder>[] },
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
      content: payload.content,
      ...(payload.components ? { components: [...payload.components] } : {}),
      allowedMentions: NO_MENTIONS,
    })
    .then(() => true)
    .catch((err) => {
      ctx.log('warn', 'Failed to send governance channel message', { channelId, error: String(err) });
      return false;
    });
}

/**
 * Synchronizes a proposal across all public Discord governance channels:
 *   1. `#議会` Forum thread (only for deliberated bills — evolves `議論中` -> `投票中` -> `成立`/`不成立`)
 *   2. `#裁判所` Forum thread (public constitutional review verdict tagged `合憲`/`違憲`)
 *   3. `#投票` Text channel card (interactive voting buttons + live tally)
 *   4. `#記録` Text channel log (one-time archival entry on major outcomes)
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
  const baseShort = String(row.base_commit ?? '').trim().slice(0, 7);
  const candShort = String(row.candidate_commit ?? '').trim().slice(0, 7);
  const diffStat = computeUnifiedDiffStat(String(row.diff_text ?? ''));
  const gitRefLine =
    baseShort && candShort
      ? `Git: \`${baseShort}..${candShort}\`（\`+${diffStat.additions} / -${diffStat.deletions}\`・${changedFiles.length}ファイル）`
      : changedFiles.length > 0
        ? `変更: \`+${diffStat.additions} / -${diffStat.deletions}\`・${changedFiles.length}ファイル`
        : '';
  const courtApproved = Number(row.court_approved ?? 0) === 1;
  const courtNotes = String(row.court_notes ?? '').trim();
  const testPassed = Number(row.test_passed ?? 0) === 1;
  const tally = computeLiveObserverTally(storage, guildId, proposalId, options.tally);
  const ballotLine = formatBallotSummaryLine(row.social_score_json);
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
  const deadlineLine = deadlineMs > 0 ? `期限: ${formatJstShort(deadlineMs)}` : '';
  const filesLine =
    changedFiles.length > 0
      ? `変更ファイル: ${changedFiles.slice(0, 6).map((f) => `\`${f}\``).join(', ')}${changedFiles.length > 6 ? ` ほか${changedFiles.length - 6}件` : ''}`
      : '';
  const isVotingOpen = status === 'voting_window' || status === 'enacted_post_veto';
  const cleanNote = options.eventNote ? formatGateReasonJa(options.eventNote) : '';

  // 1. `#議会` Forum Thread (deliberated bills only)
  let parliamentThreadUrl: string | null = null;
  const parlKvKey = `parliament_thread:${proposalId}`;
  const existingParl = storage.getLawKv<StoredThreadRef>('governance', parlKvKey);
  if (existingParl?.threadId) {
    parliamentThreadUrl = threadUrlFor(guildId, existingParl.threadId);
    const parlForum = await fetchForumChannel(ctx, parliamentChannelIdFor());
    if (parlForum) {
      const parlTagName = resolveParliamentTagName(status);
      const parlTagIds = resolveForumTagIds(parlForum, [parlTagName, '議題']);
      const parlLines = [
        `### ${title}`,
        `状態: **${statusBadgeLabel(status, tier)}** ｜ ${tierBadgeLabel(tier)}${deadlineLine ? ` ｜ ${deadlineLine}` : ''}`,
        gitRefLine,
        summary ? `\n${summary.slice(0, 620)}` : '',
        filesLine,
        `自動検証: ${testPassed ? '通過' : '失敗'} ｜ 違憲審査: ${courtNotes ? (courtApproved ? '合憲' : '違憲') : '審査前'}`,
        ballotLine,
        `Observer 投票: 賛成 **${tally.approve}** / 反対 **${tally.reject}**`,
        courtNotes ? `\n**裁判所の意見**\n${courtNotes.replace(/\s+/g, ' ').slice(0, 320)}` : '',
        isVotingOpen ? '\n-# Observer は下のボタンまたは Web 議会から投票できます。' : '',
      ].filter(Boolean);
      const parlContent = parlLines.join('\n').slice(0, 1980);
      const parlComponents = buildProposalVoteComponents({ proposalId, status, tally, webUrl });
      const parlHash = sha256Short(`${status}|${tally.approve}|${tally.reject}|${parlContent}`);

      if (existingParl.lastHash !== parlHash) {
        try {
          const thread = (await client.channels?.fetch?.(existingParl.threadId).catch(() => null)) as ThreadChannel | null;
          if (thread && thread.isThread()) {
            // Drop stale `【議論】` prefix once the thread transitions into voting or final outcome.
            if (typeof thread.name === 'string' && thread.name.startsWith('【議論】') && typeof thread.setName === 'function') {
              await thread.setName(title.slice(0, 96)).catch(() => {});
            }
            if (parlTagIds.length > 0 && 'setAppliedTags' in thread && typeof thread.setAppliedTags === 'function') {
              await thread.setAppliedTags(parlTagIds).catch(() => {});
            }
            const starter = existingParl.starterMessageId
              ? await thread.messages.fetch(existingParl.starterMessageId).catch(() => null)
              : await thread.fetchStarterMessage().catch(() => null);
            if (starter && typeof starter.edit === 'function') {
              await starter.edit({ content: parlContent, components: parlComponents, allowedMentions: NO_MENTIONS }).catch(() => {});
            }
            if (existingParl.lastStatus !== status && cleanNote) {
              await thread
                .send({
                  content: `**${statusBadgeLabel(status, tier)}**\n${cleanNote.slice(0, 400)}\nObserver 集計: 賛成 ${tally.approve} / 反対 ${tally.reject}`,
                  allowedMentions: NO_MENTIONS,
                })
                .catch(() => {});
            }
            storage.setLawKv(
              'governance',
              parlKvKey,
              {
                threadId: existingParl.threadId,
                starterMessageId: starter?.id ?? existingParl.starterMessageId ?? null,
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

  // 2. `#裁判所` Forum Thread (Constitutional Review record tagged `合憲`/`違憲`)
  let courtThreadUrl: string | null = null;
  const courtChId = courtChannelIdFor();
  const courtKvKey = `court_review_thread:${proposalId}`;
  const existingCourt = storage.getLawKv<StoredThreadRef>('governance', courtKvKey);
  if (existingCourt?.threadId) courtThreadUrl = threadUrlFor(guildId, existingCourt.threadId);

  if (courtNotes && !existingCourt?.threadId) {
    const courtForum = await fetchForumChannel(ctx, courtChId);
    if (courtForum) {
      const courtTagIds = resolveForumTagIds(courtForum, [courtApproved ? '合憲' : '違憲', '判断不能']);
      const verdictTitle = `違憲審査: ${title}`.slice(0, 96);
      const courtLines = [
        `### ${title}`,
        `判決: **${courtApproved ? '合憲' : '違憲'}** ｜ ${tierBadgeLabel(tier)}`,
        gitRefLine,
        filesLine,
        `\n**審査意見**\n${courtNotes.slice(0, 1200)}`,
      ].filter(Boolean);
      const courtButtons = [
        ...(parliamentThreadUrl
          ? [new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('議会スレッド').setURL(parliamentThreadUrl)]
          : []),
        new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('コード差分を見る').setURL(webUrl),
      ];
      try {
        const created = await courtForum.threads.create({
          name: verdictTitle,
          ...(courtTagIds.length > 0 ? { appliedTags: courtTagIds } : {}),
          message: {
            content: courtLines.join('\n').slice(0, 1980),
            components: [new ActionRowBuilder<ButtonBuilder>().addComponents(...courtButtons)],
            allowedMentions: NO_MENTIONS,
          },
        });
        courtThreadUrl = threadUrlFor(guildId, created.id);
        storage.setLawKv('governance', courtKvKey, { threadId: created.id, lastStatus: courtApproved ? 'approved' : 'rejected' }, ctx.now());
      } catch (err) {
        ctx.log('warn', 'Failed to create #裁判所 constitutional review thread', { proposalId, error: String(err) });
      }
    }
  }

  // 3. `#投票` Text Channel Card (Interactive voting buttons + live tally)
  const voteChId = voteChannelIdFor();
  const voteKvKey = voteChId ? `voting_card:${proposalId}:${voteChId}` : '';
  const existingVoteCard = voteKvKey ? storage.getLawKv<StoredMessageRef>('governance', voteKvKey) : null;
  const shouldHaveVoteCard =
    status === 'voting_window' || status === 'enacted_post_veto' || Boolean(existingVoteCard?.messageId);

  if (voteChId && shouldHaveVoteCard) {
    const voteCh = await client.channels?.fetch?.(voteChId).catch(() => null);
    if (voteCh && voteCh.isTextBased() && !voteCh.isDMBased()) {
      const voteLines = [
        `**${title}** — ${statusBadgeLabel(status, tier)}`,
        `${tierBadgeLabel(tier)}${deadlineLine ? ` ｜ ${deadlineLine}` : ''}`,
        gitRefLine,
        summary ? summary.slice(0, 240) : '',
        ballotLine,
        `Observer 投票: 賛成 **${tally.approve}** / 反対 **${tally.reject}**`,
      ].filter(Boolean);
      const voteContent = voteLines.join('\n').slice(0, 1980);
      const voteComponents = buildProposalVoteComponents({
        proposalId,
        status,
        tally,
        webUrl,
        threadUrl: parliamentThreadUrl,
      });
      const voteHash = sha256Short(`${status}|${tally.approve}|${tally.reject}|${parliamentThreadUrl ?? ''}|${voteContent}`);

      if (!existingVoteCard?.messageId) {
        try {
          const sent = await voteCh.send({
            content: voteContent,
            components: voteComponents,
            allowedMentions: NO_MENTIONS,
          });
          storage.setLawKv('governance', voteKvKey, { messageId: sent.id, lastHash: voteHash }, ctx.now());
        } catch (err) {
          ctx.log('warn', 'Failed to send #投票 card', { proposalId, voteChId, error: String(err) });
        }
      } else if (existingVoteCard.lastHash !== voteHash) {
        try {
          const msg = await voteCh.messages.fetch(existingVoteCard.messageId).catch(() => null);
          if (msg && typeof msg.edit === 'function') {
            await msg.edit({ content: voteContent, components: voteComponents, allowedMentions: NO_MENTIONS });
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

  // 4. `#記録` Text Channel Log (One-time archival record on major outcomes)
  const recordChId = recordChannelIdFor();
  const isArchivalOutcome =
    status === 'enacted_post_veto' ||
    status === 'finalized' ||
    status === 'rolled_back' ||
    status === 'boot_rollback' ||
    status === 'rollback_conflict' ||
    status === 'rejected';
  if (recordChId && (options.emitRecordLog || isArchivalOutcome)) {
    const recKey = `record_notice:${status}:${proposalId}:${recordChId}`;
    if (!storage.getLawKv<number>('governance', recKey)) {
      const recLines = [
        `**${title}** — ${statusBadgeLabel(status, tier)}`,
        `${tierBadgeLabel(tier)} ｜ Observer: 賛成 ${tally.approve} / 反対 ${tally.reject}`,
        gitRefLine,
        ballotLine,
        cleanNote ? cleanNote.slice(0, 220) : summary.slice(0, 220),
      ].filter(Boolean);
      const sent = await postGovernanceChannelNotice(
        ctx,
        {
          content: recLines.join('\n').slice(0, 1980),
          components: [
            new ActionRowBuilder<ButtonBuilder>().addComponents(
              ...(parliamentThreadUrl
                ? [new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('議会スレッド').setURL(parliamentThreadUrl)]
                : []),
              ...(courtThreadUrl
                ? [new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('裁判所スレッド').setURL(courtThreadUrl)]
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
  const filesLine =
    input.targetPaths.length > 0
      ? `対象領域: ${input.targetPaths.slice(0, 6).map((p) => `\`${p}\``).join(', ')}`
      : '';
  const content = [
    `### ${input.title}`,
    `目安期限: ${formatJstShort(closesAtMs)}（約 ${hours} 時間）`,
    `\n**論点・背景**\n${input.topicSummary.slice(0, 700)}`,
    qLines.length > 0 ? `\n**意見を募集したい点**\n${qLines.join('\n')}` : '',
    filesLine,
    '\n-# このスレッドでの意見は次回の議会審議で読み込み、改正案の起草または見送りに反映します。最終採決は全アクティブ市民のコンテキスト民主主義（1人1票・賛成率 50%超）と Observer 確認で行われます。',
  ]
    .filter(Boolean)
    .join('\n')
    .slice(0, 1980);

  const components = [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('自分のコンテキストを編集').setURL(contextUrl),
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
          content: `**議論終了（今回は見送り）**\n${closingSummary.slice(0, 800)}`,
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
