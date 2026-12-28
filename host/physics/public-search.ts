import type { ArchivedPublicMessage, PublicSearch, PublicSearchPage } from '../../laws/society/archive/api.js';

export class InvalidPublicSearch extends Error {}

type Read = (where: string, args: unknown[], limit: number) => ArchivedPublicMessage[];
const id = (v: unknown) => typeof v === 'string' && /^[\w-]{1,64}$/u.test(v);
const time = (v: unknown) => Number.isSafeInteger(v) && Number(v) >= 0;

/** Scope, visibility, deletion and bot predicates belong to the caller, on every page.
 * All variable values are bound parameters. The query cannot supply an SQL identifier. */
export function searchEvidencePage(
  options: PublicSearch, idCol: 'id' | 'message_id', hasReplyTo: boolean, read: Read,
): PublicSearchPage {
  const { query, authorId, channelId, replyToMessageId, before, sinceMs, untilMs, limit } = options;
  if ((query !== undefined && (typeof query !== 'string' || query.length > 300)) ||
      [authorId, channelId, replyToMessageId].some(v => v !== undefined && !id(v)) ||
      [sinceMs, untilMs].some(v => v !== undefined && !time(v)) ||
      (sinceMs !== undefined && untilMs !== undefined && sinceMs > untilMs) ||
      (before !== undefined && (!before || !time(before.createdAtMs) || !id(before.messageId))) ||
      !Number.isInteger(limit) || limit < 1 || limit > 20) throw new InvalidPublicSearch('公開ログの検索条件が不正です。');
  if (!query?.trim() && !authorId && !replyToMessageId && !(channelId && sinceMs !== undefined && untilMs !== undefined)) {
    throw new InvalidPublicSearch('検索語、投稿者、返信先、またはチャンネルと期間を指定してください。');
  }
  if (replyToMessageId && !hasReplyTo) throw new Error('返信関係の記録を取得できません。');
  let where = '';
  const args: unknown[] = [];
  const add = (condition: string, ...values: unknown[]) => { where += ' AND ' + condition; args.push(...values); };
  if (query?.trim()) add("m.content LIKE ? ESCAPE '\\'", '%' + query.trim().replace(/[\\%_]/g, '\\$&') + '%');
  if (channelId) add('m.channel_id=?', channelId);
  if (authorId) add('m.author_id=?', authorId);
  if (replyToMessageId) add('m.reply_to=?', replyToMessageId);
  if (sinceMs !== undefined) add('m.created_at>=?', sinceMs);
  if (untilMs !== undefined) add('m.created_at<=?', untilMs);
  if (before) add('(m.created_at, m.' + idCol + ') < (?, ?)', before.createdAtMs, before.messageId);
  const rows = read(where, args, limit + 1);
  const messages = rows.slice(0, limit);
  const tail = messages.at(-1);
  return { messages, nextBefore: rows.length > limit && tail ? { createdAtMs: tail.createdAtMs, messageId: tail.id } : null };
}
