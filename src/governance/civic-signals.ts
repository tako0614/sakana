import { createHash } from 'node:crypto';
import { ChannelType, PermissionFlagsBits, type Guild, type GuildMember, type ThreadChannel } from 'discord.js';
import { db } from '../db.js';
import type { CivicSource } from './civic-review.js';
import type { GovernanceGuild } from './types.js';

const DAY = 86_400_000;
const MIN_CASES = 3;

type CountRow = { total: number; no_case: number; responsibility: number; appealed: number; relief: number };

function sourceId(guildId: string, label: string, text: string): string {
  return 'cs' + createHash('sha256').update(`civic-signals:v1:${guildId}:${label}:${text}`).digest('hex').slice(0, 30);
}

function report(guildId: string, label: string, text: string, observedAt: number): CivicSource {
  return { id: sourceId(guildId, label, text), kind: 'prior_deliberation', text, observedAt };
}

function countVisibleCases(guildId: string, threadIds: string[], from: number, until: number): CountRow {
  if (!threadIds.length) return { total: 0, no_case: 0, responsibility: 0, appealed: 0, relief: 0 };
  const placeholders = threadIds.map(() => '?').join(',');
  const row = db.prepare<unknown[], CountRow>(`
    SELECT COUNT(*) AS total,
      SUM(CASE WHEN json_valid(c.verdict_json) AND json_extract(c.verdict_json,'$.verdict') IN ('no_case','not_responsible') THEN 1 ELSE 0 END) AS no_case,
      SUM(CASE WHEN json_valid(c.verdict_json) AND json_extract(c.verdict_json,'$.verdict') IN ('responsible','guilty') THEN 1 ELSE 0 END) AS responsibility,
      SUM(CASE WHEN EXISTS(SELECT 1 FROM governance_appeals a WHERE a.case_id=c.id)
        OR EXISTS(SELECT 1 FROM civic_reviews r WHERE r.case_id=c.id) THEN 1 ELSE 0 END) AS appealed,
      SUM(CASE WHEN j.state IN ('overturned','pardoned','revoked','unenforceable') THEN 1 ELSE 0 END) AS relief
    FROM governance_cases c
    LEFT JOIN governance_civic_judgments j ON j.case_id=c.id AND j.guild_id=c.guild_id
    WHERE c.guild_id=? AND c.kind='criminal' AND c.public_thread_id IN (${placeholders})
      AND c.finalized_at>=? AND c.finalized_at<?
  `).get(guildId, ...threadIds, from, until);
  return { total: Number(row?.total ?? 0), no_case: Number(row?.no_case ?? 0),
    responsibility: Number(row?.responsibility ?? 0), appealed: Number(row?.appealed ?? 0),
    relief: Number(row?.relief ?? 0) };
}

function periodText(label: string, value: CountRow): string | null {
  if (value.total < MIN_CASES) return null;
  const parts = [`対象${value.total}件`];
  for (const [caption, amount] of [
    ['無処分・不成立', value.no_case], ['責任認定', value.responsibility],
    ['控訴等', value.appealed], ['救済・取消等', value.relief],
  ] as const) if (amount >= MIN_CASES) parts.push(`${caption}${amount}件`);
  return `${label}: ${parts.join('、')}`;
}

/** 公開権限をいま確認できた裁判記録だけを、個人や事件を識別しない集計にする。 */
export async function collectCivicSignals(
  guild: Guild,
  governance: GovernanceGuild,
  now: number,
  since = 0,
  snapshot?: { bot: GuildMember; threads: readonly ThreadChannel[] },
): Promise<CivicSource[]> {
  if (guild.id !== governance.guild_id || !Number.isSafeInteger(now) || now < 0) return [];
  try {
    const bot = snapshot?.bot ?? await guild.members.fetchMe({ force: true, cache: false });
    const visible = (channel: {permissionsFor: ThreadChannel['permissionsFor']}) => {
      const pub = channel.permissionsFor(guild.roles.everyone);
      const me = channel.permissionsFor(bot);
      return pub?.has(PermissionFlagsBits.ViewChannel) && pub.has(PermissionFlagsBits.ReadMessageHistory) &&
        me?.has(PermissionFlagsBits.ViewChannel) && me.has(PermissionFlagsBits.ReadMessageHistory);
    };
    // Reuse the permission-checked snapshot used for public precedent in this same scan.
    // Locking a public judgment prevents replies, not reading.
    const threads = [...(snapshot?.threads ?? [])];
    if (!snapshot) {
      const forum = await guild.channels.fetch(governance.court_forum_id, { force: true, cache: false });
      if (!forum || forum.type !== ChannelType.GuildForum || !visible(forum)) return [];
      threads.push(...(await forum.threads.fetchActive(false)).threads.values());
      let before: Date | undefined;
      for (let i=0; i<5; i++) {
        const page = await forum.threads.fetchArchived({ type:'public', limit:100, ...(before ? {before} : {}) },false);
        threads.push(...page.threads.values());
        if (!page.hasMore || !page.threads.size) break;
        const oldest = Math.min(...[...page.threads.values()].map(t=>t.archiveTimestamp ?? Infinity));
        if (!Number.isFinite(oldest) || (before && oldest>=before.getTime())) break;
        before = new Date(oldest);
      }
    }
    const ids = [...new Set(threads.filter(t=>t.guildId===guild.id && t.parentId===governance.court_forum_id &&
      t.type===ChannelType.PublicThread && visible(t)).map(t=>t.id))];
    if (!ids.length) return [];

    const recentStart = Math.max(since, now - 7 * DAY);
    const priorStart = Math.max(since, now - 35 * DAY);
    const longStart = Math.max(since, now - 180 * DAY);
    const recent = countVisibleCases(guild.id, ids, recentStart, now + 1);
    const prior = countVisibleCases(guild.id, ids, priorStart, recentStart);
    const long = countVisibleCases(guild.id, ids, longStart, now + 1);
    const caveat = '再設立前の記録は含めない。公開状態を現在確認できた裁判スレッド内の記録のみ。取得できた直近5ページまでの公開アーカイブを含む。小さな内訳は省略。件数は判断の偏りや違反頻度を示さず、0件・反復だけでは根拠にならない。';
    const out: CivicSource[] = [];
    const recentText = periodText('直近7日', recent);
    const priorText = periodText('その前の28日', prior);
    if (recentText || priorText) out.push(report(guild.id, 'compare',
      `匿名集計: ${recentText ?? '直近7日は集計可能な件数に達していない'}。${priorText ?? 'その前の28日は集計可能な件数に達していない'}。処理結果・控訴・救済の小さい区分は表示しない。${caveat}`, now));
    const longText = periodText('直近180日', long);
    if (longText) out.push(report(guild.id, 'long',
      `匿名の長期傾向: ${longText}。比較対象は公開確認できた記録に限られ、期間内の法・手続変更や記録範囲の変化を調整していない。${caveat}`, now));
    return out.slice(0, 2);
  } catch {
    // An unavailable permission or database read cannot authorize access to records.
    return [];
  }
}
