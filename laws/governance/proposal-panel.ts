import { resolveParliamentChannelId } from '../../config.js';
import { currentPublicThreadUrl, readSocietyRecord, societyOverviewForDisplay } from './society-records.js';
import { isParticipating } from '../democracy/store.js';
import { communityVision, readPolicyRecord } from './policy-context.js';
import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags, StringSelectMenuBuilder,
  type ButtonInteraction, type StringSelectMenuInteraction,
} from 'discord.js';
import { OPEN_PROPOSAL_STATUSES_LIST } from '../../constitution/proposal-state.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { assessmentIds, visibleAssessmentSources } from './assessment-sources.js';
import type { DeterministicSocialScore } from '../democracy/api.js';
import { NO_MENTIONS } from '../shared/discord.js';
import { formatProposalStatusJa, formatTierJa, safeJsonParse } from '../shared/polity-utils.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';
import { formatAggregateApproval, publicPolicyRationale } from './approval-display.js';

export function observerVoteRule(tier: string, status: string): string {
  const change = '投票は変更できます。各Observerの最新の有効票だけを数えます。';
  if (tier !== 'restricted' && tier !== 'constitutional') {
    return '適用後72時間は反対多数で元に戻します。' + change;
  }
  const early = status === 'enacted_post_veto';
  const timing = early
    ? '先行適用後も当初の締切（投票開始から24時間）まで投票を続けます。反対多数になれば途中でも元に戻します。'
    : '投票期間は24時間です。Observer 2人以上が賛成し、賛成が反対を上回ると先行適用します。';
  const outcome = tier === 'constitutional'
    ? early ? '締切時に賛成多数でなければ、同数・無投票でも元に戻します。' : '締切時に賛成多数でのみ成立します。'
    : early ? '締切時に同数でも確定します。' : '締切時に反対多数でなければ成立します。';
  return timing + outcome + change;
}

const PAGE_SIZE = 6;
const SOURCES_PER_PAGE = 10;
const messageUrl = (guildId: string, item: { channelId: string; id: string }) =>
  'https://discord.com/channels/' + [guildId, item.channelId, item.id].map(encodeURIComponent).join('/');
const prefix = 'polity:bills:';
const clip = (text: string, limit: number) => text.length <= limit ? text : text.slice(0, limit - 1) + '…';
const control = (id: string, label: string) =>
  new ButtonBuilder().setCustomId(prefix + id).setLabel(label).setStyle(ButtonStyle.Secondary);

export const proposalListButton = () => control('browse:0', '議案を見る');
export const proposalDetailButton = (id: string) => control('open:' + id, '議案の詳細');

type Summary = {
  proposal_id: string; title: string; status: string; tier: string; created_at_ms: number;
};
type Detail = Summary & {
  summary: string; social_score_json: string; court_notes: string;
  window_ends_at_ms: number | null; post_veto_ends_at_ms: number | null;
};

function listPanel(storage: PolityStorage, guildId: string, page: number) {
  const rows = storage.polityDb.prepare(
    `SELECT proposal_id, title, status, tier, created_at_ms FROM proposals WHERE guild_id = ?
     ORDER BY (status IN (${OPEN_PROPOSAL_STATUSES_LIST.map(() => '?').join(',')})) DESC,
       created_at_ms DESC, proposal_id DESC LIMIT ? OFFSET ?`,
  ).all(guildId, ...OPEN_PROPOSAL_STATUSES_LIST, PAGE_SIZE + 1, page * PAGE_SIZE) as Summary[];
  if (!rows.length && page > 0) return listPanel(storage, guildId, 0);
  const embed = new EmbedBuilder().setTitle('議案').setColor('#2563eb');
  if (!rows.length) {
    return { embeds: [embed.setDescription('まだ議案はありません。新しい議案が出ると、ここに表示されます。')], components: [] };
  }
  const items = rows.slice(0, PAGE_SIZE);
  const menu = new StringSelectMenuBuilder().setCustomId(prefix + 'pick:' + page).setPlaceholder('議案を選んで詳細を見る');
  embed.setDescription(items.map((row, i) => {
    const title = row.title.trim() || '無題の議案';
    const status = formatProposalStatusJa(row.status, row.tier);
    menu.addOptions({ label: clip(`${i + 1}. ${title}`, 100), value: row.proposal_id, description: status });
    return `**${i + 1}. ${clip(title, 100)}**\n${status} ・ <t:${Math.floor(row.created_at_ms / 1000)}:d>`;
  }).join('\n\n'));
  const nav = new ActionRowBuilder<ButtonBuilder>();
  if (page > 0) nav.addComponents(control('list:' + (page - 1), '前へ'));
  if (rows.length > PAGE_SIZE) nav.addComponents(control('list:' + (page + 1), '次へ'));
  return { embeds: [embed], components: [
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(menu),
    ...(nav.components.length ? [nav] : []),
  ] };
}

function detailPanel(ctx: LawExecutionContext, storage: PolityStorage, guildId: string, userId: string, id: string, page: number) {
  const row = storage.polityDb.prepare(
    `SELECT proposal_id, tier, title, status, summary, court_notes, social_score_json, created_at_ms,
            window_ends_at_ms, post_veto_ends_at_ms FROM proposals WHERE guild_id = ? AND proposal_id = ?`,
  ).get(guildId, id) as Detail | undefined;
  const buttons = new ActionRowBuilder<ButtonBuilder>().addComponents(control('list:' + page, '議案一覧'));
  const sourceButtons = new ActionRowBuilder<ButtonBuilder>();
  let browseOriginals: ButtonBuilder | undefined;
  const embed = new EmbedBuilder().setColor('#2563eb');
  if (!row) return { embeds: [embed.setDescription('この議案は見つかりません。議案一覧から選び直してください。')], components: [buttons] };

  const score = safeJsonParse<Partial<DeterministicSocialScore>>(row.social_score_json, {}) ?? {};
  const deadline = row.status === 'voting_window' ? row.window_ends_at_ms
    : row.status === 'enacted_post_veto' ? row.post_veto_ends_at_ms : null;
  const status = deadline && deadline <= ctx.now() ? '投票終了・結果待ち' : formatProposalStatusJa(row.status, row.tier);
  const timing = deadline && deadline > ctx.now() ? ` ・ 締切 <t:${Math.floor(deadline / 1000)}:R>` : '';
  embed.setTitle(clip(row.title.trim() || '無題の議案', 250))
    .setDescription(clip(`**${status}**${timing}\n\n${row.summary}`, 900))
    .setFooter({ text: formatTierJa(row.tier) });
  if (timing) embed.addFields({ name: 'Observer 投票', value: observerVoteRule(row.tier, row.status) });
  if (typeof score.impactBrief === 'string' && score.impactBrief.trim() && score.impactBrief.trim() !== row.summary.trim()) {
    embed.addFields({ name: 'この改正で変わること', value: clip(score.impactBrief.trim(), 830) });
  }
  const saved = readPolicyRecord(storage, guildId, id);
  const receipt = (score as { policyDigest?: string }).policyDigest;
  const evidence = receipt && saved?.record.review?.policyDigest !== receipt ? null : saved;
  const links = evidence ? readSocietyRecord(ctx, storage, guildId, id) : null;
  const sourceLinksForPolicy: ButtonBuilder[] = [];
  if (evidence) {
    const { frame, record } = evidence;
    const sources = links && 'sources' in links.policy ? links.policy.sources : [];
    const visible = sources.filter(s => s.available);
    const society = frame.society && societyOverviewForDisplay(frame.society);
    const lines = [
      frame.history ? '審査時の公開履歴 ' + frame.history.messageCount + '件の集計' : '公開履歴の集計なし',
      society ? '当時のルール ' + society.counts.currentArticles + '条' : '',
      record.sources.length ? '今も確認できる発言 ' + visible.length + '/' + record.sources.length + '件' : '',
    ];
    if (frame.visionDigest === communityVision.digest) {
      embed.addFields({ name: '共同体の目的（憲法第3条）', value: clip(communityVision.text, 200) });
    }
    embed.addFields({ name: '審査の資料', value: lines.filter(Boolean).join(' ・ ') });
    for (const source of visible) {
      if (!('url' in source) || !source.url) continue;
      sourceLinksForPolicy.push(new ButtonBuilder().setStyle(ButtonStyle.Link)
        .setLabel('議案の根拠 ' + (sourceLinksForPolicy.length + 1)).setURL(source.url));
      if (sourceLinksForPolicy.length === 3) break;
    }
    const rationale = publicPolicyRationale(record.rationale);
    if (rationale) {
      const labels = [
        ['issue', '課題'], ['currentState', '現状'], ['proposedChange', '変更'],
        ['expectedBurden', '負担'], ['observableResult', '観測する結果'],
      ] as const;
      const body = labels.flatMap(([key, label]) => rationale[key] ? ['**' + label + '**　' + clip(rationale[key], 184)] : []);
      if (body.length) embed.addFields({ name: 'AIの提案理由', value: clip(body.join('\n'), 1024) });
    }
    const result = links?.outcomes[0];
    if (result && 'evidence' in result) {
      const name = (result.outcome === 'rolled_back' ? '撤回' : '施行') + '前後の各14日間';
      const value = result.evidence === 'observed' && result.before && result.after
        ? '受付件数 ' + result.before.cases + '件 → ' + result.after.cases + '件。ほかの変化も影響します。'
        : result.evidence === 'wait' ? '観察中です。' : '比較できる記録が十分にありません。';
      embed.addFields({ name, value });
    }
  } else if (receipt) {
    embed.addFields({ name: '審査の資料', value: '審査時の記録との一致を確認できません。' });
  }
  if (row.court_notes.trim()) embed.addFields({ name: '事前審査', value: clip(row.court_notes, 550) });
  const aggregateApproval = formatAggregateApproval(score as Record<string, unknown>);
  if (aggregateApproval) {
    const result = aggregateApproval;
    embed.addFields({ name: '全体の平均適合度', value: result });
  }
  // Only the requesting member's own entry may appear, and only in a private reply.
  const mine = isParticipating(storage, guildId, userId) && Array.isArray(score.entries) ? score.entries.find((entry) => entry?.userId === userId) : null;
  if (mine) {
    const legacy = mine as unknown as Record<string, unknown>;
    const pct = legacy.approvalPct;
    const oldRelevanceExclusion = legacy.relevant === false || (typeof legacy.weight === 'number' && legacy.weight < 0.2);
    const result = oldRelevanceExclusion || typeof pct !== 'number' || !Number.isFinite(pct) || pct < 0 || pct > 100
      ? '過去の評価は利用できません'
      : pct === 50 ? '中立 50%' : `適合度 ${pct}%`;
    embed.addFields({ name: 'あなたの適合度評価', value: clip([result, oldRelevanceExclusion || pct == null ? '' : mine.reason].filter(Boolean).join('\n'), 700) });
    const memory = mine.memory;
    const totalMessages = typeof memory?.totalMessages === 'number' && Number.isFinite(memory.totalMessages)
      ? Math.max(0, Math.floor(memory.totalMessages)) : null;
    const selectedIds = assessmentIds(memory?.selectedIds);
    const verified = visibleAssessmentSources(ctx, guildId, userId, selectedIds, score.assessment?.asOfMs);
    if (totalMessages !== null || selectedIds.length) {
      const coverage = totalMessages === null ? '' : `評価対象の公開発言 ${totalMessages}件中、原文${memory?.selectedIds?.length ?? 0}件を使用`;
      const references = selectedIds.length ? `根拠 ${verified.length}/${selectedIds.length}件を現在の公開履歴で確認` : '根拠リンクなし';
      embed.addFields({ name: '根拠の確認', value: [coverage, references].filter(Boolean).join(' ・ ') });
    }
    if (verified.length > 3 && id.length <= 64) browseOriginals = control('refs:0:' + id, '原文を一覧で見る');
    for (const [index, item] of verified.slice(-3).reverse().entries()) {
      sourceButtons.addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link)
        .setLabel(`自分の原文 ${index + 1}`).setURL(messageUrl(guildId, item)));
    }
    if (verified.length && evidence?.record.review && !oldRelevanceExclusion && typeof pct === 'number' && Number.isFinite(pct) && pct >= 0 && pct <= 100 && score.decision !== 'incomplete') {
      sourceButtons.addComponents(new ButtonBuilder()
        .setCustomId(`polity:assessment:correct:${guildId}:${id}`)
        .setLabel('評価の訂正を求める')
        .setStyle(ButtonStyle.Secondary));
    }
  }
  const thread = storage.getLawKv<{ threadId?: string }>('governance', 'parliament_thread:' + id);
  const discussionUrl = links?.deliberation?.url ?? (thread?.threadId &&
    currentPublicThreadUrl(ctx, guildId, thread.threadId, resolveParliamentChannelId()));
  if (discussionUrl) buttons.addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link)
    .setLabel('話し合いを見る').setURL(discussionUrl));
  if (links?.petition?.url) buttons.addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link)
    .setLabel('関連する判決').setURL(links.petition.url));
  const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
  const url = portal?.isConfigured?.() ? portal.proposalUrl(guildId, id) : null;
  if (url && url.startsWith('https://')) {
    buttons.addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('コード差分をWebで見る').setURL(url));
  }
  const rows = [buttons];
  if (sourceLinksForPolicy.length) rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(...sourceLinksForPolicy));
  const personal = sourceButtons.components.filter(item => item.data.style === ButtonStyle.Link);
  if (browseOriginals) personal.push(browseOriginals);
  if (personal.length) rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(...personal));
  const correction = sourceButtons.components.find(item => item.data.style !== ButtonStyle.Link);
  if (correction) rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(correction));
  return { embeds: [embed], components: rows };
}

function originalsPanel(ctx: LawExecutionContext, storage: PolityStorage, guildId: string, userId: string, id: string, page: number) {
  const row = storage.polityDb.prepare(
    'SELECT social_score_json FROM proposals WHERE guild_id = ? AND proposal_id = ?',
  ).get(guildId, id) as { social_score_json: string } | undefined;
  const score = row && safeJsonParse<Partial<DeterministicSocialScore>>(row.social_score_json, {});
  const entry = score && isParticipating(storage, guildId, userId) && Array.isArray(score.entries)
    ? score.entries.find(e => e?.userId === userId) : null;
  const sources = visibleAssessmentSources(ctx, guildId, userId, assessmentIds(entry?.memory?.selectedIds),
    score?.assessment?.asOfMs).reverse();
  const start = page * SOURCES_PER_PAGE;
  const current = sources.slice(start, start + SOURCES_PER_PAGE);
  const embed = new EmbedBuilder().setTitle('評価に使った自分の原文').setColor('#2563eb');
  const nav = new ActionRowBuilder<ButtonBuilder>().addComponents(control('back:' + id, '議案に戻る'));
  if (page > 0 && sources.length) nav.addComponents(control('refs:' + (page - 1) + ':' + id, '前へ'));
  if (start + current.length < sources.length) nav.addComponents(control('refs:' + (page + 1) + ':' + id, '次へ'));
  if (current.length) {
    const lines = current.map((source, i) => {
      const time = Number.isSafeInteger(source.atMs) ? ' ・ <t:' + Math.floor(source.atMs / 1000) + ':f>' : '';
      return '[' + (start + i + 1) + '件目を開く](' + messageUrl(guildId, source) + ')' + time;
    });
    embed.setDescription(lines.join('\n')).setFooter({ text: '現在も確認できる ' + sources.length + '件を新しい順に表示' });
  } else embed.setDescription('このページで確認できる原文はありません。');
  return { embeds: [embed], components: [nav] };
}

export async function handleProposalPanel(ctx: LawExecutionContext, storage: PolityStorage,
  interaction: ButtonInteraction | StringSelectMenuInteraction): Promise<boolean> {
  const { customId, guildId } = interaction;
  if (!guildId || !customId?.startsWith(prefix)) return false;
  const [action, arg, proposal] = customId.slice(prefix.length).split(':');
  const menu = interaction.isStringSelectMenu?.() === true;
  const page = action === 'open' || action === 'back' ? 0 : Number(arg);
  if (!action || !Number.isSafeInteger(page) || page < 0 || page > 1_000_000 ||
      (menu ? action !== 'pick' : !['open', 'list', 'browse', 'refs', 'back'].includes(action))) return false;
  if (action === 'refs' && (!proposal || !/^[a-zA-Z0-9_-]{1,64}$/.test(proposal) || page > Math.ceil(512 / SOURCES_PER_PAGE) - 1)) return false;
  const id = menu ? interaction.values[0] : arg;
  const panel = action === 'list' || action === 'browse' ? listPanel(storage, guildId, page)
    : action === 'refs' ? originalsPanel(ctx, storage, guildId, interaction.user.id, proposal!, page)
    : detailPanel(ctx, storage, guildId, interaction.user.id, id ?? '', page);
  const payload = { ...panel, allowedMentions: NO_MENTIONS };
  if (interaction.message?.flags?.has(MessageFlags.Ephemeral) && ['pick', 'list', 'refs', 'back'].includes(action)) {
    await interaction.update(payload);
  } else {
    await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
  }
  return true;
}
