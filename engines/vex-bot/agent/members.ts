// 表示名 → ユーザー ID の解決。
//
// tools.js と semantic.js の両方から使うので独立させてある
// (tools.js が semantic.js を読み込んでいるので、逆向きに import すると循環する)。

import { db as archiveDb } from '../../archive/db.js';
import { buildSearch } from '../../archive/search.js';
import type { GuildMember } from 'discord.js';
import type { AgentContext } from './types.js';

// channelScope は呼んだ人に見えるチャンネル。退出済みの人をアーカイブの表示名から引くときに、
// 見えないチャンネルにしか書いていない人の名前と ID を引き当てないために要る。
type MemberContext = Pick<AgentContext, 'guild' | 'channelScope'>;

const ambiguous = Symbol('ambiguous');
function identify(candidates: Iterable<GuildMember>, name: string) {
  const exact = new Set<string>(), partial = new Set<string>();
  for (const member of candidates) {
    for (const field of [member.displayName, member.user.username, member.user.globalName]) {
      const value = field?.toLowerCase();
      if (value === name) exact.add(member.id);
      else if (value?.includes(name)) partial.add(member.id);
    }
  }
  const ids = exact.size ? exact : partial;
  return ids.size > 1 ? ambiguous : ids.values().next().value;
}

async function resolve(ctx: MemberContext, value: unknown): Promise<string | typeof ambiguous | null> {
  if (!value) return null;
  const explicit = [...new Set(String(value).match(/\d{16,21}/g))];
  if (explicit.length > 1) return ambiguous;
  if (explicit.length) return explicit[0]!;

  const name = String(value).trim().replace(/^@/, '').toLowerCase().slice(0, 100);
  if (!name) return null;
  // A partial cache cannot prove a name is unique. Match the union, so a
  // second person returned by Discord cannot be hidden by a cached homonym.
  const { members, memberCount } = ctx.guild;
  const complete = Number.isInteger(memberCount) && memberCount > 0 && members.cache.size >= memberCount;
  const remote = complete ? null : await members.search({ query: name, limit: 10 }).catch(() => null);
  if (remote?.size === 10) return ambiguous;
  const candidate = identify(remote ? [...members.cache.values(), ...remote.values()] : members.cache.values(), name);
  if (candidate === ambiguous) return ambiguous;
  if (!complete && !remote && candidate) return ambiguous;
  if (candidate) return candidate;

  // Distinct authors must be counted after applying visibility. A fixed number
  // of recent rows can all belong to the same person and hide the second match.
  try {
    const { where, params } = buildSearch({ guildId: ctx.guild.id, channelScope: ctx.channelScope });
    const pattern = '%' + name.replace(/[\\%_]/g, '\\$&') + '%';
    const rows = archiveDb.prepare(
      'SELECT DISTINCT m.author_id FROM messages m WHERE ' + where +
      " AND m.author_id IS NOT NULL AND m.author_name LIKE ? ESCAPE '\\' LIMIT 2",
    ).all(...params, pattern) as { author_id: string }[];
    return rows.length > 1 ? ambiguous : rows[0]?.author_id ?? null;
  } catch {
    return null;
  }
}

export async function resolveMemberId(ctx: MemberContext, value: unknown): Promise<string | null> {
  const result = await resolve(ctx, value);
  return result === ambiguous ? null : result;
}

/**
 * ローカル検索の from: に渡す値。
 *
 * author_name は書いた時点のスナップショットで、upsert のたびに上書きされる。
 * つまり改名した人を現在の名前で引くと、改名前に書かれた行には当たらない
 * (「ずっといるのに直近しかヒットしない」の主因)。引けるなら ID にする。
 * 引けなければ元の文字列に戻す (名前で当たる可能性は残す)。
 */
export async function resolveAuthorFilter(ctx: MemberContext, value: unknown): Promise<unknown> {
  if (!value) return value;
  const result = await resolve(ctx, value);
  if (result === ambiguous) throw new Error('名前だけでは一人に特定できません。メンションかユーザーIDで指定してください。');
  return result ?? value;
}
