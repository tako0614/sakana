import type { ArchiveLawApi, PublicSearch } from '../society/archive/api.js';
import type { AiToolDefinition, LawExecutionContext } from '../../constitution/types.js';
import { wrapUntrustedData } from '../../host/physics/prompt-guard.js';
import { readAnchoredPublicMessageContext } from '../conduct/procedure.js';
import { runAgentLoop, type RunAgentLoopOptions } from '../shared/agent-loop.js';
import { archiveSearchTool, searchArchive } from '../shared/evidence-search.js';

export const EVIDENCE_TOOLS: readonly AiToolDefinition[] = [
  archiveSearchTool(true),
  {
    type: 'function',
    function: {
      name: 'read_message_context',
      description: '公開投稿の全文、返信元と前後を読む。起点を変えて会話をたどれる。指定した投稿を確認できない場合はその旨を返す。',
      parameters: {
        type: 'object', properties: {
          messageId: { type: 'string' }, channelId: { type: 'string' },
          limit: { type: 'integer', minimum: 0, maximum: 24, description: '前後の合計。0 は対象と返信元のみ。' },
        },
      },
    },
  },
];

// The investigation options retain control over every decision. These two shared
// reads cannot add a suspect, change scope, or issue a sanction.
export async function runPoliceReview<T>(options: RunAgentLoopOptions<T> & {
  anchor?: string | null;
  recordMetrics?: (data: Record<string, number | string>) => void;
}) {
  const { ctx, guildId } = options;
  const counts = { searches: 0, conversations: 0, matches: 0, empty: 0, unavailable: 0, invalid: 0, presentedInFull: 0 };
  let completion: 'error' | 'decision' | 'text' | 'incomplete' = 'error';
  let turns = 0;
  try {
    const result = await runAgentLoop<T>({
      ...options,
      onTurn() { turns++; options.onTurn?.(); },
      async executeTool(name, args, meta) {
        const onPresented = () => { counts.presentedInFull++; };
        if (name === 'search_archive') {
          counts.searches++;
          const output = searchArchive(ctx, guildId, args, true, state => { counts[state]++; });
          return { output, ...(typeof output === 'string' ? { onPresented } : {}) };
        }
        if (name === 'read_message_context') {
          counts.conversations++;
          const id = args.messageId === undefined ? options.anchor : args.messageId;
          const limit = args.limit ?? 10;
          if (typeof id !== 'string' || !id.trim() || !Number.isSafeInteger(limit) || Number(limit) < 0 || Number(limit) > 24) {
            counts.invalid++;
            return { output: { ok: false, error: '対象投稿のIDと、0〜24の取得件数を指定してください。' } };
          }
          const context = readAnchoredPublicMessageContext(ctx, guildId, id.trim(), {
            before: Math.floor(Number(limit) / 2), after: Math.ceil(Number(limit) / 2),
          });
          if (context.status !== 'available' || (args.channelId !== undefined &&
            !context.messages.some(m => m.isAnchor && m.channelId === args.channelId))) {
            counts.unavailable++;
            return { output: { ok: false, error: '指定した公開投稿を確認できません。' } };
          }
          counts.matches++;
          return { output: wrapUntrustedData('MESSAGE_CONTEXT', JSON.stringify(context), Infinity).block, onPresented };
        }
        return options.executeTool(name, args, meta);
      },
    });
    completion = result.finishedByTool ? 'decision' : result.result === undefined ? 'incomplete' : 'text';
    return result;
  } finally {
    // Only count tool calls and deliveries. Exclude queries, message IDs,
    // speakers, reasons, input text and the contents of tool responses.
    try {
      const payload = { phase: options.role, turns, completion, ...counts };
      if (options.recordMetrics) options.recordMetrics(payload);
      else ctx.host.auditAppend?.({ eventType: 'police_investigation', guildId, payload });
    } catch { ctx.log('warn', 'Investigation metrics unavailable'); }
  }
}

/** The first window can end well before a report arrives. Show the latest
 * replies and the author's own follow-ups in that gap, without widening the charge. */
export function caseContext(ctx: LawExecutionContext, input: {
  guildId: string; channelId?: string | null; messageId?: string | null; targetUserId: string;
  reportedAtMs?: number; reportMessageId?: string;
}) {
  const context = readAnchoredPublicMessageContext(ctx, input.guildId, input.messageId, { preview: true });
  const post = context.messages.find(m => m.isAnchor);
  if (!post) return context;
  if (post.authorId !== input.targetUserId || (input.channelId && post.channelId !== input.channelId)) {
    return { ...context, status: 'anchor_missing' as const, messages: [] };
  }
  const at = Number(post.createdAtMs), untilMs = Math.min(input.reportedAtMs ?? ctx.now(), ctx.now());
  const ids = new Set(context.messages.map(m => m.id));
  if (!Number.isSafeInteger(at) || !Number.isSafeInteger(untilMs) || at >= untilMs ||
      (input.reportMessageId && ids.has(input.reportMessageId)) ||
      context.messages.filter(m => Number(m.createdAtMs) > at ||
        (m.createdAtMs === at && String(m.id) > String(post.id))).length < 5) return context;

  const archive = ctx.services.get<ArchiveLawApi>('society/archive');
  const period = { channelId: String(post.channelId), sinceMs: at, untilMs };
  const follow = (filter: Pick<PublicSearch, 'authorId' | 'replyToMessageId'>) => {
    if (archive?.searchPublicEvidence) {
      try {
        const page = archive.searchPublicEvidence(input.guildId, {
          ...period, ...filter, limit: 4,
          ...(input.reportMessageId ? { before: { createdAtMs: untilMs, messageId: input.reportMessageId } } : {}),
        });
        const messages = page.messages.filter(m => {
          if (m.guildId !== input.guildId || m.channelId !== post.channelId || ids.has(m.id) ||
              m.id === input.reportMessageId || m.createdAtMs < at || m.createdAtMs > untilMs ||
              (m.createdAtMs === at && m.id <= String(post.id))) return false;
          ids.add(m.id);
          return true;
        }).map(m => ({
          id: m.id, authorId: m.authorId, createdAtMs: m.createdAtMs, replyToMessageId: m.replyToMessageId ?? null,
          excerpt: m.content.slice(0, 240), truncated: m.content.length > 240,
        }));
        return { ...filter, messages, nextBefore: page.nextBefore };
      } catch { /* An unavailable search is not evidence of absence. */ }
    }
    return { ...filter, status: 'unavailable' };
  };
  return { ...context, followUps: {
    ...period, order: 'newest_first', readMore: 'search_archive', fullText: 'read_message_context',
    replies: follow({ replyToMessageId: String(post.id) }), byAuthor: follow({ authorId: input.targetUserId }),
  } };
}
