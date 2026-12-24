import { createHash } from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  type Client,
  type ForumChannel,
  type ThreadChannel,
} from 'discord.js';
import { POLITY_CONFIG } from '../../config.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';
import type { PublicDeliberationRecord } from './api.js';

/**
 * Public Governance Discord Channels (`laws/governance/channels.ts`):
 *   - `#議会` (Forum): Public deliberation thread per proposal with live Observer voting buttons + auto status tags (`議論中`/`投票中`/`成立`/`不成立`).
 *   - `#投票` (Text): Observer voting card with direct interactive voting buttons (`賛成` / `反対・拒否` / `拒否・ロールバック`) + live tally + `#議会` / Web links.
 *   - `#裁判所` (Forum): Public constitutional review thread per proposal tagged `合憲` / `違憲`.
 *   - `#記録` (Text): Concise archival log for enactments, finalizations, rollbacks, and rejections.
 *
 * Every post/edit is persisted via `law_kv` so restarts never create duplicate threads or messages.
 */

export function voteChannelIdFor(): string | null {
  const raw =
    process.env.POLITY_VOTE_CHANNEL_ID ??
    process.env.POLITY_NOTICE_CHANNEL_ID ??
    process.env.GOVERNANCE_CHANNEL_ID;
  if (raw !== undefined) return raw.trim() || null;
  return (POLITY_CONFIG.discord.voteChannelId || POLITY_CONFIG.discord.noticeChannelId).trim() || null;
}

export function parliamentChannelIdFor(): string | null {
  const raw = process.env.POLITY_PARLIAMENT_CHANNEL_ID;
  if (raw !== undefined) return raw.trim() || null;
  return POLITY_CONFIG.discord.parliamentChannelId.trim() || null;
}

export function courtChannelIdFor(): string | null {
  const raw = process.env.POLITY_COURT_CHANNEL_ID;
  if (raw !== undefined) return raw.trim() || null;
  return POLITY_CONFIG.discord.courtChannelId.trim() || null;
}

export function recordChannelIdFor(): string | null {
  const raw = process.env.POLITY_RECORD_CHANNEL_ID;
  if (raw !== undefined) return raw.trim() || null;
  return POLITY_CONFIG.discord.recordChannelId.trim() || null;
}

function getObserverRoleId(): string | null {
  return (
    process.env.POLITY_OBSERVER_ROLE_ID ??
    process.env.GOVERNANCE_OBSERVER_ROLE_ID ??
    POLITY_CONFIG.discord.observerRoleId
  ).trim() || null;
}

function formatJstShort(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return '';
  return (
    new Intl.DateTimeFormat('ja-JP', {
      timeZone: 'Asia/Tokyo',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(ms)) + ' JST'
  );
}

function tierBadgeLabel(tier: string): string {
  if (tier === 'constitutional') return 'Tier 3 憲法（24h・Observer過半数承認必須）';
  if (tier === 'restricted') return 'Tier 2 制限法（24h事前拒否権・過半数拒否で否決）';
  return 'Tier 1 通常法（即時発効・72h事後拒否権）';
}

function statusBadgeLabel(status: string): string {
  switch (status) {
    case 'voting_window':
      return 'Observer 投票受付中';
    case 'enacted_post_veto':
      return 'ルール反映（72h事後拒否権受付中）';
    case 'finalized':
      return '成立・確定';
    case 'rolled_back':
    case 'boot_rollback':
      return '取消（ロールバック）';
    case 'court_rejected':
      return '違憲却下（不成立）';
    case 'ballot_rejected':
      return '市民開票否決（不成立）';
    case 'rejected':
      return 'Observer 拒否・否決（不成立）';
    case 'test_failed':
      return 'テスト失敗（不成立）';
    case 'stale_conflict':
      return '競合により失効';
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
    status === 'rejected' ||
    status === 'ballot_rejected' ||
    status === 'court_rejected' ||
    status === 'test_failed' ||
    status === 'stale_conflict'
  ) {
    return '不成立';
  }
  return '議論中';
}

export function resolveForumTagIds(forum: ForumChannel, preferredNames: readonly string[]): string[] {
  const tags = Array.isArray(forum.availableTags) ? forum.availableTags : [];
  for (const name of preferredNames) {
    const found = tags.find((t) => t.name === name);
    if (found?.id) return [found.id];
  }
  return [];
}

function computeLiveObserverTally(
  storage: PolityStorage,
  guildId: string,
  proposalId: string,
  fallbackTally?: { approve?: number; reject?: number },
): { approve: number; reject: number } {
  const observerRoleId = getObserverRoleId();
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
  try {
    const s = JSON.parse(String(socialScoreJson || '{}')) as Record<string, unknown>;
    if (typeof s.approvalRatePct === 'number') {
      const total = Number(s.totalActiveCitizens ?? 0);
      const sup = Number(s.supportCount ?? 0);
      const opp = Number(s.opposeCount ?? 0);
      const abs = Number(s.abstainCount ?? 0);
      return `市民開票: 賛成率 **${s.approvalRatePct.toFixed(1)}%**（賛成 ${sup} / 反対 ${opp} / 棄権 ${abs}・全 ${total} 名）`;
    }
  } catch {
    // ignore malformed score JSON
  }
  return '';
}

function parseChangedFiles(rawJson: unknown): string[] {
  try {
    const parsed = JSON.parse(String(rawJson || '[]')) as unknown;
    return Array.isArray(parsed) ? parsed.map(String).filter(Boolean) : [];
  } catch {
    return [];
  }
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
        .setLabel(`反対・拒否 (${input.tally.reject})`)
        .setStyle(ButtonStyle.Danger),
    );
  } else if (input.status === 'enacted_post_veto') {
    buttons.push(
      new ButtonBuilder()
        .setCustomId(`polity:vote:approve:${input.proposalId}`)
        .setLabel(`維持・賛成 (${input.tally.approve})`)
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder()
        .setCustomId(`polity:vote:rollback:${input.proposalId}`)
        .setLabel(`拒否・ロールバック (${input.tally.reject})`)
        .setStyle(ButtonStyle.Danger),
    );
  }
  if (input.threadUrl) {
    buttons.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('議会スレッドで議論').setURL(input.threadUrl));
  }
  buttons.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Web で詳細・コード差分').setURL(input.webUrl));
  return [new ActionRowBuilder<ButtonBuilder>().addComponents(...buttons.slice(0, 5))];
}

function hashText(s: string): string {
  return createHash('sha256').update(s).digest('hex').slice(0, 16);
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
  const client = (ctx.host.discord as { client?: Client } | null)?.client;
  if (!client?.isReady?.() || !channelId) return null;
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
  const client = (ctx.host.discord as { client?: Client } | null)?.client;
  const channelId = explicitChannelId ?? voteChannelIdFor();
  if (!client?.isReady?.() || !channelId) return false;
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
      allowedMentions: { parse: [] },
    })
    .then(() => true)
    .catch((err) => {
      ctx.log('warn', 'Failed to send governance channel message', { channelId, error: String(err) });
      return false;
    });
}

/**
 * Synchronizes a proposal across all public Discord governance channels:
 *   1. `#議会` Forum thread (full deliberation + live Observer voting buttons + auto status tags)
 *   2. `#裁判所` Forum thread (public constitutional review verdict tagged `合憲`/`違憲`)
 *   3. `#投票` Text channel card (interactive voting buttons + live tally + link to `#議会` & Web)
 *   4. `#記録` Text channel log (one-time archival entry on enactment / finalization / rollback / rejection)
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
  const client = (ctx.host.discord as { client?: Client } | null)?.client;
  if (!client?.isReady?.()) return { parliamentThreadUrl: null, courtThreadUrl: null };

  const guildId = String(row.guild_id ?? '');
  const proposalId = String(row.proposal_id ?? '');
  if (!guildId || !proposalId) return { parliamentThreadUrl: null, courtThreadUrl: null };

  const tier = String(row.tier ?? 'ordinary');
  const status = String(row.status ?? 'draft');
  const title = String(row.title ?? proposalId);
  const summary = String(row.summary ?? '').replace(/\s+/g, ' ').trim();
  const changedFiles = parseChangedFiles(row.changed_files_json);
  const courtApproved = Number(row.court_approved ?? 0) === 1;
  const courtNotes = String(row.court_notes ?? '').trim();
  const testPassed = Number(row.test_passed ?? 0) === 1;
  const tally = computeLiveObserverTally(storage, guildId, proposalId, options.tally);
  const ballotLine = formatBallotSummaryLine(row.social_score_json);
  const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
  const webUrl =
    portal?.proposalUrl(guildId, proposalId) ??
    `${POLITY_CONFIG.web.publicUrl.replace(/\/+$/, '')}/${encodeURIComponent(guildId)}/parliament/${encodeURIComponent(proposalId)}`;
  const webCourtUrl =
    portal?.courtUrl?.(guildId) ??
    `${POLITY_CONFIG.web.publicUrl.replace(/\/+$/, '')}/${encodeURIComponent(guildId)}/court`;

  const deadlineMs =
    status === 'voting_window'
      ? Number(row.window_ends_at_ms ?? 0)
      : status === 'enacted_post_veto'
        ? Number(row.post_veto_ends_at_ms ?? 0)
        : 0;
  const deadlineLine = deadlineMs > 0 ? `期限: ${formatJstShort(deadlineMs)}` : '';
  const filesLine =
    changedFiles.length > 0
      ? `対象コード: ${changedFiles.slice(0, 6).map((f) => `\`${f}\``).join(', ')}${changedFiles.length > 6 ? ` 他${changedFiles.length - 6}件` : ''}`
      : '';

  // 1. `#議会` Forum Thread (Public deliberation + direct voting buttons!)
  let parliamentThreadUrl: string | null = null;
  const parliamentChId = parliamentChannelIdFor();
  const parlKvKey = `parliament_thread:${proposalId}`;
  const existingParl = storage.getLawKv<StoredThreadRef>('governance', parlKvKey);
  if (existingParl?.threadId) parliamentThreadUrl = threadUrlFor(guildId, existingParl.threadId);

  const parlForum = await fetchForumChannel(ctx, parliamentChId);
  if (parlForum) {
    const parlTagName = resolveParliamentTagName(status);
    const parlTagIds = resolveForumTagIds(parlForum, [parlTagName, '議題']);
    const parlLines = [
      `**[${statusBadgeLabel(status)}] ${title}**`,
      `区分: ${tierBadgeLabel(tier)}${deadlineLine ? ` ｜ ${deadlineLine}` : ''}`,
      summary ? `\n${summary.slice(0, 650)}` : '',
      filesLine,
      `自動テスト: ${testPassed ? 'PASS' : 'FAIL'} ｜ 違憲審査: ${courtNotes ? (courtApproved ? '合憲（承認）' : '違憲（却下）') : '審査前'}`,
      ballotLine,
      `Observer 投票状況: 賛成 **${tally.approve}** / 反対・拒否 **${tally.reject}**`,
      courtNotes ? `\n**裁判所意見（抜粋）:** ${courtNotes.replace(/\s+/g, ' ').slice(0, 320)}` : '',
      `\nこのスレッドで公開議論できます。Observer は下のボタンまたは Web から投票できます。\nWeb: ${webUrl}`,
    ].filter(Boolean);
    const parlContent = parlLines.join('\n').slice(0, 1980);
    const parlComponents = buildProposalVoteComponents({ proposalId, status, tally, webUrl });
    const parlHash = hashText(`${status}|${tally.approve}|${tally.reject}|${parlContent}`);

    if (!existingParl?.threadId) {
      try {
        const threadName = `${title}`.slice(0, 96);
        const created = await parlForum.threads.create({
          name: threadName,
          ...(parlTagIds.length > 0 ? { appliedTags: parlTagIds } : {}),
          message: {
            content: parlContent,
            components: parlComponents,
            allowedMentions: { parse: [] },
          },
        });
        const starter = await created.fetchStarterMessage().catch(() => null);
        parliamentThreadUrl = threadUrlFor(guildId, created.id);
        storage.setLawKv(
          'governance',
          parlKvKey,
          { threadId: created.id, starterMessageId: starter?.id ?? null, lastHash: parlHash, lastStatus: status },
          ctx.now(),
        );
      } catch (err) {
        ctx.log('warn', 'Failed to create #議会 forum thread', { proposalId, error: String(err) });
      }
    } else if (existingParl.lastHash !== parlHash) {
      try {
        const thread = (await client.channels?.fetch?.(existingParl.threadId).catch(() => null)) as ThreadChannel | null;
        if (thread && thread.isThread()) {
          if (parlTagIds.length > 0 && 'setAppliedTags' in thread && typeof thread.setAppliedTags === 'function') {
            await thread.setAppliedTags(parlTagIds).catch(() => {});
          }
          const starter = existingParl.starterMessageId
            ? await thread.messages.fetch(existingParl.starterMessageId).catch(() => null)
            : await thread.fetchStarterMessage().catch(() => null);
          if (starter && typeof starter.edit === 'function') {
            await starter.edit({ content: parlContent, components: parlComponents, allowedMentions: { parse: [] } }).catch(() => {});
          }
          if (existingParl.lastStatus !== status && options.eventNote) {
            await thread
              .send({
                content: `**状態更新: ${statusBadgeLabel(status)}**\n${options.eventNote.slice(0, 400)}\nObserver 集計: 賛成 ${tally.approve} / 反対・拒否 ${tally.reject}`,
                allowedMentions: { parse: [] },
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
      const verdictTitle = `【違憲審査・${courtApproved ? '合憲' : '違憲'}】${title}`.slice(0, 96);
      const courtLines = [
        `**[独立司法・違憲審査] ${title}**`,
        `判決: **${courtApproved ? '合憲（承認）' : '違憲（却下）'}** ｜ 区分: ${tierBadgeLabel(tier)}`,
        filesLine,
        `\n**審査意見:**\n${courtNotes.slice(0, 1200)}`,
        parliamentThreadUrl ? `\n議会スレッド: ${parliamentThreadUrl}` : '',
        `Web 裁判所: ${webCourtUrl} ｜ 改正案詳細: ${webUrl}`,
      ].filter(Boolean);
      const courtButtons = [
        ...(parliamentThreadUrl
          ? [new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('議会スレッドを見る').setURL(parliamentThreadUrl)]
          : []),
        new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Web でコード差分を見る').setURL(webUrl),
      ];
      try {
        const created = await courtForum.threads.create({
          name: verdictTitle,
          ...(courtTagIds.length > 0 ? { appliedTags: courtTagIds } : {}),
          message: {
            content: courtLines.join('\n').slice(0, 1980),
            components: [new ActionRowBuilder<ButtonBuilder>().addComponents(...courtButtons)],
            allowedMentions: { parse: [] },
          },
        });
        courtThreadUrl = threadUrlFor(guildId, created.id);
        storage.setLawKv('governance', courtKvKey, { threadId: created.id, lastStatus: courtApproved ? 'approved' : 'rejected' }, ctx.now());
      } catch (err) {
        ctx.log('warn', 'Failed to create #裁判所 constitutional review thread', { proposalId, error: String(err) });
      }
    }
  }

  // 3. `#投票` Text Channel Card (Interactive voting buttons + live tally!)
  const voteChId = voteChannelIdFor();
  const voteKvKey = voteChId ? `voting_card:${proposalId}:${voteChId}` : '';
  const existingVoteCard = voteKvKey ? storage.getLawKv<StoredMessageRef>('governance', voteKvKey) : null;
  const shouldHaveVoteCard =
    status === 'voting_window' || status === 'enacted_post_veto' || Boolean(existingVoteCard?.messageId);

  if (voteChId && shouldHaveVoteCard) {
    const voteCh = await client.channels?.fetch?.(voteChId).catch(() => null);
    if (voteCh && voteCh.isTextBased() && !voteCh.isDMBased()) {
      const voteLines = [
        `**[${statusBadgeLabel(status)}] ${title}**`,
        `区分: ${tierBadgeLabel(tier)}${deadlineLine ? ` ｜ ${deadlineLine}` : ''}`,
        summary ? summary.slice(0, 260) : '',
        ballotLine,
        `Observer 投票: 賛成 **${tally.approve}** / 反対・拒否 **${tally.reject}**`,
        parliamentThreadUrl ? `議論スレッド: ${parliamentThreadUrl}` : '',
        `Web 詳細・差分: ${webUrl}`,
      ].filter(Boolean);
      const voteContent = voteLines.join('\n').slice(0, 1980);
      const voteComponents = buildProposalVoteComponents({
        proposalId,
        status,
        tally,
        webUrl,
        threadUrl: parliamentThreadUrl,
      });
      const voteHash = hashText(`${status}|${tally.approve}|${tally.reject}|${parliamentThreadUrl ?? ''}|${voteContent}`);

      if (!existingVoteCard?.messageId) {
        try {
          const sent = await voteCh.send({
            content: voteContent,
            components: voteComponents,
            allowedMentions: { parse: [] },
          });
          storage.setLawKv('governance', voteKvKey, { messageId: sent.id, lastHash: voteHash }, ctx.now());
        } catch (err) {
          ctx.log('warn', 'Failed to send #投票 card', { proposalId, voteChId, error: String(err) });
        }
      } else if (existingVoteCard.lastHash !== voteHash) {
        try {
          const msg = await voteCh.messages.fetch(existingVoteCard.messageId).catch(() => null);
          if (msg && typeof msg.edit === 'function') {
            await msg.edit({ content: voteContent, components: voteComponents, allowedMentions: { parse: [] } });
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
    status === 'rejected';
  if (recordChId && (options.emitRecordLog || isArchivalOutcome)) {
    const recKey = `record_notice:${status}:${proposalId}:${recordChId}`;
    if (!storage.getLawKv<number>('governance', recKey)) {
      const recLines = [
        `**[立法記録・${statusBadgeLabel(status)}] ${title}**`,
        `区分: ${tierBadgeLabel(tier)} ｜ Observer: 賛成 ${tally.approve} / 反対・拒否 ${tally.reject}`,
        ballotLine,
        options.eventNote ? `備考: ${options.eventNote.slice(0, 220)}` : summary.slice(0, 220),
        [parliamentThreadUrl ? `議会: ${parliamentThreadUrl}` : '', courtThreadUrl ? `裁判所: ${courtThreadUrl}` : '', `Web: ${webUrl}`]
          .filter(Boolean)
          .join(' ｜ '),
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
              new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Web 差分').setURL(webUrl),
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
  const deliberationId = `delib-${now}-${hashText(`${input.title}:${now}`).slice(0, 6)}`;
  const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
  const origin = POLITY_CONFIG.web.publicUrl.replace(/\/+$/, '');
  const contextUrl = portal?.contextUrl?.(input.guildId) ?? `${origin}/${encodeURIComponent(input.guildId)}/context`;
  const parliamentUrl = `${origin}/${encodeURIComponent(input.guildId)}/parliament`;

  const tagIds = resolveForumTagIds(forum, ['議論中', '議題']);
  const qLines = input.questions.slice(0, 5).map((q, idx) => `${idx + 1}. ${q.slice(0, 200)}`);
  const filesLine =
    input.targetPaths.length > 0
      ? `関連コード領域: ${input.targetPaths.slice(0, 6).map((p) => `\`${p}\``).join(', ')}`
      : '';
  const content = [
    `**[公開議論・意見募集] ${input.title}**`,
    `議論目安期限: ${formatJstShort(closesAtMs)}（約 ${hours} 時間）`,
    `\n**論点・背景:**\n${input.topicSummary.slice(0, 700)}`,
    qLines.length > 0 ? `\n**市民の皆さんに聞きたい点:**\n${qLines.join('\n')}` : '',
    filesLine,
    `\nこのスレッドの議論内容は次回の国会審議で読み込み、改正案の起草または見送りに反映します。最終採決は全アクティブ市民のコンテキスト民主主義（1人1票・賛成率 > 50%）と Observer 確認で行われます。`,
  ]
    .filter(Boolean)
    .join('\n')
    .slice(0, 1980);

  const components = [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('自分のコンテキストを編集').setURL(contextUrl),
      new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Web 国会を見る').setURL(parliamentUrl),
    ),
  ];

  try {
    const created = await forum.threads.create({
      name: `【議論】${input.title}`.slice(0, 96),
      ...(tagIds.length > 0 ? { appliedTags: tagIds } : {}),
      message: {
        content,
        components,
        allowedMentions: { parse: [] },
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
  const client = (ctx.host.discord as { client?: Client } | null)?.client;
  const parliamentChId = parliamentChannelIdFor();
  if (!client?.isReady?.() || !parliamentChId) {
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

  const client = (ctx.host.discord as { client?: Client } | null)?.client;
  if (client?.isReady?.() && current.threadId) {
    const thread = (await client.channels?.fetch?.(current.threadId).catch(() => null)) as ThreadChannel | null;
    if (thread && thread.isThread()) {
      if (outcome === 'closed') {
        const forum = await fetchForumChannel(ctx, parliamentChannelIdFor());
        if (forum && 'setAppliedTags' in thread && typeof thread.setAppliedTags === 'function') {
          const tagIds = resolveForumTagIds(forum, ['不成立']);
          if (tagIds.length > 0) await thread.setAppliedTags(tagIds).catch(() => {});
        }
        await thread
          .send({
            content: `**【議論終了・見送り】**\n${closingSummary.slice(0, 800)}`,
            allowedMentions: { parse: [] },
          })
          .catch(() => {});
      }
    }
  }
  return updated;
}

/**
 * Links an existing `#議会` pre-draft deliberation thread to its drafted proposal so
 * `syncProposalPublicChannels` seamlessly evolves the same thread from `議論中` -> `投票中`
 * with live Observer voting buttons!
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
