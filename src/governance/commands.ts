import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  InteractionContextType,
  MessageFlags,
  ModalBuilder,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
  type APIInteractionGuildMember,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Guild,
  type GuildMember,
  type InteractionReplyOptions
} from 'discord.js';
import { isGovernanceOperator, loadBootstrapDocuments, type BootstrapDocuments } from './config.js';
import {
  bootstrapGovernanceGuild,
  claimGovernanceSetupSession,
  createGovernanceSetupSession,
  getCase,
  getActiveConstitution,
  getCurrentLawVersion,
  createProposal,
  listLaws,
  listPendingProposals,
  getGovernanceGuild,
  getGovernanceSetupSession,
  getResumableGovernanceSetup,
  listContestableSanctions,
  recordGovernanceSurfaceMigration,
  updateGovernanceSetupSession
} from './db.js';
import {
  actingMember, courtDeskId,
  createGovernanceSurfaces,
  governancePermissionReport,
  postAuthorityChange,
  contestButtons
} from './discord.js';
import { canonicalJson, sha256 } from './policy.js';
import { validObserverRole } from './civic-observer.js';
import { CIVIC_LIMITS, createCivicAdoptionDraft, getCivicPolicy, validateCivicPolicy } from './civic-policy.js';
import { civicSetupDocuments, civicSetupResources, storedCivicSetupPolicy } from './civic-setup.js';
import { AK_INTEGRITY_CHALLENGE_PREFIX, handleAkagumiIntegrityChallenge } from './akagumi-integrity.js';
import { handleCivicBallotInteraction } from './civic-ballot-discord.js';
import {
  civicExtraCommandData,
  handleCivicExtraApproval,
  handleCivicExtraCommand,
  isCivicExtraApproval,
} from './civic-extra-discord.js';
import { civicPersonalDecision, civicPersonalStatus, listCivicPersonalRecords } from './civic-personal.js';
import { reportManualExecution } from './manual-execution.js';
import {
  approveCase, addEvidenceToCase,
  exerciseHumanVeto,
  fileConstitutionalChallenge,
  appealCase,
  backfillGovernanceActivity,
  castAndPublishVote,
  completeCaseResponse,
  requestTrial,
  withdrawContest,
  submitCaseAnswer
} from './service.js';
import { fetchPublicEvidenceMessage, handleGovernanceIntakeComponent } from './intake.js';
import { syncLawSite } from './lawsite.js';
import { ensureGovernanceUx, handleGovernanceUxInteraction, renderGovernanceOperationsPanel } from './ux.js';
import type { ActiveConstitution, CivicPolicy, EffectiveLegalSystem, Law, LawInput, SetupSession } from './types.js';
import {
  errorMessage,
  requireValue,
  type GovernanceCommand,
  type GovernanceComponentInteraction,
  type GovernancePermissionReport
} from './types-service.js';

import { handlePardon, pardonCommand } from './civic-pardon-discord.js';
import { handleSeriousApproval } from './civic-serious.js';
import { lifeOpinionWindow, submitLifeOpinion } from './civic-life.js';
import { civicAnswerNotice } from './civic-hearing.js';
import { civicJudgment, judgmentNotice, objectCivicPreservation } from './civic-justice.js';

const EPHEMERAL = MessageFlags.Ephemeral;
const SETUP_TTL_MS = 15 * 60_000;
const VOTE_LABELS: Record<string, string> = { yes: '賛成', no: '反対', abstain: '棄権' };

export function reviewListPayload(guildId: string, userId: string, offset = 0): InteractionReplyOptions & { flags: typeof EPHEMERAL } {
  const sanctions = listContestableSanctions(guildId, userId).filter((sanction) => {
    const record = getCase(sanction.case_id);
    return record?.guild_id === guildId && record.accused_id === userId;
  });
  const pageSize = 4;
  const civic = listCivicPersonalRecords(guildId, userId);
  const hearing = new Set(['referred', 'appealed', 'pending', 'ready', 'applying']);
  civic.sort((a, b) => Number(hearing.has(b.state)) - Number(hearing.has(a.state))
    || b.created_at - a.created_at || b.case_id - a.case_id);
  const entries = [
    ...civic.map((record) => ({ kind: 'civic' as const, record })),
    ...sanctions.map((sanction) => ({ kind: 'legacy' as const, sanction }))
  ];
  const pageCount = Math.max(1, Math.ceil(entries.length / pageSize));
  const requestedPage = Math.floor(Math.max(0, Number(offset) || 0) / pageSize);
  const pageIndex = Math.min(requestedPage, pageCount - 1);
  const start = pageIndex * pageSize;
  const page = entries.slice(start, start + pageSize);
  if (!page.length) return { content: '自分の裁判・処分記録はありません。', components: [], flags: EPHEMERAL };
  const lines = page.map((entry, index) => {
    if (entry.kind === 'civic') {
      const decision = civicPersonalDecision(entry.record);
      const status = civicPersonalStatus(entry.record);
      const linkLabel = entry.record.state === 'referred' ? '審理記録'
        : entry.record.state === 'appealed' ? '上訴審記録'
          : entry.record.state === 'pending' && (entry.record.appeal_until ?? 0) > Date.now() ? '上訴手続'
            : '裁判記録';
      const court = entry.record.public_thread_id
        ? ` · [${linkLabel}](https://discord.com/channels/${guildId}/${entry.record.public_thread_id})`
        : '';
      return `${index + 1}. 市民裁判 · ${status}${decision ? ` · ${decision}` : ''}${court}`;
    }
    const sanction = entry.sanction;
    const type = sanction.type === 'warning' ? '警告' : sanction.type === 'restriction' ? '機能制限' : 'タイムアウト';
    const status = sanction.status === 'simulated' ? '記録のみ · 処分なし'
      : sanction.status === 'executed' ? '実施済み' : '審理を申し立て可能';
    const deadline = sanction.restriction_started_at !== null && sanction.duration_seconds !== null
      ? sanction.restriction_started_at + sanction.duration_seconds * 1000 : null;
    const remaining = deadline && deadline > Date.now() ? ` · 残り <t:${Math.floor(deadline / 1000)}:R>` : '';
    const caseRecord = getCase(sanction.case_id);
    const court = caseRecord?.public_thread_id
      ? ` · [事件記録を開く](https://discord.com/channels/${guildId}/${caseRecord.public_thread_id})` : '';
    return `${index + 1}. 旧制度 ${type} · ${status}${remaining}${court}`;
  });
  const rows = page.flatMap((entry, index) => entry.kind === 'legacy'
    ? contestButtons(guildId, entry.sanction.id).slice(0, 1).map((row) => {
      row.components[0]?.setLabel(`${index + 1}の審理を求める`);
      return row;
    }) : []);
  for (const [index,item] of page.entries()) {
    if(item.kind!=='civic' || item.record.state!=='active')continue;
    const window=lifeOpinionWindow(guildId,userId,item.record.case_id);
    if(window)rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(window.customId).setLabel(`${index+1}の継続審査に意見を出す`).setStyle(ButtonStyle.Primary)));
  }
  const navigation = new ActionRowBuilder<ButtonBuilder>();
  if (start > 0) {
    navigation.addComponents(new ButtonBuilder().setCustomId(`gov:contest_list:${Math.max(0, start - pageSize)}`)
      .setLabel('前へ').setStyle(ButtonStyle.Secondary));
  }
  if (start + pageSize < entries.length) {
    navigation.addComponents(new ButtonBuilder().setCustomId(`gov:contest_list:${start + pageSize}`)
      .setLabel('次へ').setStyle(ButtonStyle.Secondary));
  }
  if (navigation.components.length) rows.push(navigation);
  return {
    content: ['# 自分が受けた処分・裁判', '', ...lines, '', '上訴や審理は、自分の事件記録から手続きできます。旧制度の処分はボタンから審理を申し立てられます。'].join('\n'),
    components: rows,
    flags: EPHEMERAL
  };
}

function requireGuild(interaction: { guildId: string | null; guild: Guild | null }): Guild {
  if (!interaction.guildId || !interaction.guild) throw new Error('サーバー内でのみ使えます。');
  return interaction.guild;
}

function requireOperator(interaction: { member: GuildMember | APIInteractionGuildMember | null }): void {
  if (!isGovernanceOperator(interaction.member)) {
    throw new Error('この操作はサーバーownerまたは設定済み運営者だけが実行できます。');
  }
}

function setupHashes(documents: BootstrapDocuments): { constitutionHash: string; policyHash: string } {
  return { constitutionHash: sha256(documents.constitution), policyHash: sha256(canonicalJson({ policy: documents.policy, laws: documents.laws })) };
}

function setupBlockingPermissions(report: GovernancePermissionReport): string[] {
  const required = new Set(['ManageChannels', 'ManageRoles', 'ManageThreads', 'ManageMessages']);
  return report.missing.filter((name) => required.has(name));
}

function setupPreviewPayload(
  guild: Guild,
  session: SetupSession,
  documents: BootstrapDocuments,
  civic: CivicPolicy,
  report: GovernancePermissionReport,
  { resumed = false }: { resumed?: boolean } = {}
): InteractionReplyOptions {
  const blocking = setupBlockingPermissions(report);
  const missing = report.missing.length ? report.missing.join('、') : 'なし';
  return {
    content: [
      `# ${guild.name} 統治機能の導入確認`,
      '',
      resumed ? '途中まで作成された導入処理を、安全に続きから再開します。' : 'まだサーバーには変更を加えていません。',
      '初期憲法と統治組織手続法の全文を添付しています。内容を確認してから確定してください。',
      '',
      `開始状態: **記録のみ**（Discord上の処分は実行しません）`,
      `通常法の投票方式: **${civic.voteMode === 'observer' ? `<@&${civic.observerRoleId}> の専用observer` : '従来の全体投票'}**`,
      `導入内容 SHA-256: ${session.policy_hash}`,
      '特別有権者: 未設定（導入後の管理画面で設定可能）',
      `Bot権限不足: ${missing}`,
      blocking.length ? `\n導入を続けるには次の権限が必要です: ${blocking.join('、')}` : ''
    ].filter(Boolean).join('\n').slice(0, 1_900),
    files: [
      { attachment: Buffer.from(documents.constitution), name: 'initial-constitution.md' },
      { attachment: Buffer.from(`${JSON.stringify(documents.laws, null, 2)}\n`), name: 'initial-laws.json' }
    ],
    components: blocking.length ? [] : [new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`gov:setup:${session.id}:confirm`)
        .setLabel(resumed ? '導入を再開' : 'この憲法・法律で導入')
        .setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`gov:setup:${session.id}:cancel`).setLabel('取り消す').setStyle(ButtonStyle.Danger)
    )],
    flags: EPHEMERAL
  };
}

async function openGovernance(interaction: ChatInputCommandInteraction): Promise<void> {
  const guild = requireGuild(interaction);
  requireOperator(interaction);
  const governance = getGovernanceGuild(guild.id);
  if (governance) {
    if (interaction.options.getString('vote_mode') || interaction.options.getRole('observer_role')) {
      await interaction.reply({ content: '導入済みサーバーの投票方式は `/governance-civic` で改正案として提出してください。', flags: EPHEMERAL });
      return;
    }
    await interaction.deferReply({ flags: EPHEMERAL });
    const ux = await ensureGovernanceUx(guild, governance);
    await interaction.editReply(await renderGovernanceOperationsPanel(guild, ux.governance));
    return;
  }

  const modeValue = interaction.options.getString('vote_mode');
  if (!modeValue) {
    await interaction.reply({ content: '初回導入では通常法の投票方式を選んでください。`vote_mode:observer` は `observer_role` に専用ロールを指定し、`vote_mode:all` は従来の全体投票です。', flags: EPHEMERAL });
    return;
  }
  const mode = modeValue === 'observer' ? 'o' : modeValue === 'all' ? 'a' : null;
  if (!mode) throw new Error('投票対象の選択が不正です。');
  const roleId = interaction.options.getRole('observer_role')?.id ?? '0';
  const civic = civicSelection(guild, mode, roleId);
  if (mode === 'o' && !await validObserverRole(guild, roleId).catch(() => false)) {
    throw new Error('管理者権限がなく、連携サービスが管理していないobserver専用ロールを選んでください。');
  }
  const documents = civicSetupDocuments(loadBootstrapDocuments({ serverName: guild.name }), civic);
  const hashes = setupHashes(documents);
  let session = getResumableGovernanceSetup(guild.id);
  if (session?.status === 'provisioning' && Date.now() - session.updated_at < SETUP_TTL_MS) {
    throw new Error('導入処理が進行中です。完了を待ってから開き直してください。');
  }
  const canResume = session
    && session.constitution_hash === hashes.constitutionHash
    && session.policy_hash === hashes.policyHash
    && Object.hasOwn(session.resources, 'civicSetupPolicy')
    && canonicalJson(storedCivicSetupPolicy(session.resources)) === canonicalJson(civic);
  if (session && !canResume && Object.keys(session.resources).some((key) => key !== 'civicSetupPolicy')) {
    throw new Error('別の投票方式で導入リソースが作成されています。同じ方式を選んで導入を再開してください。');
  }
  if (session && canResume) {
    session = updateGovernanceSetupSession(session.id, {
      status: 'preview',
      requested_by: interaction.user.id,
      expires_at: Date.now() + SETUP_TTL_MS,
      last_error: session.last_error
    });
  } else {
    session = createGovernanceSetupSession({
      guildId: guild.id,
      requestedBy: interaction.user.id,
      constitutionHash: hashes.constitutionHash,
      policyHash: hashes.policyHash,
      expiresAt: Date.now() + SETUP_TTL_MS
    });
    if (session) session = updateGovernanceSetupSession(session.id, { resources: civicSetupResources(session.resources, civic) });
  }
  const current = requireValue(session, '導入確認を作成できませんでした。');
  await interaction.reply(setupPreviewPayload(
    guild,
    current,
    documents,
    civic,
    governancePermissionReport(guild,true),
    { resumed: Boolean(canResume && Object.keys(current.resources).some((key) => key !== 'civicSetupPolicy')) }
  ));
}

async function executeSetup(interaction: ButtonInteraction, sessionId: string): Promise<void> {
  const guild = requireGuild(interaction);
  requireOperator(interaction);
  const pending = getGovernanceSetupSession(sessionId);
  if (!pending || pending.guild_id !== guild.id || pending.requested_by !== interaction.user.id
    || pending.expires_at <= Date.now()) {
    throw new Error('この導入確認は期限切れ、処理済み、または別の運営者が作成したものです。');
  }
  const civic = storedCivicSetupPolicy(pending.resources);
  const roleId = civic.observerRoleId;
  if (civic.voteMode === 'observer') {
    civicSelection(guild, 'o', roleId!, [pending.resources['appealRoleId'], pending.resources['judiciaryRoleId']]
      .filter((id): id is string => typeof id === 'string'));
    if (!await validObserverRole(guild, roleId!).catch(() => false)) {
      throw new Error('observer専用ロールを再確認できません。ロールと権限を確認してください。');
    }
  }
  const claimed = claimGovernanceSetupSession(sessionId, interaction.user.id);
  if (!claimed) throw new Error('この導入確認は期限切れ、処理済み、または別の運営者が作成したものです。');
  const documents = civicSetupDocuments(loadBootstrapDocuments({ serverName: guild.name }), civic);
  const hashes = setupHashes(documents);
  if (claimed.constitution_hash !== hashes.constitutionHash || claimed.policy_hash !== hashes.policyHash) {
    updateGovernanceSetupSession(claimed.id, { status: 'failed', last_error: 'preview hashes changed' });
    throw new Error('確認後に初期憲法・法律が変更されました。/governanceを開き直して再確認してください。');
  }
  await interaction.deferUpdate();
  await interaction.editReply({
    content: '導入中です。作成済みのリソースを記録しながら進めています…',
    components: [],
    attachments: []
  });
  try {
    const surfaces = await createGovernanceSurfaces(guild, {
      resources: claimed.resources,
      onProgress: (resources) => updateGovernanceSetupSession(claimed.id, { resources: civicSetupResources(resources, civic) })
    });
    if (roleId && [surfaces.appealRoleId, surfaces.judiciaryRoleId].includes(roleId)) {
      throw new Error('observerには統治用の既存ロールと異なる専用ロールが必要です。');
    }
    if (roleId && !await validObserverRole(guild, roleId).catch(() => false)) {
      throw new Error('observer専用ロールを再確認できません。ロールと権限を確認してください。');
    }
    const bootstrapped = getGovernanceGuild(guild.id)
      ? null
      : bootstrapGovernanceGuild({
        guildId: guild.id,
        enactedBy: interaction.user.id,
        trustedRoleId: '',
        enforcementMode: 'shadow',
        constitution: documents.constitution,
        policy: documents.policy,
        laws: documents.laws,
        ...surfaces
      });
    if (surfaces.legacyGuideChannelId || surfaces.legacyGazetteChannelId) {
      recordGovernanceSurfaceMigration({
        guildId: guild.id,
        legacyGuideChannelId: surfaces.legacyGuideChannelId,
        legacyGazetteChannelId: surfaces.legacyGazetteChannelId,
        detail: { source: 'resumed-setup' }
      });
    }
    const warnings: string[] = [];
    const backfilled = await backfillGovernanceActivity(guild).catch((error: unknown) => {
      warnings.push(`活動履歴の初回取込み: ${errorMessage(error)}`);
      return 0;
    });
    const constitution = bootstrapped?.constitution ?? null;
    syncLawSite(guild, { verifyExisting: true });
    const ux = await ensureGovernanceUx(guild, getGovernanceGuild(guild.id));
    if (constitution) {
      await postAuthorityChange(guild, ux.governance, '統治機能を開始', `初期憲法 v${constitution.version} を公開しました。`)
        .catch((error: unknown) => warnings.push(`運営変更の掲載: ${errorMessage(error)}`));
    }
    updateGovernanceSetupSession(claimed.id, { status: 'completed', last_error: null });
    await interaction.editReply([
      '統治機能を記録のみの状態で導入しました。',
      `記録 <#${ux.governance.records_channel_id || ux.procedure.id}>　投票 <#${ux.procedure.id}>`,
      `直近活動: ${backfilled}件`,
      warnings.length ? `注意: ${warnings.join(' / ')}` : null
    ].filter(Boolean).join('\n'));
  } catch (error) {
    updateGovernanceSetupSession(claimed.id, { status: 'failed', last_error: errorMessage(error).slice(0, 500) });
    throw error;
  }
}

const CIVIC_PREVIEW_TTL = 15 * 60_000;

function civicSelection(guild: Guild, mode: 'o' | 'a', roleId: string, extraReserved: string[] = []): CivicPolicy {
  const governance = getGovernanceGuild(guild.id);
  if (mode === 'o' && (!roleId || roleId === '0' || [guild.id, governance?.trusted_role_id,
    governance?.appeal_role_id, governance?.legislature_role_id, governance?.judiciary_role_id,
    ...extraReserved].includes(roleId))) {
    throw new Error('observer専用のロールを選んでください。trustedとは別のロールが必要です。');
  }
  if (mode === 'a' && roleId !== '0') throw new Error('全員投票ではobserverロールを指定しません。');
  const existing = governance ? getCivicPolicy(getActiveConstitution(guild.id)) : null;
  return validateCivicPolicy({ ...(existing ?? CIVIC_LIMITS), version: 1, voteMode: mode === 'o' ? 'observer' : 'all',
    observerRoleId: mode === 'o' ? roleId : null });
}

function civicCurrent(guildId: string): { constitution: ActiveConstitution & { rules: EffectiveLegalSystem }; law: Law } {
  const constitution = getActiveConstitution(guildId);
  if (getGovernanceGuild(guildId)?.status !== 'active' || constitution?.rules?.recovery) {
    throw new Error('統治の停止中や制度修復中は投票方式を変更できません。');
  }
  if (!constitution?.rules || constitution.rules.$schema !== 'sakana.legal-system/v2') {
    throw new Error('成立済みの組織法と手続を確認できません。');
  }
  const owner = constitution.rules.sources['regulation:parliament'];
  if (!owner?.lawId) throw new Error('議会手続を定める現行法を確認できません。');
  const candidates = listLaws(guildId, { limit: 10000 }).filter((law) => law.id === owner.lawId && law.effective_at <= Date.now());
  if (candidates.length !== 1) throw new Error('現行の議会手続法を一意に確認できません。');
  return { constitution: constitution as ActiveConstitution & { rules: EffectiveLegalSystem }, law: candidates[0]! };
}

function civicDraftBody(law: LawInput, civic: CivicPolicy) {
  const draft = createCivicAdoptionDraft(law, civic);
  return { title: draft.title, summary: draft.summary, text: draft.text, provisions: draft.provisions };
}

function civicPreviewHash(input: { guildId: string; userId: string; lawId: number; lawHash: string;
  constitutionId: number; rulesHash: string; body: unknown; issuedAt: number }): string {
  return sha256(canonicalJson(input)).slice(0, 16);
}

async function openCivicAdoption(interaction: ChatInputCommandInteraction): Promise<void> {
  const guild = requireGuild(interaction);
  requireOperator(interaction);
  if (interaction.user.bot || interaction.user.system) throw new Error('本人の操作を確認できません。');
  const modeValue = interaction.options.getString('vote_mode', true);
  const mode = modeValue === 'observer' ? 'o' : modeValue === 'all' ? 'a' : null;
  if (!mode) throw new Error('投票対象の選択が不正です。');
  const selectedRole = interaction.options.getRole('observer_role');
  const roleId = selectedRole?.id ?? '0';
  const civic = civicSelection(guild, mode, roleId);
  if (mode === 'o') {
    if (!await validObserverRole(guild, roleId).catch(() => false)) {
      throw new Error('管理者権限がなく、連携サービスが管理していないobserver専用ロールを選んでください。');
    }
  }
  const { constitution, law } = civicCurrent(guild.id);
  const body = civicDraftBody(law, civic);
  const issuedAt = Math.floor(Date.now() / 1000);
  const hash = civicPreviewHash({ guildId: guild.id, userId: interaction.user.id, lawId: law.id,
    lawHash: law.content_hash, constitutionId: constitution.id, rulesHash: constitution.rules_hash ?? '', body, issuedAt });
  const customId = `gov:civic-adopt:${mode}:${roleId}:${law.id}:${interaction.user.id}:${issuedAt.toString(36)}:${hash}`;
  if (customId.length > 100) throw new Error('確認操作のIDが上限を超えました。');
  const current = getCivicPolicy(constitution);
  await interaction.reply({
    content: [
      '# 通常法の市民採決: 改正案の確認',
      `対象: ${guild.name} / 現行議会手続法 ${law.code} #${law.id} v${law.version}`,
      `投票資格: ${mode === 'o' ? `<@&${roleId}> の法定observer` : '従来の全体投票（現行法の資格・定足数などを維持）'}`,
      `現行方式: ${current ? current.voteMode : '未導入'}`,
      `現行法 SHA-256: ${law.content_hash}`,
      `改正案 SHA-256: ${sha256(canonicalJson(body))}`,
      '添付の条文と実行定義を確認してください。確定するとAI議会の議題に提出します。成立・施行は現行手続に従います。'
    ].join('\n').slice(0, 1900),
    files: [{ attachment: Buffer.from(`${JSON.stringify(body, null, 2)}\n`), name: 'civic-adoption-draft.json' }],
    components: [new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(customId).setLabel('この改正案を議会へ提出').setStyle(ButtonStyle.Success)
    )],
    flags: EPHEMERAL
  });
}

async function confirmCivicAdoption(interaction: ButtonInteraction): Promise<boolean> {
  const match = /^gov:civic-adopt:(o|a):([0-9]+):([0-9]+):([0-9]+):([0-9a-z]+):([0-9a-f]{16})$/.exec(interaction.customId);
  if (!match || !interaction.guildId || !interaction.guild || interaction.user.id !== match[4] || interaction.user.bot || interaction.user.system) {
    throw new Error('この導入確認は使用できません。');
  }
  const guild = interaction.guild;
  requireOperator(interaction);
  const issuedAt = Number.parseInt(match[5]!, 36);
  if (!Number.isSafeInteger(issuedAt) || Date.now() - issuedAt * 1000 > CIVIC_PREVIEW_TTL || issuedAt * 1000 > Date.now() + 30_000) {
    throw new Error('確認期限が切れました。コマンドを開き直してください。');
  }
  const mode = match[1] as 'o' | 'a';
  const roleId = match[2]!;
  const civic = civicSelection(guild, mode, roleId);
  if (mode === 'o') {
    if (!await validObserverRole(guild, roleId).catch(() => false)) {
      throw new Error('管理者権限がなく、連携サービスが管理していないobserver専用ロールを選んでください。');
    }
  }
  const { constitution, law } = civicCurrent(guild.id);
  if (law.id !== Number(match[3]!)) throw new Error('議会手続法が更新されました。改正案を確認し直してください。');
  const body = civicDraftBody(law, civic);
  const hash = civicPreviewHash({ guildId: guild.id, userId: interaction.user.id, lawId: law.id,
    lawHash: law.content_hash, constitutionId: constitution.id, rulesHash: constitution.rules_hash ?? '', body, issuedAt });
  if (hash !== match[6]!) throw new Error('確認後に法体系、対象法令または改正案が変わりました。再確認してください。');
  const duplicate = listPendingProposals(guild.id).find((proposal) => proposal.source === 'operator_civic_request'
    && proposal.target_id === String(law.id) && proposal.target_hash === law.content_hash
    && proposal.workflow_handler !== 'terminal' && proposal.workflow_status !== 'completed');
  if (duplicate) throw new Error(`同じ手続法の投票方式の改正案は議会の議題 #${duplicate.id} として進行中です。`);
  const proposal = createProposal({ guildId: guild.id, kind: 'law', source: 'operator_civic_request',
    title: body.title ?? '通常法の市民採決', summary: body.summary ?? '市民採決の手続法改正', body,
    status: constitution.rules.workflows.law.initial, proposerId: interaction.user.id,
    constitutionId: constitution.id, voteScope: getCivicPolicy(constitution)?.voteMode === 'all'
      ? 'all' : constitution.policy.voting.defaultScope,
    relationType: 'amend_law', targetType: 'law', targetId: law.id, targetHash: law.content_hash });
  await interaction.update({ content: `改正案を議会の議題 #${proposal.id} に提出しました。AIの審議・採択・独立審査と、現行手続での採決を待ちます。`,
    components: [], attachments: [] });
  return true;
}

const civicCommandData = new SlashCommandBuilder().setName('governance-civic')
  .setDescription('通常法の市民採決の導入改正案を確認して議会へ出します')
  .setContexts(InteractionContextType.Guild);
civicCommandData.addStringOption((option) => option.setName('vote_mode').setDescription('通常法を誰が投票するか').setRequired(true)
  .addChoices({ name: '専用observerロール', value: 'observer' }, { name: '従来の全体投票', value: 'all' }));
civicCommandData.addRoleOption((option) => option.setName('observer_role').setDescription('observer方式のときだけ指定する専用ロール'));
const civicAdoptionCommand: GovernanceCommand = { data: civicCommandData, execute: openCivicAdoption };
const civicExtraCommand: GovernanceCommand = { data: civicExtraCommandData, execute: handleCivicExtraCommand };

const governanceCommandData = new SlashCommandBuilder()
    .setName('governance')
    .setDescription('統治機能を導入または管理します')
    .setContexts(InteractionContextType.Guild);
governanceCommandData.addStringOption((option) => option.setName('vote_mode').setDescription('初回導入時の通常法の投票方式')
  .addChoices({ name: '専用observerロール', value: 'observer' }, { name: '従来の全体投票', value: 'all' }));
governanceCommandData.addRoleOption((option) => option.setName('observer_role').setDescription('observer方式のときだけ指定する専用ロール'));
const governanceCommand: GovernanceCommand = {
  data: governanceCommandData,
  execute: openGovernance
};

function safeCommandError(error: unknown): string {
  const message = errorMessage(error);
  if (/Governance model HTTP|Governance AI is busy|fetch failed|JSON|SQLITE|DiscordAPIError/i.test(message)) {
    return 'AI・Discord・DBの一時エラーです。作成済みの案件は自動再試行されます。`/governance` の「診断・復旧」を確認してください。';
  }
  return message.slice(0, 500);
}

function withGovernanceErrors(command: GovernanceCommand): GovernanceCommand {
  return {
    ...command,
    async execute(interaction) {
      try {
        await command.execute(interaction);
      } catch (error) {
        console.error(`Governance command /${interaction.commandName} failed:`, error);
        const content = `実行できません: ${safeCommandError(error)}`;
        if (interaction.deferred) await interaction.editReply({ content });
        else if (interaction.replied) await interaction.followUp({ content, flags: EPHEMERAL });
        else await interaction.reply({ content, flags: EPHEMERAL });
      }
    }
  };
}

export const governanceCommands = [governanceCommand, civicAdoptionCommand, civicExtraCommand, pardonCommand].map(withGovernanceErrors);

/** custom_id に埋めた数値の ID。正の整数でなければ壊れた操作として扱う。 */
function positiveId(value: unknown): number | null {
  const id = Number(value);
  return Number.isInteger(id) && id >= 1 ? id : null;
}

export function parseCourtTarget(raw: string) {
  const match = /^(法律|法令|事件|処分|行政行為)\s*(?:第|#)?\s*([1-9]\d*)\s*号?$/.exec(raw.normalize('NFKC').trim());
  if (!match || !Number.isSafeInteger(Number(match[2]))) return null;
  const targetType = match[1] === '事件' ? 'case' : match[1] === '処分' ? 'sanction' :
    match[1] === '行政行為' ? 'administrative_act' : 'law';
  return {targetType, targetId: Number(match[2])};
}

function checkCourtNotice(id: number, action: string, channel: string | null, message?: string) {
  if (!civicJudgment(id)) return '';
  const c = getCase(id);
  const n = c && (action === 'appeal' ? (c.status === 'appeal_window' && judgmentNotice(c)) : civicAnswerNotice(c));
  if (!n || !message || n.message_id !== message || n.thread_id !== channel || c?.public_thread_id !== channel)
    throw new Error('審級または受付期間が変わりました。最新の通知から操作してください。');
  return ':' + message;
}

export async function handleGovernanceComponent(interaction: GovernanceComponentInteraction): Promise<boolean> {
  const customId = interaction.customId ?? '';
  if (!customId.startsWith('gov:')) return false;
  try {
    if (customId === 'gov:challenge' || customId === 'gov:challenge-submit') {
      const guild = requireGuild(interaction);
      const config = getGovernanceGuild(guild.id);
      const desk = config && courtDeskId(guild.id, config.court_forum_id);
      if (!desk || config?.status !== 'active' || !getCivicPolicy(getActiveConstitution(guild.id)) ||
          interaction.channelId !== desk || interaction.user.bot || interaction.message?.id !== desk ||
          interaction.message.author.id !== interaction.client.user.id) throw Error('裁判所の「申立て」から操作してください。');
      if (interaction.isButton() && customId === 'gov:challenge') {
        await interaction.showModal(new ModalBuilder().setCustomId('gov:challenge-submit').setTitle('違憲審査の申立て')
          .addComponents(
            new ActionRowBuilder<TextInputBuilder>().addComponents(new TextInputBuilder()
              .setCustomId('target').setLabel('対象と番号').setPlaceholder('例　法律 26、事件 3、処分 5、行政行為 2')
              .setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(40)),
            new ActionRowBuilder<TextInputBuilder>().addComponents(new TextInputBuilder()
              .setCustomId('reason').setLabel('憲法に反すると考える理由（公開）')
              .setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(1000))));
        return true;
      }
      if (!interaction.isModalSubmit() || customId !== 'gov:challenge-submit') throw Error('申立てを確認できません。');
      const target = parseCourtTarget(interaction.fields.getTextInputValue('target'));
      const reason = interaction.fields.getTextInputValue('reason').trim();
      if (!target || !reason || reason.length > 1000) throw Error('対象と番号（例　法律 26）、理由を記入してください。');
      await interaction.deferReply({flags:EPHEMERAL});
      const member = await guild.members.fetch(interaction.user.id);
      const record = await fileConstitutionalChallenge(guild, member, {...target, reason, eventId:interaction.id});
      await interaction.editReply('裁判所が違憲審査の申立てを受け付けました。事件番号 ' + record.id);
      return true;
    }
    if (customId.startsWith('gov:court_evidence:') && interaction.isModalSubmit()) {
      const guild = requireGuild(interaction);
      const id = positiveId(customId.split(':')[2]);
      const c = id && getCase(id);
      if (!c || c.guild_id !== guild.id || c.public_thread_id !== interaction.channelId ||
          ![c.accused_id,c.reporter_id].includes(interaction.user.id)) throw Error('事件の当事者だけが提出できます。');
      checkCourtNotice(c.id,'evidence',interaction.channelId,customId.split(':')[3]);
      await interaction.deferReply({flags:EPHEMERAL});
      const member = await actingMember(interaction,guild);
      const evidence = await fetchPublicEvidenceMessage(guild,member,interaction.fields.getTextInputValue('link').trim(),[c.reporter_id,c.accused_id]);
      checkCourtNotice(c.id,'evidence',interaction.channelId,customId.split(':')[3]);
      await addEvidenceToCase(guild,member,c.id,evidence);
      await interaction.editReply('証拠を裁判記録に追加しました。');
      return true;
    }
    if (customId.startsWith(AK_INTEGRITY_CHALLENGE_PREFIX) && interaction.isButton()) {
      const guild = requireGuild(interaction);
      return await handleAkagumiIntegrityChallenge(interaction, async (evidence, id) => {
        await fileConstitutionalChallenge(guild, { id }, {
          targetType: 'administrative_act', targetId: evidence.administrativeActId,
          eventId: 'integrity-removal-' + evidence.messageId,
          reason: `本人が相談・提案の投稿削除と戒告（記録 #${evidence.evidenceId}）に異議を申し立てました。引用・批判・正当な相談の可能性、適用法、必要性を審査してください。`,
        });
      });
    }
    if (customId.startsWith('gov:pardon:') && interaction.isButton()) return await handlePardon(interaction);
    if (customId.startsWith('gov:civic-serious:') && interaction.isButton()) return await handleSeriousApproval(interaction);
    if (isCivicExtraApproval(customId) && interaction.isButton()) return await handleCivicExtraApproval(interaction);
    if (customId.startsWith('gov:civic-vote:') && interaction.isButton()) return await handleCivicBallotInteraction(interaction);
    if (customId.startsWith('gov:civic-adopt:') && interaction.isButton()) return await confirmCivicAdoption(interaction);
    if (customId.startsWith('gov:contest_list:') && interaction.isButton()) {
      const guild = requireGuild(interaction);
      const offset = Number(customId.split(':')[2]);
      const payload = reviewListPayload(guild.id, interaction.user.id, offset);
      if (interaction.message?.flags?.has?.(EPHEMERAL)) {
        const { flags: _flags, ...update } = payload;
        await interaction.update(update);
      }
      else await interaction.reply(payload);
      return true;
    }
    if (customId.startsWith('gov:contest:') && interaction.isButton()) {
      const [, , guildId, rawSanctionId] = customId.split(':');
      // 処分通知は DM でも届くので対象サーバーを custom_id に持つ。サーバー内で押されたなら
      // そのサーバーの処分だけを扱い、別サーバーへ手続を起こさない。
      if (!guildId || (interaction.inGuild() && interaction.guildId !== guildId)) throw new Error('対象サーバーを確認できません。');
      const guild = interaction.client.guilds.cache.get(guildId)
        ?? await interaction.client.guilds.fetch(guildId).catch(() => null);
      if (!guild) throw new Error('対象サーバーを確認できません。');
      const member = await guild.members.fetch(interaction.user.id).catch(() => null);
      if (!member) throw new Error('対象サーバーのメンバーではありません。');
      const sanctionId = positiveId(rawSanctionId);
      if (sanctionId === null) throw new Error('処分が見つかりません。');
      await interaction.deferReply(interaction.inGuild() ? { flags: EPHEMERAL } : {});
      const result = await requestTrial(guild, member, sanctionId);
      await interaction.editReply(`裁判所の審理を始めました。期限: <t:${Math.floor(Number(result.defense_until) / 1000)}:F>\n[事件記録を開く](https://discord.com/channels/${guild.id}/${String(result.public_thread_id)})`);
      return true;
    }
    if (customId.startsWith('gov:civic-review:') || customId.startsWith('gov:civic-opinion:')) {
      const guild=requireGuild(interaction);
      const match=/^gov:civic-(review|opinion):([1-9]\d*):([1-9]\d*)$/.exec(customId);
      const id=Number(match?.[2]), round=Number(match?.[3]);
      const window=lifeOpinionWindow(guild.id,interaction.user.id,id);
      if(!match || interaction.user.bot || !window || window.round!==round)throw new Error('本人の意見受付中ではありません。');
      if(match[1]==='review' && interaction.isButton()){
        const modal=new ModalBuilder().setCustomId(`gov:civic-opinion:${id}:${round}`).setTitle('継続審査への意見')
          .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(
            new TextInputBuilder().setCustomId('opinion').setLabel('意見・反証（この期間に一度だけ提出できます）')
              .setStyle(TextInputStyle.Paragraph).setRequired(true).setMaxLength(4000)));
        await interaction.showModal(modal);return true;
      }
      if(match[1]==='opinion' && interaction.isModalSubmit()){
        await interaction.deferReply({flags:EPHEMERAL});
        submitLifeOpinion(guild.id,interaction.user.id,id,round,interaction.fields.getTextInputValue('opinion'));
        await interaction.editReply('意見を受理しました。今回の継続審査で裁判所の各席に提示します。');return true;
      }
      throw new Error('この操作は使用できません。');
    }
    if (customId.startsWith('gov:court_answer:') && interaction.isModalSubmit()) {
      const guild = requireGuild(interaction);
      const caseId = positiveId(customId.split(':')[2]);
      if (caseId === null) throw new Error('案件IDが壊れています。');
      const member = await actingMember(interaction, guild);
      await interaction.deferReply({ flags: EPHEMERAL });
      checkCourtNotice(caseId, 'answer', interaction.channelId, customId.split(':')[3]);
      await submitCaseAnswer(guild, member, caseId, interaction.fields.getTextInputValue('answer'));
      await interaction.editReply('回答を裁判記録へ提出しました。追記するか、事件投稿の「回答完了」を押してください。');
      return true;
    }
    if (customId.startsWith('gov:court_appeal:') && interaction.isModalSubmit()) {
      const guild = requireGuild(interaction);
      const caseId = positiveId(customId.split(':')[2]);
      if (caseId === null) throw new Error('案件IDが壊れています。');
      const member = await actingMember(interaction, guild);
      await interaction.deferReply({ flags: EPHEMERAL });
      checkCourtNotice(caseId, 'appeal', interaction.channelId, customId.split(':')[3]);
      await appealCase(guild, member, caseId, interaction.fields.getTextInputValue('grounds'));
      await interaction.editReply('上訴を受理しました。回答を追記し、終わったら「回答完了」を押してください。');
      return true;
    }
    if (customId.startsWith('gov:admin')) return await handleGovernanceUxInteraction(interaction);
    if (interaction.isButton() && customId.startsWith('gov:setup:')) {
      const [, , sessionId, action] = customId.split(':');
      const session = sessionId === undefined ? null : getGovernanceSetupSession(sessionId);
      if (!session || session.guild_id !== interaction.guildId || session.requested_by !== interaction.user.id) {
        throw new Error('この導入確認は使用できません。');
      }
      if (action === 'cancel') {
        updateGovernanceSetupSession(session.id, { status: 'expired' });
        await interaction.update({ content: '導入を取り消しました。サーバーには変更していません。', components: [], attachments: [] });
        return true;
      }
      if (action === 'confirm') {
        await executeSetup(interaction, session.id);
        return true;
      }
      throw new Error('未知の導入操作です。');
    }
    if (!interaction.isButton()) return false;
    const [, action, rawId, value] = customId.split(':');
    const id = positiveId(rawId);
    if (id === null) throw new Error('案件IDが壊れています。');
    if (action === 'intake') return await handleGovernanceIntakeComponent(interaction, id, value);
    const guild = requireGuild(interaction);
    if (action === 'court') {
      const record=getCase(id);
      if(!record || record.guild_id!==guild.id)throw new Error('このサーバーの事件ではありません。');
      const member = await actingMember(interaction, guild);
      const suffix = value==='object' ? '' : checkCourtNotice(id, String(value), interaction.channelId, interaction.message.id);
      if(value==='object'){
        await interaction.deferReply({flags:EPHEMERAL});
        const released=await objectCivicPreservation(guild,id,member.id);
        await interaction.editReply(released?'異議を受理し、保全を終了しました。答弁は続けられます。':
          '異議を受理し、保全命令を終了しました。Discordの解除は確認中です。');
        return true;
      }
      if (value === 'answer') {
        const modal = new ModalBuilder().setCustomId(`gov:court_answer:${id}${suffix}`).setTitle('裁判への回答')
          .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(
            new TextInputBuilder().setCustomId('answer').setLabel('説明・反論').setStyle(TextInputStyle.Paragraph)
              .setRequired(true).setMaxLength(4000)
          ));
        await interaction.showModal(modal);
        return true;
      }
      if (value === 'appeal') {
        const modal = new ModalBuilder().setCustomId(`gov:court_appeal:${id}${suffix}`).setTitle('上訴')
          .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(
            new TextInputBuilder().setCustomId('grounds').setLabel('判決を見直す理由').setStyle(TextInputStyle.Paragraph)
              .setRequired(true).setMaxLength(4000)
          ));
        await interaction.showModal(modal);
        return true;
      }
      if (value === 'evidence') {
        if (record.public_thread_id !== interaction.channelId || ![record.accused_id,record.reporter_id].includes(member.id))
          throw Error('事件の当事者だけが提出できます。');
        await interaction.showModal(new ModalBuilder().setCustomId('gov:court_evidence:' + id + suffix).setTitle('証拠を出す')
          .addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(new TextInputBuilder()
            .setCustomId('link').setLabel('このサーバーの公開投稿のリンク').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(250))));
        return true;
      }
      if (value === 'withdraw') {
        await interaction.deferReply({ flags: EPHEMERAL });
        checkCourtNotice(id, 'withdraw', interaction.channelId, interaction.message.id);
        await withdrawContest(guild, member, id);
        await interaction.editReply('申立ての取下げを記録しました。処分は法定手続に従って扱います。');
        return true;
      }
      if (value === 'complete') {
        await interaction.deferReply({ flags: EPHEMERAL });
        checkCourtNotice(id, 'complete', interaction.channelId, interaction.message.id);
        await completeCaseResponse(guild, member, id);
        await interaction.editReply('回答を締め切り、判定を開始しました。');
        return true;
      }
    }
    await interaction.deferReply({ flags: EPHEMERAL });
    if (action === 'veto') {
      const result = await exerciseHumanVeto(interaction, String(value), id);
      await ensureGovernanceUx(guild, getGovernanceGuild(guild.id));
      await interaction.editReply(`拒否権の行使を記録しました（${result.count}人）。${result.vetoed ? '成立・執行を取りやめます。' : '法律で定める必要人数への到達を待ちます。'}`);
      return true;
    }
    if (action === 'manual') {
      const [requestKey, result] = String(value).split('-');
      if (requestKey === undefined || result === undefined) throw new Error('管理者対応の操作を読み取れません。');
      await reportManualExecution(guild, interaction.user.id, { sanctionId: id, requestKey, result });
      await ensureGovernanceUx(guild, getGovernanceGuild(guild.id));
      await interaction.editReply('管理者による対応完了を記録しました。');
      return true;
    }
    if (action === 'vote') {
      await castAndPublishVote(interaction, id, String(value));
      await ensureGovernanceUx(guild, getGovernanceGuild(guild.id));
      const label = VOTE_LABELS[String(value)] ?? value;
      await interaction.editReply(`「${label}」で記名投票しました。`);
      return true;
    }
    if (action === 'approve') {
      const result = await approveCase(interaction, id, String(value));
      await ensureGovernanceUx(guild, getGovernanceGuild(guild.id));
      const label = value === 'approve' ? '執行を承認' : '承認しない';
      await interaction.editReply(`「${label}」を記録しました（承認 ${result.approvals}/${result.required}）。`);
      return true;
    }
    await interaction.editReply('未対応の統治操作です。');
    return true;
  } catch (error) {
    console.error('Governance component failed:', error);
    const content = `実行できません: ${safeCommandError(error)}`;
    const notice: InteractionReplyOptions = interaction.inGuild?.() ? { content, flags: EPHEMERAL } : { content };
    if (interaction.deferred) await interaction.editReply({ content }).catch(() => {});
    else if (interaction.replied) await interaction.followUp(notice).catch(() => {});
    else await interaction.reply(notice).catch(() => {});
    return true;
  }
}
