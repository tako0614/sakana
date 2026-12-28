import { InvalidPublicSearch } from '../../host/physics/public-search.js';
import type { AiToolDefinition, LawExecutionContext } from '../../constitution/types.js';
import { wrapUntrustedData } from '../../host/physics/prompt-guard.js';
import type { ArchiveLawApi, PublicSearch } from '../society/archive/api.js';

const before = {
  type: 'object',
  properties: { createdAtMs: { type: 'integer' }, messageId: { type: 'string' } },
  required: ['createdAtMs', 'messageId'],
};

export function archiveSearchTool(police: boolean): AiToolDefinition {
  return {
    type: 'function',
    function: {
      name: 'search_archive',
      description: '公開発言を新しい順に検索する。検索語、返信先、チャンネルと期間の組' +
        (police ? '、または投稿者' : '') + 'を指定する。条件は併用可。続きは同じ条件で nextBefore を before に渡す。全文は read_message_context で確認する。',
      parameters: {
        type: 'object', properties: {
          query: { type: 'string', maxLength: 300 }, channelId: { type: 'string' },
          ...(police ? { authorId: { type: 'string' } } : {}),
          replyToMessageId: { type: 'string' },
          sinceMs: { type: 'integer', description: '開始日時（Unixミリ秒、含む）' },
          untilMs: { type: 'integer', description: '終了日時（Unixミリ秒、含む）' },
          before, limit: { type: 'integer', minimum: 1, maximum: 20 },
        },
      },
    },
  };
}

export function searchArchive(ctx: LawExecutionContext, guildId: string, args: Record<string, unknown>, police: boolean,
  report?: (state: 'matches' | 'empty' | 'unavailable' | 'invalid') => void) {
  const error = (reason: string, state: 'unavailable' | 'invalid') => {
    report?.(state);
    return { ok: false, error: reason };
  };
  if (args.authorId !== undefined && !police) return error('投稿者の指定はできません。', 'invalid');
  const options = { ...args, limit: args.limit ?? 10 } as PublicSearch;
  const archive = ctx.services.get<ArchiveLawApi>('society/archive');
  if (!archive?.searchPublicEvidence) return error('現在、公開ログを検索できません。', 'unavailable');
  try {
    const page = archive.searchPublicEvidence(guildId, options);
    const messages = page.messages.map(m => ({
      messageId: m.id, channelId: m.channelId, ...(police ? { authorId: m.authorId } : {}),
      createdAtMs: m.createdAtMs, createdAt: new Date(m.createdAtMs).toISOString(),
      replyToMessageId: m.replyToMessageId ?? null, excerpt: m.content.slice(0, 220), truncated: m.content.length > 220,
    }));
    report?.(messages.length ? 'matches' : 'empty');
    return wrapUntrustedData('ARCHIVE_SEARCH', JSON.stringify({
      ok: true, messages, nextBefore: page.nextBefore,
    }), Infinity).block;
  } catch (e) {
    return e instanceof InvalidPublicSearch ? error(e.message, 'invalid')
      : error('公開ログを検索できませんでした。結果は未確認です。', 'unavailable');
  }
}
