import { execFile } from 'node:child_process';
import {
  ChannelType, EmbedBuilder, MessageFlags, SlashCommandBuilder,
  type ChatInputCommandInteraction, type InteractionEditReplyOptions
} from 'discord.js';
import { canManageIndex, MESSAGE_CHANNEL_TYPES, THREAD_CONTAINER_TYPES } from '../../archive/lib/permissions.js';
import { pausedBy, setPaused, treeConfig } from './build.js';
import { articleTreeView, articleViewerFilter, fitShared, rootView, viewFor, viewerQuoteFilter, v3ViewerScope } from './explore.js';
import { snapshotPublicChannels } from './snapshot.js';
import { memoryStatus, v3BuildStatus, type MemoryStatus, type V3BuildStatus } from './status.js';
import {
  OTHERS, addTopLevel, includeChannel, includedChannels, listChildren, memoryDb, moveSubtree, normalizePath, removeIncluded,
  removeTopLevel, topLevels, getSiteAccess, SITE_ACCESS_VALUES, type SiteAccess
} from './store.js';
import { parseEpisodeId, replyWithSiteLink, siteConfigFor, type SiteTarget } from './site.js';
import { changeSiteAccess, pushSiteAccess, siteApi } from './site-access.js';
import { hasMemory, runMemoryTool, type MemoryRefTable } from './tool.js';
import { errorMessage } from './types.js';
import { articleBuilderPath, articleRecallConfigured, legacyMemoryEnabled } from './article-tree/config.js';
import { articleBuildControl, changeArticleBuildControl, setArticleSiteAccess } from './article-tree/control.js';

// /memory: 記憶の進み具合を見る・止める (管理者)、ページや出来事を開く (誰でも)。
// 記憶 (要約とページ) は公開チャンネルと管理者が入れたチャンネルから作っていて、開くのは誰に見せてもよい。
// ただし出来事の原文 (根拠の発言とそのリンク) は、開いた人が見られるチャンネルのものだけ出す。
// 返事は本人にだけ見える形にし (チャンネルを流さない)、誰にも通知しない (allowedMentions)。

const UNIT = process.env.MEMORY_TREE_SYSTEMD_UNIT ?? 'sakana-memory.service';
const ADMIN_ONLY = new Set(['status', 'pause', 'resume', 'include', 'exclude', 'list', 'add', 'remove', 'site']);
// 返事に入る名前やパスは利用者の入力。@everyone などを書かれても誰にも通知しない
const NO_PINGS = { parse: [] };

const SITE_MODE_LABEL: Record<SiteAccess, string> = {
  off: 'off — 公開を止める (メンバーにも見せない)',
  members: 'members — ログインしたメンバーだけ',
  public: 'public — 誰でも (ログイン無し)'
};

/** 最上位の一覧と、その下のページ数。 */
function categoryList(guildId: string): string {
  const count = memoryDb().prepare<[string, string], { c: number }>("SELECT COUNT(*) AS c FROM nodes WHERE guild_id = ? AND path LIKE ? ESCAPE '\\'");
  return topLevels(guildId).map((path) => {
    const node = listChildren(guildId, '', 50).find((row) => row.path === path);
    const pages = count.get(guildId, `${path.replace(/[%_\\]/g, (c) => `\\${c}`)}/%`)?.c ?? 0;
    return `- **${path}** (${pages}) ${node?.summary ?? ''}${path === OTHERS ? ' ← 受け皿' : ''}`;
  }).join('\n');
}
const number = (value: number | null | undefined): string => Number(value ?? 0).toLocaleString('en-US');
const percent = (part: number, whole: number): string => (whole > 0 ? `${Math.min(100, (part / whole) * 100).toFixed(1)}%` : '-');
const ago = (ms: number | null | undefined): string => (ms ? `<t:${Math.floor(ms / 1000)}:R>` : '-');
const V3_STALE_MS = 2 * 60_000;
const V3_PHASE: Record<V3BuildStatus['phase'], string> = {
  rebuilding: '再構築中', validating: '検証中', indexing: '索引作成中',
  complete: '完了', failed: '失敗', budget: '予算上限で停止', paused: '一時停止中'
};

function v3BuildField(status: V3BuildStatus, now = Date.now(), articlesOnly = false): string {
  const progress = status.expectedMessages === undefined
    ? `${number(status.messages)} 件`
    : `${number(status.messages)} / ${number(status.expectedMessages)} 件 (${percent(status.messages, status.expectedMessages)})`;
  const stale = !['complete', 'paused'].includes(status.phase) && now - status.updatedAt > V3_STALE_MS ? ' ⚠ 更新が2分以上前' : '';
  const error = status.phase !== 'complete' && status.error
    ? `\nエラー: ${status.error.replace(/[\r\n\t]/g, ' ').slice(0, 160)}` : '';
  const reason = status.phase === 'paused' && status.reason
    ? `\n理由: ${status.reason.replace(/[\r\n\t]/g, ' ').slice(0, 160)}` : '';
  return `${V3_PHASE[status.phase]} · 発言 ${progress} · 区間 ${number(status.windows)}\n`
    + (articlesOnly ? '' : `出来事 ${number(status.episodes)} / 主張 ${number(status.claims)} / `)
    + `記事 ${number(status.articles)} · $${status.spentUsd.toFixed(3)} / $${status.budgetUsd.toFixed(3)}\n`
    + `更新 ${ago(status.updatedAt)}${stale}${reason}${error}`;
}

function statusEmbed(status: MemoryStatus & { included: string[] }, v3: V3BuildStatus | null): EmbedBuilder {
  const progress = status.totals
    ? `${number(status.read)} / ${number(status.totals.messages)} 件 (${percent(status.read, status.totals.messages)})`
    : `${number(status.read)} 件 (総数は builder の初回で数える)`;
  const eta = status.remaining === 0 ? '読み終えた (新着は2日おきにまとめて読む)'
    : status.etaHours === null ? '直近1時間に進んでいないので見込みなし'
      : `あと約 ${status.etaHours < 1 ? `${Math.ceil(status.etaHours * 60)} 分` : `${status.etaHours.toFixed(1)} 時間`} (直近1時間 ${number(status.lastHour.messages)} 件)`;
  const state = status.paused ? `⏸ 一時停止中 (${status.paused.by})`
    : status.running ? '▶ 読み込み中' : '待機中 (timer が2日おきに起動)';
  const budget = status.budgetUsd > 0 ? ` / 月の上限 $${status.budgetUsd}` : '';
  return new EmbedBuilder()
    .setColor('#2b2d31')
    .setTitle('🧠 記憶')
    .addFields(
      { name: '状態', value: state, inline: true },
      { name: '最後に読んだ区切り', value: ago(status.lastDoneAt), inline: true },
      { name: '読んだ発言', value: progress },
      { name: '見込み', value: eta },
      { name: 'チャンネル', value: `${status.channels.caughtUp} / ${status.channels.total} を最新まで読んだ`, inline: true },
      { name: '区切り', value: `${number(status.done)} 回${status.failed ? ` / 失敗 ${status.failed}` : ''}`, inline: true },
      { name: '記憶', value: `ページ ${number(status.memory.pages)} / 出来事 ${number(status.memory.episodes)} / つながり ${number(status.memory.links)}`
        + (status.memory.pendingPages ? ` / 統合待ち ${status.memory.pendingPages} ページ` : '') },
      { name: '費用', value: `今月 $${(status.monthUsd ?? status.spentUsd).toFixed(3)}${budget} (累計 $${status.spentUsd.toFixed(3)} · ${number(status.calls)} 回)`, inline: true },
      { name: 'モデル', value: treeConfig.models.join(' → ').slice(0, 1000), inline: true },
      { name: '追加したチャンネル (@everyone 以外)', value: status.included.length
        ? status.included.map((id) => `<#${id}>`).join(' ').slice(0, 1000) : 'なし (公開チャンネルだけ)' }
    )
    .addFields({ name: 'V3 再構築 (別DB)', value: v3 ? v3BuildField(v3) : '進捗情報なし' });
}

/** builder をすぐ起こす。失敗しても timer が1時間以内に起こすので黙って諦める。 */
function wakeBuilder(): Promise<boolean> {
  if (!UNIT) return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile('systemctl', ['start', '--no-block', UNIT], { timeout: 10_000 }, (error) => resolve(!error));
  });
}

/** 根拠の発言へのリンク。memory ツールの「1) …」の番号に合わせる。 */
function sourceLinks(guildId: string, refs: { entries: { channelId: string; messageId: string }[] }): string {
  if (!refs.entries.length) return '';
  return '\n\n根拠: ' + refs.entries
    .map((entry, i) => `[${i + 1}](https://discord.com/channels/${guildId}/${entry.channelId}/${entry.messageId})`)
    .join(' ');
}

/** /memory url: サイトのリンクを、押した人にだけ返す。存在しないページ・出来事も本人にだけ断る。 */
async function replyWithSiteUrl(interaction: ChatInputCommandInteraction, guildId: string): Promise<void> {
  const refuse = (content: string) => interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: NO_PINGS });
  const scope = v3ViewerScope(guildId, viewerQuoteFilter(interaction));
  const config = siteConfigFor(guildId);
  if (!config) {
    await refuse(getSiteAccess(guildId) === 'off' ? 'このサーバーの記憶のサイトは、いま公開を止めています。' : 'このサーバーの記憶のサイトはまだありません。');
    return;
  }
  if (!hasMemory(guildId)) {
    await refuse('このサーバーの記憶はまだできていません。');
    return;
  }
  const { getEpisode, getNode } = await import('./store.js');
  const idText = interaction.options.getString('id');
  const pathText = (interaction.options.getString('path') ?? '').replace(/^\/+|\/+$/g, '').trim();
  let target: SiteTarget = { kind: 'home' };
  let label = '記憶';
  if (idText) {
    const id = parseEpisodeId(idText);
    const episode = id === null ? null : getEpisode(guildId, id);
    if (id === null || !episode || (scope && !scope.allowEpisode(id))) {
      await refuse(`出来事 ${idText.slice(0, 20)} は記憶にありません。`);
      return;
    }
    target = { kind: 'episode', id };
    label = `出来事 e${id}: ${episode.title}`;
  } else if (pathText) {
    const node = getNode(guildId, pathText);
    if (!node || (scope && !scope.allowPage(node.path))) {
      await refuse(`ページ「${pathText.slice(0, 60)}」は記憶にありません。`);
      return;
    }
    target = { kind: 'page', path: node.path };
    label = `${node.path}${node.summary ? ` — ${node.summary}` : ''}`;
  }
  await replyWithSiteLink(interaction, config, target, label);
}

const memoryDefinition = new SlashCommandBuilder()
    .setName('memory')
    .setDescription('記憶 (過去ログを整理したもの) を見る')
    .addSubcommand((sub) => sub.setName('explore').setDescription('記憶をメニューでたどって読む')
      .addStringOption((option) => option.setName('path').setDescription('最初に開くページ。例: people/たこ。空なら根')))
    .addSubcommand((sub) => sub.setName('show').setDescription('ページを開く (説明・子・つながり・出来事)')
      .addStringOption((option) => option.setName('path').setDescription('例: people/たこ。空なら根')))
    .addSubcommand((sub) => sub.setName('search').setDescription('ページと出来事を探す')
      .addStringOption((option) => option.setName('query').setDescription('探す語').setRequired(true)))
    .addSubcommand((sub) => sub.setName('episode').setDescription('出来事と根拠の発言を開く')
      .addStringOption((option) => option.setName('id').setDescription('出来事の番号。例: e12').setRequired(true)))
    .addSubcommand((sub) => sub.setName('url').setDescription('記憶のサイト (メンバーだけ読める) へのリンクを出す')
      .addStringOption((option) => option.setName('path').setDescription('開くページ。例: people/たこ。空ならトップ'))
      .addStringOption((option) => option.setName('id').setDescription('開く出来事の番号。例: e12')))
    .addSubcommand((sub) => sub.setName('site').setDescription('記憶のサイトの公開を切り替える。省略すると今の状態 (管理者)')
      .addStringOption((option) => option.setName('mode').setDescription('off=公開を止める / members=ログインしたメンバーだけ / public=誰でも')
        .addChoices(...SITE_ACCESS_VALUES.map((value) => ({ name: SITE_MODE_LABEL[value], value })))))
    .addSubcommand((sub) => sub.setName('status').setDescription('読み込みの進み具合と費用 (管理者)'))
    .addSubcommand((sub) => sub.setName('pause').setDescription('読み込みを一時停止する (管理者)'))
    .addSubcommand((sub) => sub.setName('resume').setDescription('読み込みを再開する (管理者)'))
    .addSubcommand((sub) => sub.setName('include').setDescription('@everyone が見られないチャンネルも記憶に入れる (管理者)')
      .addChannelOption((option) => option.setName('channel').setDescription('入れるチャンネル (その下のスレッドも入る)').setRequired(true)))
    .addSubcommand((sub) => sub.setName('exclude').setDescription('追加したチャンネルを外す。読んだ分は残る (管理者)')
      .addChannelOption((option) => option.setName('channel').setDescription('外すチャンネル').setRequired(true)))
    .addSubcommandGroup((group) => group.setName('category').setDescription('最上位の分類を見る・増やす・消す (管理者)')
      .addSubcommand((sub) => sub.setName('list').setDescription('最上位の一覧'))
      .addSubcommand((sub) => sub.setName('add').setDescription('最上位を作る。from で others の下などから昇格')
        .addStringOption((option) => option.setName('name').setDescription('最上位の名前 (例: debates)').setRequired(true))
        .addStringOption((option) => option.setName('description').setDescription('何を入れる分類か (書き手が振り分けに使う)'))
        .addStringOption((option) => option.setName('from').setDescription('昇格させるページ (例: others/レスバ集)')))
      .addSubcommand((sub) => sub.setName('remove').setDescription('最上位を消す。中身は others の下へ移す')
        .addStringOption((option) => option.setName('name').setDescription('消す最上位').setRequired(true))));

export const memoryCommand = {
  data: {
    name: memoryDefinition.name,
    toJSON() {
      const command = memoryDefinition.toJSON();
      if (legacyMemoryEnabled()) return command;
      const options = command.options?.flatMap(option => {
        if (option.name === 'episode' || option.name === 'category') return [];
        if (option.name === 'show') return [{ ...option, description: '記事を開く (本文・関連する記事・根拠)' }];
        if (option.name === 'search') return [{ ...option, description: '記事を探す' }];
        if (option.name === 'url') return [{ ...option, options: [] }];
        return [option];
      });
      return { ...command, options };
    }
  },

  async execute(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!interaction.guildId) {
      await interaction.reply({ content: 'サーバー内で使ってください。', flags: MessageFlags.Ephemeral });
      return;
    }
    const sub = interaction.options.getSubcommand();
    const guildId = interaction.guildId;
    const useArticleTree = articleRecallConfigured(guildId);
    const v3Only = !legacyMemoryEnabled();
    if (ADMIN_ONLY.has(sub)) {
      const member = interaction.member ?? await interaction.guild?.members.fetch(interaction.user.id) ?? null;
      if (!canManageIndex(member)) {
        await interaction.reply({ content: 'この操作は「サーバー管理」権限を持つ人か `ARCHIVE_ADMIN_USERS` の人だけが使えます。', flags: MessageFlags.Ephemeral });
        return;
      }
    }
    if (v3Only && !useArticleTree && sub !== 'status') {
      await interaction.reply({ content: 'このサーバーの記憶はまだできていません。',
        flags: MessageFlags.Ephemeral, allowedMentions: NO_PINGS });
      return;
    }
    // 記憶のサイトの公開状態。管理者だけ (上で確かめ済み)。本人にだけ返す
    if (sub === 'site') {
      const mode = interaction.options.getString('mode');
      const reply = (content: string) => interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: NO_PINGS });
      const candidate = useArticleTree ? articleBuilderPath() : undefined;
      if (!mode) {
        const current = candidate ? articleBuildControl(candidate).siteAccess : getSiteAccess(guildId);
        await reply(`記憶のサイト: **${current ?? '(未設定。サイトの既定に従う)'}**${current ? ` — ${SITE_MODE_LABEL[current]}` : ''}\n`
          + '変えるときは `/memory site mode:off|members|public`。');
        return;
      }
      if (!SITE_ACCESS_VALUES.some((value) => value === mode)) { await reply(`その値は使えません: ${mode}`); return; }
      if (candidate) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        setArticleSiteAccess(candidate, mode as SiteAccess);
        const result = await pushSiteAccess(guildId, mode as SiteAccess, interaction.user.id);
        await interaction.editReply({ content: `記憶のサイトを **${mode}** に設定しました。\n${result.ok
          ? 'サイトにも反映しました。' : 'サイトへの反映に失敗しました。もう一度指定してください。'}`, allowedMentions: NO_PINGS });
        return;
      }
      const result = await changeSiteAccess(guildId, mode as SiteAccess, interaction.user.id);
      const pushedLine = result.ok
        ? 'サイトにも反映しました。'
        : `⚠ **サイトにはまだ届いていません** (${result.reason ?? '理由不明'})。bot 側では変わっていて、リンクは出しません。${siteApi() ? '次の同期 (10 分ごと) でもう一度送ります。' : ''}`;
      await reply(`記憶のサイトを **${mode}** にしました — ${SITE_MODE_LABEL[mode as SiteAccess]}\n${pushedLine}`);
      return;
    }
    // リンクはその人専用 (開くとその人としてログインする)。本人にだけ返す
    if (sub === 'url') {
      if (useArticleTree) {
        const config = siteConfigFor(guildId);
        if (config) await replyWithSiteLink(interaction, config, { kind: 'home' }, '記憶');
        else await interaction.reply({ content: 'このサーバーの記憶のサイトは現在開けません。', flags: MessageFlags.Ephemeral });
      } else await replyWithSiteUrl(interaction, guildId);
      return;
    }
    // 本人だけの返事でも利用者の入力を含むので、誰にも通知しない
    const edit = (options: string | InteractionEditReplyOptions): Promise<unknown> =>
      interaction.editReply(typeof options === 'string' ? { content: options, allowedMentions: NO_PINGS } : { ...options, allowedMentions: NO_PINGS });

    // DB を読む前に受け付ける (Discord の応答期限は3秒)
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      if (sub === 'status') {
        if (useArticleTree || v3Only) {
          const configured = articleRecallConfigured(guildId);
          if (!configured) {
            await edit({ embeds: [new EmbedBuilder().setColor('#2b2d31').setTitle('🧠 記憶')
              .setDescription('このサーバーには V3 記事ツリーが設定されていません。')] });
            return;
          }
          const v3 = v3BuildStatus(guildId);
          const desired = articleBuildControl(articleBuilderPath());
          const waiting = v3?.phase === 'rebuilding' && desired.pauseRequested ? '停止待ち（現在の区間を保存後）\n' : '';
          const restarting = v3?.phase === 'paused' && !desired.pauseRequested ? '再開待ち\n' : '';
          const scope = v3?.activeChannels === undefined ? '' : `\n今回の対象 ${number(v3.activeChannels)} チャンネル${v3.cutoff ? ` · <t:${Math.floor(Date.parse(v3.cutoff) / 1000)}:f>まで` : ''}`;
          const pending = `\n次回の変更予定 · 追加 ${v3?.pendingInclude ?? desired.include.length} / 除外 ${v3?.pendingExclude ?? desired.exclude.length}`;
          await edit({ embeds: [new EmbedBuilder().setColor('#2b2d31').setTitle('🧠 記憶 V3')
            .setDescription(waiting + restarting + (v3 ? v3BuildField(v3, Date.now(), true) : 'V3 の進捗情報がありません。') + scope + pending)] });
          return;
        }
        const status = { ...memoryStatus(guildId, { budgetUsd: treeConfig.budgetUsd }), included: includedChannels(guildId) };
        await edit({ embeds: [statusEmbed(status, v3BuildStatus(guildId))] });
        return;
      }
      if (useArticleTree || v3Only) {
        const configured = articleRecallConfigured(guildId);
        if (!configured) {
          await edit('このサーバーには V3 記事ツリーが設定されていません。');
          return;
        }
        const candidate = articleBuilderPath();
        if (interaction.options.getSubcommandGroup?.(false) === 'category') {
          await edit('記事は本文リンクでたどれます。`/memory explore` からWikiを開けます。');
          return;
        }
        if (sub === 'pause' || sub === 'resume') {
          const status = v3BuildStatus(guildId);
          if (status && ['budget', 'complete', 'failed'].includes(status.phase)) {
            await edit(`現在は${V3_PHASE[status.phase]}です。稼働中の構築ジョブが対象です。`);
            return;
          }
          changeArticleBuildControl(candidate, sub);
          await edit(sub === 'pause' ? '停止を予約しました。処理中の区間を保存してから止まります。'
            : '再開を予約しました。保存済みの続きから構築します。');
          return;
        }
        if (sub === 'include' || sub === 'exclude') {
          const channel = interaction.options.getChannel('channel', true);
          if (channel.type === ChannelType.PrivateThread ||
              (!MESSAGE_CHANNEL_TYPES.has(channel.type) && !THREAD_CONTAINER_TYPES.has(channel.type))) {
            await edit('記憶の対象にできるテキストチャンネルか公開スレッドを指定してください。');
            return;
          }
          changeArticleBuildControl(candidate, sub, channel.id);
          await edit(`<#${channel.id}> を次回の対象${sub === 'include' ? 'に追加' : 'から除外'}する設定を保存しました。進行中の対象はそのままです。`);
          return;
        }
        if (sub === 'episode') {
          await edit('記事を `/memory search` で探すと、本文から元の発言を開けます。');
          return;
        }
        const result = articleTreeView(guildId, articleViewerFilter(interaction), {
          path: interaction.options.getString('path') ?? '',
          query: sub === 'search' ? interaction.options.getString('query') ?? '' : undefined
        });
        await edit(result);
        return;
      }
      if (interaction.options.getSubcommandGroup?.(false) === 'category') {
        if (sub === 'list') {
          await edit({ embeds: [new EmbedBuilder().setColor('#2b2d31').setTitle('記憶の最上位')
            .setDescription(`${categoryList(guildId)}\n\n書き手は必ずこの中から選び、合わなければ ${OTHERS} に入れる。最上位の下は自由。`)] });
          return;
        }
        if (sub === 'add') {
          const name = normalizePath(interaction.options.getString('name') ?? '');
          const from = (interaction.options.getString('from') ?? '').replace(/^\/+|\/+$/g, '').trim();
          if (!name || name.includes('/')) throw new Error('最上位の名前に / は使えません');
          const path = addTopLevel(guildId, name, interaction.options.getString('description') ?? '');
          let moved = 0;
          if (from) moved = moveSubtree(guildId, from, path);
          await edit(`最上位 **${path}** を作りました。${from ? ` ${from} の ${moved} ページを移しました。` : ''}次の区切りから書き手が使います。`);
          return;
        }
        if (sub === 'remove') {
          const name = interaction.options.getString('name') ?? '';
          const moved = removeTopLevel(guildId, name);
          await edit(`最上位 **${normalizePath(name)}** を消し、中身 ${moved} ページを ${OTHERS}/${normalizePath(name)} に移しました。`);
          return;
        }
      }
      if (sub === 'include' || sub === 'exclude') {
        const channel = interaction.options.getChannel('channel', true);
        if (sub === 'include') includeChannel(guildId, channel.id, interaction.user.username);
        const removed = sub === 'exclude' && removeIncluded(guildId, channel.id);
        // 控えをすぐ書き直して builder を起こす (次の区切りから読む / 読まない)
        snapshotPublicChannels(interaction.client);
        const woke = sub === 'include' && await wakeBuilder();
        await edit(sub === 'include'
          ? `<#${channel.id}> とその下のスレッドを記憶に入れます。このチャンネルを見られない人にも思い出されます。${woke ? '読み込みを起動しました。' : ''}`
          : removed ? `<#${channel.id}> を外しました。これから先は読みません (読んだ分の記憶は残ります)。`
            : `<#${channel.id}> は追加したチャンネルではありません (公開チャンネルは外せません)。`);
        return;
      }
      if (sub === 'pause') {
        setPaused(guildId, interaction.user.username);
        await edit('一時停止しました。読みかけの区切りが終わったところで止まります (読んだ分は失いません)。');
        return;
      }
      if (sub === 'resume') {
        const was = pausedBy(guildId);
        setPaused(guildId, null);
        const woke = await wakeBuilder();
        await edit(`${was ? '再開しました。' : '止まっていませんでした。'}${woke ? '読み込みを起動しました。' : 'builder は1時間以内に timer から起動します。'}`);
        return;
      }
      if (!hasMemory(guildId)) {
        await edit('記憶はまだできていません。');
        return;
      }
      // 出来事の原文は、このコマンドを使った人が見られるチャンネルのものだけ
      const canQuote = viewerQuoteFilter(interaction);
      const v3Scope = v3ViewerScope(guildId, canQuote);
      if (sub === 'explore') {
        const path = (interaction.options.getString('path') ?? '').replace(/^\/+|\/+$/g, '').trim();
        const { getNode } = await import('./store.js');
        const node = path ? getNode(guildId, path) : null;
        // 最初の画面は新しいメッセージなので大きさの上限に収める (書き換えは上限が緩い)
        await edit(fitShared(node ? viewFor(guildId, `n:${node.id}`, { canQuote }) : rootView(guildId, { scope: v3Scope })));
        return;
      }
      const entries: { channelId: string; messageId: string }[] = [];
      const refs: MemoryRefTable & { entries: typeof entries } = { entries, add(entry) { entries.push(entry); return entries.length; } };
      const args = sub === 'show' ? { path: interaction.options.getString('path') ?? '' }
        : sub === 'search' ? { query: interaction.options.getString('query') }
          : { episode: interaction.options.getString('id') };
      const text = runMemoryTool({ guildId, refs, canQuote, ...(v3Scope ?? {}) }, args) + sourceLinks(guildId, refs);
      await edit({ embeds: [new EmbedBuilder().setColor('#2b2d31')
        .setDescription(text.length > 4000 ? `${text.slice(0, 3990)}\n…(以下略)` : text)] });
    } catch (error) {
      console.error('memory command failed:', error);
      await edit(`失敗しました: ${errorMessage(error).slice(0, 200)}`).catch(() => {});
    }
  }
};

export const memoryCommands = [memoryCommand];
