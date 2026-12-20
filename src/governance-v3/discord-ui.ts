import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ChatInputCommandInteraction,
  type Interaction,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
} from 'discord.js';
import { resetCharterToDefault, sanitizeTopicKey } from './documents.js';
import { formatGuildTimingLines } from './facade.js';
import { approvePardon, fileConstitutionalChallenge, proposePardon, submitCaseAppeal, submitCaseDefense } from './judiciary.js';
import { deleteRemoteDocument, lawSiteLink, syncLawSiteForGuild, whitepaperSiteLink } from './lawsite.js';
import { recordBallotVote } from './legislature.js';
import { store } from './schema.js';
import { cleanPublicText } from './types.js';

const NO_MENTIONS = { parse: [] as const, repliedUser: false };

export interface V3Command {
  data: { readonly name: string; toJSON(): RESTPostAPIChatInputApplicationCommandsJSONBody };
  execute(interaction: ChatInputCommandInteraction): Promise<unknown>;
}

function isGuildAdmin(interaction: ChatInputCommandInteraction): boolean {
  if (!interaction.inGuild()) return false;
  if (interaction.guild?.ownerId === interaction.user.id) return true;
  return Boolean(interaction.memberPermissions?.has(PermissionFlagsBits.Administrator));
}

async function memberHasObserverRole(interaction: ChatInputCommandInteraction, roleId: string): Promise<boolean> {
  if (!roleId || !interaction.guild) return false;
  const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => null);
  return Boolean(member && !member.user.bot && member.roles.cache.has(roleId));
}

function buildPardonPayload(pardonId: number, caseId: number, approvalsCount: number, closed: boolean, granted: boolean) {
  const statusLine = granted
    ? '✅ **個別解除が成立**（オブザーバー2名の合意により利用制限を解除しました）'
    : closed
      ? '⌛ **期限切れ**'
      : `⏳ **オブザーバー同意待ち**（現在 ${approvalsCount}/2 名・24時間有効）`;
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`gov3:pardon:${pardonId}:approve`)
      .setLabel(granted ? '解除済み' : `解除に同意 (${approvalsCount}/2)`)
      .setStyle(granted ? ButtonStyle.Secondary : ButtonStyle.Success)
      .setDisabled(closed || granted),
  );
  return {
    content: [
      `[利用制限の個別解除提案 #${pardonId}] **審査案件 #${caseId} の利用制限解除**`,
      statusLine,
      '※ オブザーバー2名の合意が揃うと直ちに利用制限ロールを解除します。',
    ].join('\n'),
    components: [row],
    allowedMentions: NO_MENTIONS,
  };
}

export const v3GovernanceCommands: V3Command[] = [
  {
    data: new SlashCommandBuilder()
      .setName('governance')
      .setDescription('自律統治システムの状態確認と管理')
      .addSubcommand((sub) => sub.setName('status').setDescription('統治システムの稼働状況を表示します'))
      .addSubcommand((sub) => sub.setName('laws').setDescription('現行規約の一覧を表示します'))
      .addSubcommand((sub) => sub.setName('pause').setDescription('統治の自動進行を一時停止します（管理者のみ）'))
      .addSubcommand((sub) => sub.setName('resume').setDescription('統治の自動進行を再開します（管理者のみ）'))
      .addSubcommand((sub) =>
        sub
          .setName('redact')
          .setDescription('公開資料（論点台帳・適用基準・白書）を削除または初期化します（管理者のみ）')
          .addStringOption((opt) =>
            opt
              .setName('target')
              .setDescription('対象資料の種類')
              .setRequired(true)
              .addChoices(
                { name: '論点台帳を削除（topic_key 指定）', value: 'dossier' },
                { name: '適用基準を削除（ID 指定）', value: 'precedent' },
                { name: '運用方針・白書を既定文面に戻す', value: 'charter_reset' },
              ),
          )
          .addStringOption((opt) => opt.setName('key').setDescription('削除対象の topic_key または ID')),
      ),
    async execute(interaction) {
      if (!interaction.guildId || !interaction.guild) {
        await interaction.reply({ content: 'サーバー内でのみ実行できます。', flags: MessageFlags.Ephemeral });
        return;
      }
      const cfg = store.getGuild(interaction.guildId);
      if (!cfg) {
        await interaction.reply({ content: 'このサーバーでは統治システムが初期化されていません。', flags: MessageFlags.Ephemeral });
        return;
      }
      const sub = interaction.options.getSubcommand();
      if (sub === 'status') {
        const constitution = store.getActiveConstitution(cfg.guild_id);
        const statutes = store.listStatutes(cfg.guild_id, true);
        const activeBills = store.listBills(cfg.guild_id, { activeOnly: true });
        const activeCases = store.listCases(cfg.guild_id, { activeOnly: true });
        const activeSanctions = store.listActiveSanctions(cfg.guild_id);
        const dossiers = store.listDossiers(cfg.guild_id, { limit: 30 });
        const precedents = store.listPrecedents(cfg.guild_id, { limit: 30 });
        const batches = store.listRecentBatches(cfg.guild_id, 50);
        const scenes = store.listActiveScenes(cfg.guild_id, { limit: 50 });
        const issues = store.listIssues(cfg.guild_id, 30);
        const evals = store.listEvaluations(cfg.guild_id, { limit: 30 });
        const site = lawSiteLink(cfg.guild_id);
        const wp = whitepaperSiteLink(cfg.guild_id);
        const lines = [
          `**自律統治ステータス（v3）**`,
          `状態：${cfg.status === 'active' ? '稼働中' : '一時停止中'} / 措置適用：${cfg.enforcement_mode === 'live' ? '実適用' : '記録のみ'}`,
          `現行憲法：v${constitution?.version ?? '?'} / 現行規約：${statutes.length}件（帰結監視中：${evals.filter((e) => e.status === 'monitoring').length}件）`,
          `バッチ観測：直近${batches.length}区間（事例メモ ${scenes.length}件 / 継続課題 ${issues.length}件 / 論点台帳 ${dossiers.length}件 / 適用基準 ${precedents.length}件）`,
          `審議中議案：${activeBills.length}件（熟議中：${activeBills.filter((b) => b.status === 'deliberating').length}件 / 公開投票中：${activeBills.filter((b) => b.status === 'ballot').length}件）`,
          ...activeBills
            .filter((b) => b.status === 'deliberating' && b.deliberation_ends_at)
            .map((b) => `　・議案 #${b.id}「${b.title}」熟議締切：<t:${Math.floor(b.deliberation_ends_at! / 1000)}:R>`),
          ...activeBills
            .filter((b) => b.status === 'ballot' && b.ballot_ends_at)
            .map((b) => `　・議案 #${b.id}「${b.title}」投票締切：<t:${Math.floor(b.ballot_ends_at! / 1000)}:R>`),
          `審査中案件：${activeCases.length}件 / 適用中の利用制限：${activeSanctions.length}件`,
          ...formatGuildTimingLines(cfg),
          cfg.parliament_forum_id ? `議会：<#${cfg.parliament_forum_id}>` : null,
          cfg.ballot_channel_id ? `公開投票：<#${cfg.ballot_channel_id}>` : null,
          site ? `公開規約集：${site}` : null,
          wp ? `運用方針・白書・論点台帳：${wp}` : null,
        ].filter(Boolean);
        await interaction.reply({ content: lines.join('\n'), flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
        return;
      }
      if (sub === 'laws') {
        const statutes = store.listStatutes(cfg.guild_id, true);
        const site = lawSiteLink(cfg.guild_id);
        const list = statutes.length
          ? statutes.map((s) => `• 規約 #${s.id}「${s.title}」（${s.code} v${s.version}）— ${cleanPublicText(s.summary, 90)}`).join('\n')
          : '現行規約はまだ制定されていません。';
        const content = [site ? `公開規約集：${site}` : null, list].filter(Boolean).join('\n').slice(0, 1950);
        await interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
        return;
      }
      if (sub === 'pause' || sub === 'resume') {
        if (!isGuildAdmin(interaction)) {
          await interaction.reply({ content: 'この操作はサーバー管理者のみ実行できます。', flags: MessageFlags.Ephemeral });
          return;
        }
        const nextStatus = sub === 'pause' ? 'paused' : 'active';
        store.updateGuildStatus(cfg.guild_id, nextStatus);
        store.audit(cfg.guild_id, interaction.user.id, `guild.${nextStatus}`, 'guild', cfg.guild_id, {});
        await interaction.reply({
          content: nextStatus === 'paused' ? '統治システムの自動進行を一時停止しました。' : '統治システムの自動進行を再開しました。',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      if (sub === 'redact') {
        if (!isGuildAdmin(interaction)) {
          await interaction.reply({ content: 'この操作はサーバー管理者のみ実行できます。', flags: MessageFlags.Ephemeral });
          return;
        }
        const target = interaction.options.getString('target', true);
        const rawKey = (interaction.options.getString('key') ?? '').trim();
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        if (target === 'charter_reset') {
          resetCharterToDefault(cfg.guild_id);
          await syncLawSiteForGuild(cfg.guild_id).catch(() => {});
          store.audit(cfg.guild_id, interaction.user.id, 'doc.charter_reset', 'charter', 'active', {});
          await interaction.editReply({ content: '運用方針・白書を既定の文面へ戻し、Webポータルへ反映しました。', allowedMentions: NO_MENTIONS });
          return;
        }
        if (target === 'dossier') {
          if (!rawKey) {
            await interaction.editReply({ content: '削除する論点の `topic_key` を指定してください。', allowedMentions: NO_MENTIONS });
            return;
          }
          const key = sanitizeTopicKey(rawKey);
          const removed = store.deleteDossier(cfg.guild_id, key);
          const remoteOk = await deleteRemoteDocument(cfg.guild_id, 'dossiers', key).catch(() => false);
          store.audit(cfg.guild_id, interaction.user.id, 'doc.dossier_redacted', 'dossier', key, { removed, remoteOk });
          await interaction.editReply({
            content: remoteOk
              ? removed
                ? `論点台帳「${key}」を削除し、公開Webからも削除しました。`
                : `ローカルに論点「${key}」はありませんでしたが、公開Web側の削除を完了しました。`
              : `ローカル削除：${removed ? '完了' : '該当なし'}（※公開Web側の削除に失敗しました。時間をおいて再実行してください）`,
            allowedMentions: NO_MENTIONS,
          });
          return;
        }
        if (target === 'precedent') {
          const pid = Number(rawKey);
          if (!Number.isInteger(pid) || pid <= 0) {
            await interaction.editReply({ content: '削除する適用基準の数値 ID を指定してください。', allowedMentions: NO_MENTIONS });
            return;
          }
          const removed = store.deletePrecedent(cfg.guild_id, pid);
          const remoteOk = await deleteRemoteDocument(cfg.guild_id, 'precedents', String(pid)).catch(() => false);
          store.audit(cfg.guild_id, interaction.user.id, 'doc.precedent_redacted', 'precedent', pid, { removed, remoteOk });
          await interaction.editReply({
            content: remoteOk
              ? removed
                ? `適用基準 #${pid} を削除し、公開Webからも削除しました。`
                : `ローカルに適用基準 #${pid} はありませんでしたが、公開Web側の削除を完了しました。`
              : `ローカル削除：${removed ? '完了' : '該当なし'}（※公開Web側の削除に失敗しました。時間をおいて再実行してください）`,
            allowedMentions: NO_MENTIONS,
          });
        }
      }
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName('challenge')
      .setDescription('現行規約に対する施行後 規約適合性審査（憲法審査）を申し立てます')
      .addIntegerOption((opt) => opt.setName('law_id').setDescription('対象の規約番号（例：31）').setRequired(true).setMinValue(1))
      .addStringOption((opt) =>
        opt.setName('reason').setDescription('基本方針・憲法に反すると考える理由').setRequired(true).setMinLength(10).setMaxLength(1000),
      ),
    async execute(interaction) {
      if (!interaction.guildId || !interaction.guild) {
        await interaction.reply({ content: 'サーバー内でのみ実行できます。', flags: MessageFlags.Ephemeral });
        return;
      }
      const cfg = store.getGuild(interaction.guildId);
      if (!cfg) {
        await interaction.reply({ content: 'このサーバーでは統治システムが初期化されていません。', flags: MessageFlags.Ephemeral });
        return;
      }
      const lawId = interaction.options.getInteger('law_id', true);
      const reason = interaction.options.getString('reason', true).trim();
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      try {
        const c = await fileConstitutionalChallenge(interaction.guild, cfg, {
          challengerId: interaction.user.id,
          statuteId: lawId,
          grounds: reason,
        });
        const threadLink = c.thread_id ? `（<#${c.thread_id}>）` : '';
        await interaction.editReply({
          content: `規約 #${lawId} に対する適合性審査申立て（審査案件 #${c.id}）を受理しました${threadLink}。独立審査パネル（3席）が審査します。`,
          allowedMentions: NO_MENTIONS,
        });
      } catch (err) {
        await interaction.editReply({
          content: `適合性審査を申し立てられませんでした：${err instanceof Error ? err.message : String(err)}`,
          allowedMentions: NO_MENTIONS,
        });
      }
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName('pardon')
      .setDescription('適用中の重大な利用制限に対し、オブザーバー2名合意による個別解除を提案します')
      .addIntegerOption((opt) => opt.setName('case_id').setDescription('対象の審査案件番号').setRequired(true).setMinValue(1)),
    async execute(interaction) {
      if (!interaction.guildId || !interaction.guild) {
        await interaction.reply({ content: 'サーバー内でのみ実行できます。', flags: MessageFlags.Ephemeral });
        return;
      }
      const cfg = store.getGuild(interaction.guildId);
      if (!cfg) {
        await interaction.reply({ content: 'このサーバーでは統治システムが初期化されていません。', flags: MessageFlags.Ephemeral });
        return;
      }
      const isObserver = await memberHasObserverRole(interaction, cfg.observer_role_id);
      if (!isObserver && !isGuildAdmin(interaction)) {
        await interaction.reply({
          content: '利用制限の個別解除を提案できるのはオブザーバーまたはサーバー管理者のみです。',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      const caseId = interaction.options.getInteger('case_id', true);
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      try {
        const pardon = await proposePardon(interaction.guild, cfg, {
          proposerId: interaction.user.id,
          proposerIsObserver: isObserver,
          caseId,
        });
        const payload = buildPardonPayload(pardon.id, pardon.case_id, pardon.approvals.length, false, false);
        const channelId = cfg.ballot_channel_id || cfg.records_channel_id || interaction.channelId;
        const ch = await interaction.guild.channels.fetch(channelId).catch(() => null);
        if (ch && ch.isTextBased() && 'send' in ch) {
          const msg = await ch.send(payload).catch(() => null);
          if (msg) store.updatePardon(pardon.id, { message_id: msg.id });
        }
        await interaction.editReply({
          content: `審査案件 #${caseId} の利用制限解除提案 #${pardon.id} を作成しました（現在 ${pardon.approvals.length}/2 名同意）。`,
          allowedMentions: NO_MENTIONS,
        });
      } catch (err) {
        await interaction.editReply({
          content: `解除提案を作成できませんでした：${err instanceof Error ? err.message : String(err)}`,
          allowedMentions: NO_MENTIONS,
        });
      }
    },
  },
];

export async function handleV3Component(
  interaction: Interaction,
  isAllowedGuild?: (guildId: string | null) => boolean,
): Promise<boolean> {
  if (interaction.isButton()) {
    const id = interaction.customId;
    if (!id.startsWith('gov3:')) return false;
    const parts = id.split(':');

    // gov3:case:<caseId>:defend|appeal — works in BOTH DM and PrivateThread!
    if (parts[1] === 'case' && parts.length === 4) {
      const caseId = Number(parts[2]);
      const action = parts[3];
      if (!Number.isInteger(caseId) || (action !== 'defend' && action !== 'appeal')) return true;
      const c = store.getCase(caseId);
      const guildMatch = interaction.guildId ? c?.guild_id === interaction.guildId : Boolean(c && (!isAllowedGuild || isAllowedGuild(c.guild_id)));
      if (!c || !guildMatch || c.accused_id !== interaction.user.id) {
        await interaction.reply({ content: '対象の審査案件が見つからないか、当事者本人のみ操作できます。', flags: MessageFlags.Ephemeral });
        return true;
      }
      const modal = new ModalBuilder()
        .setCustomId(`gov3:modal:${action}:${caseId}`)
        .setTitle(action === 'defend' ? `審査案件 #${caseId} 非公開弁明の提出` : `審査案件 #${caseId} 非公開再審査の申立て`)
        .addComponents(
          new ActionRowBuilder<TextInputBuilder>().addComponents(
            new TextInputBuilder()
              .setCustomId('statement')
              .setLabel(action === 'defend' ? '弁明・事情説明（非公開）' : '再審査の理由・根拠（非公開）')
              .setStyle(TextInputStyle.Paragraph)
              .setMinLength(5)
              .setMaxLength(1800)
              .setRequired(true),
          ),
        );
      await interaction.showModal(modal);
      return true;
    }

    if (!interaction.guildId || !interaction.guild) return false;
    // gov3:ballot:<billId>:approve|veto
    if (parts[1] === 'ballot' && parts.length === 4) {
      const billId = Number(parts[2]);
      const choice = parts[3];
      if (!Number.isInteger(billId) || (choice !== 'approve' && choice !== 'veto')) return true;
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const res = await recordBallotVote(interaction.guild, billId, interaction.user.id, choice);
      await interaction.editReply({ content: res.message, allowedMentions: NO_MENTIONS });
      return true;
    }
    // gov3:pardon:<pardonId>:approve
    if (parts[1] === 'pardon' && parts[3] === 'approve') {
      const pardonId = Number(parts[2]);
      if (!Number.isInteger(pardonId)) return true;
      const cfg = store.getGuild(interaction.guildId);
      if (!cfg) return true;
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const res = await approvePardon(interaction.guild, cfg, pardonId, interaction.user.id);
      const updated = store.getPardon(pardonId);
      if (updated) {
        const closed = updated.status !== 'pending';
        await interaction.message
          .edit(buildPardonPayload(updated.id, updated.case_id, updated.approvals.length, closed, updated.status === 'granted'))
          .catch(() => {});
      }
      await interaction.editReply({ content: res.message, allowedMentions: NO_MENTIONS });
      return true;
    }
    return false;
  }

  if (interaction.isModalSubmit()) {
    const id = interaction.customId;
    if (!id.startsWith('gov3:modal:')) return false;
    const parts = id.split(':');
    const action = parts[2];
    const caseId = Number(parts[3]);
    if (!Number.isInteger(caseId)) return true;

    const c = store.getCase(caseId);
    const guildMatch = interaction.guildId ? c?.guild_id === interaction.guildId : Boolean(c && (!isAllowedGuild || isAllowedGuild(c.guild_id)));
    if (!c || !guildMatch || c.accused_id !== interaction.user.id) {
      await interaction.reply({ content: '対象の審査案件が見つからないか、当事者本人のみ提出できます。', flags: MessageFlags.Ephemeral });
      return true;
    }
    const targetGuild =
      interaction.guild ??
      interaction.client.guilds.cache.get(c.guild_id) ??
      (await interaction.client.guilds.fetch(c.guild_id).catch(() => null));
    if (!targetGuild) {
      await interaction.reply({ content: '対象サーバーに接続できませんでした。時間をおいて再度お試しください。', flags: MessageFlags.Ephemeral });
      return true;
    }

    const statement = interaction.fields.getTextInputValue('statement').trim();
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const res =
      action === 'defend'
        ? await submitCaseDefense(targetGuild, caseId, interaction.user.id, statement)
        : action === 'appeal'
          ? await submitCaseAppeal(targetGuild, caseId, interaction.user.id, statement)
          : { ok: false, message: '未対応の操作です。' };
    await interaction.editReply({ content: res.message, allowedMentions: NO_MENTIONS });
    return true;
  }

  return false;
}
