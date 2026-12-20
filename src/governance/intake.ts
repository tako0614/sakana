import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType, MessageFlags,
  PermissionFlagsBits,
  type ButtonInteraction,
  type Client,
  type Guild,
  type GuildMember,
  type Message,
  type MessageMentionOptions
} from 'discord.js';
import { parseDiscordRef, fromDiscordMessage } from '../agent/format.js';
import { messageEnvelope } from '../conversation/message.js';
import {
  claimGovernanceIntake,
  createGovernanceIntake,
  createMentionInvestigation,
  findAcceptedMentionInvestigationForCase,
  findCaseByPoliceEvent,
  findGovernanceIntakeByResult,
  findMentionInvestigationByResult,
  getActiveConstitution,
  getCase,
  getGovernanceGuild,
  getGovernanceIntake,
  getMentionInvestigationBySource,
  getLaw,
  listCases,
  listInvestigationEvidence,
  listPendingGovernanceIntakes,
  listStaleMentionInvestigations,
  listLaws,
  recordInvestigationEvidence,
  updateGovernanceIntake,
  updateMentionInvestigation
} from './db.js';
import { screenJudicialMention } from './llm.js';
import { isAutonomousLoop } from './civic-policy.js';
import { recordScreeningGapSignal } from './autonomous-loop.js';
import { promoteRetrievedCivicSource } from './civic-sources.js';
import { readDecline, screeningDeclineReason } from './screening-reasons.js';
import { actingMember, postCourtRecord, publicMemberLabel } from './discord.js';
import { evidenceLink, investigationContextSettings } from './context.js';
import { investigationSummary } from './tools.js';
import { normalizeActivityContent, sha256 } from './policy.js';
import { governanceActionAllowed } from './restrictions.js';
import {
  addEvidenceToCase,
  appealCase,
  fileConstitutionalChallenge,
  fileCriminalCase,
  reserveGovernanceIntakeAttempt
} from './service.js';
import { idOrNull, type CaseRecord, type GovernanceGuild, type Intake, type MentionInvestigation } from './types.js';
import {
  arrayOf,
  errorCode,
  errorMessage,
  isNumber,
  isRecord,
  isString,
  isStringArray,
  optional,
  requireRow,
  requireValue,
  shape,
  type EvidenceToRevalidate,
  type GovernanceReservation,
  type IntakeResult,
  type InvestigationOutcome,
  type MentionMessage,
  type PanelRecord,
  type RetriedResult,
  type ScreenedCase,
  type ScreeningRecordCandidate,
  type SourceEvidence,
  type StoredCandidate,
  type ToolRow,
  type ValidatedEvidence
} from './types-service.js';

const INTAKE_TTL_MS = 30 * 60_000;
const NO_MENTIONS: MessageMentionOptions = { parse: [], repliedUser: true };
const PROCEDURAL_JUDICIARY = /(違憲|憲法.{0,12}(?:審査|違反|反する)|裁判|上訴|控訴|上告|再審|不服申立|異議申立|異議を申し|答弁|弁明|appeal|constitutional|trial|取り下げ|取下げ|証拠.{0,8}(?:追加|提出)|事件.{0,8}(?:状況|状態|どうな))/iu;
// 保存した JSON の項目 (payload / result) から引く id は、識別子の形でなければ「無い」として探さない。
const caseById = (caseId: unknown): CaseRecord | null => getCase(idOrNull(caseId));
const lawById = (lawId: unknown) => getLaw(idOrNull(lawId));

/** メッセージのサーバーの統治設定。サーバー外 (DM) の呼びかけには無い。 */
function governanceOf(guildId: string | null | undefined): GovernanceGuild | null {
  return guildId ? getGovernanceGuild(guildId) : null;
}

function roleMentioned(message: MentionMessage, roleId: string): boolean {
  return Boolean(roleId && message.mentions?.roles?.has?.(roleId));
}

export function selectNearbyReportCandidate<T extends {
  author: { id: string };
  createdTimestamp: number;
}>(candidates: readonly T[], reporterId: string, mentionedTargetIds: readonly string[] = []): T | null {
  if (mentionedTargetIds.length > 1) return null;
  const eligible = candidates.filter((entry) => entry.author.id !== reporterId);
  const mentionedTarget = mentionedTargetIds.length === 1 ? mentionedTargetIds[0] : undefined;
  if (mentionedTarget) {
    const matches = eligible.filter((entry) => entry.author.id === mentionedTarget);
    return matches.sort((a, b) => b.createdTimestamp - a.createdTimestamp)[0] ?? null;
  }
  const authors = new Set(eligible.map((entry) => entry.author.id));
  if (authors.size !== 1) return null;
  return eligible.sort((a, b) => b.createdTimestamp - a.createdTimestamp)[0] ?? null;
}

export function governanceMentionBranch(message: MentionMessage, governance = governanceOf(message?.guildId)): 'judiciary' | null {
  // 他のAI botはコミュニティ参加者として発議できるが、統治bot自身の出力では再帰発火させない。
  if (!governance || (message?.author?.bot && message.author.id === message.client?.user?.id)) return null;
  // @通報 は違反の通報だけを受け付ける。手続は裁判所の入口へ分離する。
  if (!roleMentioned(message, governance.judiciary_role_id)) return null;
  // A mention embedded in an explanation or quotation is not a request.
  const content = message.content?.trim() ?? '';
  const tag = '<@&' + governance.judiciary_role_id + '>';
  if (content.includes(tag) && !content.startsWith(tag) && !content.endsWith(tag)) return null;
  if (content.startsWith(tag) && /^(?:で(?:可能|きる|きます)|の使い方|とは|って何|を使って|を送って)/u.test(content.slice(tag.length).trim())) return null;
  return 'judiciary';
}

function stripAddressMentions(content: unknown, governance: GovernanceGuild, clientId: string | undefined): string {
  const ids = [governance.judiciary_role_id].filter(Boolean);
  let output = String(content ?? '');
  for (const id of ids) output = output.replaceAll(`<@&${id}>`, ' ');
  if (clientId) output = output.replace(new RegExp(`<@!?${clientId}>`, 'g'), ' ');
  return output.replace(/[^\S\n]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

function safeError(error: unknown): string {
  const message = errorMessage(error);
  if (/Governance model HTTP|Governance AI is busy|fetch failed|JSON|SQLITE|DiscordAPIError/i.test(message)) {
    return 'AI・Discord・DBの一時エラーです。少し待ってからもう一度呼んでください。';
  }
  return message.slice(0, 500);
}

function linkToThread(guildId: string, threadId: unknown): string {
  return `[投稿を開く](https://discord.com/channels/${guildId}/${String(threadId)})`;
}

function sourceLink(guildId: string, evidence: unknown): string | null {
  return isRecord(evidence) && evidence['messageId'] && evidence['channelId']
    ? `[証拠の投稿を開く](https://discord.com/channels/${guildId}/${String(evidence['channelId'])}/${String(evidence['messageId'])})`
    : null;
}

// 受信した添付 (Collection) と検査用の配列の両方を読む。
function attachmentLines(attachments: unknown): string[] {
  const values: unknown[] = attachments instanceof Map ? [...attachments.values()] : Array.isArray(attachments) ? attachments : [];
  return values.map((attachment) => {
    const entry = isRecord(attachment) ? attachment : {};
    return `[添付] ${String(entry['name'])} ${String(entry['url'])}`;
  });
}

function sourceContent(source: Message): string {
  return [
    source.content,
    ...attachmentLines(source.attachments)
  ].filter(Boolean).join('\n').slice(0, 8000);
}

/** Short replies do not count toward voting activity. Keep them only in this public inquiry. */
export function nearbyReportRows(source: Message, messages: Iterable<Message>): ToolRow[] {
  const rows: ToolRow[] = [];
  for (const entry of messages) {
    if (entry.guildId !== source.guildId || entry.channelId !== source.channelId || entry.id === source.id ||
        entry.author.bot || entry.author.system || entry.webhookId || !entry.content?.trim() ||
        !Number.isSafeInteger(entry.createdTimestamp) || Math.abs(entry.createdTimestamp - source.createdTimestamp) > 600_000 ||
        entry.content.includes('<@&')) continue;
    rows.push({message_id:entry.id, channel_id:source.channelId, user_id:entry.author.id, parent_id:null,
      created_at:entry.createdTimestamp, content:entry.content, content_hash:sha256(normalizeActivityContent(entry.content)),
      source:'report'});
  }
  return rows.slice(0, 10);
}

export async function fetchSourceMessage(
  message: MentionMessage,
  governance: GovernanceGuild,
  expected?: { messageId: string; channelId: string; authorId: string; contentHash: string } | null
): Promise<SourceEvidence | null> {
  let channelId: string = message.reference?.channelId ?? message.channelId;
  let messageId: string | null = expected?.messageId ?? message.reference?.messageId ?? null;
  if (expected) channelId = expected.channelId;
  if (!messageId && !expected) {
    const cleaned = stripAddressMentions(message.content, governance, message.client.user?.id);
    if (/https?:\/\/(?:\w+\.)?discord(?:app)?\.com\/channels\//i.test(cleaned)) {
      const parsed = parseDiscordRef(cleaned);
      if (!parsed?.messageId || !parsed.channelId || parsed.guildId !== message.guildId) throw new Error('別サーバーのメッセージは証拠にできません。');
      channelId = parsed?.channelId ?? channelId;
      messageId = parsed?.messageId ?? null;
    }
  }
  const guild = requireValue(message.guild, 'サーバー内でのみ使えます。');
  if (!messageId) {
    if (!roleMentioned(message, governance.judiciary_role_id)) return null;
    // Unanchored reports may use only a single, very recent human post in this same public channel.
    const channel = message.channel;
    const everyone = message.guild?.roles?.everyone;
    const requester = message.member ?? await guild.members.fetch(message.author.id).catch(() => null);
    if (!channel?.isTextBased?.() || channel.isDMBased() || channel.type === ChannelType.PrivateThread || !everyone
      || !channel.permissionsFor(everyone)?.has(PermissionFlagsBits.ViewChannel)
      || !channel.permissionsFor(everyone)?.has(PermissionFlagsBits.ReadMessageHistory)
      || !requester
      || !channel.permissionsFor(requester)?.has(PermissionFlagsBits.ViewChannel)
      || !channel.permissionsFor(requester)?.has(PermissionFlagsBits.ReadMessageHistory)) {
      throw new Error('報告対象が特定できません。公開投稿へ返信して、もう一度 @通報 を呼んでください。');
    }
    const recent = await channel.messages.fetch({ before: message.id, limit: 8 }).catch(() => null);
    const now = Number(message.createdTimestamp ?? Date.now());
    const candidates = (recent ? [...recent.values()] : []).filter((entry) =>
      !entry.author?.bot && entry.author?.id !== message.author.id
      && entry.guildId === message.guildId && entry.channelId === message.channelId
      && entry.id !== message.id && now - Number(entry.createdTimestamp) >= 0
      && now - Number(entry.createdTimestamp) <= 2 * 60_000
      && Boolean(sourceContent(entry).trim()));
    const mentionedTargets = [...(message.mentions?.users?.keys?.() ?? [])]
      .filter((id) => id !== message.author.id && id !== message.client.user?.id);
    const candidate = selectNearbyReportCandidate(candidates, message.author.id, mentionedTargets);
    if (!candidate) {
      if (!candidates.length || mentionedTargets.length === 1) throw new Error('報告対象が特定できません。対象の公開投稿へ返信して、もう一度 @通報 を呼んでください。');
      throw new Error('報告対象を一意に特定できません。対象の公開投稿へ返信して、もう一度 @通報 を呼んでください。');
    }
    messageId = candidate.id;
    channelId = candidate.channelId;
  }
  const channel = await guild.channels.fetch(channelId).catch(() => null);
  if (!channel?.isTextBased?.() || channel.isDMBased() || channel.type === ChannelType.PrivateThread) throw new Error('証拠メッセージのチャンネルを読めません。');
  const requester = message.member ?? await guild.members.fetch(message.author.id);
  const everyone = guild.roles?.everyone;
  if (!everyone || !channel.permissionsFor(everyone)?.has(PermissionFlagsBits.ViewChannel)
    || !channel.permissionsFor(everyone)?.has(PermissionFlagsBits.ReadMessageHistory)
    || !channel.permissionsFor(requester)?.has(PermissionFlagsBits.ViewChannel)
    || !channel.permissionsFor(requester)?.has(PermissionFlagsBits.ReadMessageHistory)) {
    throw new Error('自分が閲覧できないメッセージは証拠にできません。');
  }
  const source = await channel.messages.fetch({message:messageId,force:true,cache:false}).catch(() => null);
  if (!source || source.guildId !== guild.id || source.channelId !== channelId || source.id !== messageId) throw new Error('証拠メッセージが見つかりません。');
  if (source.author.bot || source.author.system || source.webhookId) throw new Error('botの投稿は通報対象にできません。');
  if (expected && String(source.author.id) !== expected.authorId) throw new Error('通報対象の投稿者が変わりました。');
  const content = sourceContent(source);
  if (!content) throw new Error('証拠として保存できる本文または添付がありません。');
  if (expected && sha256(normalizeActivityContent(content)) !== expected.contentHash) {
    throw new Error('通報対象の投稿が変更されたため、公開投稿へ返信して再確認してください。');
  }
  const nearby = await channel.messages.fetch({around: source.id, limit: 11, cache:false}).catch(() => null);
  return {
    ...(nearby && typeof nearby.values === 'function' ? {nearby:nearbyReportRows(source, nearby.values())} : {}),
    messageId: source.id,
    channelId: source.channelId,
    authorId: source.author.id,
    authorIsBot: source.author.bot,
    content: content.slice(0, 8000),
    conversation: messageEnvelope(fromDiscordMessage(source)),
    occurredAt: source.createdTimestamp
  };
}

/** Court forms can use the same public-message and participant-visibility checks as @通報. */
export async function fetchPublicEvidenceMessage(
  guild: Guild,
  requester: GuildMember,
  reference: string,
  partyIds: readonly (string | null)[] = []
): Promise<SourceEvidence> {
  const parsed = parseDiscordRef(reference);
  if (!parsed?.channelId || !parsed.messageId || parsed.guildId !== guild.id) {
    throw new Error('同じサーバー内の公開メッセージリンクが必要です。');
  }
  const channel = await guild.channels.fetch(parsed.channelId).catch(() => null);
  const everyone = guild.roles?.everyone;
  if (!channel?.isTextBased?.() || channel.isDMBased() || channel.type === ChannelType.PrivateThread || !everyone
    || !channel.permissionsFor(everyone)?.has(PermissionFlagsBits.ViewChannel)
    || !channel.permissionsFor(everyone)?.has(PermissionFlagsBits.ReadMessageHistory)
    || !channel.permissionsFor(requester)?.has(PermissionFlagsBits.ViewChannel)
    || !channel.permissionsFor(requester)?.has(PermissionFlagsBits.ReadMessageHistory)) {
    throw new Error('非公開または閲覧できない投稿は証拠にできません。');
  }
  for (const userId of new Set(partyIds.filter((id): id is string => Boolean(id)))) {
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member || !channel.permissionsFor(member)?.has(PermissionFlagsBits.ViewChannel)
      || !channel.permissionsFor(member)?.has(PermissionFlagsBits.ReadMessageHistory)) {
      throw new Error('当事者が閲覧できない投稿は証拠にできません。');
    }
  }
  const source = await channel.messages.fetch({message:parsed.messageId,force:true,cache:false}).catch(() => null);
  if (!source || source.guildId !== guild.id || source.channelId !== parsed.channelId || source.id !== parsed.messageId || source.author.bot || !sourceContent(source).trim()) {
    throw new Error('公開された利用者の投稿を証拠として確認できません。');
  }
  return {
    messageId: source.id,
    channelId: source.channelId,
    authorId: source.author.id,
    authorIsBot: source.author.bot,
    content: sourceContent(source).slice(0, 8000),
    conversation: messageEnvelope(fromDiscordMessage(source)),
    occurredAt: source.createdTimestamp
  };
}

export async function revalidateInvestigationEvidence(
  message: { guild: Guild },
  rows: readonly EvidenceToRevalidate[],
  partyIds: readonly (string | null | undefined)[] = [],
  { allowBots = false }: { allowBots?: boolean } = {}
): Promise<ValidatedEvidence[]> {
  const validated: ValidatedEvidence[] = [];
  const fetchOrAbsent = async <T>(read: () => Promise<T>): Promise<T | null> => {
    try { return await read(); } catch (error) {
      if ([10003, 10007, 10008, 50001, 50013].includes(errorCode(error))) return null;
      throw error; // A transport outage is not evidence that a source disappeared.
    }
  };
  for (const row of rows) {
    const channel = await fetchOrAbsent(() => message.guild.channels.fetch(row.channelId));
    if (!channel?.isTextBased?.() || channel.type === ChannelType.PrivateThread) continue;
    const everyone = message.guild.roles.everyone;
    if (!everyone || !channel.permissionsFor(everyone)?.has(PermissionFlagsBits.ViewChannel)
      || !channel.permissionsFor(everyone)?.has(PermissionFlagsBits.ReadMessageHistory)) continue;
    let visible = true;
    for (const userId of new Set(partyIds.filter((id): id is string => Boolean(id)))) {
      const member = await fetchOrAbsent(() => message.guild.members.fetch(userId));
      if (!member || !channel.permissionsFor(member)?.has(PermissionFlagsBits.ViewChannel)
        || !channel.permissionsFor(member)?.has(PermissionFlagsBits.ReadMessageHistory)) {
        visible = false;
        break;
      }
    }
    if (!visible) continue;
    const source = await fetchOrAbsent(() => channel.messages.fetch({message:row.messageId,force:true,cache:false}));
    if (!source || source.id !== row.messageId || source.channelId !== row.channelId || (!allowBots && (source.author.bot || source.author.system || source.webhookId)) || String(source.author.id) !== String(row.authorId)) continue;
    const content = sourceContent(source);
    const currentHash = sha256(normalizeActivityContent(content));
    const plainHash = sha256(normalizeActivityContent(source.content));
    if (row.contentHash && row.contentHash !== currentHash && row.contentHash !== plainHash) continue;
    validated.push({
      messageId: source.id,
      channelId: source.channelId,
      authorId: source.author.id,
      content,
      contentHash: currentHash,
      conversation: messageEnvelope(fromDiscordMessage(source)),
      occurredAt: source.createdTimestamp
    });
  }
  return validated;
}

async function assertEvidenceVisibleTo(guild: Guild, evidence: unknown, userIds: readonly unknown[]): Promise<void> {
  const channelId = isRecord(evidence) ? String(evidence['channelId']) : 'undefined';
  const channel = await guild.channels.fetch(channelId).catch(() => null);
  if (!channel?.isTextBased?.()) throw new Error('証拠チャンネルを読めません。');
  for (const userId of new Set(userIds.filter(Boolean).map(String))) {
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member || !channel.permissionsFor(member)?.has(PermissionFlagsBits.ViewChannel)) {
      throw new Error('当事者が閲覧できない場所の内容は証拠にできません。裁判所の事件投稿へ提示してください。');
    }
  }
  const everyone = guild.roles?.everyone;
  if (!everyone || !channel.permissionsFor(everyone)?.has(PermissionFlagsBits.ViewChannel)) {
    throw new Error('裁判は公開審理です。非公開場所の内容は、公開可能な形に整理して裁判所の事件投稿へ提示してください。');
  }
}

function intakeButtons(intake: Intake): ActionRowBuilder<ButtonBuilder>[] {
  const buttons = [
    new ButtonBuilder()
      .setCustomId(`gov:intake:${intake.id}:confirm`)
      .setLabel('審議に進める')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`gov:intake:${intake.id}:cancel`)
      .setLabel('取り消す')
      .setStyle(ButtonStyle.Danger)
  ];
  return [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons)];
}

const TARGET_LABELS: Record<string, string> = { sanction: '処分', administrative_act: '行政行為' };

function renderIntake(intake: Intake, suffix = ''): string {
  const payload = intake.payload;
  const pending = intake.status === 'pending' || intake.status === 'processing';
  const lines: (string | null)[] = [intake.status === 'completed' ? '## 正式受付済み' : pending ? '## 受付前の確認' : '## 受付結果', ''];
  if (intake.action === 'criminal_case') {
    const law = lawById(payload['lawId']);
    const offense = law?.provisions?.offenses?.find((entry) => entry.code === payload['offenseCode']);
    lines.push(
      '種別: 法律違反の申立て',
      `被申立人: ${publicMemberLabel(payload['accusedId'])}`,
      `適用法候補: ${law?.title ?? '裁判記録に記載'}`,
      offense?.title ? `対象となる違反: ${offense.title}` : null,
      pending ? `申立内容: ${String(payload['summary'])}` : null,
      pending ? `証拠: ${sourceLink(intake.guild_id, payload['evidence'])}` : null
    );
  } else if (intake.action === 'constitutional_challenge') {
    const target = payload['targetType'] === 'law'
      ? lawById(payload['targetId'])?.title
      : payload['targetType'] === 'case'
        ? caseById(payload['targetId'])?.summary
        : (TARGET_LABELS[String(payload['targetType'])] ?? '統治行為');
    lines.push(
      '種別: 違憲審査',
      `対象: ${target ?? '指定した統治行為'}`,
      pending ? `申立理由: ${String(payload['summary'])}` : null
    );
  } else if (intake.action === 'evidence') {
    lines.push('種別: 証拠追加', '対象: 指定した裁判', `証拠: ${sourceLink(intake.guild_id, payload['evidence'])}`);
  } else if (intake.action === 'appeal') {
    lines.push('種別: 上訴', '対象: 指定した裁判', `上訴理由: ${String(payload['summary'])}`);
  }
  lines.push('', suffix || '内容が正しければ「審議に進める」を押してください。押すまでは正式案件になりません。');
  return lines.filter((line) => line !== null).join('\n').slice(0, 2000);
}

function retriedResultText(intake: Intake, resultType: string, result: RetriedResult): string {
  if (resultType === 'case') {
    const link = result.public_thread_id ? `\n${linkToThread(intake.guild_id, result.public_thread_id)}` : '';
    return `裁判所の受付処理が完了しました。${link}`;
  }
  return '受付処理が完了しました。';
}

export async function updateRetriedIntakeMessage(guild: Guild, resultType: string, result: RetriedResult): Promise<boolean> {
  const intake = findGovernanceIntakeByResult(guild.id, resultType, result.id);
  if (!intake?.response_message_id) return false;
  const channel = await guild.channels.fetch(intake.channel_id).catch(() => null);
  if (!channel?.isTextBased?.()) return false;
  const message = await channel.messages.fetch(intake.response_message_id).catch(() => null);
  if (!message) return false;
  const completed = { ...intake, last_error: null };
  await message.edit({
    content: renderIntake(completed, retriedResultText(completed, resultType, result)),
    components: [],
    allowedMentions: NO_MENTIONS
  });
  updateGovernanceIntake(intake.id, { last_error: null });
  return true;
}

// 事件化した候補は調査記録 (result_json) に残し、公開の再試行で読み戻す。
const isStoredElement = shape({
  element: isString,
  messageIds: arrayOf(isString),
  supportingSeats: optional(isNumber),
  reason: optional(isString)
});
const isStoredCandidate = shape({
  accusedId: isString,
  lawId: isNumber,
  offenseCode: isString,
  summary: isString,
  supportingSeats: isNumber,
  evidenceMessageIds: isStringArray,
  elementEvidence: arrayOf(isStoredElement)
});
const isStoredScreening = shape({
  failedSeats: isNumber,
  required: optional(isNumber),
  totalSeats: isNumber,
  candidates: arrayOf(isStoredCandidate)
});

function caseIdList(value: unknown, fallback: unknown[]): unknown[] {
  return Array.isArray(value) ? value : fallback;
}

// A police non-referral ends before a court thread exists.
function notReferred(record: CaseRecord | null): boolean {
  return !!record && !record.public_thread_id && record.status === 'acquitted' &&
    record.finalized_at != null && isRecord(record.verdict) && record.verdict['phase'] === 'police';
}

// Initial delivery and recovery use the same case records and the same public text.
export function reportCaseResult(guildId: string, cases: readonly CaseRecord[], omitted = 0): InvestigationOutcome {
  if (!cases.length || cases.some(c=>c.guild_id !== guildId)) throw Error('通報に対応する事件を確認できません。');
  const closed = cases.filter(notReferred).length;
  const pending = cases.some(c=>!notReferred(c) && !c.finalized_at &&
    (c.retry_after || ['filing','police_review'].includes(c.status)));
  const links = cases.flatMap(c=>c.public_thread_id ? [linkToThread(guildId,c.public_thread_id)] : []);
  const outcome = pending ? 'accepted_pending' : closed === cases.length ? 'not_referred' : 'filed';
  const heading = pending ? '確認中です。結果はこの返信に表示します。'
    : closed === cases.length ? '終了しました。裁判には進みませんでした。'
    : links.length ? '裁判所の記録を確認できます。' : '確認が終了しました。';
  return {outcome, text: [
    heading, ...links,
    closed && closed !== cases.length ? closed+'件は違反認定に必要な票が集まらず終了しました。' : null,
    omitted ? '今回の審査対象から外れた候補が'+omitted+'件あります。' : null
  ].filter(Boolean).join('\n')};
}

async function showReportResult(progress: Message | null, result: InvestigationOutcome) {
  if (!progress) return;
  const notice = reportRejectionNotice(result.outcome, result.result);
  if (notice) return publishReportRejection(progress, notice, result.text);
  await progress.edit({content:result.text.slice(0,2000),allowedMentions:NO_MENTIONS})
    .catch(()=>console.warn('通報の結果通知に失敗しました。',progress.id));
}

export async function updateRetriedMentionInvestigationMessage(guild: Guild, resultType: string, result: RetriedResult): Promise<boolean> {
  const investigation = findMentionInvestigationByResult(guild.id, resultType, result.id)
    ?? (resultType === 'case' ? findAcceptedMentionInvestigationForCase(guild.id, result.id) : null);
  if (!investigation || investigation.status !== 'accepted') return false;
  let decision: InvestigationOutcome = {outcome:'filed',text:'確認が終了しました。'};
  if (resultType === 'case') {
    const rawScreening = investigation.result['screening'];
    const screening = isStoredScreening(rawScreening) ? rawScreening : undefined;
    const caseIds = caseIdList(investigation.result['caseIds'], [result.id]);
    const cases = caseIds.map(caseById).filter((c): c is CaseRecord=>c?.guild_id === guild.id);
    if (!cases.length || cases.length !== caseIds.length) return false;
    decision = reportCaseResult(guild.id,cases,Number(investigation.result['omittedCandidates'] ?? 0));
    const published = new Set(caseIdList(investigation.result['publishedCaseIds'], []).map(String));
    const evidenceRows = listInvestigationEvidence(investigation.id, 'judicial_charge');
    for (const currentCase of cases) {
      const caseId = currentCase.id;
      if (!currentCase?.public_thread_id || published.has(String(caseId))) continue;
      const candidate = screening?.candidates?.find((entry) => (
        String(entry.accusedId) === String(currentCase.accused_id)
        && Number(entry.lawId) === Number(currentCase.law_id)
        && entry.offenseCode === currentCase.offense_code
      ));
      if (!screening || !candidate) continue;
      const evidence = evidenceRows
        .filter((entry) => candidate.evidenceMessageIds.includes(String(entry.message_id)))
        .map((entry) => ({
          messageId: String(entry.message_id), channelId: String(entry.channel_id),
          authorId: String(entry.author_id), content: entry.content,
          contentHash: entry.content_hash, occurredAt: entry.occurred_at
        }));
      await publishJudicialScreeningRecord(guild, investigation, currentCase, candidate, evidence, {
        outputs: Array.from({ length: Math.max(0, screening.totalSeats - screening.failedSeats) }),
        failedSeats: screening.failedSeats
      });
      published.add(String(caseId));
    }
    const ready = decision.outcome !== 'accepted_pending';
    updateMentionInvestigation(investigation.id, {
      result: { ...investigation.result, publishedCaseIds: [...published] },
      record_published_at: ready ? Date.now() : null
    });
    if (!ready) return false;
  }
  if (investigation.response_message_id) {
    const channel = await guild.channels.fetch(investigation.channel_id).catch(() => null);
    const response = channel?.isTextBased?.()
      ? await channel.messages.fetch(investigation.response_message_id).catch(() => null)
      : null;
    await showReportResult(response,decision);
  }
  updateMentionInvestigation(investigation.id, {
    status: 'completed', outcome: decision.outcome, last_error: null, completed_at: Date.now()
  });
  return true;
}

export async function syncPendingIntakeMessages(guild: Guild): Promise<number> {
  const governance = getGovernanceGuild(guild.id);
  const constitution = getActiveConstitution(guild.id);
  if (!governance || !constitution) return 0;
  let updatedCount = 0;
  for (const intake of listPendingGovernanceIntakes(guild.id)) {
    if (!intake.response_message_id) continue;
    const current = intake;
    const channel = await guild.channels.fetch(current.channel_id).catch(() => null);
    if (!channel?.isTextBased?.() || channel.type === ChannelType.PrivateThread) continue;
    const message = current.response_message_id ? await channel.messages.fetch(current.response_message_id).catch(() => null) : null;
    if (!message) continue;
    await message.edit({
      content: renderIntake(current),
      components: intakeButtons(current),
      allowedMentions: NO_MENTIONS
    });
    updatedCount += 1;
  }
  return updatedCount;
}

async function createPreview(message: MentionMessage, branch: string, action: string, payload: Record<string, unknown>): Promise<boolean> {
  const intake = requireRow(createGovernanceIntake({
    guildId: requireValue(message.guildId, 'サーバー内でのみ使えます。'),
    branch,
    action,
    requesterId: message.author.id,
    channelId: message.channelId,
    sourceMessageId: message.id,
    payload,
    expiresAt: Date.now() + INTAKE_TTL_MS
  }), 'intake');
  const response = await message.reply({
    content: renderIntake(intake),
    components: intakeButtons(intake),
    allowedMentions: NO_MENTIONS
  });
  updateGovernanceIntake(intake.id, { response_message_id: response.id });
  return true;
}

function reservationMessage(reservation: GovernanceReservation): string {
  const retry = reservation.retryAt ? ` <t:${Math.floor(reservation.retryAt / 1000)}:R>に空きます。` : '';
  if (reservation.reason === 'interim_protection') return `一時保全中は自分の裁判事件でだけ発言できます。${retry}`;
  if (reservation.scope === 'sanction') return `現在の判決によりAI受付が制限されています。${retry}`;
  return `AI受付の24時間回数枠に達しました (${reservation.used}/${reservation.limit})。${retry}`;
}

const CASE_STATUS_LABELS: Record<string, string> = {
  filing: '受付中', police_review: '警察が確認中', contest_window: '処分中・不服申立て可',
  defense: '答弁期間', deliberation: '審理中', approval: '執行承認待ち',
  appeal_window: '上訴受付中', appeal: '上訴審理中', execution: '執行処理中', final: '確定',
  overturned: '取消', acquitted: '責任なし', dismissed: '棄却',
  constitutional_uncertain: '違憲判断不能', unenforceable: '執行不能'
};

function caseStatusText(caseRecord: CaseRecord, guildId: string): string {
  const status = CASE_STATUS_LABELS[caseRecord.status] ?? caseRecord.status;
  const law = caseRecord.law_id ? lawById(caseRecord.law_id) : null;
  const offense = law?.provisions?.offenses?.find((entry) => entry.code === caseRecord.offense_code);
  const challenged = caseRecord.challenged_type === 'law'
    ? lawById(caseRecord.challenged_id)?.title
    : caseRecord.challenged_type === 'case'
      ? caseById(caseRecord.challenged_id)?.summary
      : null;
  return [
    `${caseRecord.kind === 'constitutional' ? '違憲審査' : '法律違反の申立て'}`,
    `状態: ${status}`,
    caseRecord.accused_id ? `被申立人: ${publicMemberLabel(caseRecord.accused_id)}` : null,
    law ? `適用法: ${law.title}` : null,
    offense?.title ? `対象となる違反: ${offense.title}` : null,
    caseRecord.challenged_type ? `違憲審査対象: ${challenged ?? (TARGET_LABELS[caseRecord.challenged_type] ?? '統治行為')}` : null,
    caseRecord.public_thread_id ? linkToThread(guildId, caseRecord.public_thread_id) : null
  ].filter(Boolean).join('\n');
}

/** service が「受理済み・公開準備は再試行」として投げた例外から事件を引く。 */
function acceptedResult(error: unknown): { resultType: unknown; resultId: unknown } | null {
  if (!isRecord(error) || !isRecord(error['accepted'])) return null;
  return { resultType: error['accepted']['resultType'], resultId: error['accepted']['resultId'] };
}

function acceptedCaseResult(error: unknown): CaseRecord | null {
  const accepted = acceptedResult(error);
  if (accepted?.resultType !== 'case') return null;
  return caseById(accepted.resultId);
}

// 席の調査は要約だけ公開する（憲法第九条8・実行規則 investigation.publicRecord）。
const PANEL_LENS_LABELS = ['textual', 'rights', 'adversarial'];

function publicRecordMode(policy: unknown): unknown {
  const investigation = isRecord(policy) ? policy['investigation'] : undefined;
  return isRecord(investigation) ? investigation['publicRecord'] : undefined;
}

function investigationLines(panel: PanelRecord, policy: unknown): string[] {
  if ((publicRecordMode(policy) ?? 'none') === 'none') return [];
  return (panel.traces ?? [])
    .flatMap(({ seat, trace }) => {
      const summary = investigationSummary(trace, {
        seat,
        lens: PANEL_LENS_LABELS[(seat - 1) % PANEL_LENS_LABELS.length] ?? null,
        maximumSteps: panel.maximumSteps ?? 0
      });
      return summary ? [summary] : [];
    });
}

const REPORT_REJECTION_REASONS: Record<string, string> = {
  not_referred: '警察の審査で違反認定に必要な票が集まりませんでした。処分はありません。',
  no_case: '事件化に必要な違反要件と公開記録の組合せを必要な票数で確認できませんでした。事件化・処分はありません。審査結果の詳細を確認し、公開記録を補える場合は対象投稿への返信で @通報 を再度実行してください。',
  invalid_evidence: '候補の証拠について、公開性・改変の有無・当事者の閲覧権限を確認できず、事件化していません。対象投稿が公開され、変更されていないことを確認してから再度通報してください。',
  needs_anchor: '通報対象の公開投稿を一つに特定できませんでした。対象にしたい投稿そのものへ返信して @通報 を実行してください。',
  failed_closed: '審査を完了できる席が必要数そろわなかったため、事件化していません。審査席の不足は違反認定ではなく、処分もありません。時間をおいて対象投稿への返信で @通報 を再度実行してください。',
  limited: '申立てが現在の制限により受け付けられませんでした。制限の表示を確認し、解除後に対象投稿への返信で @通報 を再度実行してください。'
};

function safeScreeningReason(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const reason = value.trim();
  const approvedStarts = [
    '確認した現行法に、', '前後の公開投稿を確認しても、', '審査席が対象投稿を公開記録から',
    '対象投稿が法律の施行後に', '適用候補の「', '法律 #', '審査席の支持が一致せず、',
    '審査席の見解が分かれ、', '審査席から必要数の一致した理由を得られず、'
  ];
  if (reason.length > 1000 || !approvedStarts.some(start => reason.startsWith(start)) ||
      /[\r\n<>\x60*~|_\[\]\\]|@(?!通報)|https?:|discord\.(?:com|gg)|\d{17,20}/iu.test(reason)) return null;
  return reason;
}

export function reportRejectionNotice(outcome: string, result: Record<string, unknown> = {}): string | null {
  const reason = REPORT_REJECTION_REASONS[outcome];
  if (!reason) return null;
  const declineReason = safeScreeningReason(result['declineReason']);
  const lines = [outcome === 'no_case' && declineReason
    ? `通報の確認結果: 今回は事件化せず、処分も行いません。\n${declineReason.replace("事件化はしていません。", "\n")}`
    : `通報の確認結果: ${reason}`];
  const failedSeats = Number(result['failedSeats']);
  const required = Number(result['required']);
  const totalSeats = Number(result['totalSeats']);
  if (outcome === 'failed_closed' && Number.isFinite(failedSeats) && Number.isFinite(required) && Number.isFinite(totalSeats)) {
    lines.push(`確認できた席: ${Math.max(0, totalSeats - failedSeats)}/${totalSeats}（必要数 ${required}）`);
  }
  return lines.join('\n');
}

/** Add a public reason notice without exposing model output or tagging users. */
export async function publishReportRejection(progress: Message | null, notice: string, baseContent = ''): Promise<void> {
  if (!progress) return;
  const channel = progress.channel;
  try {
    if (channel.isThread?.()) {
      await progress.edit({ content: `${baseContent}\n\n${notice}`.slice(0, 2000), allowedMentions: NO_MENTIONS });
      return;
    }
    if (channel.isTextBased?.() && !channel.isDMBased?.()
      && channel.type === ChannelType.GuildText
      && channel.guild?.roles?.everyone
      && channel.permissionsFor(channel.guild.roles.everyone)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])) {
      const thread = await progress.startThread({ name: '通報の確認理由', autoArchiveDuration: 1440, reason: '公開通報の確認理由を記録' });
      await thread.send({ content: notice, allowedMentions: NO_MENTIONS });
      await progress.edit({ content: baseContent.slice(0, 2000), allowedMentions: NO_MENTIONS });
      return;
    }
  } catch {
    // Use the original progress reply below when thread creation or posting is unavailable.
  }
  await progress.edit({ content: `${baseContent}\n\n${notice}`.slice(0, 2000), allowedMentions: NO_MENTIONS }).catch(() => {});
}

async function publishJudicialScreeningRecord(
  guild: Guild,
  investigation: MentionInvestigation,
  caseRecord: CaseRecord,
  candidate: ScreeningRecordCandidate,
  evidence: readonly { messageId: string; channelId: string }[],
  panel: PanelRecord
): Promise<boolean> {
  if (!caseRecord?.public_thread_id) return false;
  const law = lawById(candidate.lawId);
  const offense = law?.provisions?.offenses?.find((entry) => entry.code === candidate.offenseCode);
  const links = new Map(evidence.map((row, index) => [row.messageId, `[記録${index + 1}](${String(evidenceLink(guild.id, row))})`]));
  await postCourtRecord(guild, caseRecord, [
    '## AI事前審査の記録',
    `適用法: ${law?.title ?? '成立法'}`,
    `対象となる違反: ${offense?.title ?? candidate.offenseCode}`,
    `事件化を支持したAI席: ${candidate.supportingSeats}/${panel.outputs.length + panel.failedSeats}`,
    ...candidate.elementEvidence.map((entry) => (
      `- ${entry.element}（${entry.supportingSeats ?? candidate.supportingSeats}席が認定）: ${entry.messageIds.map((id) => links.get(String(id))).filter(Boolean).join('、')}`
    )),
    candidate.reasons?.length ? `事件化の理由: ${candidate.reasons.join(' / ')}` : null,
    '',
    ...investigationLines(panel, getActiveConstitution(guild.id)?.policy),
    '',
    'これは事件を開始するための審査です。有罪・処分は成立法に基づく別の司法パネルが判断します。'
  ].filter((line) => line !== null).join('\n'));
  return true;
}

const PETITION_BLOCKED = '事件申立てが制裁により停止されています。';

async function runAutomaticJudiciary(
  message: MentionMessage,
  request: string,
  anchor: SourceEvidence,
  investigation: MentionInvestigation
): Promise<InvestigationOutcome> {
  if (investigation.branch === 'judiciary' && PROCEDURAL_JUDICIARY.test(request)) {
    return {
      outcome: 'procedural_redirect',
      text: `@通報 は法律違反の通報だけを受け付けます。裁判手続はこちらから利用してください。\n${linkToThread(String(message.guildId), governanceOf(message.guildId)?.court_forum_id)}`
    };
  }
  const guild = requireValue(message.guild, 'サーバー内でのみ使えます。');
  // 通報は bot 名義の公式申立てになる。申立権を止められた本人の通報から事件を作らない。
  if (!governanceActionAllowed(guild.id, message.author.id, 'petition')) return { outcome: 'limited', text: PETITION_BLOCKED };
  const constitution = requireValue(getActiveConstitution(guild.id), '有効な憲法がありません。');
  const laws = listLaws(guild.id).filter((law) => law.status === 'active');
  const panel = await screenJudicialMention({
    guildId: guild.id, anchor,
    request: {
      messageId: message.id,
      text: request,
      authorId: message.author.id,
      targetUserIds: [anchor.authorId],
      repliedTo: { messageId: anchor.messageId, channelId: anchor.channelId, authorId: anchor.authorId }
    },
    constitution,
    activeLaws: laws,
    recentCases: listCases(guild.id, { limit: 25 }),
    panel: constitution.rules?.panels.judicialScreening,
    investigation: constitution.policy.investigation
  });
  if (panel.outputs.length < panel.required) {
    return { outcome: 'failed_closed', text: '確認を完了できませんでした。処分はありません。', result: {
      failedSeats: panel.failedSeats, required: panel.required, totalSeats: panel.outputs.length + panel.failedSeats
    } };
  }
  const candidates = panel.candidates.filter(c => c.accusedId === anchor.authorId &&
    c.evidenceMessageIds.includes(anchor.messageId) &&
    c.elementEvidence.some(e => e.messageIds.includes(anchor.messageId))).slice(0, investigationContextSettings(guild.id).caseLimit);
  if (!candidates.length) {
    const declineReason = screeningDeclineReason(panel, laws);
    if (declineReason && isAutonomousLoop(constitution)) {
      const agreed = panel.outputs
        .map((o) => !o.candidates.length && readDecline(o.decline, laws))
        .find((r) => r && (r.kind === 'no_rule' || r.kind === 'missing_element'));
      if (agreed) {
        const anchorVerified = await revalidateInvestigationEvidence({ guild }, [anchor], [anchor.authorId]);
        const promoted = anchorVerified[0]
          ? promoteRetrievedCivicSource(guild.id, {
              messageId: anchorVerified[0].messageId,
              channelId: anchorVerified[0].channelId,
              content: anchorVerified[0].content,
              occurredAt: anchorVerified[0].occurredAt,
            })
          : null;
        recordScreeningGapSignal({
          guildId: guild.id,
          declineCode: agreed.kind,
          reason: declineReason,
          evidenceSourceId: promoted?.id ?? null,
          eventKey: `${anchor.channelId}:${anchor.messageId}:${agreed.kind}`,
        });
      }
    }
    return { outcome: 'no_case', text: '確認が終了しました。今回は事件化を見送りました。',
      result: declineReason ? { declineReason } : {} };
  }
  const results: ScreenedCase[] = [];
  const storedCandidates: StoredCandidate[] = [];
  const publishedCaseIds: string[] = [];
  for (const candidate of candidates) {
    // 席が自分で取得した行だけが候補になる。完全な行はパネルの台帳から引く。
    const selected = candidate.evidenceMessageIds
      .flatMap((id) => {
        const row = panel.retrieved.get(String(id));
        return row ? [row] : [];
      });
    const evidence = await revalidateInvestigationEvidence({ guild }, selected, [candidate.accusedId]);
    if (!evidence.some(row => row.messageId === anchor.messageId && row.authorId === anchor.authorId &&
        row.channelId === anchor.channelId && row.content === anchor.content && row.occurredAt === anchor.occurredAt)) continue;
    const validIds = new Set(evidence.map((row) => row.messageId));
    if (candidate.elementEvidence.some((entry) => entry.messageIds.every((id) => !validIds.has(String(id))))) continue;
    const accused = await guild.members.fetch(candidate.accusedId).catch(() => null);
    if (!accused || accused.user?.bot) continue;
    const policeEventKey = `ai-screen:${sha256([
      guild.id,
      candidate.accusedId,
      candidate.lawId,
      candidate.offenseCode,
      ...evidence.map((row) => row.messageId).sort()
    ].join('|'))}`;
    const duplicate = findCaseByPoliceEvent(guild.id, policeEventKey);
    if (duplicate) {
      results.push({ caseRecord: duplicate, candidate, evidence, duplicate: true });
      continue;
    }
    recordInvestigationEvidence(investigation.id, evidence, 'judicial_charge');
    storedCandidates.push({
      accusedId: candidate.accusedId,
      lawId: candidate.lawId,
      offenseCode: candidate.offenseCode,
      summary: candidate.summary,
      supportingSeats: candidate.supportingSeats,
      evidenceMessageIds: evidence.map((row) => row.messageId),
      elementEvidence: candidate.elementEvidence
    });
    updateMentionInvestigation(investigation.id, {
      outcome: 'filing',
      result: { ...investigation.result, screening: {
        failedSeats: panel.failedSeats,
        required: panel.required,
        totalSeats: panel.outputs.length + panel.failedSeats,
        candidates: storedCandidates
      } }
    });
    try {
      const caseRecord = await fileCriminalCase(guild, { id: message.client.user.id }, {
        accused,
        lawId: candidate.lawId,
        offenseCode: candidate.offenseCode,
        summary: candidate.summary,
        evidences: evidence,
        eventId: message.id,
        attemptReserved: true,
        policeEventKey,
        official: true
      });
      results.push({ caseRecord, candidate, evidence, duplicate: false });
    } catch (error) {
      const accepted = acceptedCaseResult(error);
      if (!accepted) throw error;
      results.push({ caseRecord: accepted, candidate, evidence, duplicate: false, pending: true });
    }
  }
  const representative = results.find((entry) => entry.pending) ?? results[0];
  if (!representative) {
    return { outcome: 'invalid_evidence', text: '確認が終了しました。今回は事件化を見送りました。' };
  }
  for (const result of results) {
    if (!result.duplicate && !result.pending && result.caseRecord.public_thread_id) {
      await publishJudicialScreeningRecord(
        guild, investigation, result.caseRecord, result.candidate, result.evidence, panel
      );
      publishedCaseIds.push(String(result.caseRecord.id));
    }
  }
  const omittedCandidates = Math.max(0, panel.candidates.length - candidates.length);
  return {
    ...reportCaseResult(guild.id,results.map(r=>r.caseRecord),omittedCandidates),
    resultType: 'case',
    resultId: representative.caseRecord.id,
    result: {
      screening: {
        failedSeats: panel.failedSeats,
        required: panel.required,
        totalSeats: panel.outputs.length + panel.failedSeats,
        candidates: storedCandidates
      },
      caseIds: results.map((entry) => entry.caseRecord.id),
      publishedCaseIds,
      omittedCandidates
    }
  };
}

function isRetryHinted(error: unknown): boolean {
  return isRecord(error) && Boolean(error['governanceRetryHint']);
}

const SAFE_REPORT_REJECTION_ERRORS: readonly [RegExp, string][] = [
  [/botの投稿は通報対象にできません/u, '対象は bot の投稿だったため、通報対象として受理できませんでした。'],
  [/証拠メッセージが見つかりません/u, '対象の投稿を公開記録から確認できませんでした。'],
  [/証拠として保存できる本文または添付がありません/u, '対象の投稿に確認できる本文や添付がありませんでした。'],
  [/自分が閲覧できないメッセージは証拠にできません|非公開または閲覧できない投稿は証拠にできません/u, '対象の投稿を公開記録として確認できませんでした。'],
  [/通報対象の投稿者が変わりました/u, '確認中に対象の投稿者が変わったため、事件化していません。'],
  [/通報対象の投稿が変更された/u, '確認中に対象の投稿が変更されたため、事件化していません。'],
  [/別サーバーのメッセージは証拠にできません/u, '対象がこのサーバーの公開投稿ではありませんでした。'],
];

export function safeReportEvidenceRejection(error: unknown): string | null {
  const message = errorMessage(error);
  return SAFE_REPORT_REJECTION_ERRORS.find(([pattern]) => pattern.test(message))?.[1] ?? null;
}

// A long investigation still owned by this process is not a crashed job.
const activeInvestigations = new Set<number>();
async function executeAutomaticInvestigation(...args: Parameters<typeof investigateReport>): Promise<boolean> {
  const id = args[3].id;
  if (activeInvestigations.has(id)) return true;
  activeInvestigations.add(id);
  try { return await investigateReport(...args); }
  finally { activeInvestigations.delete(id); }
}

async function investigateReport(
  message: MentionMessage,
  governance: GovernanceGuild,
  request: string,
  investigation: MentionInvestigation,
  progress: Message | null
): Promise<boolean> {
  try {
    const saved = isRecord(investigation.result['sourceAnchor']) ? investigation.result['sourceAnchor'] : null;
    const expected = saved && isString(saved['messageId']) && isString(saved['channelId'])
      && isString(saved['authorId']) && isString(saved['contentHash'])
      ? { messageId: saved['messageId'], channelId: saved['channelId'], authorId: saved['authorId'], contentHash: saved['contentHash'] }
      : null;
    const anchor = await fetchSourceMessage(message, governance, expected);
    if (!anchor) {
      throw new Error('REPORT_ANCHOR_REQUIRED');
    }
    if (!expected) {
      updateMentionInvestigation(investigation.id, {
        result: {
          ...investigation.result,
          sourceAnchor: {
            messageId: anchor.messageId,
            channelId: anchor.channelId,
            authorId: anchor.authorId,
            contentHash: sha256(normalizeActivityContent(anchor.content))
          }
        }
      });
    }
    const pinned = requireRow(getMentionInvestigationBySource(message.id), '通報記録');
    const result = await runAutomaticJudiciary(message, request, anchor, pinned);
    const current = getMentionInvestigationBySource(message.id);
    const status = result.outcome === 'accepted_pending' ? 'accepted' : 'completed';
    updateMentionInvestigation(investigation.id, {
      status,
      outcome: result.outcome,
      result_type: result.resultType ?? current?.result_type ?? null,
      result_id: result.resultId === undefined ? (current?.result_id ?? null) : String(result.resultId),
      result: { ...current?.result, ...result.result },
      last_error: null,
      completed_at: status === 'completed' ? Date.now() : null
    });
    await showReportResult(progress,result);
    return true;
  } catch (error) {
    if (errorMessage(error) === 'REPORT_ANCHOR_REQUIRED'
      || /報告対象が特定できません|報告対象を一意に特定できません/.test(errorMessage(error))) {
      updateMentionInvestigation(investigation.id, {
        status: 'failed', outcome: 'needs_anchor', last_error: errorMessage(error), completed_at: Date.now()
      });
      const ambiguous = /一意に特定できません/.test(errorMessage(error));
      await publishReportRejection(progress, ambiguous
        ? '通報の確認結果: 複数の投稿が候補になり、対象を一意に決められませんでした。'
        : '通報の確認結果: 直近2分の公開投稿から対象を特定できませんでした。',
      '対象の投稿に返信して @通報 を送ってください。');
      return true;
    }
    const evidenceRejection = safeReportEvidenceRejection(error);
    if (evidenceRejection) {
      updateMentionInvestigation(investigation.id, {
        status: 'completed', outcome: 'invalid_evidence', last_error: errorMessage(error).slice(0, 500), completed_at: Date.now()
      });
      await publishReportRejection(progress, `通報の確認結果: ${evidenceRejection}`, '通報を事件化できませんでした。');
      return true;
    }
    console.error(`Governance ${investigation.branch} investigation failed:`, error);
    const current = getMentionInvestigationBySource(message.id) ?? investigation;
    const retryCount = Number(current.result['retryCount'] ?? 0) + 1;
    const retryable = isRetryHinted(error)
      || /Governance model HTTP|Governance AI is busy|fetch failed|JSON|SQLITE|DiscordAPIError/i.test(errorMessage(error));
    const willRetry = retryable && retryCount < 3;
    updateMentionInvestigation(investigation.id, {
      status: willRetry ? 'processing' : 'failed',
      outcome: willRetry ? 'retrying' : 'failed',
      result: { ...current.result, retryCount },
      last_error: errorMessage(error).slice(0, 500),
      completed_at: willRetry ? null : Date.now()
    });
    const unread = errorMessage(error) === '対象の投稿を確認できた審査席が不足しています。';
    if (willRetry) {
      await progress?.edit({content: unread ? '対象の投稿を十分に確認できませんでした。自動で再試行します。' :
        '調査中に一時的なエラーが発生しました。自動で再試行します。',
        allowedMentions:NO_MENTIONS}).catch(()=>{});
    } else {
      await publishReportRejection(progress, unread ? '再確認しても、対象投稿と関連する記録を検証できた審査担当が必要数に届きませんでした。違反の有無は判断できず、処分もありません。\n対象投稿が今も公開されている場合は、その投稿に返信して @通報 を送ってください。' : retryable
        ? '自動再試行後も調査に必要な応答を取得できませんでした。'
        : '調査処理が中断しました。違反の有無についての判断ではありません。',
        '調査を完了できませんでした。');
    }
    return true;
  }
}

export async function resumePendingMentionInvestigations(guild: Guild, now = Date.now()): Promise<number> {
  const governance = getGovernanceGuild(guild.id);
  if (!governance || governance.status !== 'active') return 0;
  let resumed = 0;
  for (const stale of listStaleMentionInvestigations(guild.id, now - 15 * 60_000, 5)) {
    if (activeInvestigations.has(stale.id)) continue;
    updateMentionInvestigation(stale.id, { outcome: 'resuming', last_error: null });
    const fetched = await guild.channels.fetch(stale.channel_id).catch(() => null);
    const channel = fetched?.isTextBased?.() ? fetched : null;
    const source = channel
      ? await channel.messages.fetch(stale.source_message_id).catch(() => null)
      : null;
    const member = await guild.members.fetch(stale.requester_id).catch(() => null);
    if (!channel || !source || !member) {
      updateMentionInvestigation(stale.id, {
        status: 'failed', outcome: 'source_unavailable',
        last_error: '元の呼びかけまたはメンバーを取得できません。', completed_at: Date.now()
      });
      continue;
    }
    if (stale.branch !== 'judiciary' || source.author.id !== stale.requester_id ||
        !roleMentioned(source, governance.judiciary_role_id) || !isRecord(stale.result['sourceAnchor'])) {
      updateMentionInvestigation(stale.id, {
        status: 'failed', outcome: 'source_unavailable',
        last_error: '中断前と同じ通報対象を確認できません。', completed_at: Date.now()
      });
      continue;
    }
    let progress = stale.response_message_id
      ? await channel.messages.fetch(stale.response_message_id).catch(() => null)
      : null;
    if (!progress) {
      progress = await source.reply({
        content: '中断したAI調査を再開しています。',
        allowedMentions: NO_MENTIONS
      }).catch(() => null);
      if (progress) updateMentionInvestigation(stale.id, { response_message_id: progress.id });
    }
    await executeAutomaticInvestigation(
      source,
      governance,
      stale.request_text,
      { ...stale, outcome: 'resuming' },
      progress
    );
    resumed += 1;
  }
  return resumed;
}

export async function handleGovernanceMention(message: MentionMessage): Promise<boolean> {
  const governance = governanceOf(message?.guildId);
  const branch = governanceMentionBranch(message, governance);
  if (!governance || !branch) return false;
  if (governance.status !== 'active') {
    await message.reply({ content: '統治機能は現在一時停止中です。', allowedMentions: NO_MENTIONS });
    return true;
  }
  const request = stripAddressMentions(message.content, governance, message.client.user?.id);
  if (branch === 'judiciary' && request && PROCEDURAL_JUDICIARY.test(request)) {
    await message.reply({
      content: `@通報 は法律違反の通報だけを受け付けます。裁判所で該当する手続を利用してください。\n${linkToThread(String(message.guildId), governance.court_forum_id)}`,
      allowedMentions: NO_MENTIONS
    });
    return true;
  }
  const effectiveRequest = request || 'この公開投稿について、成立法に違反するか審査してください。';
  if (getMentionInvestigationBySource(message.id)) return true;
  const member = message.member ?? await message.guild?.members.fetch(message.author.id).catch(() => null) ?? null;
  if (!member) {
    await message.reply({ content: 'サーバーメンバー情報を取得できません。', allowedMentions: NO_MENTIONS });
    return true;
  }
  if (!governanceActionAllowed(governance.guild_id, message.author.id, 'petition')) {
    await message.reply({content:PETITION_BLOCKED,allowedMentions:NO_MENTIONS});
    return true;
  }
  const reservation = reserveGovernanceIntakeAttempt(member, message.id);
  if (!reservation.ok) {
    await message.reply({ content: reservationMessage(reservation), allowedMentions: NO_MENTIONS });
    return true;
  }
  const investigation = requireRow(createMentionInvestigation({
    guildId: requireValue(message.guildId, 'サーバー内でのみ使えます。'),
    branch,
    requesterId: message.author.id,
    channelId: message.channelId,
    sourceMessageId: message.id,
    requestText: effectiveRequest
  }), 'mention investigation');
  if ('sendTyping' in message.channel) await message.channel.sendTyping().catch(() => {});
  const progress = await message.reply({
    content: '対象の投稿と法令を確認しています。',
    allowedMentions: NO_MENTIONS
  });
  updateMentionInvestigation(investigation.id, { response_message_id: progress.id });
  return executeAutomaticInvestigation(message, governance, effectiveRequest, investigation, progress);
}

async function executeIntake(interaction: ButtonInteraction, intake: Intake): Promise<IntakeResult> {
  const guild = requireValue(interaction.guild, 'サーバー内でのみ使えます。');
  const member = await actingMember(interaction, guild);
  const payload = intake.payload;
  if (intake.action === 'criminal_case') {
    await assertEvidenceVisibleTo(guild, payload['evidence'], [interaction.user.id, payload['accusedId']]);
    const accusedId = payload['accusedId'];
    if (typeof accusedId !== 'string') throw new Error('被申立人を確認できません。');
    const accused = await guild.members.fetch(accusedId);
    const result = await fileCriminalCase(guild, member, {
      accused,
      lawId: payload['lawId'],
      offenseCode: payload['offenseCode'],
      summary: payload['summary'],
      evidence: payload['evidence'],
      eventId: intake.source_message_id,
      attemptReserved: true
    });
    return { type: 'case', id: result.id, text: result.public_thread_id
      ? `法律違反の申立てを受理しました。\n${linkToThread(guild.id, result.public_thread_id)}`
      : '法律違反の申立てを受理し、AI判定を開始しました。処分がある場合は本人へ通知します。' };
  }
  if (intake.action === 'constitutional_challenge') {
    const result = await fileConstitutionalChallenge(guild, member, {
      targetType: payload['targetType'],
      targetId: payload['targetId'],
      reason: payload['summary'],
      eventId: intake.source_message_id,
      attemptReserved: Boolean(payload['constitutionalAttemptReserved'])
    });
    return { type: 'case', id: result.id, text: `違憲審査を受理しました。\n${linkToThread(guild.id, result.public_thread_id)}` };
  }
  if (intake.action === 'evidence') {
    const caseRecord = caseById(payload['caseId']);
    if (!caseRecord || caseRecord.guild_id !== interaction.guildId) throw new Error('事件が見つかりません。');
    await assertEvidenceVisibleTo(guild, payload['evidence'], [caseRecord.reporter_id, caseRecord.accused_id]);
    const id = await addEvidenceToCase(guild, member, caseRecord.id, payload['evidence']);
    return { type: 'evidence', id, text: '証拠を裁判記録へ追加しました。' };
  }
  if (intake.action === 'appeal') {
    const result = await appealCase(guild, member, Number(payload['caseId']), String(payload['summary'] ?? ''));
    return { type: 'appeal', id: result.id, text: '上訴を受理しました。' };
  }
  throw new Error('未対応の受付種別です。');
}

export async function handleGovernanceIntakeComponent(interaction: ButtonInteraction, intakeId: number, value: string | undefined): Promise<boolean> {
  const intake = getGovernanceIntake(intakeId);
  if (!intake || intake.guild_id !== interaction.guildId) {
    await interaction.reply({ content: '受付が見つかりません。', flags: MessageFlags.Ephemeral });
    return true;
  }
  if (intake.requester_id !== interaction.user.id) {
    await interaction.reply({ content: '発議・申立てを開始した本人だけが確定できます。', flags: MessageFlags.Ephemeral });
    return true;
  }
  if (intake.status !== 'pending' || intake.expires_at <= Date.now()) {
    await interaction.reply({ content: 'この受付は確定済み、取消済み、または期限切れです。', flags: MessageFlags.Ephemeral });
    return true;
  }
  if (value === 'cancel') {
    const updated = requireRow(updateGovernanceIntake(intake.id, { status: 'cancelled' }), 'intake');
    await interaction.update({
      content: renderIntake(updated, '本人が取り消しました。正式案件にはなっていません。'),
      components: [],
      allowedMentions: { parse: [] }
    });
    return true;
  }
  if (value !== 'confirm') {
    await interaction.reply({ content: '未対応の受付操作です。', flags: MessageFlags.Ephemeral });
    return true;
  }
  const claimed = claimGovernanceIntake(intake.id, interaction.user.id);
  if (!claimed) {
    await interaction.reply({ content: 'この受付は既に処理されています。', flags: MessageFlags.Ephemeral });
    return true;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    const result = await executeIntake(interaction, claimed);
    const completed = requireRow(updateGovernanceIntake(claimed.id, {
      status: 'completed',
      result_type: result.type,
      result_id: result.id,
      last_error: null
    }), 'intake');
    await interaction.message.edit({
      content: renderIntake(completed, result.text),
      components: [],
      allowedMentions: { parse: [] }
    }).catch(() => {});
    await interaction.editReply(result.text);
  } catch (error) {
    console.error(`Governance intake ${claimed.id} execution failed:`, error);
    const accepted = acceptedResult(error);
    if (accepted?.resultType && accepted.resultId) {
      const acceptedIntake = requireRow(updateGovernanceIntake(claimed.id, {
        status: 'completed',
        result_type: accepted.resultType,
        result_id: accepted.resultId,
        last_error: errorMessage(error).slice(0, 500)
      }), 'intake');
      await interaction.message.edit({
        content: renderIntake(acceptedIntake, '受け付けました。準備ができると公開記録に表示されます。'),
        components: [],
        allowedMentions: { parse: [] }
      }).catch(() => {});
      await interaction.editReply(errorMessage(error));
      return true;
    }
    const failed = requireRow(updateGovernanceIntake(claimed.id, { status: 'failed', last_error: errorMessage(error).slice(0, 500) }), 'intake');
    await interaction.message.edit({
      content: renderIntake(failed, '受付処理に失敗しました。重複防止のため再実行はしません。内容を直して新しく呼び出してください。'),
      components: [],
      allowedMentions: { parse: [] }
    }).catch(() => {});
    await interaction.editReply(`実行できません: ${safeError(error)}`);
  }
  return true;
}

export async function updateExpiredIntakeMessages(client: Client, intakes: readonly Intake[]): Promise<number> {
  let updated = 0;
  for (const intake of intakes) {
    if (!intake.response_message_id) continue;
    const channel = await client.channels.fetch(intake.channel_id).catch(() => null);
    if (!channel?.isTextBased?.() || channel.type === ChannelType.PrivateThread) continue;
    const message = await channel.messages.fetch(intake.response_message_id).catch(() => null);
    if (!message) continue;
    const expired = { ...intake, status: 'expired' };
    await message.edit({
      content: renderIntake(expired, '確認期限が切れました。正式案件にはなっていません。必要なら改めて呼び出してください。'),
      components: [],
      allowedMentions: NO_MENTIONS
    }).catch(() => {});
    updated += 1;
  }
  return updated;
}
