import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  ChannelFlags,
  Collection,
  OverwriteType,
  PermissionFlagsBits,
  ThreadAutoArchiveDuration,
  type AnyThreadChannel,
  type APIInteractionGuildMember,
  type AttachmentPayload,
  type ForumChannel,
  type GuildForumTagData,
  type Guild,
  type GuildBasedChannel,
  type GuildMember,
  type Message,
  type NonThreadGuildBasedChannel,
  type PermissionOverwriteOptions,
  type Role,
  type TextChannel,
  type User
} from 'discord.js';
import { governanceCategoryName } from './config.js';
import { storedCivicSetupPolicy } from './civic-setup.js';
import { getCivicPolicy } from './civic-policy.js';
import { civicDiscussionContent, civicDiscussionName, civicHourLabel } from './civic-display.js';
import { consultationDesk, saveConsultationDesk } from './civic-sources.js';
import { getCivicIssue } from './civic-store.js';
import { mandatoryReview } from './civic-justice.js';
import { isCivicCase } from './execution-authority.js';
import {
  governanceDatabase,
  getActiveConstitution,
  getCaseDetention,
  getCaseSanction,
  getConstitution,
  getGovernanceGuild,
  getLaw,
  listCases,
  listProposals,
  updateGovernanceGuild
} from './db.js';
import type { CaseRecord, GovernanceGuild, Proposal, Sanction } from './types.js';
import {
  errorCode,
  errorMessage,
  isCaseVerdict,
  isRecord,
  type ButtonRow,
  type GovernancePermissionReport,
  type GovernanceSurfaces,
  type PermissionName,
  type PermissionState,
  type RecordPostOptions,
  type RecordThreadView,
  type RecordUpdateOptions,
  type RequiredOverwrite,
  type SanctionExecutionDetail,
  type SetupResources,
  type ThreadCreator
} from './types-service.js';

const PARLIAMENT_TAGS = ['議題', '議論中', '投票中', '成立', '不成立'];
function civicParliamentTopic(civic: import('./types.js').CivicPolicy): string {
  return [
    `新しい相談は固定の「相談・提案」へ。議題には自由に返信できます。`,
    `AI議会は毎日${civicHourLabel(civic.hourJst)}（日本時間）に直近${civic.recentDays}日を振り返ります。`,
    `公示から${civic.discussionHours}時間の返信を参考にします。採決は「投票」で行います。`
  ].join('\n');
}
const PARLIAMENT_TOPIC = '作りたい法律や直したい制度をここへ投稿します。定期的に開く国会がすべての投稿を議題として読みます。';
const COURT_TAGS = ['回答待ち', '判断中', '処分中', '処分確定', '取消', '責任なし', '棄却', '合憲', '違憲', '判断不能'];
export const COURT_TOPIC = '警察の処分が争われた事件と、警察が実行できない処分の事件だけを審理します。答弁・証拠・上訴も同じ投稿で扱います。';
const CIVIC_COURT_TOPIC = '事件ごとの投稿で、答弁・証拠の提出や上訴ができます。違憲審査は固定の「申立て」から。';
export const CIVIC_PROCEDURE_TOPIC = '法案の採決と恩赦への同意はこちら。案件があるときだけボタンが表示されます。';
export const RECORDS_TOPIC = '国会・裁判・執行の記録と法令集。審議中の法案は「議会」へ。';
export const GOVERNANCE_PROCEDURE_NAME = '手続';
export const GOVERNANCE_PROCEDURE_TOPIC = 'いま投票・執行承認できる案件だけを表示します。本文と議論は議会・裁判所にあります。';

function hasThreadCreator(channel: unknown): channel is ThreadCreator {
  return isRecord(channel) && isRecord(channel['threads']) && typeof channel['threads']['create'] === 'function';
}

function isPermissionName(name: string): name is PermissionName {
  return Object.hasOwn(PermissionFlagsBits, name);
}

function permissionEntries(state: PermissionState): [bigint, boolean][] {
  return Object.entries(state).flatMap(([name, allowed]) => (
    isPermissionName(name) && allowed !== undefined ? [[PermissionFlagsBits[name], allowed] satisfies [bigint, boolean]] : []
  ));
}

/** bot 自身のメンバー情報。キャッシュに無ければ権限を確かめられないので止める。 */
function botMember(guild: Guild): GuildMember {
  const me = guild.members.me;
  if (!me) throw new Error('botのメンバー情報を取得できません。');
  return me;
}

/** 操作した人の GuildMember。キャッシュ外のサーバーでは API の素のメンバー (roles が ID の配列) が来るので取り直す。 */
export async function actingMember(
  interaction: { member: GuildMember | APIInteractionGuildMember | null; user: User },
  guild: Guild
): Promise<GuildMember> {
  const member = interaction.member;
  return isGuildMember(member) ? member : guild.members.fetch(interaction.user.id);
}

// GuildMember はロールを roles.cache (Collection) で持つ。API の素のメンバーは roles が配列。
function isGuildMember(member: GuildMember | APIInteractionGuildMember | null): member is GuildMember {
  return isRecord(member) && isRecord(member['roles']) && 'cache' in member['roles'];
}

function proposalHandler(proposal: Proposal): string | null {
  if (proposal.workflow_handler) return proposal.workflow_handler;
  const constitution = getConstitution(proposal.constitution_id);
  const workflow = constitution?.rules?.workflows[proposal.kind === 'amendment' ? 'constitutionalAmendment' : 'law'];
  return workflow?.states[proposal.status]?.handler ?? null;
}

const PROPOSAL_STATE_LABELS: Record<string, string> = {
  agenda: '議題',
  voting: '投票中',
  enacted: '成立',
  rejected: '不成立'
};
const PROPOSAL_HANDLER_LABELS: Record<string, string> = {
  parliament_agenda: '議題',
  legislation_draft: '議論中',
  ai_ratification: '議論中',
  constitutional_panel: '議論中',
  law_enactment: '議論中',
  public_vote: '投票中',
  terminal: '不成立'
};

function proposalStateLabel(state: string, handler: string | null = null): string {
  if (PARLIAMENT_TAGS.includes(state)) return state;
  return PROPOSAL_STATE_LABELS[state] ?? (handler === null ? undefined : PROPOSAL_HANDLER_LABELS[handler]) ?? '議題';
}

const CASE_STATE_LABELS: Record<string, string> = {
  filing: '回答待ち',
  police_review: '警察が確認中',
  contest_window: '処分中・不服申立て可',
  defense: '回答待ち',
  deliberation: '判断中',
  approval: '判断中',
  appeal_window: '回答待ち',
  appeal: '判断中',
  execution: '判断中',
  final: '処分確定',
  overturned: '取消',
  acquitted: '責任なし',
  dismissed: '棄却',
  constitutional_uncertain: '判断不能',
  unenforceable: '判断不能'
};

function caseStateLabel(state: string): string {
  return CASE_STATE_LABELS[state] ?? state;
}

function oneLine(value: unknown, maximum = 700): string {
  return String(value ?? '').replace(/[#*_`\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maximum);
}

export function publicMemberLabel(userId: unknown, fallback = '表示対象のアカウント'): string {
  const value = String(userId ?? '');
  return /^\d{17,20}$/.test(value) ? `<@${value}>` : fallback;
}

function proposalDeadline(proposal: Proposal): string | null {
  if (proposal.workflow_status === 'queued') return null;
  if (!proposal.stage_ends_at || proposalHandler(proposal) === 'terminal') return null;
  return `<t:${Math.floor(proposal.stage_ends_at / 1000)}:F>`;
}

function courtDeadline(caseRecord: CaseRecord): number | null {
  if (caseRecord.status === 'defense' && caseRecord.defense_until) return caseRecord.defense_until;
  if (caseRecord.status === 'appeal_window') return getCaseSanction(caseRecord.id)?.appeal_deadline ?? caseRecord.decision_due_at ?? null;
  if (caseRecord.status === 'appeal') return caseRecord.defense_until ?? caseRecord.retry_after ?? null;
  return null;
}

function courtAccessState(caseRecord: CaseRecord): string {
  const live = getGovernanceGuild(caseRecord.guild_id)?.enforcement_mode === 'live';
  const detention = getCaseDetention(caseRecord.id);
  if (detention?.status === 'active' && detention.ends_at > Date.now()) {
    return `拘留中（<t:${Math.floor(detention.ends_at / 1000)}:R>まで）。この事件記録では発言できます`;
  }
  if (caseRecord.procedure_version === 2 && caseRecord.status === 'appeal_window') {
    const sanction = getCaseSanction(caseRecord.id);
    if (live && sanction?.type === 'timeout' && sanction.review_requested_at) {
      return '被申立人はこの事件だけ（上訴を選択中）';
    }
    return live ? '通常（上訴を選択中）' : '通常（上訴を選択中・実執行停止中）';
  }
  if (caseRecord.status === 'appeal' && isCivicCase(caseRecord) && !getCaseSanction(caseRecord.id)) return '通常（上訴中も権限の変更なし）';
  if (caseRecord.status === 'appeal') return live
    ? '被申立人はこの事件投稿だけ（上訴中）'
    : '通常（上訴中・実執行停止中）';
  if (caseRecord.procedure_version === 2 && caseRecord.status === 'defense') {
    return '全員閲覧可・当事者はボタンから回答';
  }
  return '通常（正式な主張として記録するのは当事者だけ）';
}

function caseLawDescription(caseRecord: CaseRecord): string | null {
  if (!caseRecord.law_id) return null;
  const law = getLaw(caseRecord.law_id);
  if (!law) return '適用法: 裁判記録に記載';
  const offense = law.provisions.offenses?.find((entry) => entry.code === caseRecord.offense_code);
  return [
    `適用法: ${law.title}`,
    offense?.title ? `対象となる違反: ${offense.title}` : null
  ].filter(Boolean).join('\n');
}

const APPEAL_DENY: PermissionOverwriteOptions = {
  SendMessages: false,
  SendMessagesInThreads: false,
  AddReactions: false,
  CreatePublicThreads: false,
  CreatePrivateThreads: false,
  Connect: false,
  Speak: false,
  UseApplicationCommands: false
};

const APPEAL_COURT_ACCESS: PermissionOverwriteOptions = {
  ViewChannel: true,
  ReadMessageHistory: true,
  SendMessages: false,
  SendMessagesInThreads: true,
  AddReactions: false,
  CreatePublicThreads: false,
  CreatePrivateThreads: false,
  Connect: false,
  Speak: false,
  UseApplicationCommands: false
};

function botOverwrite(guild: Guild): RequiredOverwrite {
  return {
    id: botMember(guild).id,
    type: OverwriteType.Member,
    allow: [
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.SendMessagesInThreads,
      PermissionFlagsBits.CreatePublicThreads,
      PermissionFlagsBits.CreatePrivateThreads,
      PermissionFlagsBits.AttachFiles,
      PermissionFlagsBits.ReadMessageHistory,
      PermissionFlagsBits.ManageChannels,
      PermissionFlagsBits.ManageThreads,
      PermissionFlagsBits.ManageMessages
    ]
  };
}

export function readOnlyTextOverwrites(guild: Guild): RequiredOverwrite[] {
  return [
    {
      id: guild.id,
      type: OverwriteType.Role,
      allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory],
      deny: [
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.SendMessagesInThreads,
        PermissionFlagsBits.AddReactions,
        PermissionFlagsBits.CreatePublicThreads,
        PermissionFlagsBits.CreatePrivateThreads,
        PermissionFlagsBits.UseApplicationCommands
      ]
    },
    botOverwrite(guild)
  ];
}

export function governanceProcedureOverwrites(guild: Guild): RequiredOverwrite[] {
  return readOnlyTextOverwrites(guild);
}

const studioGuild = '1255359848644608035';
const studioAdmin = '1343126925048021023';
const studioObserver = '1255803402898898964';

function voteOverwrites(guild: Guild): RequiredOverwrite[] {
  if (guild.id !== studioGuild) return governanceProcedureOverwrites(guild);
  const [everyone, bot] = readOnlyTextOverwrites(guild);
  return [
    { id: guild.id, type: OverwriteType.Role, deny: [...everyone!.deny!, ...everyone!.allow!] },
    { id: studioObserver, type: OverwriteType.Role, allow: everyone!.allow, deny: everyone!.deny },
    bot!
  ];
}

export async function createGovernanceProcedureChannel(guild: Guild, categoryId: string, topic = GOVERNANCE_PROCEDURE_TOPIC): Promise<TextChannel> {
  return guild.channels.create({
    name: topic === RECORDS_TOPIC ? '記録' : topic === CIVIC_PROCEDURE_TOPIC ? '投票' : GOVERNANCE_PROCEDURE_NAME,
    type: ChannelType.GuildText,
    parent: topic === CIVIC_PROCEDURE_TOPIC && guild.id === studioGuild ? studioAdmin : categoryId,
    topic,
    permissionOverwrites: topic === CIVIC_PROCEDURE_TOPIC ? voteOverwrites(guild) : governanceProcedureOverwrites(guild),
    reason: `${guild.name} governance procedure hub`
  });
}

// Saved IDs alone must never turn a private or unrelated channel into a public log.
export function requireCivicTextChannel(
  guild: Guild, channel: GuildBasedChannel | null, id: string, categoryId: string | null, name: '記録' | '投票'
): TextChannel {
  const privateVote = guild.id === studioGuild && name === '投票';
  if (privateVote) categoryId = studioAdmin;
  if (!categoryId || channel?.type !== ChannelType.GuildText || channel.guildId !== guild.id
    || channel.id !== id || channel.parentId !== categoryId || channel.name !== name) {
    throw new Error(`${name}チャンネルの設定を確認してください。`);
  }
  const expected = privateVote ? voteOverwrites(guild) : governanceProcedureOverwrites(guild);
  if (privateVote && channel.permissionOverwrites.cache.size !== expected.length)
    throw new Error('投票チャンネルに追加の権限があります。');
  for (const entry of expected) {
    const current = channel.permissionOverwrites.cache.get(entry.id);
    if (!current || current.type !== entry.type
      || entry.allow?.some(bit => !current.allow.has(bit, false) || current.deny.has(bit, false))
      || entry.deny?.some(bit => !current.deny.has(bit, false) || current.allow.has(bit, false))) {
      throw new Error(`${name}チャンネルの権限を確認してください。`);
    }
  }
  return channel;
}

async function fetchRecordThread(
  guild: Guild, governance: GovernanceGuild, id: string, name: '運営変更' | '執行記録' | '国会記録'
): Promise<AnyThreadChannel | null> {
  if (!id) return null;
  const thread = await guild.channels.fetch(id, { force: true }).catch((error: unknown) => {
    if (errorCode(error) === 10003) return null;
    throw error;
  });
  if (!thread) return null;
  if (!thread.isThread?.() || (governance.records_channel_id
    && (thread.id !== id || thread.name !== name || thread.guildId !== guild.id || thread.parentId !== governance.records_channel_id))) {
    throw new Error('記録スレッドの設定を確認してください。');
  }
  return thread;
}

async function recordParent(guild: Guild, governance: GovernanceGuild) {
  const id = governance.records_channel_id;
  if (!id) return guild.channels.fetch(governance.procedure_channel_id);
  if (governance.guild_id !== guild.id || id === governance.procedure_channel_id) {
    throw new Error('記録と投票のチャンネル設定を確認してください。');
  }
  return requireCivicTextChannel(guild, await guild.channels.fetch(id, { force: true }), id, governance.category_id, '記録');
}

// 警察の処分の公開先。裁判所は争われた事件だけを扱うので、ここが取締りの記録になる。
export async function ensureGovernanceEnforcementThread(
  guild: Guild,
  governance: GovernanceGuild,
  procedureMessage: Message | null = null
): Promise<AnyThreadChannel> {
  const existing = await fetchRecordThread(guild, governance, governance.enforcement_thread_id, '執行記録');
  if (existing && !governance.records_channel_id) return existing;
  const channel = await recordParent(guild, governance);
  if (existing) return existing;
  if (!channel?.isTextBased?.()) throw new Error('手続channelが見つかりません。');
  const starter = procedureMessage
    ?? await channel.messages.fetch(governance.procedure_message_id).catch(() => null);
  if (!starter) throw new Error('手続の案内messageが見つかりません。');
  if (!('threads' in channel)) throw new Error('手続channelが見つかりません。');
  const thread = await channel.threads.create({
    name: '執行記録',
    autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
    reason: `${guild.name} governance enforcement log`
  });
  updateGovernanceGuild(guild.id, { enforcement_thread_id: thread.id });
  return thread;
}

export async function postEnforcementRecord(
  guild: Guild,
  governance: GovernanceGuild,
  text: string,
  { files = [], components = [] }: RecordPostOptions = {}
): Promise<Message> {
  const thread = await ensureGovernanceEnforcementThread(guild, governance);
  return thread.send({
    content: String(text).slice(0, 2000),
    files,
    components,
    allowedMentions: { parse: [] }
  });
}

// 国会が開かれたことは議題スレを見ないと分からない。開会ごとの議事録を
// 手続の1本のスレへ時系列で残す（執行記録と対）。
export async function ensureGovernanceParliamentThread(
  guild: Guild,
  governance: GovernanceGuild,
  procedureMessage: Message | null = null
): Promise<AnyThreadChannel> {
  const existing = await fetchRecordThread(guild, governance, governance.parliament_thread_id, '国会記録');
  if (existing && !governance.records_channel_id) return existing;
  const channel = await recordParent(guild, governance);
  if (existing) return existing;
  if (!channel?.isTextBased?.()) throw new Error('手続channelが見つかりません。');
  const starter = procedureMessage
    ?? await channel.messages.fetch(governance.procedure_message_id).catch(() => null);
  if (!starter) throw new Error('手続の案内messageが見つかりません。');
  if (!('threads' in channel)) throw new Error('手続channelが見つかりません。');
  const thread = await channel.threads.create({
    name: '国会記録',
    autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
    reason: `${guild.name} parliament minutes`
  });
  updateGovernanceGuild(guild.id, { parliament_thread_id: thread.id });
  return thread;
}

export async function postParliamentMinutes(
  guild: Guild,
  governance: GovernanceGuild,
  text: string,
  { files = [] }: { files?: AttachmentPayload[] } = {}
): Promise<Message> {
  const thread = await ensureGovernanceParliamentThread(guild, governance);
  return thread.send({
    content: String(text).slice(0, 2000),
    files,
    allowedMentions: { parse: [] }
  });
}

export async function ensureGovernanceOperationsThread(
  guild: Guild,
  governance: GovernanceGuild,
  procedureMessage: Message | null = null
): Promise<AnyThreadChannel> {
  let thread = await fetchRecordThread(guild, governance, governance.operations_thread_id, '運営変更');
  const channel = !thread || governance.records_channel_id ? await recordParent(guild, governance) : null;
  if (!thread) {
    if (!channel?.isTextBased?.()) throw new Error('手続channelが見つかりません。');
    const starter = procedureMessage
      ?? await channel.messages.fetch(governance.procedure_message_id).catch(() => null);
    if (!starter) throw new Error('手続の案内messageが見つかりません。');
    if (governance.records_channel_id && (starter.channelId !== channel.id || starter.guildId !== guild.id
      || starter.author.id !== guild.client.user.id || starter.id !== governance.procedure_message_id)) {
      throw new Error('記録の案内メッセージを確認してください。');
    }
    thread = !governance.records_channel_id && starter.thread
      ? starter.thread : await fetchRecordThread(guild, governance, starter.thread?.id ?? starter.id, '運営変更');
    if (!thread?.isThread?.()) {
      thread = await starter.startThread({
        name: '運営変更',
        autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
        reason: `${guild.name} governance authority history`
      });
    }
    updateGovernanceGuild(guild.id, { operations_thread_id: thread.id });
  }
  if (thread.name !== '運営変更') await thread.setName('運営変更', '公開する権限変更の名称を同期');
  return thread;
}

export function authorityChangeContent(heading: unknown, body: unknown): string {
  return [`**${oneLine(heading, 120)}**`, oneLine(body, 1_600)].filter(Boolean).join('\n');
}

export async function postAuthorityChange(guild: Guild, governance: GovernanceGuild, heading: string, body: string): Promise<Message> {
  const current = getGovernanceGuild(guild.id) ?? governance;
  const thread = await ensureGovernanceOperationsThread(guild, current);
  if (thread.archived) await thread.setArchived(false, '運営変更を記録');
  return thread.send({
    content: authorityChangeContent(heading, body),
    allowedMentions: { parse: [] }
  });
}

function everyoneForumOverwrite(guild: Guild, { discuss }: { discuss: boolean }): RequiredOverwrite {
  return {
    id: guild.id,
    allow: [
      PermissionFlagsBits.ViewChannel,
      PermissionFlagsBits.ReadMessageHistory,
      ...(discuss ? [PermissionFlagsBits.SendMessagesInThreads] : [])
    ],
    deny: [
      PermissionFlagsBits.SendMessages,
      PermissionFlagsBits.CreatePublicThreads,
      PermissionFlagsBits.CreatePrivateThreads,
      PermissionFlagsBits.ManageThreads,
      ...(!discuss ? [PermissionFlagsBits.SendMessagesInThreads] : [])
    ]
  };
}

export function courtForumEveryonePermissionState(): PermissionState {
  return {
    ViewChannel: true,
    ReadMessageHistory: true,
    SendMessages: false,
    SendMessagesInThreads: false,
    CreatePublicThreads: false,
    CreatePrivateThreads: false
  };
}

function courtForumBotPermissionState(): PermissionState {
  return {
    ViewChannel: true,
    SendMessages: true,
    SendMessagesInThreads: true,
    CreatePublicThreads: true,
    CreatePrivateThreads: false,
    AttachFiles: true,
    ReadMessageHistory: true,
    ManageChannels: true,
    ManageThreads: true,
    ManageMessages: true
  };
}

function overwriteFromPermissionState(id: string, type: OverwriteType, state: PermissionState): RequiredOverwrite {
  const entries = permissionEntries(state);
  return {
    id,
    type,
    allow: entries.filter(([, allowed]) => allowed).map(([permission]) => permission),
    deny: entries.filter(([, allowed]) => !allowed).map(([permission]) => permission)
  };
}

function courtForumOverwrites(guild: Guild): RequiredOverwrite[] {
  return [
    overwriteFromPermissionState(guild.id, OverwriteType.Role, courtForumEveryonePermissionState()),
    overwriteFromPermissionState(botMember(guild).id, OverwriteType.Member, courtForumBotPermissionState())
  ];
}

function permissionStateMatches(channel: ForumChannel, id: string, state: PermissionState): boolean {
  const overwrite = channel.permissionOverwrites.cache.get(id);
  if (!overwrite) return false;
  return permissionEntries(state).every(([permission, allowed]) => (
    allowed
      ? overwrite.allow.has(permission) && !overwrite.deny.has(permission)
      : overwrite.deny.has(permission) && !overwrite.allow.has(permission)
  ));
}

async function reconcileCourtForumPermissions(forum: ForumChannel, guild: Guild): Promise<void> {
  const everyoneState = courtForumEveryonePermissionState();
  if (!permissionStateMatches(forum, guild.id, everyoneState)) {
    await forum.permissionOverwrites.edit(guild.id, everyoneState, {
      reason: '裁判所を公開審理の事件Forumに同期'
    });
  }
  const botState = courtForumBotPermissionState();
  const botId = botMember(guild).id;
  if (!permissionStateMatches(forum, botId, botState)) {
    await forum.permissionOverwrites.edit(botId, botState, {
      reason: '裁判所のbot記録権限を同期'
    });
  }
}

async function createMentionRole(guild: Guild, name: string, { assignToBot = true }: { assignToBot?: boolean } = {}): Promise<Role> {
  const role = await guild.roles.create({
    name,
    permissions: [],
    mentionable: true,
    hoist: false,
    reason: `Governance conversational address: ${name}`
  });
  if (assignToBot) await botMember(guild).roles.add(role, `Enable @${name} governance address`);
  return role;
}

export async function ensureGovernanceMentionRoles(guild: Guild, governance: GovernanceGuild): Promise<{ judiciaryRoleId: string }> {
  await guild.roles.fetch();
  // 立法の入口はForumへの投稿になったので、mention roleは裁判だけ維持する。
  let judiciary = governance.judiciary_role_id
    ? guild.roles.cache.get(governance.judiciary_role_id)
    : null;
  if (!judiciary) judiciary = await createMentionRole(guild, '通報');
  if (!judiciary.mentionable) await judiciary.setMentionable(true, 'Governance address roles must be mentionable');
  const me = botMember(guild);
  if (!me.roles.cache.has(judiciary.id)) {
    await me.roles.add(judiciary, 'Restore governance conversational address');
  }
  return { judiciaryRoleId: judiciary.id };
}

export function governancePermissionReport(guild: Guild, civic = false): GovernancePermissionReport {
  const me = guild.members.me;
  const required: [string, bigint][] = [
    ['ManageChannels', PermissionFlagsBits.ManageChannels],
    ['ManageRoles', PermissionFlagsBits.ManageRoles],
    ['ManageThreads', PermissionFlagsBits.ManageThreads],
    ['ManageMessages', PermissionFlagsBits.ManageMessages],
    ['MentionEveryone', PermissionFlagsBits.MentionEveryone],
    ['CreatePublicThreads', PermissionFlagsBits.CreatePublicThreads],
    ['SendMessages', PermissionFlagsBits.SendMessages],
    ['AttachFiles', PermissionFlagsBits.AttachFiles]
  ];
  if (!civic) required.push(['MoveMembers', PermissionFlagsBits.MoveMembers], ['ModerateMembers', PermissionFlagsBits.ModerateMembers]);
  const missing = required.filter(([, permission]) => !me?.permissions?.has(permission)).map(([name]) => name);
  return { ok: missing.length === 0, missing };
}

const resourceId = (value: unknown): string => (typeof value === 'string' ? value : '');

export async function createGovernanceSurfaces(
  guild: Guild,
  { resources = {}, onProgress = null }: { resources?: SetupResources; onProgress?: ((state: SetupResources) => unknown) | null } = {}
): Promise<GovernanceSurfaces> {
  const civicSetup=Object.hasOwn(resources,'civicSetupPolicy');
  const core = governancePermissionReport(guild,civicSetup);
  const bootstrapRequired = ['ManageChannels', 'ManageRoles', 'ManageThreads', 'ManageMessages'];
  const blocking = core.missing.filter((name) => bootstrapRequired.includes(name));
  if (blocking.length > 0) throw new Error(`初期化に必要なbot権限がありません: ${blocking.join(', ')}`);

  let state: SetupResources = {
    ...resources,
    procedureChannelId: resources['procedureChannelId'] ?? resources['adminChannelId'] ?? ''
  };
  const remember = async <T extends { id: string }>(key: string, entity: T): Promise<T> => {
    state = { ...state, [key]: entity.id };
    await onProgress?.(state);
    return entity;
  };
  const role = async (key: string, create: () => Promise<Role>): Promise<Role> => {
    const saved = resourceId(state[key]);
    const existing = saved ? await guild.roles.fetch(saved).catch(() => null) : null;
    return existing ?? remember(key, await create());
  };
  const channel = async (key: string, type: ChannelType, create: () => Promise<GuildBasedChannel>): Promise<GuildBasedChannel> => {
    const saved = resourceId(state[key]);
    if (saved && civicSetup) {
      const existing = await guild.channels.fetch(saved, { force: true });
      if (!existing || existing.id !== saved || existing.guildId !== guild.id || existing.type !== type
        || (key !== 'categoryId' && existing.parentId !== (key === 'procedureChannelId' && guild.id === studioGuild ? studioAdmin : state['categoryId']))) {
        throw new Error('導入途中のチャンネル設定を確認してください。');
      }
      if (key === 'recordsChannelId' || key === 'procedureChannelId') {
        requireCivicTextChannel(guild, existing, saved, resourceId(state['categoryId']), key === 'recordsChannelId' ? '記録' : '投票');
      }
      return existing;
    }
    const existing = saved ? await guild.channels.fetch(saved).catch(() => null) : null;
    return existing?.type === type ? existing : remember(key, await create());
  };

  // A civic appeal never restricts a participant. Do not grant an old
  // system-wide posting denial role or install it on every channel.
  const appealRole = civicSetup ? null : await role('appealRoleId', () => guild.roles.create({
    name: '上訴中',
    permissions: [],
    mentionable: false,
    hoist: false,
    reason: `${guild.name} governance appeal restriction`
  }));
  const judiciaryRole = await role('judiciaryRoleId', () => createMentionRole(guild, '通報', { assignToBot: false }));
  const me = botMember(guild);
  if (!me.roles.cache.has(judiciaryRole.id)) {
    await me.roles.add(judiciaryRole, 'Restore governance conversational address during setup');
  }
  const category = await channel('categoryId', ChannelType.GuildCategory, () => guild.channels.create({
    name: governanceCategoryName(guild.name),
    type: ChannelType.GuildCategory,
    reason: `${guild.name} governance bootstrap`
  }));
  if (civicSetup && guild.id === studioGuild && category.type === ChannelType.GuildCategory) {
    const anchor = (await guild.channels.fetch()).get('1255366069233651733');
    if (anchor?.type !== ChannelType.GuildCategory || anchor.guildId !== guild.id)
      throw Error('フォーラムカテゴリを確認してください。');
    const target = anchor.position + (category.position < anchor.position ? 0 : 1);
    if (category.position !== target) await category.setPosition(target, { reason: 'フォーラムの直下に統治を配置' });
  }
  const parliament = await channel('parliamentForumId', ChannelType.GuildForum, () => guild.channels.create({
    name: '議会',
    type: ChannelType.GuildForum,
    parent: category.id,
    topic: civicSetup ? civicParliamentTopic(storedCivicSetupPolicy(resources)) : PARLIAMENT_TOPIC,
    availableTags: PARLIAMENT_TAGS.map((name) => ({ name, moderated: true })),
    defaultAutoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
    permissionOverwrites: [everyoneForumOverwrite(guild, { discuss: true }), botOverwrite(guild)],
    reason: `${guild.name} governance parliament`
  }));
  const court = await channel('courtForumId', ChannelType.GuildForum, () => guild.channels.create({
    name: '裁判所',
    type: ChannelType.GuildForum,
    parent: category.id,
    topic: civicSetup ? CIVIC_COURT_TOPIC : COURT_TOPIC,
    availableTags: COURT_TAGS.map((name) => ({ name, moderated: true })),
    defaultAutoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
    permissionOverwrites: courtForumOverwrites(guild),
    reason: `${guild.name} governance court`
  }));
  const records = civicSetup ? await channel('recordsChannelId', ChannelType.GuildText, () =>
    createGovernanceProcedureChannel(guild, category.id, RECORDS_TOPIC)) : null;
  const procedure = await channel('procedureChannelId', ChannelType.GuildText, () =>
    createGovernanceProcedureChannel(guild, category.id, civicSetup ? CIVIC_PROCEDURE_TOPIC : GOVERNANCE_PROCEDURE_TOPIC));
  const legacyCourtChat = resourceId(state['courtChatChannelId']);
  if (legacyCourtChat && (legacyCourtChat === records?.id || legacyCourtChat === procedure.id)) {
    throw new Error('旧裁判チャンネルの設定を確認してください。');
  }
  if (legacyCourtChat && legacyCourtChat !== court.id) {
    const legacy = await guild.channels.fetch(legacyCourtChat).catch(() => null);
    await retireLegacyCourtChat(legacy, guild.name);
  }
  state = { ...state, courtChatChannelId: court.id };
  await onProgress?.(state);
  if(appealRole)await syncAppealRoleOverwrites(guild, appealRole.id, court.id);
  return {
    appealRoleId: appealRole?.id??'',
    judiciaryRoleId: judiciaryRole.id,
    categoryId: category.id,
    parliamentForumId: parliament.id,
    courtForumId: court.id,
    // DB互換用の旧column。公開裁判所Forumと同じIDを保存し、別channelは作らない。
    courtChatChannelId: court.id,
    recordsChannelId: records?.id,
    procedureChannelId: procedure.id,
    legacyGuideChannelId: resourceId(resources['guideChannelId']),
    legacyGazetteChannelId: resourceId(resources['gazetteChannelId']),
    permissionReport: core
  };
}

function syncedTags(forum: ForumChannel, names: readonly string[]): GuildForumTagData[] {
  return names.map((name) => {
    const existing = forum.availableTags.find((tag) => tag.name === name);
    return existing ? { id: existing.id, name, moderated: true, emoji: existing.emoji } : { name, moderated: true };
  });
}

const deskSync = new Map<string, Promise<void>>();
const deskName = '相談・提案';
async function reconcileDesk(guild: Guild, forum: ForumChannel, limit: number): Promise<void> {
  const bot = botMember(guild);
  const saved = consultationDesk(guild.id,forum.id);
  const content = [
    '困りごとや提案をここに書いてください。AIが毎日確認し、必要な議題を立てます。',
    `新しい相談は1人24時間に${limit}件まで。会話には「返信」を使ってください。返信は何度でもできます。`,
    '違憲審査や上訴は裁判所で受け付けます。'
  ].join('\n');
  let thread;
  if (saved) {
    const found = await guild.channels.fetch(saved,{force:true,cache:false}).catch((error:unknown)=>{
      if (errorCode(error) === 10003) return null;
      throw error;
    });
    if (found) {
      if (!found.isThread() || found.id !== saved || found.parentId !== forum.id || found.ownerId !== bot.id)
        throw Error('議会の相談窓口を確認できません。');
      thread = found;
    }
  }
  if (!thread) {
    // A crash may leave a sent starter without its SQLite binding.
    const active = await forum.threads.fetchActive(false);
    thread = [...active.threads.values()].find(t => t.parentId === forum.id && t.ownerId === bot.id && t.name === deskName);
    if (!thread) {
      thread = await forum.threads.create({name:deskName,autoArchiveDuration:ThreadAutoArchiveDuration.OneWeek,
        message:{content,allowedMentions:{parse:[]}},reason:'議会の相談窓口'});
    }
    if (thread.parentId !== forum.id || thread.ownerId !== bot.id) throw Error('議会の相談窓口の作成を確認できません。');
    saveConsultationDesk(guild.id,forum.id,thread.id);
  }
  if (thread.locked) throw Error('議会の相談窓口はロックされています。');
  if (thread.archived) await thread.setArchived(false,'議会の相談窓口を再開');
  if (!thread.flags?.has(ChannelFlags.Pinned)) await thread.pin('相談・提案の入口を固定');
  const starter = await thread.fetchStarterMessage({force:true,cache:false});
  if (!starter || starter.author.id !== bot.id) throw Error('議会の相談案内を確認できません。');
  if (starter.content !== content) await starter.edit({content,allowedMentions:{parse:[]}});
}

function ensureDesk(guild: Guild, forum: ForumChannel, limit: number): Promise<void> {
  const pending = deskSync.get(forum.id);
  if (pending) return pending;
  const work = reconcileDesk(guild,forum,limit).finally(()=>deskSync.delete(forum.id));
  deskSync.set(forum.id, work);
  return work;
}

export async function ensureGovernanceParliamentForum(guild: Guild, governance: GovernanceGuild): Promise<ForumChannel> {
  const forum = await guild.channels.fetch(governance.parliament_forum_id, {force:true,cache:false}).catch(() => null);
  if (!forum || forum.type !== ChannelType.GuildForum) throw new Error('議会Forumが見つかりません。');
  const active = governance.status === 'active' ? getActiveConstitution(guild.id) : null;
  const civic = !active?.rules?.recovery && getCivicPolicy(active);
  if (civic) {
    const permissions = forum.permissionsFor(guild.roles.everyone);
    if (!permissions?.has(PermissionFlagsBits.ViewChannel) || !permissions.has(PermissionFlagsBits.ReadMessageHistory)) {
      throw new Error('非公開の議会は自動で公開できません。公開範囲を確認してください。');
    }
    if (forum.id !== governance.parliament_forum_id || forum.guildId !== guild.id ||
      governance.guild_id !== guild.id || forum.id === governance.court_forum_id ||
      (governance.category_id && forum.parentId !== governance.category_id)) throw Error('議会の設定を確認してください。');
    const bot = botMember(guild);
    if (!forum.permissionsFor(bot)?.has(PermissionFlagsBits.ManageThreads)) throw Error('Botに議題管理権限が必要です。');
    // Keep the bot able to manage pinned topics even when @everyone is denied.
    if (!forum.permissionOverwrites.cache.get(bot.id)?.allow.has(PermissionFlagsBits.ManageThreads)) {
      await forum.permissionOverwrites.edit(bot.id, {ManageThreads:true,SendMessages:true,SendMessagesInThreads:true},
        {reason:'議会の相談窓口と議題の管理'});
    }
    await ensureDesk(guild,forum,civic.proposalsPerDay);
    const discussion = { SendMessages: false, SendMessagesInThreads: true, CreatePublicThreads: false,
      CreatePrivateThreads: false, ManageThreads: false };
    if (!permissionStateMatches(forum, guild.id, discussion)) {
      await forum.permissionOverwrites.edit(guild.id, discussion, { reason: '議題の管理はBotに限定し、相談と返信を開放する' });
    }
  }
  const topic = civic ? civicParliamentTopic(civic) : PARLIAMENT_TOPIC;
  if (forum.topic !== topic) await forum.setTopic(topic, '議会の説明を同期');
  const tags = syncedTags(forum, PARLIAMENT_TAGS);
  if (JSON.stringify(forum.availableTags.map((tag) => tag.name)) !== JSON.stringify(PARLIAMENT_TAGS)) {
    await forum.setAvailableTags(tags, '議会の公開状態を簡潔に同期');
  }
  return forum;
}

governanceDatabase.exec(`CREATE TABLE IF NOT EXISTS civic_court_desks (
  guild_id TEXT PRIMARY KEY, forum_id TEXT NOT NULL, thread_id TEXT NOT NULL UNIQUE
)`);

export function courtDeskId(guildId: string, forumId: string) {
  return governanceDatabase.prepare<[string,string],{thread_id:string}>(
    'SELECT thread_id FROM civic_court_desks WHERE guild_id=? AND forum_id=?'
  ).get(guildId,forumId)?.thread_id;
}

async function syncCourtDesk(guild: Guild, forum: ForumChannel) {
  const bot = botMember(guild);
  const name = '申立て';
  const content = '法律や処分が憲法に反すると考えたら「違憲審査」を押してください。申立ての理由は公開されます。\n答弁・証拠提出・上訴は「自分の事件」から事件を開いてください。';
  const components = [new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId('gov:challenge').setLabel('違憲審査').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId('gov:contest_list:0').setLabel('自分の事件').setStyle(ButtonStyle.Secondary)
  )];
  const saved = courtDeskId(guild.id,forum.id);
  const existing = saved ? await guild.channels.fetch(saved,{force:true,cache:false}).catch((e:unknown)=>{
    if (errorCode(e) === 10003) return null;
    throw e;
  }) : null;
  if (existing && (!existing.isThread() || existing.parentId !== forum.id || existing.ownerId !== bot.id)) throw Error('裁判所の受付を確認できません。');
  const thread = existing ?? [...(await forum.threads.fetchActive(false)).threads.values()].find(t =>
    t.parentId === forum.id && t.ownerId === bot.id && t.name === name) ??
    await forum.threads.create({name,autoArchiveDuration:ThreadAutoArchiveDuration.OneWeek,
      message:{content,components,allowedMentions:{parse:[]}},reason:'裁判所の申立て窓口'});
  if (!thread.isThread() || thread.parentId !== forum.id || thread.ownerId !== bot.id || thread.locked) throw Error('裁判所の受付を確認できません。');
  if (thread.archived) await thread.setArchived(false,'裁判所の受付を再開');
  const starter = await thread.fetchStarterMessage({force:true,cache:false});
  if (!starter || starter.id !== thread.id || starter.author.id !== bot.id) throw Error('裁判所の受付投稿を確認できません。');
  if (starter.content !== content || !starter.components.some(row=>JSON.stringify(row.toJSON()).includes('gov:challenge')))
    await starter.edit({content,components,allowedMentions:{parse:[]}});
  if (!thread.flags?.has(ChannelFlags.Pinned)) await thread.pin('裁判所の受付を固定');
  if (saved !== thread.id) governanceDatabase.prepare('INSERT OR REPLACE INTO civic_court_desks VALUES(?,?,?)').run(guild.id,forum.id,thread.id);
}

export async function ensureGovernanceCourtForum(guild: Guild, governance: GovernanceGuild): Promise<ForumChannel> {
  const forum = await guild.channels.fetch(governance.court_forum_id).catch(() => null);
  if (!forum || forum.type !== ChannelType.GuildForum) throw new Error('裁判所Forumが見つかりません。');
  const civic = getCivicPolicy(getActiveConstitution(guild.id));
  const topic = civic ? CIVIC_COURT_TOPIC : COURT_TOPIC;
  if (forum.topic !== topic) await forum.setTopic(topic, '裁判所を公開審理へ同期');
  const tags = syncedTags(forum, COURT_TAGS);
  if (JSON.stringify(forum.availableTags.map((tag) => tag.name)) !== JSON.stringify(COURT_TAGS)) {
    await forum.setAvailableTags(tags, '裁判所の公開状態を簡潔に同期');
  }
  await reconcileCourtForumPermissions(forum, guild);
  if (civic && governance.status === 'active') {
    if (forum.guildId !== guild.id || governance.guild_id !== guild.id || forum.id === governance.parliament_forum_id) throw Error('裁判所の設定を確認してください。');
    const work = deskSync.get(forum.id) ?? syncCourtDesk(guild,forum).finally(()=>deskSync.delete(forum.id));
    deskSync.set(forum.id,work);
    await work;
  }
  if (governance.appeal_role_id && !civic) {
    await syncAppealRoleOverwrites(guild, governance.appeal_role_id, forum.id);
  }
  return forum;
}

async function retireLegacyCourtChat(channel: GuildBasedChannel | null, guildName: string): Promise<{ removed: boolean; retained: boolean }> {
  if (!channel || channel.type !== ChannelType.GuildText) return { removed: false, retained: false };
  let hasCourtRecords = true;
  try {
    const [active, archived, messages] = await Promise.all([
      channel.threads.fetchActive(),
      // Discord APIのarchive取得limitは2以上。存在確認だけなので最小値を使う。
      channel.threads.fetchArchived({ type: 'private', fetchAll: true, limit: 2 }),
      // 旧実装や手動運用で本文をtext channelへ直接残した可能性もある。
      channel.messages.fetch({ limit: 2 })
    ]);
    const belongsToChannel = (thread: AnyThreadChannel) => thread.parentId === channel.id;
    hasCourtRecords = [...active.threads.values(), ...archived.threads.values()].some(belongsToChannel)
      || messages.size > 0;
  } catch {
    // 読み戻せない場合は記録を消さず、legacy archiveとして残す。
  }
  if (!hasCourtRecords) {
    const removed = await channel.delete(`${guildName} governance: public court migration`)
      .then(() => true).catch(() => false);
    if (removed) return { removed: true, retained: false };
  }
  if (channel.name === '裁判当事者用' || channel.name === '裁判チャット') {
    await channel.setName('旧・非公開審理記録', '公開裁判への移行後も既存記録を保全').catch(() => {});
  }
  if (channel.topic !== '公開裁判への移行前の記録です。新しい答弁・証拠・上訴は裁判所の事件投稿で行います。') {
    await channel.setTopic('公開裁判への移行前の記録です。新しい答弁・証拠・上訴は裁判所の事件投稿で行います。', '既存裁判記録を保全').catch(() => {});
  }
  return { removed: false, retained: true };
}

export async function retireGovernanceCourtChat(guild: Guild, governance: GovernanceGuild): Promise<{ removed: boolean; retained: boolean }> {
  const candidates = new Map<string, GuildBasedChannel>();
  if (governance.court_chat_channel_id && governance.court_chat_channel_id !== governance.court_forum_id) {
    const referenced = await guild.channels.fetch(governance.court_chat_channel_id).catch(() => null);
    if (referenced) candidates.set(referenced.id, referenced);
  }

  // 先行versionでDBの互換columnだけ先に裁判所Forumへ更新された場合も、
  // 統治category内に取り残された旧channelを再発見して移行を完了する。
  const knownLegacyNames = new Set(['裁判当事者用', '裁判チャット', '旧・非公開審理記録']);
  const fetched = await guild.channels.fetch().catch(() => null);
  const allChannels = fetched?.values ? fetched : guild.channels.cache;
  for (const channel of allChannels?.values?.() ?? []) {
    if (
      channel?.type === ChannelType.GuildText
      && channel.parentId === governance.category_id
      && channel.id !== governance.court_forum_id
      && knownLegacyNames.has(channel.name)
    ) candidates.set(channel.id, channel);
  }

  let removed = false;
  let retained = false;
  for (const channel of candidates.values()) {
    const result = await retireLegacyCourtChat(channel, guild.name);
    removed ||= result.removed;
    retained ||= result.retained;
  }
  return { removed, retained };
}


export async function syncAppealRoleOverwrites(
  guild: Guild,
  roleId: string,
  courtForumId: string,
  { strict = false }: { strict?: boolean } = {}
): Promise<{ failures: { channelId: string; error: string }[] }> {
  await guild.channels.fetch();
  const failures: { channelId: string; error: string }[] = [];
  for (const channel of guild.channels.cache.values()) {
    if (!('permissionOverwrites' in channel) || !channel.permissionOverwrites) continue;
    const permissionState = channel.id === courtForumId ? APPEAL_COURT_ACCESS : APPEAL_DENY;
    try {
      await channel.permissionOverwrites.edit(roleId, permissionState, {
        reason: `${guild.name} governance: appeal restriction can speak only in court forum`
      });
    } catch (error) {
      failures.push({ channelId: channel.id, error: errorMessage(error) });
    }
  }
  if (strict && failures.length > 0) {
    throw new Error(`上訴中ロールの権限を${failures.length}チャンネルで同期できません。`);
  }
  return { failures };
}

export function appealRestrictedChannelAccessible(channel: GuildBasedChannel, member: GuildMember, courtForumId: string): boolean {
  if (channel.id === courtForumId || channel.parentId === courtForumId) return false;
  const permissions = channel.permissionsFor?.(member);
  if (channel.isTextBased?.()) {
    return Boolean(permissions?.has(PermissionFlagsBits.SendMessages)
      || permissions?.has(PermissionFlagsBits.SendMessagesInThreads));
  }
  if (channel.isVoiceBased?.()) {
    return Boolean(permissions?.has(PermissionFlagsBits.Connect)
      || permissions?.has(PermissionFlagsBits.Speak));
  }
  return false;
}

function tagId(channel: GuildBasedChannel | ThreadCreator | null | undefined, name: string): string | null {
  if (!channel || !('availableTags' in channel)) return null;
  return channel.availableTags?.find((tag) => tag.name === name)?.id ?? null;
}

export async function setForumState(thread: AnyThreadChannel, name: string): Promise<void> {
  const id = tagId(thread.parent, name);
  if (!id) return;
  await thread.setAppliedTags([id], `Community governance state: ${name}`);
}

export function voteButtons(proposalId: number, disabled = false): ButtonRow[] {
  return [new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`gov:vote:${proposalId}:yes`).setLabel('賛成').setStyle(ButtonStyle.Success).setDisabled(disabled),
    new ButtonBuilder().setCustomId(`gov:vote:${proposalId}:no`).setLabel('反対').setStyle(ButtonStyle.Danger).setDisabled(disabled),
    new ButtonBuilder().setCustomId(`gov:vote:${proposalId}:abstain`).setLabel('棄権').setStyle(ButtonStyle.Secondary).setDisabled(disabled)
  )];
}

export function approvalButtons(caseId: number, disabled = false): ButtonRow[] {
  return [new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`gov:approve:${caseId}:approve`).setLabel('執行承認').setStyle(ButtonStyle.Success).setDisabled(disabled),
    new ButtonBuilder().setCustomId(`gov:approve:${caseId}:reject`).setLabel('承認しない').setStyle(ButtonStyle.Danger).setDisabled(disabled)
  )];
}

// 受信したメッセージの行 (ActionRow) と送る前の builder の両方から custom_id を読む。
function rowComponents(row: unknown): unknown[] {
  return isRecord(row) && Array.isArray(row['components']) ? row['components'] : [];
}

export function componentCustomId(component: unknown): string {
  if (!isRecord(component)) return '';
  const data = component['data'];
  return String(component['customId'] ?? (isRecord(data) ? data['custom_id'] : undefined) ?? '');
}

function withoutDecisionRows<T>(components: readonly T[] = [], actions: readonly string[] = ['vote', 'approve']): T[] {
  const blocked = new Set(actions);
  return components.filter((row) => !rowComponents(row).some((component) => {
    const action = componentCustomId(component).match(/^gov:(vote|approve):/)?.[1];
    return action && blocked.has(action);
  }));
}

export function contestButtons(guildId: string, sanctionId: number, disabled = false): ButtonRow[] {
  return [new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`gov:contest:${guildId}:${sanctionId}`)
      .setLabel('裁判所の審理を求める')
      .setStyle(ButtonStyle.Primary)
      .setDisabled(disabled)
  )];
}

const PROPOSAL_NEXT_ACTIONS: Record<string, string> = {
  agenda: 'この投稿で討論できます。次の国会が読みます。',
  voting: '案件のボタンから投票できます。',
  enacted: '成立しました。現行本文は法令集にあります。',
  rejected: '成立しませんでした。'
};
const PROPOSAL_HANDLER_NEXT_ACTIONS: Record<string, string> = {
  parliament_agenda: 'この投稿で討論できます。次の国会が読みます。',
  public_vote: '案件のボタンから投票できます。',
  terminal: '結論が確定しました。'
};

function proposalNextAction(proposal: Proposal): string {
  const byStatus = PROPOSAL_NEXT_ACTIONS[proposal.status];
  if (byStatus) return byStatus;
  const handler = proposalHandler(proposal);
  return (handler === null ? undefined : PROPOSAL_HANDLER_NEXT_ACTIONS[handler]) ?? 'この投稿で経過を確認できます。';
}

function proposalStarterContent(proposal: Proposal, nextAction = proposalNextAction(proposal), displayState = proposal.status): string {
  const governance = getGovernanceGuild(proposal.guild_id);
  const voting = proposalHandler(proposal) === 'public_vote';
  const deferrals = Number(proposal.deferrals ?? 0);
  const deadline = proposalDeadline(proposal);
  const issue = getCivicIssue(proposal.id);
  if (issue && issue.guild_id === proposal.guild_id) {
    const live = voting && proposal.workflow_context.publicVote?.announced
      && !proposal.workflow_context.publicVote.closed && Number(proposal.stage_ends_at) > Date.now();
    const progress = [
      `**状況**　${voting && !live ? '採決の準備・公示確認中' : proposalStateLabel(displayState, proposalHandler(proposal))}`,
      live && governance?.procedure_channel_id
        ? `[投票する](https://discord.com/channels/${proposal.guild_id}/${governance.procedure_channel_id})` : null
    ].filter(Boolean).join('\n');
    const hours = issue.opinion_until && issue.opened_at
      ? (issue.opinion_until - issue.opened_at) / 3_600_000 : getCivicPolicy(getActiveConstitution(proposal.guild_id))?.discussionHours;
    if (hours === undefined || !Number.isFinite(hours) || hours < 0) throw new Error('意見の法定期間が不明です。');
    return civicDiscussionContent(issue, hours, issue.opinion_until, progress);
  }
  return [
    `# ${proposal.title}`,
    '',
    proposal.summary,
    '',
    `状態: **${proposalStateLabel(displayState, proposalHandler(proposal))}**`,
    deferrals > 0 ? `継続審議: ${deferrals}回` : null,
    deadline ? `期限: ${deadline}` : null,
    `いま必要なこと: ${oneLine(nextAction)}`,
    voting && governance?.procedure_channel_id
      ? `[投票する](https://discord.com/channels/${proposal.guild_id}/${governance.procedure_channel_id})`
      : null,
    '討論、国会の判断、結論はこの投稿にまとまります。'
  ].filter(Boolean).join('\n').slice(0, 2_000);
}

const COURT_NEXT_ACTIONS: Record<string, string> = {
  filing: '裁判所の準備中です。',
  police_review: '警察が成立法に照らして確認しています。',
  contest_window: '被処分者は下のボタンから裁判所の審理を求められます。',
  defense: '当事者は下のボタンから回答します。',
  deliberation: '回答を締め切り、判断しています。',
  approval: '特別有権者は案件のボタンから承認します。',
  appeal_window: '被申立人は下のボタンから上訴できます。',
  appeal: '上訴審の回答または判定を待っています。',
  execution: '確定した処分を処理しています。',
  final: '判決は確定しました。',
  overturned: '処分は取り消されました。',
  acquitted: '責任なしで終了しました。',
  dismissed: '申立ては棄却されました。',
  constitutional_uncertain: '違憲判断は成立しませんでした。',
  unenforceable: '処分を執行できないまま終了しました。'
};

function courtNextAction(caseRecord: CaseRecord): string {
  return COURT_NEXT_ACTIONS[caseRecord.status] ?? '経過はこの投稿で確認できます。';
}

function courtThreadName(caseRecord: CaseRecord): string {
  return `${caseRecord.kind === 'constitutional' ? '違憲審査' : '法律違反'}: ${caseRecord.summary}`.slice(0, 100);
}

export function courtPublicState(caseRecord: Pick<CaseRecord, 'kind' | 'status' | 'verdict'>, displayState = caseRecord.status): string {
  if (caseRecord.kind === 'constitutional') {
    const verdict = isCaseVerdict(caseRecord.verdict) ? caseRecord.verdict.verdict : undefined;
    if (verdict === 'constitutional') return '合憲';
    if (verdict === 'unconstitutional') return '違憲';
    if (verdict === 'uncertain' || displayState === 'constitutional_uncertain') return '判断不能';
  }
  return caseStateLabel(displayState);
}

function courtStarterContent(caseRecord: CaseRecord, nextAction = courtNextAction(caseRecord), displayState = caseRecord.status): string {
  const governance = getGovernanceGuild(caseRecord.guild_id);
  const deadline = courtDeadline(caseRecord);
  return [
    `# ${caseRecord.kind === 'constitutional' ? '違憲審査' : '法律違反の申立て'}`,
    caseRecord.accused_id ? `被申立人: ${publicMemberLabel(caseRecord.accused_id, '動作確認用アカウント')}` : null,
    caseLawDescription(caseRecord),
    '',
    caseRecord.summary,
    '',
    `状態: **${courtPublicState(caseRecord, displayState)}**`,
    `発言状態: ${courtAccessState(caseRecord)}`,
    deadline ? `期限: <t:${Math.floor(deadline / 1000)}:F>` : null,
    `いま必要なこと: ${oneLine(nextAction)}`,
    caseRecord.status === 'approval' && governance?.procedure_channel_id
      ? `[執行承認](https://discord.com/channels/${caseRecord.guild_id}/${governance.procedure_channel_id})`
      : null,
    '答弁、証拠、判断、上訴はこの投稿にまとまります。'
  ].filter(Boolean).join('\n').slice(0, 2_000);
}

// 公開ログから国会が自分で立てた議題。人間が立てたスレと同じ扱いで討論に開く。
export async function createAgendaPost(guild: Guild, governance: GovernanceGuild, proposal: Proposal,
  announcement?: { title: string; content: string }): Promise<{ threadId: string; messageId: string }> {
  const forum = await guild.channels.fetch(governance.parliament_forum_id, {force:true,cache:false});
  if (!hasThreadCreator(forum)) throw new Error('議会Forumが見つかりません。');
  const stageTag = tagId(forum, proposalStateLabel(proposal.status, 'parliament_agenda'));
  const thread = await forum.threads.create({
    name: (announcement?.title ?? proposal.title).slice(0, 100),
    appliedTags: stageTag ? [stageTag] : [],
    autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
    message: {
      content: announcement?.content ?? proposalStarterContent(proposal),
      allowedMentions: { parse: [] }
    },
    reason: `${guild.name} governance agenda ${proposal.id}`
  });
  const starter = await thread.fetchStarterMessage();
  return { threadId: thread.id, messageId: starter?.id ?? thread.id };
}

// 記録スレの ID が無くても元の呼び出しと同じく fetch を通す (Discord では全件取得になり thread にはならない)。
async function fetchRecordChannel(guild: Guild, id: string | null | undefined): Promise<GuildBasedChannel | null> {
  const fetched = id
    ? await guild.channels.fetch(id).catch(() => null)
    : await guild.channels.fetch().catch(() => null);
  return fetched instanceof Collection ? null : fetched;
}

export async function postProposalUpdate(
  guild: Guild,
  proposal: Proposal,
  text: string,
  { state = null, components = [], files = [] }: RecordUpdateOptions = {}
): Promise<Message> {
  const thread = await fetchRecordChannel(guild, proposal.forum_thread_id);
  if (!thread?.isThread?.()) throw new Error('議会の案件投稿が見つかりません。公開記録なしでは手続を進められません。');
  const publicState = proposalForumState(proposal);
  if (state && publicState) await setForumState(thread, publicState).catch(() => {});
  const starter = await thread.fetchStarterMessage().catch(() => null);
  if (starter) {
    await starter.edit({
      content: proposalStarterContent(proposal, text, publicState ?? proposal.status),
      allowedMentions: { parse: [] }
    }).catch(() => {});
  }
  const message = await thread.send({
    content: text.slice(0, 2000),
    components: withoutDecisionRows(components, ['vote']),
    files,
    allowedMentions: { parse: [] }
  });
  if (proposalClosed(proposal)) await closeRecordThread(thread);
  return message;
}

function courtParent(governance: GovernanceGuild, _record: CaseRecord): string {
  return governance.court_forum_id;
}

export async function createCourtCaseThread(
  guild: Guild,
  governance: GovernanceGuild,
  caseRecord: CaseRecord,
  { onPartial = null }: { onPartial?: ((patch: { public_thread_id: string }) => unknown) | null } = {}
): Promise<{ publicThreadId: string }> {
  const parentId = courtParent(governance, caseRecord);
  const forum = await guild.channels.fetch(parentId);
  if (!hasThreadCreator(forum)) throw new Error('裁判所Forumが見つかりません。');
  const answerTag = tagId(forum, courtPublicState(caseRecord));
  const publicThread = caseRecord.public_thread_id
    ? await guild.channels.fetch(caseRecord.public_thread_id)
    : await forum.threads.create({
    name: courtThreadName(caseRecord),
    appliedTags: answerTag ? [answerTag] : [],
    autoArchiveDuration: ThreadAutoArchiveDuration.OneWeek,
    message: {
      content: courtStarterContent(caseRecord),
      components: courtActionButtons(caseRecord),
      allowedMentions: { parse: [] }
    },
    reason: `${guild.name} governance case ${caseRecord.id}`
  });
  if (!publicThread || (caseRecord.kind === 'constitutional' && isCivicCase(caseRecord) &&
    (!publicThread.isThread() || publicThread.parentId !== parentId))) throw new Error('裁判所の事件投稿が見つかりません。');
  await onPartial?.({ public_thread_id: publicThread.id });
  return { publicThreadId: publicThread.id };
}

export async function postCourtUpdate(
  guild: Guild,
  caseRecord: CaseRecord,
  text: string,
  { state = null, components = [], files = [], notifyAccused = false }: RecordUpdateOptions = {}
): Promise<Message | null> {
  const thread = await fetchRecordChannel(guild, caseRecord.public_thread_id);
  if (!thread?.isThread?.()) return null;
  const publicState = courtPublicState(caseRecord);
  if (state && publicState) await setForumState(thread, publicState).catch(() => {});
  const starter = await thread.fetchStarterMessage().catch(() => null);
  if (starter) {
    await starter.edit({
      content: courtStarterContent(caseRecord, text, publicState),
      components: courtActionButtons(caseRecord),
      allowedMentions: { parse: [] }
    }).catch(() => {});
  }
  const message = await thread.send({
    content: text.slice(0, 2000),
    components: withoutDecisionRows(components, ['approve']),
    files,
    allowedMentions: notifyAccused && caseRecord.accused_id && isCivicCase(caseRecord)
      ? { parse: [], users: [caseRecord.accused_id] } : { parse: [] }
  });
  if (caseClosed(caseRecord)) await closeRecordThread(thread);
  return message;
}

function proposalForumState(proposal: Proposal): string {
  if (proposal.workflow_status === 'queued') return '待機';
  if (proposalHandler(proposal) === 'public_vote' && getCivicIssue(proposal.id)
    && (!proposal.workflow_context.publicVote?.announced || proposal.workflow_context.publicVote.closed
      || Number(proposal.stage_ends_at) <= Date.now())) return '議論中';
  return proposalStateLabel(proposal.status, proposalHandler(proposal));
}

function courtForumState(caseRecord: CaseRecord): string {
  return courtPublicState(caseRecord);
}

function proposalClosed(proposal: Proposal): boolean {
  return proposalHandler(proposal) === 'terminal'
    || ['enacted', 'rejected', 'remanded'].includes(proposal.status);
}

function caseClosed(caseRecord: CaseRecord): boolean {
  return ['final', 'overturned', 'acquitted', 'dismissed', 'constitutional_uncertain', 'unenforceable']
    .includes(caseRecord.status);
}

async function closeRecordThread(thread: AnyThreadChannel): Promise<void> {
  if (!thread.locked) await thread.setLocked(true, '統治手続が完了したため記録を確定');
  if (!thread.archived) await thread.setArchived(true, '統治手続が完了したため記録を保管');
}

async function removeOldDecisionRows(thread: AnyThreadChannel, actions: readonly string[]): Promise<void> {
  let before: string | undefined;
  for (let page = 0; page < 5; page += 1) {
    const batch = await thread.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
    if (batch.size === 0) break;
    for (const message of batch.values()) {
      if (message.author.id !== thread.client.user.id || !message.components?.length) continue;
      const retained = withoutDecisionRows(message.components, actions);
      if (retained.length !== message.components.length) await message.edit({ components: retained });
    }
    before = batch.last()?.id;
    if (batch.size < 100 || !before) break;
  }
}

async function syncRecordThread(thread: AnyThreadChannel, { name, content, components, state, removeActions = [], closed = false }: RecordThreadView): Promise<void> {
  const wasArchived = Boolean(thread.archived);
  if (wasArchived) await thread.setArchived(false, '公開表示を同期');
  if (thread.name !== name) await thread.setName(name, '内部番号を使わない表示へ同期');
  const starter = await thread.fetchStarterMessage().catch(() => null);
  // Member-authored agenda starters remain the member's original submission.
  // Drafts, decisions and buttons are published in the bot's own follow-up posts.
  if (starter?.author?.id === thread.client?.user?.id && starter?.author?.id) {
    await starter.edit({ content, components, allowedMentions: { parse: [] } });
  }
  if (removeActions.length) await removeOldDecisionRows(thread, removeActions);
  if (state === 'owner_restart') {
    // The thread title and notice explain this administrative closure. A vote-result tag would be misleading.
    const keep = thread.appliedTags.filter(id => !PARLIAMENT_TAGS.some(name => tagId(thread.parent,name) === id));
    if (keep.length !== thread.appliedTags.length) await thread.setAppliedTags(keep, '制度変更による終了');
  } else if (state) await setForumState(thread, state);
  if (closed) await closeRecordThread(thread);
  else if (wasArchived) await thread.setArchived(true, '公開表示の同期完了');
}

export function withoutLegacyPublicIds(content: unknown): string {
  return maskDiscordUrls(String(content ?? '')
    .replace(/<@!?([^>]+)>/g, (mention: string, userId: string) => /^\d{17,20}$/.test(userId) ? mention : '表示対象のアカウント')
    .replace(/\[E2E:[^\]]+\]/g, '【動作確認】')
    .replace(/制裁\s*#\d+/g, '制裁')
    .replace(/^\s*(?:参照番号|法律ID|ロールID):[^\n]*\n?/gim, '')
    .replace(/(^#{1,6}\s+[^\n]*?)\s+(?:L|C|A)-\d+\s*$/gim, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim());
}

export async function syncGovernanceRecordUi(guild: Guild, governance: GovernanceGuild): Promise<number> {
  let changed = 0;
  const failures: string[] = [];
  for (const proposal of listProposals(guild.id, { limit: 500 })) {
    if (!proposal.forum_thread_id || proposal.title.startsWith('[E2E:')) continue;
    const thread = await guild.channels.fetch(proposal.forum_thread_id).catch(() => null);
    if (!thread?.isThread?.() || thread.parentId !== governance.parliament_forum_id) continue;
    try {
      const issue = getCivicIssue(proposal.id);
      await syncRecordThread(thread, {
        name: issue ? civicDiscussionName(issue) : proposal.title.slice(0, 100),
        content: proposalStarterContent(proposal),
        components: [],
        state: issue?.conclusion === 'owner_restart' ? 'owner_restart' : proposalForumState(proposal),
        removeActions: ['vote'],
        closed: proposalClosed(proposal)
      });
      changed += 1;
    } catch (error) {
      failures.push(`proposal ${proposal.id}: ${errorMessage(error)}`);
    }
  }
  for (const caseRecord of listCases(guild.id, { limit: 500 })) {
    if (!caseRecord.public_thread_id || caseRecord.summary.startsWith('[E2E:')) continue;
    const thread = await guild.channels.fetch(caseRecord.public_thread_id).catch(() => null);
    if (!thread?.isThread?.() || thread.parentId !== courtParent(governance, caseRecord)) continue;
    try {
      await syncRecordThread(thread, {
        name: courtThreadName(caseRecord),
        content: courtStarterContent(caseRecord),
        components: caseRecord.status === 'approval' ? [] : courtActionButtons(caseRecord),
        state: courtForumState(caseRecord),
        removeActions: ['approve'],
        closed: caseClosed(caseRecord)
      });
      changed += 1;
    } catch (error) {
      failures.push(`case ${caseRecord.id}: ${errorMessage(error)}`);
    }
  }
  if (failures.length > 0) throw new Error(`公開表示を${failures.length}件同期できません: ${failures.slice(0, 3).join(' / ')}`);
  return changed;
}

export function courtActionButtons(caseRecord: CaseRecord): ButtonRow[] {
  if (caseRecord.status === 'appeal_window') {
    return [new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`gov:court:${caseRecord.id}:appeal`).setLabel(caseRecord.workflow_state==='final_window'?'上告する':'上訴する').setStyle(ButtonStyle.Primary)
    )];
  }
  // 警察の処分に不服がある間は、事件記録からも直接争えるようにする。
  if (caseRecord.status === 'contest_window') {
    const sanction = getCaseSanction(caseRecord.id);
    return sanction
      ? [new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(`gov:contest:${caseRecord.guild_id}:${sanction.id}`)
          .setLabel('裁判所の審理を求める').setStyle(ButtonStyle.Primary)
      )]
      : [];
  }
  if (!['defense', 'appeal'].includes(caseRecord.status)) return [];
  return [new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`gov:court:${caseRecord.id}:answer`).setLabel('回答を書く').setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`gov:court:${caseRecord.id}:evidence`).setLabel('証拠を出す').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`gov:court:${caseRecord.id}:complete`).setLabel('回答完了').setStyle(ButtonStyle.Success),
    ...(isCivicCase(caseRecord) && (caseRecord.status === 'defense' ? !getCaseSanction(caseRecord.id) : mandatoryReview(caseRecord.id)) ? [] : [
      new ButtonBuilder().setCustomId(`gov:court:${caseRecord.id}:withdraw`).setLabel('取り下げる').setStyle(ButtonStyle.Danger)
    ])
  )];
}

export async function postCourtRecord(
  guild: Guild,
  caseRecord: CaseRecord,
  text: string,
  { files = [] }: { files?: AttachmentPayload[] } = {}
): Promise<Message> {
  const thread = await fetchRecordChannel(guild, caseRecord.public_thread_id);
  if (!thread?.isThread?.()) throw new Error('裁判所の事件投稿が見つかりません。');
  return thread.send({ content: text.slice(0, 2000), files, allowedMentions: { parse: [] } });
}

export function maskDiscordUrls(value: unknown): string {
  return String(value).replace(
    /(?<!\]\()https:\/\/discord\.com\/channels\/\d+\/\d+(?:\/\d+)?/g,
    (url) => `[Discordで開く](${url})`
  );
}

// thread は自分の overwrite を持たないので、親 channel の overwrite で閉じる。
function overwriteTarget(guild: Guild, channel: GuildBasedChannel): NonThreadGuildBasedChannel | null {
  if ('permissionOverwrites' in channel) return channel;
  const parent = channel.parentId ? guild.channels.cache.get(channel.parentId) : undefined;
  return parent && 'permissionOverwrites' in parent ? parent : null;
}

export async function applyAppealRestriction(guild: Guild, governance: GovernanceGuild, userId: string): Promise<{ fallbackChannelIds: string[] }> {
  const member = await guild.members.fetch(userId);
  if (member.id === guild.ownerId || member.permissions.has(PermissionFlagsBits.Administrator)) {
    throw new Error('Discord owner / Administratorは裁判所限定を保証できません。');
  }
  const role = await guild.roles.fetch(governance.appeal_role_id);
  if (!role || role.position >= botMember(guild).roles.highest.position) throw new Error('上訴中ロールをbotが管理できません。');
  await syncAppealRoleOverwrites(guild, role.id, governance.court_forum_id, { strict: true });
  await member.roles.add(role, `${guild.name} governance appeal restriction`);

  const fallbackChannelIds: string[] = [];
  const canSpeakOutsideCourt = (channel: GuildBasedChannel) => appealRestrictedChannelAccessible(
    channel,
    member,
    governance.court_forum_id
  );
  const stillAccessible = [...guild.channels.cache.values()].filter(canSpeakOutsideCourt);
  const fallbackTargets = new Map<string, NonThreadGuildBasedChannel>();
  for (const channel of stillAccessible) {
    const target = overwriteTarget(guild, channel);
    if (!target?.permissionOverwrites) {
      await member.roles.remove(role, `${guild.name} governance appeal restriction rollback`).catch(() => {});
      throw new Error(`上訴中の発言先 ${channel.id} を権限で閉じられません。`);
    }
    fallbackTargets.set(target.id, target);
  }
  if (fallbackTargets.size > 100) {
    await member.roles.remove(role, `${guild.name} governance appeal restriction rollback`).catch(() => {});
    throw new Error('上訴中のmember overwriteが100チャンネルを超えるため安全に限定できません。権限設計を修正してください。');
  }
  try {
    for (const channel of fallbackTargets.values()) {
      await channel.permissionOverwrites.edit(member.id, APPEAL_DENY, {
        reason: `${guild.name} governance appeal restriction fallback`
      });
      fallbackChannelIds.push(channel.id);
    }
    const remaining = [...guild.channels.cache.values()].filter(canSpeakOutsideCourt);
    if (remaining.length > 0) {
      throw new Error(`上訴中の発言先を${remaining.length}件閉じられません。`);
    }
  } catch (error) {
    for (const channelId of fallbackChannelIds) {
      const channel = guild.channels.cache.get(channelId);
      if (channel && 'permissionOverwrites' in channel) {
        await channel.permissionOverwrites?.delete(userId, `${guild.name} appeal restriction rollback`).catch(() => {});
      }
    }
    await member.roles.remove(role, `${guild.name} governance appeal restriction rollback`).catch(() => {});
    throw error;
  }
  return { fallbackChannelIds };
}

export async function releaseAppealRestriction(
  guild: Guild,
  governance: GovernanceGuild,
  userId: string,
  fallbackChannelIds: readonly string[] = []
): Promise<void> {
  const absent = (...codes: number[]) => (error: unknown): null => { if (codes.includes(errorCode(error))) return null; throw error; };
  const results = await Promise.allSettled([
    (async () => {
      const member = await guild.members.fetch(userId).catch(absent(10007));
      if (member && governance.appeal_role_id) await member.roles.remove(governance.appeal_role_id,
        `${guild.name} governance appeal ended`).catch(absent(10007, 10011));
    })(),
    ...[...new Set(fallbackChannelIds)].map(async (channelId) => {
      const channel = await guild.channels.fetch(channelId).catch(absent(10003));
      if (channel) {
        if (!('permissionOverwrites' in channel)) throw new Error(`制限を解除できないchannelです: ${channel.id}`);
        await channel.permissionOverwrites.delete(userId,
          `${guild.name} governance appeal fallback cleanup`).catch(absent(10003, 10009));
      }
    })
  ]);
  const failures = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []));
  if (failures.length) throw new AggregateError(failures, `制限解除が未完了です: ${failures.map((error) => errorMessage(error)).join('; ')}`);
}

export async function executeDiscordSanction(
  guild: Guild,
  sanction: Sanction,
  { beforeEffect = () => {} }: { beforeEffect?: () => void } = {}
): Promise<SanctionExecutionDetail> {
  if (['ban', 'kick'].includes(sanction.type)) throw new Error('ban・kickは管理者がDiscordで手動執行します。');
  const member = await guild.members.fetch(sanction.user_id).catch((error: unknown) => { if (errorCode(error) === 10007) return null; throw error; });
  beforeEffect();
  if (sanction.type === 'warning' && !member) return { type: 'warning', delivered: false };
  // ban は上で手動執行へ回したので、ここで居ないメンバーはすべて執行できない。
  if (!member) throw new Error('対象メンバーがサーバーにいません。');
  if (member.id === guild.ownerId || member.permissions.has(PermissionFlagsBits.Administrator)) {
    throw new Error('Discord owner / Administratorには自動執行できません。');
  }
  const reason = `${guild.name} case C-${sanction.case_id} / sanction ${sanction.id}`;
  if (sanction.type === 'warning') {
    if (!sanction.notice_delivered) {
      await member.send(`${guild.name}の判定により警告を受けました。`).catch(() => {});
    }
    return { type: 'warning' };
  }
  if (sanction.type === 'timeout') {
    if (!member.moderatable) throw new Error('Discord role hierarchyにより対象をtimeoutできません。');
    const credited = sanction.restriction_started_at
      ? Math.max(0, Math.floor((Date.now() - sanction.restriction_started_at) / 1000))
      : 0;
    const remaining = Math.max(0, Number(sanction.duration_seconds) - credited);
    if (remaining === 0) return { type: 'timeout', remainingSeconds: 0, creditedSeconds: credited };
    await member.timeout(remaining * 1000, reason);
    return { type: 'timeout', remainingSeconds: remaining, creditedSeconds: credited };
  }
  if (sanction.type === 'restriction') return { type: 'restriction' };
  throw new Error(`未対応の制裁です: ${sanction.type}`);
}
