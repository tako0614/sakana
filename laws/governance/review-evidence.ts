import type { AiToolDefinition, LawExecutionContext } from '../../constitution/types.js';
import { wrapUntrustedData } from '../../host/physics/prompt-guard.js';
import { archiveSearchTool, searchArchive } from '../shared/evidence-search.js';
import { readPublicMessageContext } from '../shared/investigate-tools.js';

export const PUBLIC_EVIDENCE_TOOLS: readonly AiToolDefinition[] = [
  archiveSearchTool(false),
  {
    type: 'function', function: {
      name: 'read_message_context',
      description: '指定した公開発言と前後の会話、取得できる返信元を確認する。',
      parameters: { type: 'object', properties: { messageId: { type: 'string' }, channelId: { type: 'string' } }, required: ['messageId'] },
    },
  },
];

export function publicEvidence(ctx: LawExecutionContext, guildId: string, name: string, args: Record<string, unknown>) {
  if (name === 'search_archive') return searchArchive(ctx, guildId, args, false);
  const messageId = String(args.messageId ?? '').trim();
  if (!messageId) return { ok: false, error: '対象の messageId を指定してください。' };
  const messages = readPublicMessageContext(ctx, guildId, {
    messageId, channelId: typeof args.channelId === 'string' ? args.channelId : undefined, limit: 16, fullText: true,
  });
  if (!messages.some(m => m.id === messageId)) return { ok: false, error: '公開範囲で対象発言を確認できません。' };
  const people = new Map<string, number>();
  return wrapUntrustedData('PUBLIC_CONVERSATION', JSON.stringify(messages.map(({ authorId, ...m }) => {
    if (!people.has(authorId)) people.set(authorId, people.size + 1);
    return { ...m, speaker: people.get(authorId) };
  })), Infinity).block;
}
