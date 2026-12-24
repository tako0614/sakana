import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  InteractionContextType,
  MessageFlags,
  SlashCommandBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type GuildMember,
  type Interaction,
  type MessageMentionOptions
} from 'discord.js';

import {
  checkFtsIntegrity,
  approximateMessageCount,
  countMessages,
  getEmbedState,
  getGuildState,
  listChannelStates,
  purgeGuild,
  rebuildFts
} from './db.js';
import { cancelJob, coverageReport, getRunningJob, runCoverageJob, runIndexJob, type CoverageReport } from './indexer.js';
import { embedPreflight, runEmbedJob, type EmbedPreflight } from './embed-job.js';
import { chunkCoverage } from './chunks.js';
import { errorMessage } from './guards.js';
import { canManageIndex, canSeeDeleted, getChannelScope } from './permissions.js';
import { QueryError } from './query.js';
import {
  aggregateSearch,
  countSearchVisibility,
  getContext,
  search,
  searchSummary,
  topDomains,
  topReactionEmojis
} from './search.js';
import {
  bar,
  excerpt,
  formatNumber,
  formatRanking,
  formatResult,
  messageLink,
  relativeTime,
  shortDate,
  sparkline
} from './render.js';
import type {
  AggregateRow,
  ArchiveJob,
  CoverageJob,
  EmbedJob,
  FilterCondition,
  GuildIndexStateRow,
  IndexJob,
  MessageRow,
  SearchOptions
} from './types.js';
import { publicChannels } from './visibility.js';

const PAGE_SIZE = 5;
const SESSION_TTL_MS = 15 * 60_000;
// 1人が検索を連打してもメモリが増え続けないよう、保持するページ送りの数に上限を置く
const MAX_SESSIONS = 500;
// 返事の中のユーザー名・ロール・@everyone で誰も呼ばない。検索語や結果の本文は
// 利用者の入力なので、<@&ロール> や @everyone が混ざっていても通知を飛ばさない。
const NO_MENTIONS: MessageMentionOptions = { parse: [] };
const WEEKDAY_LABELS = ['日', '月', '火', '水', '木', '金', '土'];

// 公開の返事に出せない結果 (このチャンネルの全員が見られるとは限らない発言) が混ざったときの断り
const PRIVATE_NOTICE = '🔒 結果に、このチャンネルの全員が見られるとは限らないメッセージ (非公開の場所・削除済み) が含まれるため、実行した人にだけ表示しました。';
const PRIVATE_NOTE = '🔒 このチャンネルの全員が見られるとは限らない結果が含まれるため、あなたにだけ表示しています。';

type GuildCommand = ChatInputCommandInteraction<'cached'>;
type GuildButton = ButtonInteraction<'cached'>;

interface CommandSearchOptions extends SearchOptions {
  query: string;
  extra: FilterCondition[];
}

interface SearchSession {
  options: CommandSearchOptions;
  total: number;
  label: string;
  userId: string;
  guildId: string;
  expiresAt: number;
}

const sessions = new Map<string, SearchSession>();

function saveSession(token: string, payload: Omit<SearchSession, 'expiresAt'>): void {
  const now = Date.now();
  for (const [key, value] of sessions) {
    if (value.expiresAt <= now) sessions.delete(key);
  }
  // Map は入れた順に並ぶので、先頭がいちばん古い
  while (sessions.size >= MAX_SESSIONS) {
    const oldest = sessions.keys().next();
    if (oldest.done) break;
    sessions.delete(oldest.value);
  }
  sessions.set(token, { ...payload, expiresAt: now + SESSION_TTL_MS });
}

/** サーバー内 (キャッシュ済み) のコマンドか。DM や未キャッシュのサーバーでは使わせない。 */
function requireGuild(interaction: ChatInputCommandInteraction): interaction is GuildCommand {
  if (interaction.guildId && interaction.guild) return true;
  interaction.reply({ content: 'このコマンドはサーバー内でのみ使用できます。', flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS })
    .catch(() => {});
  return false;
}

function isGuildButton(interaction: ButtonInteraction): interaction is GuildButton {
  return Boolean(interaction.guildId) && interaction.guild !== null;
}

function collectFilters(interaction: GuildCommand): FilterCondition[] {
  const extra: FilterCondition[] = [];

  const user = interaction.options.getUser('from');
  if (user) extra.push({ key: 'from', value: user.id });

  const channel = interaction.options.getChannel('in');
  if (channel) extra.push({ key: 'in', value: channel.id });

  const after = interaction.options.getString('after');
  if (after) extra.push({ key: 'after', value: after });

  const before = interaction.options.getString('before');
  if (before) extra.push({ key: 'before', value: before });

  const has = interaction.options.getString('has');
  if (has) extra.push({ key: 'has', value: has });

  return extra;
}

function describeQuery(query: string, extra: readonly FilterCondition[]): string {
  const parts: string[] = [];
  if (query) parts.push(query);
  for (const condition of extra) {
    const value = /^\d{16,21}$/.test(condition.value) && condition.key === 'from'
      ? `<@${condition.value}>`
      : /^\d{16,21}$/.test(condition.value) && condition.key === 'in'
        ? `<#${condition.value}>`
        : condition.value;
    parts.push(`${condition.key}:${value}`);
  }
  return parts.join(' ') || '(条件なし)';
}

async function commandMember(interaction: GuildCommand): Promise<GuildMember> {
  return interaction.member ?? await interaction.guild.members.fetch(interaction.user.id);
}

async function buildSearchOptions(interaction: GuildCommand, { sort }: { sort?: string } = {}): Promise<CommandSearchOptions> {
  const member = await commandMember(interaction);

  return {
    guildId: interaction.guildId,
    query: interaction.options.getString('query') ?? '',
    extra: collectFilters(interaction),
    channelScope: getChannelScope(interaction.guild, member),
    allowDeleted: canSeeDeleted(member),
    sort: sort ?? interaction.options.getString('sort') ?? 'new'
  };
}

/**
 * このチャンネルにいる全員が見られるチャンネル。公開の返事に載せてよい範囲。
 * 実行者の権限で見えるもの (getChannelScope) ではなく、@everyone と bot が読める場所と
 * このチャンネル自身だけ。それ以外の発言が混ざる結果は本人にだけ見せる。
 */
function sharedChannels(interaction: GuildCommand | GuildButton): Set<string> {
  const ids = new Set(publicChannels(interaction.guildId, interaction.guild));
  if (interaction.channelId) ids.add(interaction.channelId);
  return ids;
}

/** 公開の返事に載せてよい発言か。削除済みは誰に対しても本人だけに見せる。 */
function isShareable(row: Pick<MessageRow, 'channel_id' | 'deleted'>, shared: ReadonlySet<string>): boolean {
  return !row.deleted && shared.has(row.channel_id);
}

interface ResultPayload {
  embeds: EmbedBuilder[];
  components?: ActionRowBuilder<ButtonBuilder>[];
}

/**
 * 公開で defer した返事を、断り書きに差し替えてから本人だけに結果を送る。
 * defer した返事は後から ephemeral にできないので、続きの followUp で送る
 * (editReply を先に済ませておかないと、最初の followUp が defer の返事を置き換えて公開になる)。
 */
async function replyPrivately(interaction: GuildCommand, payload: ResultPayload): Promise<void> {
  await interaction.editReply({ content: PRIVATE_NOTICE, embeds: [], components: [], allowedMentions: NO_MENTIONS });
  await interaction.followUp({ ...payload, content: PRIVATE_NOTE, flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
}

function emptyArchiveEmbed(): EmbedBuilder {
  return new EmbedBuilder()
    .setColor('#2b2d31')
    .setTitle('インデックスがまだありません')
    .setDescription('管理者が `/index build` を実行するとサーバーの過去ログを取り込めます。');
}

interface SearchPageInput {
  options: SearchOptions;
  page: number;
  total: number;
  label: string;
}

function renderSearchPage({ options, page, total, label }: SearchPageInput): { embed: EmbedBuilder; rows: MessageRow[]; pages: number } {
  const offset = page * PAGE_SIZE;
  const { rows, built } = search(options, { limit: PAGE_SIZE, offset });
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  const embed = new EmbedBuilder()
    .setColor('#2b2d31')
    .setTitle(`🔎 ${formatNumber(total)} 件ヒット`)
    .setDescription(
      rows.length === 0
        ? '該当するメッセージがありませんでした。'
        : rows.map((row, index) => formatResult(row, offset + index + 1, built.terms)).join('\n\n').slice(0, 4000)
    )
    .setFooter({ text: `${page + 1} / ${pages} ページ ・ 並び順: ${built.sortKey} ・ ${label}`.slice(0, 2000) });

  return { embed, rows, pages };
}

function paginationRow(token: string, page: number, pages: number): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`archive:page:${token}:${page - 1}`)
      .setLabel('前へ')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page <= 0),
    new ButtonBuilder()
      .setCustomId(`archive:page:${token}:${page + 1}`)
      .setLabel('次へ')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(page >= pages - 1),
    new ButtonBuilder()
      .setCustomId(`archive:shuffle:${token}`)
      .setLabel('ランダムに1件')
      .setStyle(ButtonStyle.Secondary)
  );
}

/** 公開の進捗に出すチャンネル。名前ではなく <#ID> にして、見えない人には名前を伏せる。 */
function currentChannelLabel(job: ArchiveJob): string {
  if (!job.currentChannelId) return job.currentChannel ?? '-';
  return `<#${job.currentChannelId}>${job.currentChannel?.endsWith('(再試行)') ? ' (再試行)' : ''}`;
}

/**
 * 何のジョブが動いているのかを出す。
 * 「既に別のジョブが実行中」だけだと、起動時のキャッチアップが握っている場合に
 * 何を待てばいいのか分からない (実際にそれで詰まった)。
 */
function runningJobMessage(guildId: string): string {
  const job = getRunningJob(guildId);
  if (!job) return '既に別のジョブが実行中です。`/index status` で確認できます。';

  const elapsed = Math.round((Date.now() - job.startedAt) / 1000);
  const progress = job.channelsTotal > 0 ? ` ${job.channelsDone}/${job.channelsTotal}` : '';
  const label = job.mode === 'catchup'
    ? '起動時の取りこぼし確認'
    : job.mode === 'verify' ? '穴埋め' : job.mode;

  return [
    `いま「${label}」が実行中です${progress} (${elapsed}秒経過)。`,
    job.mode === 'catchup'
      ? '起動直後は取りこぼしの確認が走るので、終わってからもう一度実行してください。'
      : '`/index status` で進捗、`/index cancel` で中止できます。'
  ].join('');
}

function queryErrorText(error: QueryError): string {
  return `⚠️ ${error.message}`;
}

// ---------------------------------------------------------------- /index

const indexCommand = {
  data: new SlashCommandBuilder()
    .setName('index')
    .setDescription('サーバーの過去ログを検索インデックスに取り込みます (管理者用)')
    // Discord の default_member_permissions で絞ると、ARCHIVE_ADMIN_USERS で
    // 許可した人からもコマンド自体が見えなくなる (入力候補に出ない)。
    // 可視性は開けて、実行可否は execute 側の canManageIndex で判定する。
    .setContexts(InteractionContextType.Guild)
    .addSubcommand((sub) => sub
      .setName('build')
      .setDescription('全チャンネルを最古まで遡って取り込みます (時間がかかります)'))
    .addSubcommand((sub) => sub
      .setName('update')
      .setDescription('前回の続きから最新のメッセージだけを取り込みます'))
    .addSubcommand((sub) => sub
      .setName('verify')
      .setDescription('取りこぼした期間 (bot 停止中など) を探して埋めます'))
    .addSubcommand((sub) => sub
      .setName('embed')
      .setDescription('意味検索用のベクトルを作ります (時間がかかります)')
      .addBooleanOption((option) => option
        .setName('rebuild')
        .setDescription('既存のベクトルを捨てて作り直す (モデルを変えたとき)')
        .setRequired(false)))
    .addSubcommand((sub) => sub
      .setName('repair')
      .setDescription('全文検索の索引を検査し、壊れていたら作り直します'))
    .addSubcommand((sub) => sub
      .setName('status')
      .setDescription('インデックスの状態を表示します'))
    .addSubcommand((sub) => sub
      .setName('cancel')
      .setDescription('実行中のインデックス作成を中止します'))
    .addSubcommand((sub) => sub
      .setName('reset')
      .setDescription('このサーバーのインデックスを全削除します')),

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!requireGuild(interaction)) return;

    const member = await commandMember(interaction);
    if (!canManageIndex(member)) {
      await interaction.reply({
        content: 'このコマンドは Observer ロール保持者・「サーバー管理」権限を持つ人・`ARCHIVE_ADMIN_USERS` 登録者だけが使えます。',
        flags: MessageFlags.Ephemeral,
        allowedMentions: NO_MENTIONS
      });
      return;
    }

    const sub = interaction.options.getSubcommand();

    if (sub === 'status') return showStatus(interaction);
    if (sub === 'cancel') return cancelIndex(interaction);
    if (sub === 'reset') return confirmReset(interaction);
    if (sub === 'verify') return startVerify(interaction);
    if (sub === 'embed') return startEmbed(interaction);
    if (sub === 'repair') return repairFts(interaction);

    return startIndex(interaction, sub === 'build' ? 'full' : 'update');
  }
};

async function showStatus(interaction: GuildCommand): Promise<void> {
  const guildId = interaction.guildId;
  const state = getGuildState(guildId);

  if (!state) {
    await interaction.reply({ embeds: [emptyArchiveEmbed()], flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
    return;
  }

  // better-sqlite3 は同期なので、ここから先の SQL が Discord の応答期限 (3秒) を
  // 超えると返事が届かない。先に受け付けてから組み立てる。
  await interaction.deferReply();

  try {
    await interaction.editReply({ embeds: [buildStatusEmbed(interaction, state)], allowedMentions: NO_MENTIONS });
  } catch (error) {
    console.error('index status failed:', error);
    await interaction.editReply({ content: `状態を取得できませんでした: ${errorMessage(error).slice(0, 200)}`, allowedMentions: NO_MENTIONS })
      .catch(() => {});
  }
}

function buildStatusEmbed(interaction: GuildCommand, state: GuildIndexStateRow): EmbedBuilder {
  const guildId = interaction.guildId;
  const job = getRunningJob(guildId);
  const channels = listChannelStates(guildId);

  const incomplete = channels.filter((channel) => channel.complete !== 1);
  const failed = channels.filter((channel) => channel.last_error);

  const embed = new EmbedBuilder()
    .setColor('#2b2d31')
    .setTitle('📚 インデックスの状態')
    .addFields(
      { name: '状態', value: job ? `実行中 (${job.mode})` : state.status, inline: true },
      // 全行を数えると100万件で分単位になる。取り込み終了時点のチャンネル別件数の合計。
      { name: 'メッセージ数 (概数)', value: formatNumber(approximateMessageCount(guildId)), inline: true },
      { name: 'チャンネル数', value: formatNumber(channels.length), inline: true }
    );

  if (job) {
    embed.addFields({
      name: '進捗',
      value: [
        `チャンネル: ${job.channelsDone} / ${job.channelsTotal}`,
        `取り込み: ${formatNumber(job.messagesIndexed)} 件`,
        `現在: ${currentChannelLabel(job)}`
      ].join('\n')
    });
  } else if (state.finished_at) {
    embed.addFields({ name: '最終実行', value: relativeTime(state.finished_at), inline: true });
  }

  // 「取りこぼしが無いか」に答えられるようにする。単一カーソルだった頃は
  // 落ちていた期間の穴が見えなかった。
  const coverage = coverageReport(guildId);
  embed.addFields({
    name: '被覆',
    value: coverage.clean
      ? '穴なし (記録済みの区間が連続しています)'
      : [
        coverage.gapCount > 0
          ? `⚠️ 穴 ${coverage.gapCount} 件 (合計 ${formatDuration(coverage.gapMs)})`
          : '',
        ...coverage.worst.map((entry) => `<#${entry.channelId}> ${entry.gaps}件 / ${formatDuration(entry.ms)}`),
        // 「半分だけ取り込んだ」は区間が1本に見えるので、隙間の数だけでは絶対に出ない
        coverage.headMissingCount > 0
          ? `⚠️ 先頭まで遡れていない ${coverage.headMissingCount} チャンネル`
          : '',
        ...coverage.headMissing.map((entry) => `<#${entry.channelId}> 冒頭 ${formatDuration(entry.ms)} 未取得`),
        coverage.unspanned.length > 0
          ? `⚠️ 区間の記録が無い ${coverage.unspanned.length} チャンネル (次の起動時に区間を作って追いつきます)`
          : '',
        '`/index verify` で埋められます (削除済みメッセージは復元できません)'
      ].filter(Boolean).join('\n')
  });

  // 意味検索の被覆。部分的なまま「無い=言っていない」と読まれないように数字を出す。
  const embedState = getEmbedState(guildId);
  if (embedState?.model_id) {
    try {
      const vec = chunkCoverage(guildId, embedState.model_id);
      embed.addFields({
        name: '意味検索 (会話単位)',
        value: [
          `${formatNumber(vec.done)} / ${formatNumber(vec.total)} 会話 (${Math.round(vec.ratio * 100)}%)`,
          `${formatNumber(vec.messages)} 件の発言を含む`,
          embedState.status === 'error' ? `⚠️ ${embedState.last_error ?? 'エラー'}` : ''
        ].filter(Boolean).join('\n'),
        inline: true
      });
    } catch {
      // 埋め込み未使用の構成でも status は出せるようにする
    }
  }

  // 実体の無いチャンネル。権限を判定できないので一般メンバーの検索からは
  // 黙って落ちている。数を出さないと「昔の発言が無い」の原因が分からない。
  const orphaned = channels.filter((channel) => (
    !channel.is_thread && !interaction.guild.channels.cache.has(channel.channel_id)
  ));

  if (orphaned.length > 0) {
    const messages = orphaned.reduce((sum, channel) => sum + (channel.message_count ?? 0), 0);
    embed.addFields({
      name: `サーバーから消えたチャンネル (${orphaned.length})`,
      value: [
        `${formatNumber(messages)} 件のメッセージを保持しています。`,
        '権限を判定できないので一般メンバーの検索には出ません (管理者と `ARCHIVE_ADMIN_USERS` の人には出ます)。'
      ].join('')
    });
  }

  if (incomplete.length > 0) {
    embed.addFields({
      name: `未完了のチャンネル (${incomplete.length})`,
      value: incomplete.slice(0, 10).map((channel) => `<#${channel.channel_id}>`).join(' ') || '-'
    });
  }

  if (failed.length > 0) {
    embed.addFields({
      name: `エラーが出たチャンネル (${failed.length})`,
      value: failed.slice(0, 5).map((channel) => `<#${channel.channel_id}>: ${channel.last_error}`).join('\n').slice(0, 1000)
    });
  }

  const top = channels.slice(0, 10);
  const first = top[0];
  if (first) {
    const max = first.message_count;
    embed.addFields({
      name: 'メッセージが多いチャンネル',
      value: top.map((channel) => `<#${channel.channel_id}> ${bar(channel.message_count, max, 10)} \`${formatNumber(channel.message_count)}\``).join('\n')
    });
  }

  return embed;
}

function formatDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes}分`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}時間${minutes % 60}分`;
  return `${Math.floor(hours / 24)}日${hours % 24}時間`;
}

/**
 * 全文検索の索引を検査して、壊れていたら作り直す。
 *
 * 索引が本体とずれると「件数は合っているのに古い行だけ引けない」状態になり、
 * 症状が出ないまま検索結果が痩せる。直す手段がリポジトリに無かったので用意する。
 */
async function repairFts(interaction: GuildCommand): Promise<void> {
  await interaction.deferReply();

  const first = checkFtsIntegrity();
  if (first.ok) {
    await interaction.editReply({ content: '全文検索の索引は本体と一致しています (作り直しは不要)。', allowedMentions: NO_MENTIONS });
    return;
  }

  await interaction.editReply({ content: `⚠️ 索引が本体とずれています (${first.error})。作り直します…`, allowedMentions: NO_MENTIONS });

  try {
    rebuildFts();
  } catch (error) {
    await interaction.editReply({ content: `索引の作り直しに失敗しました: ${errorMessage(error).slice(0, 300)}`, allowedMentions: NO_MENTIONS });
    return;
  }

  const second = checkFtsIntegrity();
  await interaction.editReply({
    content: second.ok
      ? '索引を作り直しました。検索が痩せていた分は元に戻ります。'
      : `作り直しましたが、まだ食い違っています: ${second.error}`,
    allowedMentions: NO_MENTIONS
  });
}

/** 進捗の投稿 (interaction のトークンは15分で切れるので、通常のメッセージに出す)。 */
async function postProgress(interaction: GuildCommand, embed: EmbedBuilder) {
  return interaction.channel?.send({ embeds: [embed], allowedMentions: NO_MENTIONS }).catch(() => null) ?? null;
}

function failureEmbed(title: string, error: unknown): EmbedBuilder {
  return new EmbedBuilder().setColor('#ed4245').setTitle(title).setDescription(errorMessage(error).slice(0, 2000));
}

async function startVerify(interaction: GuildCommand): Promise<void> {
  if (!getGuildState(interaction.guildId)) {
    await interaction.reply({ embeds: [emptyArchiveEmbed()], flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
    return;
  }

  if (getRunningJob(interaction.guildId)) {
    await interaction.reply({ content: runningJobMessage(interaction.guildId), flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
    return;
  }

  const before = coverageReport(interaction.guildId);

  await interaction.reply({
    content: before.gapCount === 0
      ? '🔍 記録済みの穴はありませんが、末尾の取りこぼしがないか確認します。'
      : `🔍 穴 ${before.gapCount} 件 (合計 ${formatDuration(before.gapMs)}) を埋めます。`,
    allowedMentions: NO_MENTIONS
  });

  // 進捗は interaction ではなく通常メッセージに出す (トークンは15分で切れる)
  const statusMessage = await postProgress(interaction, verifyEmbed(null));

  let lastEdit = 0;
  const onProgress = (job: CoverageJob): void => {
    const now = Date.now();
    if (now - lastEdit < 5000) return;
    lastEdit = now;
    statusMessage?.edit({ embeds: [verifyEmbed(job)], allowedMentions: NO_MENTIONS }).catch(() => {});
  };

  try {
    const job = await runCoverageJob(interaction.guild, { mode: 'verify', onProgress });
    const after = coverageReport(interaction.guildId);
    await statusMessage?.edit({ embeds: [verifyEmbed(job, after, true)], allowedMentions: NO_MENTIONS }).catch(() => {});
  } catch (error) {
    console.error('Verify job failed:', error);
    await statusMessage?.edit({ embeds: [failureEmbed('確認に失敗しました', error)], allowedMentions: NO_MENTIONS }).catch(() => {});
  }
}

function verifyEmbed(job: CoverageJob | null, after: CoverageReport | null = null, done = false): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setColor(done ? '#3ba55d' : '#2b2d31')
    .setTitle(done ? '✅ 取りこぼしの確認が終わりました' : '🔍 取りこぼしを確認中…');

  if (!job) {
    embed.setDescription('チャンネルを走査しています…');
    return embed;
  }

  const ratio = job.channelsTotal > 0 ? job.channelsDone / job.channelsTotal : 0;

  embed.setDescription([
    `${bar(ratio * 100, 100, 20)} ${Math.round(ratio * 100)}%`,
    '',
    `チャンネル: **${job.channelsDone} / ${job.channelsTotal}**`,
    `取り込み: **${formatNumber(job.messagesIndexed)}** 件`,
    `埋めた穴: **${job.gapsClosed}**`,
    job.cancelled ? '⏹️ 中止しました' : `現在: ${currentChannelLabel(job)}`
  ].join('\n'));

  if (done && after) {
    embed.addFields({
      name: '残りの穴',
      value: after.gapCount === 0
        ? 'なし'
        : `${after.gapCount} 件 (合計 ${formatDuration(after.gapMs)})。削除済みメッセージは Discord 側にも無いので埋まりません。`
    });
  }

  return embed;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)}GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)}MB`;
  return `${Math.round(bytes / 1024)}KB`;
}

async function startEmbed(interaction: GuildCommand): Promise<void> {
  if (!getGuildState(interaction.guildId)) {
    await interaction.reply({ embeds: [emptyArchiveEmbed()], flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
    return;
  }

  if (getRunningJob(interaction.guildId)) {
    await interaction.reply({ content: runningJobMessage(interaction.guildId), flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
    return;
  }

  const rebuild = interaction.options.getBoolean('rebuild') ?? false;

  await interaction.deferReply();

  let preflight: EmbedPreflight;
  try {
    preflight = await embedPreflight(interaction.guildId);
  } catch (error) {
    await interaction.editReply({
      content: [
        '意味検索の準備に失敗しました。Python 側の依存が揃っていない可能性があります。',
        `\`\`\`${errorMessage(error).slice(0, 500)}\`\`\``,
        '`pip install -r requirements.txt` を確認してください。'
      ].join('\n'),
      allowedMentions: NO_MENTIONS
    });
    return;
  }

  // 見積りは推定値ではなく SQL で数えた実数を出す
  const target = rebuild ? preflight.total : preflight.remaining;
  await interaction.editReply({
    content: [
      `🧠 埋め込み対象 **${formatNumber(target)} 件**`,
      `推定 **${Math.max(1, Math.round(preflight.estimatedMs / 60_000))} 分** / 追加ディスク **${formatBytes(target * (preflight.dim + 76))}**`,
      `モデル: \`${preflight.dim}次元\` ・ 既に完了: ${formatNumber(preflight.done)} 件`,
      rebuild ? '⚠️ rebuild:true なので既存のベクトルを捨てて作り直します。' : ''
    ].filter(Boolean).join('\n'),
    allowedMentions: NO_MENTIONS
  });

  const statusMessage = await postProgress(interaction, embedJobEmbed(null));

  let lastEdit = 0;
  const onProgress = (job: EmbedJob): void => {
    const now = Date.now();
    if (now - lastEdit < 5000) return;
    lastEdit = now;
    statusMessage?.edit({ embeds: [embedJobEmbed(job)], allowedMentions: NO_MENTIONS }).catch(() => {});
  };

  try {
    const job = await runEmbedJob(interaction.guild, { mode: 'forward', rebuild, onProgress });
    await statusMessage?.edit({ embeds: [embedJobEmbed(job, true)], allowedMentions: NO_MENTIONS }).catch(() => {});
  } catch (error) {
    console.error('Embed job failed:', error);
    await statusMessage?.edit({ embeds: [failureEmbed('埋め込みに失敗しました', error)], allowedMentions: NO_MENTIONS }).catch(() => {});
  }
}

function embedJobEmbed(job: EmbedJob | null, done = false): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setColor(done ? '#3ba55d' : '#2b2d31')
    .setTitle(done ? '✅ 埋め込みが完了しました' : '🧠 埋め込み中…');

  if (!job) {
    embed.setDescription('モデルを読み込んでいます (初回はダウンロードに時間がかかります)…');
    return embed;
  }

  const total = job.channelsTotal;
  const ratio = total > 0 ? Math.min(1, job.messagesIndexed / total) : 0;
  const remaining = Math.max(0, total - job.messagesIndexed);
  const eta = job.rate > 0 ? Math.round(remaining / job.rate / 60) : null;

  embed.setDescription([
    `${bar(ratio * 100, 100, 20)} ${Math.round(ratio * 100)}%`,
    '',
    `埋め込み: **${formatNumber(job.embedded)}** 件 / 対象外: ${formatNumber(job.skipped)} 件`,
    job.rate > 0 ? `速度: **${job.rate} 件/秒**${eta !== null && !done ? ` (残り約 ${eta} 分)` : ''}` : '',
    job.cancelled ? '⏹️ 中止しました' : ''
  ].filter(Boolean).join('\n'));

  return embed;
}

async function cancelIndex(interaction: GuildCommand): Promise<void> {
  const cancelled = cancelJob(interaction.guildId);
  await interaction.reply({
    content: cancelled ? '中止をリクエストしました。現在のチャンネルの処理が終わり次第停止します。' : '実行中のインデックス作成はありません。',
    flags: MessageFlags.Ephemeral,
    allowedMentions: NO_MENTIONS
  });
}

async function confirmReset(interaction: GuildCommand): Promise<void> {
  const count = countMessages(interaction.guildId);

  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`archive:reset:${interaction.user.id}`)
      .setLabel('削除する')
      .setStyle(ButtonStyle.Danger),
    new ButtonBuilder()
      .setCustomId(`archive:cancelreset:${interaction.user.id}`)
      .setLabel('やめる')
      .setStyle(ButtonStyle.Secondary)
  );

  await interaction.reply({
    content: `⚠️ このサーバーのインデックス **${formatNumber(count)} 件** を削除します。取り込み直すには再度 \`/index build\` が必要です。`,
    components: [row],
    flags: MessageFlags.Ephemeral,
    allowedMentions: NO_MENTIONS
  });
}

async function startIndex(interaction: GuildCommand, mode: 'full' | 'update'): Promise<void> {
  if (getRunningJob(interaction.guildId)) {
    await interaction.reply({
      content: '既にインデックス作成が実行中です。`/index status` で進捗を確認できます。',
      flags: MessageFlags.Ephemeral,
      allowedMentions: NO_MENTIONS
    });
    return;
  }

  await interaction.reply({
    content: mode === 'full'
      ? '📚 全チャンネルの過去ログ取り込みを開始します。進捗はこのチャンネルに投稿します。'
      : '🔄 差分の取り込みを開始します。',
    allowedMentions: NO_MENTIONS
  });

  // 進捗表示は interaction ではなく通常メッセージに出す。
  // interaction のトークンは15分で切れるが、全件取り込みはそれより長くかかるため。
  const statusMessage = await postProgress(interaction, jobEmbed(null, mode));

  let lastEdit = 0;

  const onProgress = (job: IndexJob): void => {
    const now = Date.now();
    if (now - lastEdit < 5000) return;
    lastEdit = now;
    statusMessage?.edit({ embeds: [jobEmbed(job, mode)], allowedMentions: NO_MENTIONS }).catch(() => {});
  };

  try {
    const job = await runIndexJob(interaction.guild, { mode, onProgress });
    await statusMessage?.edit({ embeds: [jobEmbed(job, mode, true)], allowedMentions: NO_MENTIONS }).catch(() => {});
  } catch (error) {
    console.error('Index job failed:', error);
    await statusMessage?.edit({ embeds: [failureEmbed('インデックス作成に失敗しました', error)], allowedMentions: NO_MENTIONS }).catch(() => {});
  }
}

/**
 * bot が読めなかったチャンネル。進捗はチャンネルに公開で出るので、名前ではなく <#ID> で並べる
 * (読めない人には名前が伏せられる。非公開チャンネルの名前を進捗で晒さない)。
 */
function skippedChannelsText(job: IndexJob): string {
  const ids = new Set(job.skippedIds ?? []);
  for (const entry of job.skipped ?? []) {
    if (typeof entry !== 'string' && entry.channelId) ids.add(entry.channelId);
  }
  return [...ids].slice(0, 15).map((id) => `<#${id}>`).join(', ').slice(0, 1000) || '-';
}

function jobEmbed(job: IndexJob | null, mode: 'full' | 'update', done = false): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setColor(done ? (job?.cancelled ? '#faa61a' : '#3ba55d') : '#2b2d31')
    .setTitle(done
      ? (job?.cancelled ? '⏹️ インデックス作成を中止しました' : '✅ インデックス作成が完了しました')
      : '📚 インデックス作成中…');

  if (!job) {
    embed.setDescription('チャンネル一覧を取得しています…');
    return embed;
  }

  const ratio = job.channelsTotal > 0 ? job.channelsDone / job.channelsTotal : 0;

  embed.setDescription([
    `${bar(ratio * 100, 100, 20)} ${Math.round(ratio * 100)}%`,
    '',
    `チャンネル: **${job.channelsDone} / ${job.channelsTotal}**`,
    `取り込み: **${formatNumber(job.messagesIndexed)}** 件`,
    job.cancelled ? '⏹️ 中止しました' : `現在: ${currentChannelLabel(job)}`,
    `モード: ${mode === 'full' ? '全件' : '差分'}`
  ].join('\n'));

  const skipped = job.skipped ?? [];
  if (done && skipped.length > 0) {
    embed.addFields({
      name: `Bot が読めなかったチャンネル (${skipped.length})`,
      value: skippedChannelsText(job)
    });
  }

  return embed;
}

// ---------------------------------------------------------------- /search

const searchCommand = {
  data: new SlashCommandBuilder()
    .setName('search')
    .setDescription('過去ログを検索します (OR / 除外 / 正規表現 / リアクション数などが使えます)')
    .setContexts(InteractionContextType.Guild)
    .addStringOption((option) => option
      .setName('query')
      .setDescription('例: 会議 -中止 / "明日の予定" / (猫 OR 犬) has:image / regex:/^https?/')
      .setRequired(false))
    .addUserOption((option) => option
      .setName('from')
      .setDescription('投稿者で絞り込む')
      .setRequired(false))
    .addChannelOption((option) => option
      .setName('in')
      .setDescription('チャンネルで絞り込む (スレッドも含む)')
      .setRequired(false))
    .addStringOption((option) => option
      .setName('after')
      .setDescription('この日以降 (2024-05-01 / 2024-05 / 2020 / 7d / today)')
      .setRequired(false))
    .addStringOption((option) => option
      .setName('before')
      .setDescription('この日より前 (2024-05-01 / 2024-05 / 7d)')
      .setRequired(false))
    .addStringOption((option) => option
      .setName('has')
      .setDescription('添付や種類で絞り込む')
      .setRequired(false)
      .addChoices(
        { name: 'link (URL入り)', value: 'link' },
        { name: 'image (画像)', value: 'image' },
        { name: 'video (動画)', value: 'video' },
        { name: 'file (添付あり)', value: 'file' },
        { name: 'embed (埋め込み)', value: 'embed' },
        { name: 'reaction (リアクションあり)', value: 'reaction' },
        { name: 'code (コードブロック)', value: 'code' }
      ))
    .addStringOption((option) => option
      .setName('sort')
      .setDescription('並び順')
      .setRequired(false)
      .addChoices(
        { name: '新しい順', value: 'new' },
        { name: '古い順', value: 'old' },
        { name: 'リアクションが多い順', value: 'reactions' },
        { name: '長い順', value: 'long' },
        { name: 'ランダム', value: 'random' }
      )),

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!requireGuild(interaction)) return;

    if (!getGuildState(interaction.guildId)) {
      await interaction.reply({ embeds: [emptyArchiveEmbed()], flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
      return;
    }

    await interaction.deferReply();

    try {
      const options = await buildSearchOptions(interaction);

      if (!options.query && options.extra.length === 0) {
        await interaction.editReply({ content: '検索条件を1つ以上指定してください。使い方は `/searchhelp` で確認できます。', allowedMentions: NO_MENTIONS });
        return;
      }

      // 件数と「公開の場に出せない結果」の件数を1回で数える
      const { total, restricted } = countSearchVisibility(options, [...sharedChannels(interaction)]);
      const label = describeQuery(options.query, options.extra);
      const { embed, pages } = renderSearchPage({ options, page: 0, total, label });

      const token = interaction.id;
      saveSession(token, { options, total, label, userId: interaction.user.id, guildId: interaction.guildId });

      const components = total > PAGE_SIZE ? [paginationRow(token, 0, pages)] : [];
      if (restricted > 0) {
        await replyPrivately(interaction, { embeds: [embed], components });
        return;
      }

      await interaction.editReply({ embeds: [embed], components, allowedMentions: NO_MENTIONS });
    } catch (error) {
      if (error instanceof QueryError) {
        await interaction.editReply({ content: queryErrorText(error), allowedMentions: NO_MENTIONS });
        return;
      }
      throw error;
    }
  }
};

// ---------------------------------------------------------------- /searchstats

interface Aggregation {
  limit: number;
  orderByKey: false | 'asc' | 'desc';
  label: (row: AggregateRow) => string;
  title: string;
}

const AGGREGATIONS: Readonly<Record<string, Aggregation>> = {
  author: { limit: 10, orderByKey: false, label: (row) => `<@${row.bucket}>`, title: '投稿者' },
  channel: { limit: 10, orderByKey: false, label: (row) => `<#${row.bucket}>`, title: 'チャンネル' },
  year: { limit: 20, orderByKey: 'asc', label: (row) => `\`${row.bucket}\``, title: '年別' },
  month: { limit: 24, orderByKey: 'desc', label: (row) => `\`${row.bucket}\``, title: '月別 (直近24ヶ月)' },
  day: { limit: 30, orderByKey: 'desc', label: (row) => `\`${row.bucket}\``, title: '日別 (直近30日)' },
  hour: { limit: 24, orderByKey: 'asc', label: (row) => `\`${String(row.bucket).padStart(2, '0')}時\``, title: '時間帯' },
  weekday: { limit: 7, orderByKey: 'asc', label: (row) => `\`${WEEKDAY_LABELS[Number(row.bucket)]}曜\``, title: '曜日' }
};

const DEFAULT_AGGREGATION: Aggregation = { limit: 10, orderByKey: false, label: (row) => `<@${row.bucket}>`, title: '投稿者' };

function aggregationFor(by: string): Aggregation {
  return (Object.hasOwn(AGGREGATIONS, by) ? AGGREGATIONS[by] : undefined) ?? AGGREGATIONS.author ?? DEFAULT_AGGREGATION;
}

const searchStatsCommand = {
  data: new SlashCommandBuilder()
    .setName('searchstats')
    .setDescription('検索条件に一致したメッセージを集計します (誰が / どこで / いつ)')
    .setContexts(InteractionContextType.Guild)
    .addStringOption((option) => option
      .setName('query')
      .setDescription('/search と同じ書き方が使えます')
      .setRequired(false))
    .addStringOption((option) => option
      .setName('by')
      .setDescription('集計軸 (省略時は投稿者)')
      .setRequired(false)
      .addChoices(
        { name: '投稿者', value: 'author' },
        { name: 'チャンネル', value: 'channel' },
        { name: '年別', value: 'year' },
        { name: '月別', value: 'month' },
        { name: '日別', value: 'day' },
        { name: '時間帯', value: 'hour' },
        { name: '曜日', value: 'weekday' }
      ))
    .addUserOption((option) => option.setName('from').setDescription('投稿者で絞り込む').setRequired(false))
    .addChannelOption((option) => option.setName('in').setDescription('チャンネルで絞り込む').setRequired(false))
    .addStringOption((option) => option.setName('after').setDescription('この日以降').setRequired(false))
    .addStringOption((option) => option.setName('before').setDescription('この日より前').setRequired(false)),

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!requireGuild(interaction)) return;

    if (!getGuildState(interaction.guildId)) {
      await interaction.reply({ embeds: [emptyArchiveEmbed()], flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
      return;
    }

    await interaction.deferReply();

    try {
      const options = await buildSearchOptions(interaction);
      const by = interaction.options.getString('by') ?? 'author';
      const config = aggregationFor(by);

      const summary = searchSummary(options);

      if (!summary.count) {
        await interaction.editReply({ content: '該当するメッセージがありませんでした。', allowedMentions: NO_MENTIONS });
        return;
      }

      let rows = aggregateSearch(options, by, { limit: config.limit, orderByKey: config.orderByKey });
      if (config.orderByKey === 'desc') rows = rows.reverse();

      const embed = new EmbedBuilder()
        .setColor('#2b2d31')
        .setTitle(`📊 集計: ${config.title}`)
        .setDescription(`条件: \`${describeQuery(options.query, options.extra).slice(0, 200)}\``)
        .addFields(
          { name: 'ヒット数', value: formatNumber(summary.count), inline: true },
          { name: '人数', value: formatNumber(summary.authors), inline: true },
          { name: 'チャンネル数', value: formatNumber(summary.channels), inline: true },
          { name: '平均文字数', value: formatNumber(Math.round(summary.avg_length ?? 0)), inline: true },
          { name: 'リアクション合計', value: formatNumber(summary.reactions), inline: true },
          { name: '期間', value: `${shortDate(summary.first_at ?? 0)} 〜 ${shortDate(summary.last_at ?? 0)}`, inline: true },
          { name: config.title, value: formatRanking(rows, config.label).slice(0, 1024) || '該当なし' }
        );

      if (config.orderByKey) {
        embed.addFields({
          name: '推移',
          value: `\`${sparkline(rows.map((row) => row.count))}\``
        });
      }

      // 集計にも非公開の場所や削除済みの発言が入っていれば、人数・チャンネル・件数から
      // 中身が推し量れるので本人にだけ見せる
      const { restricted } = countSearchVisibility(options, [...sharedChannels(interaction)]);
      if (restricted > 0) {
        await replyPrivately(interaction, { embeds: [embed] });
        return;
      }

      await interaction.editReply({ embeds: [embed], allowedMentions: NO_MENTIONS });
    } catch (error) {
      if (error instanceof QueryError) {
        await interaction.editReply({ content: queryErrorText(error), allowedMentions: NO_MENTIONS });
        return;
      }
      throw error;
    }
  }
};

// ---------------------------------------------------------------- /around

const CONTEXT_MAX_RANGE = 10;

const contextCommand = {
  data: new SlashCommandBuilder()
    .setName('around')
    .setDescription('【ログ検索】指定メッセージ前後の会話ログを並べて表示します')
    .setContexts(InteractionContextType.Guild)
    .addStringOption((option) => option
      .setName('message')
      .setDescription('メッセージのリンクか ID')
      .setRequired(true))
    .addIntegerOption((option) => option
      .setName('range')
      .setDescription('前後に表示する件数 (既定 4, 最大 10)')
      .setMinValue(1)
      .setMaxValue(CONTEXT_MAX_RANGE)
      .setRequired(false)),

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!requireGuild(interaction)) return;

    const raw = interaction.options.getString('message') ?? '';
    const ids = [...raw.matchAll(/\d{16,21}/g)].map((match) => match[0]);
    const messageId = ids.at(-1);

    if (!messageId) {
      await interaction.reply({ content: 'メッセージのリンクか ID を指定してください。', flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
      return;
    }

    await interaction.deferReply();

    const member = await commandMember(interaction);
    // Discord 側でも 1〜10 に絞っているが、サーバー側でも確かめる
    const range = Math.min(CONTEXT_MAX_RANGE, Math.max(1, interaction.options.getInteger('range') ?? 4));
    const result = getContext(messageId, {
      guildId: interaction.guildId,
      before: range,
      after: range,
      channelScope: getChannelScope(interaction.guild, member)
    });

    if (!result || result.target.guild_id !== interaction.guildId) {
      await interaction.editReply({ content: 'そのメッセージはインデックスに無いか、閲覧権限がありません。', allowedMentions: NO_MENTIONS });
      return;
    }

    const line = (row: MessageRow, highlight: boolean): string => {
      const body = excerpt(row.content || row.extra, [], 220);
      return highlight
        ? `**➤ <@${row.author_id}>** ${relativeTime(row.created_at)}\n> **${body}**`
        : `<@${row.author_id}> ${relativeTime(row.created_at)}\n> ${body}`;
    };

    const embed = new EmbedBuilder()
      .setColor('#2b2d31')
      .setTitle('🧵 前後の文脈')
      .setDescription([
        ...result.older.map((row) => line(row, false)),
        line(result.target, true),
        ...result.newer.map((row) => line(row, false))
      ].join('\n\n').slice(0, 4000))
      .setFooter({ text: '➤ が指定したメッセージ' })
      .addFields({ name: 'チャンネル', value: `<#${result.target.channel_id}> ・ [跳ぶ](${messageLink(result.target)})` });

    // 前後の発言は全部同じチャンネル (getContext は削除済みを返さない)。
    // そのチャンネルをここにいる全員が見られるときだけ公開で返す
    if (!isShareable(result.target, sharedChannels(interaction))) {
      await replyPrivately(interaction, { embeds: [embed] });
      return;
    }

    await interaction.editReply({ embeds: [embed], allowedMentions: NO_MENTIONS });
  }
};

// ---------------------------------------------------------------- /archivestats

const archiveStatsCommand = {
  data: new SlashCommandBuilder()
    .setName('archivestats')
    .setDescription('アーカイブ全体の傾向 (よく使われるリアクション / よく貼られるドメイン) を表示します')
    .setContexts(InteractionContextType.Guild)
    .addStringOption((option) => option
      .setName('period')
      .setDescription('集計期間')
      .setRequired(false)
      .addChoices(
        { name: '全期間', value: 'all' },
        { name: '直近30日', value: '30d' },
        { name: '直近7日', value: '7d' }
      )),

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!requireGuild(interaction)) return;

    if (!getGuildState(interaction.guildId)) {
      await interaction.reply({ embeds: [emptyArchiveEmbed()], flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
      return;
    }

    await interaction.deferReply();

    const period = interaction.options.getString('period') ?? 'all';
    const since = period === '7d'
      ? Date.now() - 7 * 86_400_000
      : period === '30d'
        ? Date.now() - 30 * 86_400_000
        : null;

    // 公開の返事なので、このチャンネルの全員が見られる場所の発言だけを数える
    // (以前は非公開チャンネルも含めて数え、そこで貼られたドメインまで公開で出していた)
    const shared = [...sharedChannels(interaction)];
    const emojis = topReactionEmojis(interaction.guildId, { limit: 10, since, channelIds: shared });
    const domains = topDomains(interaction.guildId, { limit: 10, since, channelIds: shared });

    const embed = new EmbedBuilder()
      .setColor('#2b2d31')
      .setTitle('📈 アーカイブの傾向')
      .setFooter({ text: `${period === 'all' ? '全期間' : `直近${period}`} ・ このチャンネルの全員が見られる場所のみ` })
      .addFields(
        {
          name: 'よく付くリアクション',
          value: formatRanking(emojis.map((row) => ({ bucket: row.emoji, count: row.count })), (row) => row.bucket).slice(0, 1024) || '該当なし'
        },
        {
          name: 'よく貼られるドメイン',
          value: formatRanking(domains.map((row) => ({ bucket: row.domain, count: row.count })), (row) => `\`${row.bucket}\``).slice(0, 1024) || '該当なし'
        }
      );

    await interaction.editReply({ embeds: [embed], allowedMentions: NO_MENTIONS });
  }
};

// ---------------------------------------------------------------- /searchhelp

const searchHelpCommand = {
  data: new SlashCommandBuilder()
    .setName('searchhelp')
    .setDescription('検索クエリの書き方を表示します'),

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    const embed = new EmbedBuilder()
      .setColor('#2b2d31')
      .setTitle('🔎 検索クエリの書き方')
      .setDescription('Discord 標準の検索ではできない、OR / 除外 / 括弧 / 正規表現 / 数値条件が使えます。')
      .addFields(
        {
          name: '基本',
          value: [
            '`会議 場所` … 両方を含む',
            '`"明日の会議"` … 空白込みでそのまま含む',
            '`会議 OR ミーティング` … どちらか',
            '`会議 -中止` … 中止を含まない',
            '`(猫 OR 犬) かわいい` … 括弧でまとめる'
          ].join('\n')
        },
        {
          name: '絞り込み',
          value: [
            '`from:@user` `in:#channel` `mentions:@user` `replyto:@user`',
            '`after:2024-05-01` `before:2024-06` `during:2024-05` `after:7d`',
            '`has:link|image|video|audio|file|embed|sticker|reaction|reply|code|mention`',
            '`is:bot|human|edited|pinned|reply|thread`'
          ].join('\n')
        },
        {
          name: 'Discord ではできない条件',
          value: [
            '`reactions:>5` … リアクションが5個より多い',
            '`reaction:👍` … 特定のリアクションが付いている',
            '`len:>200` `len:<10` … 文字数',
            '`hour:22-4` … 深夜帯の発言だけ',
            '`weekday:sat,sun` … 土日の発言だけ',
            '`domain:github.com` … 特定サイトのURLが貼られたもの',
            '`regex:/^\\d+$/` … 正規表現 (本文のみ。添付名や埋め込み文言は見ません)',
            '`regex:"/a b/i"` … 空白や `)` 単体を含むパターンは引用符で囲む',
            '`(a+)+` のような量指定子の入れ子は使えません。重い正規表現は数秒で打ち切ります'
          ].join('\n')
        },
        {
          name: '並び順',
          value: '`sort:new` `sort:old` `sort:reactions` `sort:long` `sort:random`'
        },
        {
          name: '組み合わせ例',
          value: [
            '`(バグ OR 不具合) in:#dev after:30d sort:reactions`',
            '`from:@me has:link domain:github.com`',
            '`regex:/^(?!.*http).{200,}/ hour:0-5`'
          ].join('\n')
        },
        {
          name: '関連コマンド',
          value: [
            '`/searchstats` … 同じ条件で「誰が/どこで/いつ」を集計',
            '`/around` … ヒットしたメッセージの前後を表示',
            '`/archivestats` … リアクション・ドメインの傾向'
          ].join('\n')
        }
      );

    await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
  }
};

// ---------------------------------------------------------------- ボタン

export async function handleArchiveComponent(interaction: Interaction): Promise<boolean> {
  if (!interaction.isButton() || !interaction.customId.startsWith('archive:')) return false;

  if (!isGuildButton(interaction)) {
    await interaction.reply({ content: 'この操作はサーバー内でのみ使用できます。', flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
    return true;
  }

  const [, action, ...rest] = interaction.customId.split(':');

  if (action === 'reset' || action === 'cancelreset') {
    if (rest[0] !== interaction.user.id) {
      await interaction.reply({ content: 'この操作は実行した本人だけができます。', flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
      return true;
    }

    if (action === 'cancelreset') {
      await interaction.update({ content: 'キャンセルしました。', components: [], allowedMentions: NO_MENTIONS });
      return true;
    }

    // ボタンの ID に入っているのは押してよい人の ID だけで、権限は入っていない。
    // 確認を出した後で権限を外された人が押しても消せないよう、押した時点で確かめ直す
    if (!canManageIndex(interaction.member)) {
      await interaction.reply({
        content: 'このサーバーのインデックスを削除する権限がありません (「サーバー管理」か `ARCHIVE_ADMIN_USERS`)。',
        flags: MessageFlags.Ephemeral,
        allowedMentions: NO_MENTIONS
      });
      return true;
    }

    purgeGuild(interaction.guildId);
    await interaction.update({ content: '🗑️ このサーバーのインデックスを削除しました。', components: [], allowedMentions: NO_MENTIONS });
    return true;
  }

  const token = rest[0] ?? '';
  const session = sessions.get(token);

  if (!session || session.expiresAt <= Date.now()) {
    await interaction.reply({
      content: 'この検索結果は古くなりました。もう一度 `/search` を実行してください。',
      flags: MessageFlags.Ephemeral,
      allowedMentions: NO_MENTIONS
    });
    return true;
  }

  if (session.userId !== interaction.user.id || session.guildId !== interaction.guildId) {
    await interaction.reply({ content: 'この検索を実行した本人だけがページを移動できます。', flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
    return true;
  }

  // 読める範囲は押した時点の権限で作り直す (検索の後で権限を外された人に、外される前の範囲で見せない)
  const options: SearchOptions = {
    ...session.options,
    channelScope: getChannelScope(interaction.guild, interaction.member),
    allowDeleted: canSeeDeleted(interaction.member)
  };

  try {
    if (action === 'shuffle') {
      const { rows, built } = search({ ...options, sort: 'random' }, { limit: 1, offset: 0 });
      const row = rows[0];
      if (!row) {
        await interaction.reply({ content: '該当がありませんでした。', flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
        return true;
      }

      const embed = new EmbedBuilder()
        .setColor('#2b2d31')
        .setTitle('🎲 ランダムに1件')
        .setDescription(formatResult(row, 1, built.terms));

      // 引いた1件をこのチャンネルの全員が見られるときだけ公開で返す
      if (isShareable(row, sharedChannels(interaction))) {
        await interaction.reply({ embeds: [embed], allowedMentions: NO_MENTIONS });
      } else {
        await interaction.reply({ content: PRIVATE_NOTE, embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
      }
      return true;
    }

    if (action === 'page') {
      const lastPage = Math.max(0, Math.ceil(session.total / PAGE_SIZE) - 1);
      const page = Math.min(lastPage, Math.max(0, Number(rest[1]) || 0));
      const { embed, rows, pages } = renderSearchPage({
        options,
        page,
        total: session.total,
        label: session.label
      });
      const components = [paginationRow(token, page, pages)];

      // 本人にだけ見えている結果ならそのまま差し替える。公開の結果を差し替えるときは、
      // そのページに公開できない発言が無いか確かめ直す (検索の後に増えた発言もある)
      const shared = sharedChannels(interaction);
      if (interaction.message.flags.has(MessageFlags.Ephemeral) || rows.every((row) => isShareable(row, shared))) {
        await interaction.update({ embeds: [embed], components, allowedMentions: NO_MENTIONS });
      } else {
        await interaction.reply({ content: PRIVATE_NOTE, embeds: [embed], components, flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
      }
      return true;
    }
  } catch (error) {
    if (error instanceof QueryError) {
      await interaction.reply({ content: queryErrorText(error), flags: MessageFlags.Ephemeral, allowedMentions: NO_MENTIONS });
      return true;
    }
    throw error;
  }

  return false;
}

export const archiveCommands = [
  indexCommand,
  searchCommand,
  searchStatsCommand,
  contextCommand,
  archiveStatsCommand,
  searchHelpCommand
];
