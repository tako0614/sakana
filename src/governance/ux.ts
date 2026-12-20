import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  MessageFlags,
  ModalBuilder,
  RoleSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  UserSelectMenuBuilder,
  type Guild,
  type GuildMember,
  type InteractionReplyOptions,
  type Message,
  type ModalSubmitInteraction,
  type OverwriteType,
  type TextChannel
} from 'discord.js';
import { civicRoleWarnings } from './civic-personal.js';
import { civicHourLabel } from './civic-display.js';
import { governanceCategoryName, isGovernanceOperator, parseOperationalSetting, type OperationalSettingKey } from './config.js';
import {
  createAdministrativeAct,
  civicProposalPolicy,
  civicRestrictionRoleReserved,
  getActiveConstitution,
  getCase,
  getCaseSanction,
  getConstitution,
  getWorkflowInstance,
  legalApprovalResult,
  getGovernanceGuild,
  getOperationalSetting,
  governanceNotificationStats,
  listActionFailures,
  listCaseApprovals,
  listCases,
  listLaws, getLawPublication, getStatutePublication,
  civicLawAtTime,
  listNotificationFailures,
  listPendingProposals,
  listSanctions,
  proposalVoteSummary,
  retryFailedActions,
  retryFailedNotifications,
  setOperationalSetting,
  updateGovernanceGuild,
  writeAudit
} from './db.js';
import {
  GOVERNANCE_PROCEDURE_NAME,
  GOVERNANCE_PROCEDURE_TOPIC,
  CIVIC_PROCEDURE_TOPIC, RECORDS_TOPIC,
  componentCustomId,
  createGovernanceProcedureChannel,
  ensureGovernanceCourtForum,
  ensureGovernanceOperationsThread,
  ensureGovernanceParliamentThread,
  governanceProcedureOverwrites,
  governancePermissionReport,
  postAuthorityChange,
  publicMemberLabel,
  requireCivicTextChannel,
  retireGovernanceCourtChat
} from './discord.js';
import {
  beginGovernanceNotification,
  caseApprovalNotification,
  finishGovernanceNotification,
  proposalVoteNotification,
  reconcileGovernanceNotificationMessage,
  rejectGovernanceNotification
} from './notifications.js';
import type {
  CaseRecord,
  GovernanceGuild,
  HumanAuthoritySnapshot,
  Proposal,
  Sanction,
  WorkflowContext
} from './types.js';
import { setTrustedMember } from './service.js';
import { policeProcedure } from './policy.js';
import { getCivicPolicy } from './civic-policy.js';
import { civicSentencingContext } from './civic-penalties.js';
import { validateCivicPenalLaw, readCivicStatute, seriousSentence } from './civic-sentencing.js';
import { maintainCivicJudgments } from './civic-justice.js';
import { lawSiteLink } from './lawsite.js';
import { humanAuthorityLabel } from './human-authority.js';
import { legacyExecutionBlocked } from './execution-authority.js';
import { manualExecutionDetail } from './manual-execution.js';
import {
  errorCode,
  errorMessage,
  isBoolean,
  isRecord,
  isString,
  narrowRequired,
  optional,
  requireRow,
  requireValue,
  shape,
  type ButtonRow,
  type GovernanceActionCard,
  type GovernancePanelPayload,
  type GovernanceUxInteraction,
  type OverwriteChannel,
  type RequiredOverwrite
} from './types-service.js';

const EPHEMERAL = MessageFlags.Ephemeral;
const ACTIVE_CASE_STATUSES = ['filing', 'police_review', 'contest_window', 'defense', 'deliberation', 'approval', 'appeal_window', 'appeal', 'execution'];

const requireGovernanceGuild = (guildId: string) => requireRow(getGovernanceGuild(guildId), 'governance guild');
const settingValue = (guildId: string, key: OperationalSettingKey): number => getOperationalSetting(guildId, key);

function isPresent<T>(value: T | null | undefined): value is T {
  return value !== null && value !== undefined;
}

function workflowContext(subjectType: string, subjectId: number): WorkflowContext | undefined {
  return getWorkflowInstance(subjectType, subjectId)?.context;
}

function proposalHandler(proposal: Proposal): string | null {
  if (proposal.workflow_handler) return proposal.workflow_handler;
  const constitution = getConstitution(proposal.constitution_id);
  const key = proposal.kind === 'amendment' ? 'constitutionalAmendment' : 'law';
  return constitution?.rules?.workflows[key]?.states[proposal.status]?.handler ?? null;
}

function activeProposals(guildId: string, limit = 100): Proposal[] {
  return listPendingProposals(guildId).filter((proposal) => proposalHandler(proposal) !== 'terminal').slice(0, limit);
}

function activeCases(guildId: string, statuses: readonly string[], limit: number): CaseRecord[] {
  return listCases(guildId, { statuses, limit });
}

function stateLabel(governance: GovernanceGuild): string {
  return governance.status === 'active' ? '稼働中' : '停止中';
}

function enforcementLabel(governance: GovernanceGuild): string {
  return governance.enforcement_mode === 'live' ? '実執行' : '記録のみ';
}

async function electorateLabel(guild: Guild, governance: GovernanceGuild): Promise<string> {
  if (!governance.trusted_role_id) return '未設定';
  const role = guild.roles.cache.get(governance.trusted_role_id)
    ?? await guild.roles.fetch(governance.trusted_role_id).catch(() => null);
  return role ? `「${role.name}」(<@&${role.id}>)` : 'ロール削除済み（機能停止）';
}

function activeCounts(guildId: string): { agenda: number; voting: number; cases: number } {
  const proposals = activeProposals(guildId);
  return {
    agenda: proposals.filter((proposal) => proposalHandler(proposal) !== 'public_vote').length,
    voting: proposals.filter((proposal) => proposalHandler(proposal) === 'public_vote').length,
    cases: activeCases(guildId, ACTIVE_CASE_STATUSES, 100).length
  };
}

function workflowFailures(governance: GovernanceGuild): string[] {
  return [
    ...activeProposals(governance.guild_id)
      .filter((proposal) => proposal.last_error)
      .map((proposal) => `${proposal.title}: ${proposal.last_error}`),
    ...activeCases(governance.guild_id, ACTIVE_CASE_STATUSES, 100)
      .filter((caseRecord) => caseRecord.last_error)
      .map((caseRecord) => `${caseRecord.summary}: ${caseRecord.last_error}`),
    ...(governance.session_last_error ? [`国会: ${governance.session_last_error}`] : [])
  ];
}

function overwriteBits(values: readonly bigint[] = []): bigint {
  return values.reduce((bits, value) => bits | BigInt(value), 0n);
}

export function requiredPermissionOverwritesMatch(channel: Partial<OverwriteChannel>, expected: readonly RequiredOverwrite[]): boolean {
  const current = channel.permissionOverwrites?.cache;
  if (!current) return false;
  return expected.every((entry) => {
    const overwrite = current.get(entry.id);
    return overwrite
      && (entry.type === undefined || overwrite.type === entry.type)
      && (entry.allow ?? []).every((permission) => overwrite.allow.has(permission) && !overwrite.deny.has(permission))
      && (entry.deny ?? []).every((permission) => overwrite.deny.has(permission) && !overwrite.allow.has(permission));
  });
}

export async function reconcileRequiredPermissionOverwrites(channel: OverwriteChannel, expected: readonly RequiredOverwrite[], reason: string): Promise<void> {
  const merged = new Map<string, { id: string; type: OverwriteType | undefined; allow: bigint; deny: bigint }>(
    [...channel.permissionOverwrites.cache.values()].map((overwrite) => [overwrite.id, {
    id: overwrite.id,
    type: overwrite.type,
    allow: overwrite.allow.bitfield,
    deny: overwrite.deny.bitfield
  }]));
  for (const entry of expected) {
    const current = merged.get(entry.id) ?? { id: entry.id, type: entry.type, allow: 0n, deny: 0n };
    const requiredAllow = overwriteBits(entry.allow ?? []);
    const requiredDeny = overwriteBits(entry.deny ?? []);
    merged.set(entry.id, {
      id: entry.id,
      type: entry.type ?? current.type,
      allow: (current.allow | requiredAllow) & ~requiredDeny,
      deny: (current.deny | requiredDeny) & ~requiredAllow
    });
  }
  // Appeal roleやサーバー独自のoverwriteを残したまま、公開性に必要なbitだけを補正する。
  await channel.permissionOverwrites.set([...merged.values()], reason);
}

function componentsMatch(message: Message, expected: readonly ButtonRow[]): boolean {
  const currentJson = message.components.map((row) => row.toJSON());
  const expectedJson = expected.map((row) => row.toJSON());
  return JSON.stringify(currentJson) === JSON.stringify(expectedJson);
}

function operationsComponents(governance: GovernanceGuild): ButtonRow[] {
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId('gov:admin:toggle_state')
        .setLabel(governance.status === 'active' ? '受付を一時停止' : '受付を再開')
        .setStyle(governance.status === 'active' ? ButtonStyle.Danger : ButtonStyle.Success),
      new ButtonBuilder().setCustomId('gov:admin:enforcement')
        .setLabel(governance.enforcement_mode === 'live' ? '実執行を停止' : '実執行を診断')
        .setStyle(governance.enforcement_mode === 'live' ? ButtonStyle.Secondary : ButtonStyle.Danger),
      new ButtonBuilder().setCustomId('gov:admin:settings').setLabel('AI利用上限').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('gov:admin:investigation').setLabel('AI調査範囲').setStyle(ButtonStyle.Primary),
    ),
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId('gov:admin:parliament_now').setLabel('国会を開く').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('gov:admin:electorate').setLabel('特別有権者を設定').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('gov:admin:notifications').setLabel('通知上限').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId('gov:admin:recovery').setLabel('診断・復旧').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setLabel(governance.records_channel_id ? '投票を開く' : '公開手続を開く').setStyle(ButtonStyle.Link)
        .setURL(`https://discord.com/channels/${governance.guild_id}/${governance.procedure_channel_id}`)
    )
  ];
}

export async function renderGovernanceOperationsPanel(guild: Guild, governance: GovernanceGuild): Promise<GovernancePanelPayload> {
  const constitution = getActiveConstitution(guild.id);
  const policy = constitution?.policy;
  const civic = getCivicPolicy(constitution);
  const permissions = governancePermissionReport(guild, Boolean(civic));
  const failures = listActionFailures(guild.id);
  const workflows = workflowFailures(governance);
  const counts = activeCounts(guild.id);
  const electorate = await electorateLabel(guild, governance);
  const electorateName = governance.trusted_role_id
    ? (guild.roles.cache.get(governance.trusted_role_id)?.name ?? '特別有権者')
    : '特別有権者';
  const notificationStats = governanceNotificationStats(guild.id);
  return {
    content: [
      `# ${guild.name} Bot技術運用`,
      '',
      'この画面は `/governance` を実行した運営者だけに表示されています。投票・承認などの統治手続は公開チャンネルで行います。',
      '',
      `状態: **${stateLabel(governance)}** / 執行: **${enforcementLabel(governance)}${civic ? '・市民手続' : ''}**`,
      `憲法: v${constitution?.version ?? '?'} / 議題 ${counts.agenda}件 / 投票中 ${counts.voting}件 / 事件 ${counts.cases}件`,
      `Bot権限: ${permissions.ok ? 'OK' : `不足: ${permissions.missing.join('、')}`}`,
      `失敗した処理: ${failures.length + workflows.length}件`,
      ...(civic ? [
        civic.observerRoleId ? `通常法の採決は <@&${civic.observerRoleId}> の人が対象です。名簿は採決ごとに固定します。`
          : '通常法の採決は全体投票です。特別有権者の拒否条件を適用します。',
        '投票方式や専用ロールの変更は `/governance-civic` で提案できます。'
      ] : []),
      `特別有権者: ${electorate}`,
      `国会(${policy?.autonomous ? '法律で規定' : '憲法で規定'}): ${(policy?.legislation.sessionIntervalMilliseconds ?? 0) / 3_600_000}時間ごと / ${constitution?.rules?.$schema === 'sakana.legal-system/v2' && constitution.rules.parliament.openDiscussion ? '議題数の上限なし・同時採決は最大'+civic?.maxBallots+'案' : '1回 '+(policy?.legislation.agendaLimit ?? '?')+'議題'}${policy?.autonomous ? '' : ` / 継続審議 ${policy?.legislation.maximumDeferrals ?? '?'}回`} / 自律起案 ${policy?.legislation.logScan ? '有効' : '無効'}${governance.last_session_at ? ` / 前回 <t:${Math.floor(Number(governance.last_session_at) / 1000)}:R>` : ''}`,
      `AI受付: 一般 ${String(settingValue(guild.id, 'general_daily_calls'))}回/日 / ${electorateName} ${String(settingValue(guild.id, 'trusted_daily_calls'))}回/日`,
      `AI調査: 既定の遡り ${settingValue(guild.id, 'investigation_lookback_days')}日 / 最大事件 ${settingValue(guild.id, 'investigation_case_limit')}件`,
      `通知上限: 全体 ${String(settingValue(guild.id, 'notification_everyone_daily_limit'))}回 / ${electorateName} ${String(settingValue(guild.id, 'notification_trusted_daily_limit'))}回 / 当事者1人 ${String(settingValue(guild.id, 'notification_user_daily_limit'))}回（各24時間）`,
      `通知実績（24時間）: 送信 ${notificationStats.delivered} / 上限・権限で抑制 ${notificationStats.suppressed} / 失敗 ${notificationStats.failed}`,
      '',
      governance.records_channel_id ? `記録 <#${governance.records_channel_id}>　投票 <#${governance.procedure_channel_id}>` : `公開手続: <#${governance.procedure_channel_id}>`,
      'ここで変更できるのはBotの運用値だけです。統治の条件を変えるには、根拠となる憲法・法律の改正手続が必要です。'
    ].join('\n').slice(0, 1_900),
    components: operationsComponents(governance),
    allowedMentions: { parse: [] }
  };
}

function safeLabel(value: unknown, maximum = 60): string {
  return String(value ?? '').replace(/[\[\]()*_`]/g, '').replace(/\s+/g, ' ').trim().slice(0, maximum);
}

function deadline(value: unknown, prefix = '締切'): string {
  return value ? ` / ${prefix} <t:${Math.floor(Number(value) / 1000)}:R>` : '';
}

function procedureComponents(governance: GovernanceGuild, supportsImmediateReview: boolean): ButtonRow[] {
  const link = (label: string, channelId: string) => new ButtonBuilder().setLabel(label).setStyle(ButtonStyle.Link)
    .setURL(`https://discord.com/channels/${governance.guild_id}/${channelId}`);
  const lawSite = lawSiteLink(governance.guild_id);
  if (governance.records_channel_id) {
    const pages = [link('法案・審議',governance.parliament_forum_id),link('裁判所',governance.court_forum_id),
      governance.guild_id === '1255359848644608035' ? null : link('投票',governance.procedure_channel_id),
      lawSite ? new ButtonBuilder().setLabel('法令集').setStyle(ButtonStyle.Link).setURL(lawSite) : null].filter(isPresent);
    const records = [governance.parliament_thread_id ? link('国会記録',governance.parliament_thread_id) : null,
      governance.enforcement_thread_id ? link('執行記録',governance.enforcement_thread_id) : null,
      governance.operations_thread_id ? link('運営変更',governance.operations_thread_id) : null,
      new ButtonBuilder().setCustomId('gov:contest_list:0').setLabel('自分の事件').setStyle(ButtonStyle.Secondary)].filter(isPresent);
    return [new ActionRowBuilder<ButtonBuilder>().addComponents(...pages),new ActionRowBuilder<ButtonBuilder>().addComponents(...records)];
  }
  const destinations = [
    link('議会', governance.parliament_forum_id),
    link('裁判所', governance.court_forum_id),
    lawSite ? new ButtonBuilder().setLabel('法令集').setStyle(ButtonStyle.Link).setURL(lawSite) : null,
    // 国会がいつ開かれて何を決めたかは、議題スレを個別に見なくても追えるようにする。
    governance.parliament_thread_id ? link('国会記録', governance.parliament_thread_id) : null,
    governance.operations_thread_id ? link('運営変更', governance.operations_thread_id) : null
  ].filter(isPresent);
  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(...destinations),
    supportsImmediateReview ? new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId('gov:contest_list:0').setLabel('自分が受けた処分を確認').setStyle(ButtonStyle.Primary)
    ) : null
  ].filter(isPresent);
}

function actionLink(guildId: string, channelId: unknown, label: string): ButtonBuilder {
  return new ButtonBuilder().setLabel(label).setStyle(ButtonStyle.Link)
    .setURL(`https://discord.com/channels/${guildId}/${String(channelId)}`);
}

function vetoOf(period: { veto?: HumanAuthoritySnapshot | null } | null | undefined): HumanAuthoritySnapshot | null {
  return period?.veto ?? null;
}

function voteActionComponents(guildId: string, proposal: Proposal): ButtonRow[] {
  const veto = vetoOf(workflowContext('proposal', proposal.id)?.publicVote);
  return [new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`gov:vote:${proposal.id}:yes`).setLabel('賛成').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`gov:vote:${proposal.id}:no`).setLabel('反対').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId(`gov:vote:${proposal.id}:abstain`).setLabel('棄権').setStyle(ButtonStyle.Secondary),
    ...(veto ? [new ButtonBuilder().setCustomId(`gov:veto:${proposal.id}:proposal`).setLabel('拒否権を行使').setStyle(ButtonStyle.Danger)] : []),
    actionLink(guildId, proposal.forum_thread_id, '本文・議論')
  )];
}

function approvalActionComponents(guildId: string, caseRecord: CaseRecord): ButtonRow[] {
  const veto = vetoOf(workflowContext('case', caseRecord.id)?.approval);
  return [new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(`gov:approve:${caseRecord.id}:approve`).setLabel('執行承認').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`gov:approve:${caseRecord.id}:reject`).setLabel('承認しない').setStyle(ButtonStyle.Danger),
    ...(veto ? [new ButtonBuilder().setCustomId(`gov:veto:${caseRecord.id}:case`).setLabel('拒否権を行使').setStyle(ButtonStyle.Danger)] : []),
    actionLink(guildId, caseRecord.public_thread_id, '判決記録')
  )];
}

const SANCTION_NAMES: Record<string, string> = {
  warning: '警告', restriction: '機能制限', timeout: 'タイムアウト', kick: 'キック', ban: 'BAN'
};

function sanctionName(sanction: Pick<Sanction, 'type' | 'duration_seconds'> | null | undefined): string {
  const name = (sanction ? SANCTION_NAMES[sanction.type] : undefined) ?? '処分';
  if (!sanction?.duration_seconds) return name;
  const seconds = Number(sanction.duration_seconds);
  if (seconds % 86_400 === 0) return `${name} ${seconds / 86_400}日`;
  if (seconds % 3_600 === 0) return `${name} ${seconds / 3_600}時間`;
  return `${name} ${Math.ceil(seconds / 60)}分`;
}

export function renderProposalVoteAction(guild: Guild, proposal: Proposal): GovernanceActionCard {
  const summary = proposalVoteSummary(proposal.id);
  const notification = proposalVoteNotification(guild, proposal);
  const veto = vetoOf(workflowContext('proposal', proposal.id)?.publicVote);
  return {
    key: `vote:${proposal.id}`,
    notification,
    content: [
      ...(civicProposalPolicy(proposal)?.voteMode === 'all' ? [] : [notification.mention]),
      `**${safeLabel(proposal.title, 180)}**`,
      `対象: ${proposal.vote_scope === 'all' ? '全員' : '特別有権者'}${deadline(proposal.stage_ends_at)}`,
      `現在: 賛成 ${summary.yes} / 反対 ${summary.no} / 棄権 ${summary.abstain}`,
      ...(veto ? [`拒否権: ${humanAuthorityLabel(veto)} / 行使 ${summary.vetoCount}/${String(veto.required)}人。拒否期間の満了まで早期成立しません。`] : []),
      '下のボタンから記名投票できます。選び直すと票が更新されます。'
    ].join('\n').slice(0, 1_900),
    components: voteActionComponents(guild.id, proposal),
    allowedMentions: { parse: [] }
  };
}

export function renderCaseApprovalAction(guild: Guild, caseRecord: CaseRecord): GovernanceActionCard {
  const sanction = requireValue(getCaseSanction(caseRecord.id), '事件の刑がありません。');
  const approval = workflowContext('case', caseRecord.id)?.approval;
  const approved = approval
    ? legalApprovalResult(caseRecord.id).approvals
    : listCaseApprovals(caseRecord.id).filter((entry) => entry.decision === 'approve').length;
  const notification = caseApprovalNotification(guild, caseRecord, sanction);
  return {
    key: `approve:${caseRecord.id}`,
    notification,
    content: [
      notification.mention,
      `**${safeLabel(caseRecord.summary, 180)}**`,
      approval ? `承認者: ${humanAuthorityLabel(approval.authority ?? approval)} / 承認期限: <t:${Math.floor(approval.deadline / 1000)}:F>${Number(approval.rejectVotes) > 0 ? ` / 拒否 ${approval.rejectVotes}票で中止` : ''}` : null,
      approval?.veto ? `拒否権: ${humanAuthorityLabel(approval.veto)}の${approval.veto.required}人。拒否期間の満了まで執行しません。` : null,
      caseRecord.accused_id ? `対象: ${publicMemberLabel(caseRecord.accused_id)}` : null,
      `処分: ${sanctionName(sanction)} / 承認 ${approved}/${sanction.required_approvals}人`,
      `${approval ? '開始時に承認資格を満たした構成員' : '特別有権者'}は下のボタンから記名で判断します。被申立人と申立人は承認できません。`
    ].filter(Boolean).join('\n').slice(0, 1_900),
    components: approvalActionComponents(guild.id, caseRecord),
    allowedMentions: { parse: [] }
  };
}

// 管理者による手動執行の依頼 (execution_detail.manualRequest)。
const isManualRequest = shape({ kind: isString, key: isString, priorExecutionReported: optional(isBoolean) });

function manualRequestOf(sanction: Sanction) {
  return narrowRequired(manualExecutionDetail(sanction)['manualRequest'], isManualRequest, 'manual execution request');
}

export function renderGovernanceActionCards(guild: Guild): GovernanceActionCard[] {
  const proposals = listPendingProposals(guild.id)
    .filter((proposal) => proposalHandler(proposal) === 'public_vote' && proposal.forum_thread_id
      && !civicProposalPolicy(proposal));
  const approvals = activeCases(guild.id, ['approval'], 100)
    .filter((caseRecord) => caseRecord.public_thread_id && getCaseSanction(caseRecord.id) && !legacyExecutionBlocked(caseRecord));
  return [
    ...proposals.map((proposal) => renderProposalVoteAction(guild, proposal)),
    ...approvals.map((caseRecord) => renderCaseApprovalAction(guild, caseRecord)),
    ...listSanctions(guild.id, ['pending_manual_execution', 'pending_manual_reversal']).map((sanction): GovernanceActionCard => {
      const request = manualRequestOf(sanction);
      const execute = request.kind === 'execute';
      const record = getCase(sanction.case_id);
      const blocked = execute && (!record || legacyExecutionBlocked(record));
      const buttons = blocked ? [] : [new ButtonBuilder().setCustomId(`gov:manual:${sanction.id}:${request.key}-done`)
        .setLabel(execute ? '執行完了' : '取消への対応完了').setStyle(ButtonStyle.Success)];
      if ((!execute || blocked) && !request.priorExecutionReported) buttons.push(new ButtonBuilder()
        .setCustomId(`gov:manual:${sanction.id}:${request.key}-not_executed`).setLabel('未執行のまま取消').setStyle(ButtonStyle.Secondary));
      return { key: `manual:${sanction.id}`, content: [
        `## C-${sanction.case_id} / ${blocked ? '旧方式の執行停止' : execute ? '管理者の執行待ち' : '管理者の取消対応待ち'}`,
        `対象: ${publicMemberLabel(sanction.user_id)} / 処分: ${sanctionName(sanction)}`,
        blocked ? '制度が変更されました。新たな処分は行わず、未執行の場合だけ取消を記録してください。'
          : execute ? '管理者がDiscordで手動執行した後、「執行完了」を押してください。'
          : sanction.type === 'ban' ? '管理者がDiscordでBANを解除した後、対応完了を押してください。'
            : '管理者が取消を本人へ伝え、再参加を案内した後、対応完了を押してください。',
        'ボタンは管理者の完了報告を記録します。'
      ].join('\n'), components: buttons.length ? [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons)] : [], allowedMentions: { parse: [] } };
    })
  ];
}

function actionCardKey(message: Message): string | null {
  if (message.content?.startsWith('[civic-all:')) return null;
  for (const row of message.components ?? []) {
    const components: unknown[] = isRecord(row) && Array.isArray(row['components']) ? row['components'] : [];
    for (const component of components) {
      const match = componentCustomId(component).match(/^gov:(vote|approve|manual):(\d+):/);
      if (match) return `${match[1]}:${match[2]}`;
    }
  }
  return null;
}

export async function syncGovernanceActionCards(guild: Guild, channel: TextChannel): Promise<number> {
  const expected = renderGovernanceActionCards(guild);
  const activeKeys = new Set(expected.map((card) => card.key));
  const recent = await channel.messages.fetch({ limit: 100 });
  const existing = new Map<string, Message[]>();
  for (const message of recent?.values?.() ?? []) {
    if (message.author.id !== guild.client.user.id) continue;
    const key = actionCardKey(message);
    if (!key) continue;
    const messages = existing.get(key) ?? [];
    existing.set(key, messages);
    messages.push(message);
  }
  for (const card of expected) {
    const messages = existing.get(card.key) ?? [];
    const message = messages.shift() ?? null;
    const { key: _key, notification, ...payload } = card;
    if (!message) {
      // 通知を送ると決まったときだけ、その通知が許す相手 (全員・1ロール・1人) を mention させる。
      const delivery = notification ? beginGovernanceNotification(guild, notification) : null;
      try {
        const sent = await channel.send({
          ...payload,
          allowedMentions: delivery?.allowedMentions ?? { parse: [] }
        });
        if (notification && delivery) finishGovernanceNotification(notification, sent);
      } catch (error) {
        if (notification && delivery) rejectGovernanceNotification(notification, error);
        throw error;
      }
    } else {
      if (notification) reconcileGovernanceNotificationMessage(notification, message);
      const editPayload = { ...payload, allowedMentions: { parse: [] } };
      if (message.content !== editPayload.content || !componentsMatch(message, editPayload.components)) {
        await message.edit(editPayload);
      }
    }
    for (const duplicate of messages) await duplicate.delete().catch(() => {});
    existing.delete(card.key);
  }
  for (const [key, messages] of existing) {
    if (activeKeys.has(key)) continue;
    for (const message of messages) await message.delete().catch(() => {});
  }
  return expected.length;
}

function studioLawIndex(guildId: string): string[] {
  const now = Date.now();
  const lines: string[] = [];
  for (const law of listLaws(guildId, { activeOnly: true, limit: 10000 }).sort((a,b) => a.id - b.id)) {
    if (!law.published_at || law.published_at > now || law.effective_at > now || (law.ended_at && law.ended_at <= now)) continue;
    const publication = getStatutePublication(guildId, 'law', law.id);
    if (publication?.content_hash !== law.content_hash) continue;
    const title = law.title.replace(/[\[\]()<>*_`~@\n\r]/g, '').slice(0, 60);
    // A promulgation receipt survives removal of the original Discord notice.
    const web = getLawPublication(guildId, 'law', law.id);
    const url = web
      ? web.content_hash === law.content_hash && web.publication_status === '現行法'
        ? lawSiteLink(guildId, law.id) : null
      : 'https://discord.com/channels/' + guildId + '/' + publication.forum_thread_id + '/' + publication.forum_message_id;
    const entry = url ? '・[' + title + '](<' + url + '>)' : '・' + title;
    if (lines.join('\n').length + entry.length > 1550) {
      lines.push('ほかの法令は法令集で確認できます。');
      break;
    }
    lines.push(entry);
  }
  return lines.length ? ['', '### 現行法', ...lines] : [];
}

export async function renderGovernanceProcedureHub(guild: Guild, governance: GovernanceGuild): Promise<GovernancePanelPayload> {
  const constitution = getActiveConstitution(guild.id);
  const civic = getCivicPolicy(constitution);
  const supportsImmediateReview = Boolean(policeProcedure(constitution?.policy));

  if (governance.records_channel_id) {
    if (governance.guild_id === '1255359848644608035') {
      const report = governance.judiciary_role_id ? `<@&${governance.judiciary_role_id}>` : '@通報';
      return {
        content: [
          '# 記録',
          `相談・提案　<#${governance.parliament_forum_id}>`,
          `違反の通報　その場で ${report}。投稿を指定するには返信で。`,
          `上訴・違憲審査　<#${governance.court_forum_id}>`,
          ...studioLawIndex(guild.id),
        ].join('\n'),
        components: procedureComponents(governance, supportsImmediateReview),
        allowedMentions: { parse: [] },
      };
    }
    return {
      content: ['# 記録', `法案の内容・意見交換は <#${governance.parliament_forum_id}>、採決は <#${governance.procedure_channel_id}> へ。`,
        `違反を見たら、その場で ${governance.judiciary_role_id ? `<@&${governance.judiciary_role_id}>` : '@通報'}。投稿を指定するときは返信してください。`,
        `上訴・違憲審査は <#${governance.court_forum_id}> へ。`].join('\n'),
      components: procedureComponents(governance, supportsImmediateReview),
      allowedMentions: { parse: [] }
    };
  }
  if (civic) {
    return {
      content: [
        `# ${guild.name} 手続`,
        '**投票・承認**　下の案件から選んでください。',
        civic.voteMode === 'observer'
          ? `通常法は <@&${civic.observerRoleId}> のみ投票できます。反対が賛成を上回った場合だけ拒否されます。`
          : '通常法は全体投票です。賛成率・定足数・特別有権者の拒否条件が適用されます。',
        `**相談・提案**　<#${governance.parliament_forum_id}> へ。`,
        `違反の通報は <@&${governance.judiciary_role_id}>、上訴・違憲審査は <#${governance.court_forum_id}> へ。`
      ].join('\n'),
      components: procedureComponents(governance, supportsImmediateReview),
      allowedMentions: { parse: [] }
    };
  }

  const proposals = listPendingProposals(guild.id);
  const voting = proposals.filter((p) => proposalHandler(p) === 'public_vote' && (!civicProposalPolicy(p)
    || (p.workflow_context.publicVote?.announced && !p.workflow_context.publicVote.closed)));
  const agenda = proposals.filter((p) => !voting.includes(p));
  const approvals = activeCases(guild.id, ['approval'], 20).filter((record) => !legacyExecutionBlocked(record));
  const policy = constitution?.policy;
  const intervalMs = policy?.legislation.sessionIntervalMilliseconds ?? 0;
  const nextAt = governance.last_session_at ? Number(governance.last_session_at) + intervalMs : null;
  return {
    content: [
      `# ${guild.name} 手続`,
      '',
      `法律にしたいことは <#${governance.parliament_forum_id}> へ投稿してください。違反の通報は <@&${governance.judiciary_role_id}>、上訴・違憲審査は <#${governance.court_forum_id}> へ。`,
      `国会は${Math.round(intervalMs / 3_600_000)}時間ごとに開きます。${nextAt ? `次回: <t:${Math.floor(nextAt / 1000)}:R>` : '次回: まもなく'}`,
      '投票と執行承認が始まると、この下に操作カードが出ます。',
      policy?.autonomous ? 'AIが調査・起草・審査・修正を進めます。人間の投票・承認が必要な段階と成立条件は、憲法と法律に従います。' : null,
      '',
      `議題 ${agenda.length}件 / いま操作できる案件: 投票 ${voting.length}件 / 承認 ${approvals.length}件`
    ].filter(Boolean).join('\n').slice(0, 1_900),
    components: procedureComponents(governance, supportsImmediateReview),
    allowedMentions: { parse: [] }
  };
}

async function fetchTrackedMessage(channel: TextChannel, id: string, prefixes: string[], split: boolean): Promise<Message | null> {
  const matches = (message: Message) => message.author.id === channel.client.user.id
    && prefixes.includes(message.content.split('\n', 1)[0] ?? '');
  if (id) {
    const message = await channel.messages.fetch({ message: id, force: true }).catch((error: unknown) => {
      if (errorCode(error) === 10008) return null; // Only Unknown Message proves deletion.
      throw error;
    });
    if (message && message.author.id === channel.client.user.id) {
      if (split && (message.channelId !== channel.id || message.guildId !== channel.guildId || message.id !== id || !matches(message))) {
        throw new Error('記録の案内メッセージを確認してください。');
      }
      return message;
    }
  }
  const recent = await channel.messages.fetch({ limit: 50 });
  return recent.find(message => matches(message) && (!split || (message.channelId === channel.id && message.guildId === channel.guildId))) ?? null;
}

export async function ensureGovernanceUx(
  guild: Guild,
  governance = getGovernanceGuild(guild.id)
): Promise<{ governance: GovernanceGuild; procedure: TextChannel; procedureMessage: Message }> {
  if (!governance) throw new Error('統治機能が初期化されていません。');
  let current = governance;
  const category = current.category_id ? await guild.channels.fetch(current.category_id).catch(() => null) : null;
  if (!category || category.type !== ChannelType.GuildCategory) throw new Error('統治カテゴリが見つかりません。');
  const split = !!current.records_channel_id;
  const topic = split ? CIVIC_PROCEDURE_TOPIC : GOVERNANCE_PROCEDURE_TOPIC;
  const name = split ? '投票' : GOVERNANCE_PROCEDURE_NAME;
  let procedure: TextChannel;
  let records: TextChannel;
  if (current.records_channel_id) {
    if (current.guild_id !== guild.id || category.guildId !== guild.id || category.id !== current.category_id
      || !current.procedure_channel_id || current.records_channel_id === current.procedure_channel_id
      || [current.records_channel_id, current.procedure_channel_id].includes(current.court_chat_channel_id)) {
      throw new Error('記録と投票のチャンネル設定を確認してください。');
    }
    procedure = requireCivicTextChannel(guild, await guild.channels.fetch(current.procedure_channel_id, { force: true }),
      current.procedure_channel_id, category.id, '投票');
    records = requireCivicTextChannel(guild, await guild.channels.fetch(current.records_channel_id, { force: true }),
      current.records_channel_id, category.id, '記録');
    if (records.topic !== RECORDS_TOPIC) await records.setTopic(RECORDS_TOPIC, '記録チャンネルの説明を同期');
  } else {
    const existing = current.procedure_channel_id ? await guild.channels.fetch(current.procedure_channel_id).catch(() => null) : null;
    procedure = existing?.type === ChannelType.GuildText ? existing : await createGovernanceProcedureChannel(guild, category.id, topic);
    records = procedure;
  }
  const oldCategoryName = `${guild.name}`.slice(0, 89) + ' Governance';
  if (category.name === oldCategoryName) await category.setName(governanceCategoryName(guild.name), '統治UXの既定名へ移行');

  await retireGovernanceCourtChat(guild, current);
  const court = await ensureGovernanceCourtForum(guild, current);
  if (current.court_chat_channel_id !== court.id) {
    current = requireRow(updateGovernanceGuild(guild.id, { court_chat_channel_id: court.id }), 'governance guild');
  }

  if (procedure.name !== name) {
    await procedure.setName(name, '公開手続の名称を同期');
  }
  if (procedure.topic !== topic) {
    await procedure.setTopic(topic, '統治手続の説明を同期');
  }
  const procedureOverwrites = governanceProcedureOverwrites(guild);
  if (!split && !requiredPermissionOverwritesMatch(procedure, procedureOverwrites)) {
    await reconcileRequiredPermissionOverwrites(procedure, procedureOverwrites, '手続を公開読み取り専用に同期');
  }

  const siblings = [...guild.channels.cache.values()]
    .flatMap((channel) => (channel.parentId === category.id && 'position' in channel ? [channel.position] : []));
  const firstPosition = Math.min(...siblings);
  if (Number.isFinite(firstPosition) && records.position !== firstPosition) {
    await records.setPosition(firstPosition, { reason: '記録をカテゴリ先頭へ移動' });
  }

  if (procedure.id !== current.procedure_channel_id) {
    current = requireRow(updateGovernanceGuild(guild.id, { procedure_channel_id: procedure.id }), 'governance guild');
  }
  let procedureMessage = await fetchTrackedMessage(records, current.procedure_message_id,
    split ? ['# 記録'] : [`# ${guild.name} 手続`, `# ${guild.name} 進行中`], split);
  if (!procedureMessage) procedureMessage = await records.send(await renderGovernanceProcedureHub(guild, current));
  if (procedureMessage.id !== current.procedure_message_id) {
    current = requireRow(updateGovernanceGuild(guild.id, { procedure_message_id: procedureMessage.id }), 'governance guild');
  }
  // In the studio, the first actual record creates its thread. Keep other setups eager.
  const lazyRecords = split && guild.id === '1255359848644608035';
  if (!lazyRecords || current.operations_thread_id) {
    await ensureGovernanceOperationsThread(guild, current, procedureMessage);
  }
  if (!lazyRecords || current.parliament_thread_id) {
    await ensureGovernanceParliamentThread(guild, requireGovernanceGuild(guild.id), procedureMessage)
      .catch((error: unknown) => console.error('国会記録スレを作れませんでした:', errorMessage(error)));
  }
  current = requireGovernanceGuild(guild.id);
  const dashboard = await renderGovernanceProcedureHub(guild, current);
  if (procedureMessage.content !== dashboard.content || !componentsMatch(procedureMessage, dashboard.components)) {
    await procedureMessage.edit(dashboard);
  }
  await syncGovernanceActionCards(guild, procedure);
  return { governance: current, procedure, procedureMessage };
}

async function refreshDashboard(interaction: GovernanceUxInteraction, guild: Guild) {
  const ux = await ensureGovernanceUx(guild, getGovernanceGuild(guild.id));
  if (interaction.message?.content?.startsWith(`# ${guild.name} Bot技術運用`)) {
    await interaction.message.edit(await renderGovernanceOperationsPanel(guild, ux.governance)).catch(() => {});
  }
  return ux;
}

function requireOperator(interaction: GovernanceUxInteraction): void {
  if (!isGovernanceOperator(interaction.member)) throw new Error('この操作はサーバーownerまたは設定済み運営者だけが実行できます。');
}

function requireOwner(interaction: GovernanceUxInteraction, guild: Guild): void {
  if (interaction.user.id !== guild.ownerId) throw new Error('特別有権者を変更できるのはサーバーownerだけです。');
}

function settingInput(id: string, label: string, value: unknown): ActionRowBuilder<TextInputBuilder> {
  return new ActionRowBuilder<TextInputBuilder>().addComponents(new TextInputBuilder()
    .setCustomId(id).setLabel(label).setStyle(TextInputStyle.Short).setRequired(true).setValue(String(value)));
}

function settingsModal(guildId: string): ModalBuilder {
  return new ModalBuilder()
    .setCustomId('gov:admin_modal:settings')
    .setTitle('AI利用上限')
    .addComponents(
      settingInput('general_daily_calls', '一般参加者のAI受付回数/日', settingValue(guildId, 'general_daily_calls')),
      settingInput('trusted_daily_calls', '特別有権者のAI受付回数/日', settingValue(guildId, 'trusted_daily_calls')),
      settingInput('investigation_case_limit', '一度に開始する事件数（最大10）', settingValue(guildId, 'investigation_case_limit'))
    );
}

function investigationSettingsModal(guildId: string): ModalBuilder {
  return new ModalBuilder()
    .setCustomId('gov:admin_modal:investigation')
    .setTitle('AI調査範囲')
    .addComponents(
      settingInput('investigation_lookback_days', '席が既定で遡る日数（最大90）', settingValue(guildId, 'investigation_lookback_days')),
      settingInput('investigation_case_limit', '1回の通報で事件化する上限（最大10）', settingValue(guildId, 'investigation_case_limit'))
    );
}

function notificationSettingsModal(guildId: string): ModalBuilder {
  return new ModalBuilder()
    .setCustomId('gov:admin_modal:notifications')
    .setTitle('通知上限（24時間）')
    .addComponents(
      settingInput('notification_everyone_daily_limit', '全体通知（0で停止・最大10）', settingValue(guildId, 'notification_everyone_daily_limit')),
      settingInput('notification_trusted_daily_limit', '特別有権者通知（0で停止・最大50）', settingValue(guildId, 'notification_trusted_daily_limit')),
      settingInput('notification_user_daily_limit', '当事者1人あたり（0で停止・最大20）', settingValue(guildId, 'notification_user_daily_limit'))
    );
}

function electoratePanel(governance: GovernanceGuild): InteractionReplyOptions {
  const roleSelect = new RoleSelectMenuBuilder()
    .setCustomId('gov:admin_role:set')
    .setPlaceholder('特別有権者として使うロールを選択')
    .setMinValues(1).setMaxValues(1);
  if (governance.trusted_role_id) roleSelect.setDefaultRoles(governance.trusted_role_id);
  return {
    content: 'ロール名はサーバー側で自由に変更できます。メンバー追加・削除はownerの操作だけを正本として受け付けます。',
    components: [
      new ActionRowBuilder<RoleSelectMenuBuilder>().addComponents(roleSelect),
      new ActionRowBuilder<UserSelectMenuBuilder>().addComponents(
        new UserSelectMenuBuilder().setCustomId('gov:admin_user:add').setPlaceholder('特別有権者へ追加').setMinValues(1).setMaxValues(1)
      ),
      new ActionRowBuilder<UserSelectMenuBuilder>().addComponents(
        new UserSelectMenuBuilder().setCustomId('gov:admin_user:remove').setPlaceholder('特別有権者から削除').setMinValues(1).setMaxValues(1)
      ),
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId('gov:admin:disable_electorate').setLabel('特別有権者ロールの利用を停止').setStyle(ButtonStyle.Danger)
      )
    ],
    flags: EPHEMERAL
  };
}

export function diagnostics(guild: Guild, governance: GovernanceGuild): { blockers: string[]; warnings: string[] } {
  const constitution = getActiveConstitution(guild.id);
  const civic = getCivicPolicy(constitution);
  const permission = governancePermissionReport(guild, Boolean(civic));
  const failures = listActionFailures(guild.id);
  const workflows = workflowFailures(governance);
  // Observer ballots do not ping everyone. Ordinary public notification requests remain permission-checked.
  const requiredMissing = permission.missing.filter(name => !(name === 'MentionEveryone'
    && guild.id === '1255359848644608035' && civic?.voteMode === 'observer'));
  let civicBlocker: string | null = null;
  let needsIndependentApproval=false;
  if (civic && constitution) {
    try {
      const context=civicSentencingContext(governance,constitution.policy,civic);
      const laws=listLaws(guild.id,{limit:10000}).filter(law=>law.provisions.offenses?.some(o=>o.civic!==undefined)
        && civicLawAtTime(guild.id,law.id,Date.now()));
      if(!laws.length) civicBlocker='正式公示済みの処分法がありません。記録のみを維持します。';
      for(const law of laws) {
        validateCivicPenalLaw(law,context);
        if(law.provisions.offenses?.some(o=>readCivicStatute(o).options.some(s=>seriousSentence(s)&&s.approvals>0)))needsIndependentApproval=true;
      }
    } catch { civicBlocker='処分法とサーバーの機能別ロール登録を照合できません。'; }
  }
  const blockers = [
    ...civicRoleWarnings(guild.id),
    civicBlocker,
    governance.status !== 'active' ? '統治機能が一時停止中です' : null,
    !constitution ? '有効な憲法がありません' : null,
    requiredMissing.length ? `Bot権限不足: ${requiredMissing.join('、')}` : null,
    failures.length > 0 ? `失敗したDiscord処理が${failures.length}件あります` : null,
    workflows.length > 0 ? `再試行中の統治手続きが${workflows.length}件あります` : null
  ].filter(isPresent);
  const warnings = (civic && !needsIndependentApproval) || governance.trusted_role_id
    ? []
    : ['特別有権者が未設定のため、承認を必要とする重い刑は執行不能になります。'];
  return { blockers, warnings };
}

function liveConfirmationModal(guild: Guild): ModalBuilder {
  return new ModalBuilder()
    .setCustomId('gov:admin_modal:live')
    .setTitle('実執行を有効化')
    .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(
      new TextInputBuilder().setCustomId('server_name').setLabel(`確認のため「${guild.name}」と入力`)
        .setStyle(TextInputStyle.Short).setRequired(true)
    ));
}

/** モーダルの入力を運用値として読む。1つでも不正なら何も変えない。 */
function parsedSettings(interaction: ModalSubmitInteraction, keys: readonly string[]): [string, number][] {
  const updates: [string, number][] = [];
  for (const key of keys) {
    const parsed = parseOperationalSetting(key, interaction.fields.getTextInputValue(key));
    if (!parsed.ok) throw new Error(parsed.error);
    updates.push([key, parsed.value]);
  }
  return updates;
}

export async function handleGovernanceUxInteraction(interaction: GovernanceUxInteraction): Promise<boolean> {
  const customId = interaction.customId ?? '';
  if (!customId.startsWith('gov:admin')) return false;
  requireOperator(interaction);
  // 運営者の判定はサーバーのメンバー情報で行うので、ここに来るのはサーバー内の操作だけ。
  const guild = requireValue(interaction.guild, 'サーバー内でのみ使えます。');
  const governance = getGovernanceGuild(guild.id);
  if (!governance) throw new Error('統治機能が初期化されていません。');

  if (interaction.isModalSubmit() && customId === 'gov:admin_modal:settings') {
    const updates = parsedSettings(interaction, ['general_daily_calls', 'trusted_daily_calls', 'investigation_case_limit']);
    for (const [key, value] of updates) setOperationalSetting(guild.id, key, value, interaction.user.id);
    createAdministrativeAct({ guildId: guild.id, kind: 'operational_settings', actorId: interaction.user.id, summary: 'AI受付の設定を変更', detail: Object.fromEntries(updates) });
    await interaction.reply({ content: 'AI受付の設定を更新しました。', flags: EPHEMERAL });
    await refreshDashboard(interaction, guild);
    return true;
  }
  if (interaction.isModalSubmit() && customId === 'gov:admin_modal:investigation') {
    const updates = parsedSettings(interaction, ['investigation_lookback_days', 'investigation_case_limit']);
    for (const [key, value] of updates) setOperationalSetting(guild.id, key, value, interaction.user.id);
    createAdministrativeAct({
      guildId: guild.id,
      kind: 'operational_settings',
      actorId: interaction.user.id,
      summary: 'AI調査範囲を変更',
      detail: Object.fromEntries(updates)
    });
    await interaction.reply({ content: 'AI調査範囲を更新しました。新しい呼びかけから適用します。', flags: EPHEMERAL });
    await refreshDashboard(interaction, guild);
    return true;
  }
  if (interaction.isModalSubmit() && customId === 'gov:admin_modal:notifications') {
    const updates = parsedSettings(interaction, [
      'notification_everyone_daily_limit',
      'notification_trusted_daily_limit',
      'notification_user_daily_limit'
    ]);
    for (const [key, value] of updates) setOperationalSetting(guild.id, key, value, interaction.user.id);
    createAdministrativeAct({
      guildId: guild.id,
      kind: 'notification_settings',
      actorId: interaction.user.id,
      summary: '通知上限を変更',
      detail: Object.fromEntries(updates)
    });
    await interaction.reply({ content: '通知上限を更新しました。0にした対象への新しい通知は停止します。', flags: EPHEMERAL });
    await refreshDashboard(interaction, guild);
    return true;
  }
  if (interaction.isModalSubmit() && customId === 'gov:admin_modal:live') {
    if (interaction.fields.getTextInputValue('server_name').trim() !== guild.name) {
      throw new Error('サーバー名が一致しません。実執行へ切り替えていません。');
    }
    const current = requireGovernanceGuild(guild.id);
    const report = diagnostics(guild, current);
    if (report.blockers.length > 0) throw new Error(report.blockers.join(' / '));
    updateGovernanceGuild(guild.id, { enforcement_mode: 'live' });
    createAdministrativeAct({ guildId: guild.id, kind: 'enforcement_mode', actorId: interaction.user.id, summary: '実執行を有効化', detail: { before: current.enforcement_mode, after: 'live' } });
    writeAudit({ guildId: guild.id, actorType: 'operator', actorId: interaction.user.id, action: 'enforcement.live', targetType: 'guild', targetId: guild.id });
    await postAuthorityChange(guild, requireGovernanceGuild(guild.id), '実執行を有効化', `運営者: <@${interaction.user.id}>`);
    await interaction.reply({ content: '実執行を有効化しました。', flags: EPHEMERAL });
    await refreshDashboard(interaction, guild);
    return true;
  }
  if (interaction.isRoleSelectMenu() && customId === 'gov:admin_role:set') {
    requireOwner(interaction, guild);
    const role = interaction.roles.first();
    if (!role || role.managed || [guild.id,governance.appeal_role_id,governance.judiciary_role_id,governance.legislature_role_id].includes(role.id)) {
      throw new Error('選択したロールは使用できません。');
    }
    const active=getActiveConstitution(guild.id);
    const procedure=getCivicPolicy(active);
    if(civicRestrictionRoleReserved(guild.id,role.id) || (active && procedure && civicSentencingContext(governance,active.policy,procedure).bindings.some(b=>b.profile.roleId===role.id))) {
      throw new Error('制限用ロールを投票・承認用ロールとして利用できません。');
    }
    if (getCivicPolicy(getActiveConstitution(guild.id))?.observerRoleId === role.id
      || listPendingProposals(guild.id).some((p) => civicProposalPolicy(p)?.observerRoleId === role.id)) {
      throw new Error('observer専用ロールを特別有権者（trusted）に兼用できません。');
    }
    const highest = guild.members.me?.roles.highest.position;
    if (highest === undefined || role.position >= highest) throw new Error('Botの最高ロールより下のロールを選んでください。');
    updateGovernanceGuild(guild.id, { trusted_role_id: role.id });
    createAdministrativeAct({ guildId: guild.id, kind: 'trusted_role', actorId: interaction.user.id, summary: `特別有権者ロールを${role.name}に変更`, detail: { before: governance.trusted_role_id, after: role.id } });
    writeAudit({ guildId: guild.id, actorType: 'operator', actorId: interaction.user.id, action: 'trusted.role_changed', targetType: 'role', targetId: role.id, detail: { before: governance.trusted_role_id } });
    await postAuthorityChange(guild, requireGovernanceGuild(guild.id), '特別有権者ロール変更', `変更後: ${role.name}\n運営者: <@${interaction.user.id}>`);
    await interaction.reply({ content: `特別有権者ロールを「${role.name}」に変更しました。`, flags: EPHEMERAL });
    await refreshDashboard(interaction, guild);
    return true;
  }
  if (interaction.isUserSelectMenu() && (customId === 'gov:admin_user:add' || customId === 'gov:admin_user:remove')) {
    requireOwner(interaction, guild);
    const user = requireValue(interaction.users.first(), 'ユーザーを選択してください。');
    const member: GuildMember = await guild.members.fetch(user.id);
    const desired = customId.endsWith(':add');
    const changed = await setTrustedMember(guild, interaction.user.id, member, desired);
    if (changed) createAdministrativeAct({ guildId: guild.id, kind: desired ? 'trusted_member_add' : 'trusted_member_remove', actorId: interaction.user.id, summary: `${member.id}の特別有権者資格を変更`, detail: { userId: member.id, desired } });
    await interaction.reply({ content: changed ? `${member.user.username}を${desired ? '追加' : '削除'}しました。` : '既にその状態です。', flags: EPHEMERAL });
    await refreshDashboard(interaction, guild);
    return true;
  }
  if (!interaction.isButton()) return false;

  if (customId === 'gov:admin:refresh') {
    await interaction.deferReply({ flags: EPHEMERAL });
    await refreshDashboard(interaction, guild);
    await interaction.editReply('技術運用パネルと公開の手続を更新しました。');
    return true;
  }
  if (customId === 'gov:admin:toggle_state') {
    const next = governance.status === 'active' ? 'paused' : 'active';
    updateGovernanceGuild(guild.id, { status: next });
    if(next==='paused')await maintainCivicJudgments(guild);
    createAdministrativeAct({ guildId: guild.id, kind: 'governance_status', actorId: interaction.user.id, summary: `統治機能を${next === 'active' ? '再開' : '一時停止'}`, detail: { before: governance.status, after: next } });
    await postAuthorityChange(guild, requireGovernanceGuild(guild.id), next === 'active' ? '統治機能を再開' : '統治機能を一時停止', `運営者: <@${interaction.user.id}>`);
    await interaction.reply({ content: next === 'active' ? '統治機能を再開しました。' : '新しい統治処理を一時停止しました。', flags: EPHEMERAL });
    await refreshDashboard(interaction, guild);
    return true;
  }
  if (customId === 'gov:admin:settings') {
    await interaction.showModal(settingsModal(guild.id));
    return true;
  }
  if (customId === 'gov:admin:investigation') {
    await interaction.showModal(investigationSettingsModal(guild.id));
    return true;
  }
  if (customId === 'gov:admin:notifications') {
    await interaction.showModal(notificationSettingsModal(guild.id));
    return true;
  }
  if (customId === 'gov:admin:parliament_now') {
    await interaction.deferReply({ flags: EPHEMERAL });
    const { runParliamentSession } = await import('./parliament.js');
    const session = await runParliamentSession(guild, governance, Date.now(), { manual: true });
    const outcomes = session?.outcomes ?? [];
    const civic = getCivicPolicy(getActiveConstitution(guild.id));
    const count = (decision: string) => outcomes.filter((entry) => entry.decision === decision).length;
    createAdministrativeAct({
      guildId: guild.id,
      kind: 'parliament_session',
      actorId: interaction.user.id,
      summary: session ? '国会を手動で開会' : '国会の開会状況を確認',
      detail: { agendaCount: session?.agendaCount ?? 0 }
    });
    await interaction.editReply(session
      ? `国会を開きました。議題 ${session.agendaCount}件（立法 ${count('legislate')} / 継続審議 ${count('defer')} / 不採択 ${count('reject')} / 失敗 ${count('error')}）。`
      : civic
        ? `日次の議会は日本時間の${civicHourLabel(civic.hourJst)}以降に1回だけ開きます。すでに開会済みか、まだ開会できる時刻・状態ではありません。`
        : '有効な憲法がないため開会できません。');
    await refreshDashboard(interaction, guild);
    return true;
  }
  if (customId === 'gov:admin:electorate') {
    requireOwner(interaction, guild);
    await interaction.reply(electoratePanel(governance));
    return true;
  }
  if (customId === 'gov:admin:disable_electorate') {
    requireOwner(interaction, guild);
    updateGovernanceGuild(guild.id, { trusted_role_id: '' });
    createAdministrativeAct({ guildId: guild.id, kind: 'trusted_role', actorId: interaction.user.id, summary: '特別有権者ロールの利用を停止', detail: { before: governance.trusted_role_id, after: '' } });
    await postAuthorityChange(guild, requireGovernanceGuild(guild.id), '特別有権者ロールの利用を停止', `運営者: <@${interaction.user.id}>`);
    await interaction.reply({ content: '新たな特別有権者の受付を停止しました。法令で必要な投票・承認は省略しません。', flags: EPHEMERAL });
    await refreshDashboard(interaction, guild);
    return true;
  }
  if (customId === 'gov:admin:enforcement') {
    if (governance.enforcement_mode === 'live') {
      await interaction.reply({
        content: '実執行を停止して記録のみに戻します。既に始まっている手続は止まりません。',
        components: [new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setCustomId('gov:admin:shadow_confirm').setLabel('記録のみに戻す').setStyle(ButtonStyle.Danger)
        )],
        flags: EPHEMERAL
      });
      return true;
    }
    const report = diagnostics(guild, governance);
    const lines = [
      '# 実執行の診断',
      report.blockers.length ? `開始できません:\n- ${report.blockers.join('\n- ')}` : '必須条件: OK',
      ...report.warnings.map((warning) => `注意: ${warning}`),
      '',
      getCivicPolicy(getActiveConstitution(guild.id))
        ? '確定した判決に基づく戒告・執行猶予と、法定の機能制限だけを扱います。役職は維持します。権限の競合、オーナー、Administratorなどで制限が効かない場合は未執行になります。'
        : '実執行ではtimeout・各種制限をBotが反映します。ban・kickは必要な承認後に管理者が手動で行い、案件カードの「執行完了」で記録します。'
    ];
    await interaction.reply({
      content: lines.join('\n'),
      components: report.blockers.length ? [] : [new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId('gov:admin:live_modal').setLabel('確認入力へ進む').setStyle(ButtonStyle.Danger)
      )],
      flags: EPHEMERAL
    });
    return true;
  }
  if (customId === 'gov:admin:live_modal') {
    const report = diagnostics(guild, governance);
    if (report.blockers.length > 0) throw new Error(report.blockers.join(' / '));
    await interaction.showModal(liveConfirmationModal(guild));
    return true;
  }
  if (customId === 'gov:admin:shadow_confirm') {
    updateGovernanceGuild(guild.id, { enforcement_mode: 'shadow' });
    await maintainCivicJudgments(guild);
    createAdministrativeAct({ guildId: guild.id, kind: 'enforcement_mode', actorId: interaction.user.id, summary: '記録のみに変更', detail: { before: governance.enforcement_mode, after: 'shadow' } });
    await postAuthorityChange(guild, requireGovernanceGuild(guild.id), '実執行を停止', `運営者: <@${interaction.user.id}>`);
    await interaction.update({ content: '記録のみに戻しました。', components: [] });
    await refreshDashboard(interaction, guild);
    return true;
  }
  if (customId === 'gov:admin:recovery') {
    const failures = listActionFailures(guild.id);
    const notificationFailures = listNotificationFailures(guild.id);
    const workflows = workflowFailures(governance);
    const details = [
      ...failures.map((failure) => `Discord処理: ${failure.last_error}`),
      ...notificationFailures.map((failure) => `通知: ${failure.last_error}`),
      ...workflows
    ].slice(0, 5);
    await interaction.reply({
      content: failures.length || notificationFailures.length || workflows.length
        ? [
          `Discord処理の失敗 ${failures.length}件 / 通知の失敗 ${notificationFailures.length}件 / 自動再試行中の手続き ${workflows.length}件`,
          ...details.map((detail) => `- ${String(detail).slice(0, 300)}`),
          failures.length || notificationFailures.length ? '再試行しても同じ通知・処理は重複実行しません。' : null
        ].filter(Boolean).join('\n').slice(0, 1_900)
        : '失敗または再試行中の処理はありません。',
      components: failures.length || notificationFailures.length ? [new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId('gov:admin:retry').setLabel('失敗処理を再試行').setStyle(ButtonStyle.Primary)
      )] : [],
      flags: EPHEMERAL
    });
    return true;
  }
  if (customId === 'gov:admin:retry') {
    const actionCount = Number(retryFailedActions(guild.id));
    const notificationCount = Number(retryFailedNotifications(guild.id));
    writeAudit({ guildId: guild.id, actorType: 'operator', actorId: interaction.user.id, action: 'outbox.retry', targetType: 'guild', targetId: guild.id, detail: { actionCount, notificationCount } });
    await interaction.update({ content: `${actionCount + notificationCount}件を再試行待ちへ戻しました。`, components: [] });
    await refreshDashboard(interaction, guild);
    return true;
  }
  return false;
}
