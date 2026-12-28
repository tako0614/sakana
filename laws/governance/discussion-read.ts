import { ChannelType, PermissionFlagsBits } from 'discord.js';
import { resolveParliamentChannelId } from '../../config.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import { getReadyDiscordClient } from '../shared/discord.js';

export async function readPublicDeliberationMessages(
  ctx: LawExecutionContext,
  threadId: string,
  limit = 40,
  before?: string,
): Promise<{
  readonly ok: boolean;
  readonly error?: string;
  readonly threadName?: string;
  readonly nextBefore?: string;
  readonly messages: readonly { readonly id: string; readonly authorId: string; readonly content: string; readonly createdAtMs: number }[];
}> {
  const client = getReadyDiscordClient(ctx);
  const parliamentChId = resolveParliamentChannelId();
  if (!client || !parliamentChId) {
    return { ok: false, error: 'Discord または #話し合い チャンネルが未接続です。', messages: [] };
  }
  const ch = await client.channels?.fetch?.(threadId).catch(() => null);
  if (!ch || !ch.isThread() || ch.type !== ChannelType.PublicThread || ch.parentId !== parliamentChId ||
      !ch.permissionsFor(ch.guild.roles.everyone)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])) {
    return { ok: false, error: '#話し合い フォーラム配下の公開スレッド以外は閲覧できません。', messages: [] };
  }
  const capped = Math.max(1, Math.min(60, limit));
  const fetched = await ch.messages.fetch({ limit: capped, ...(before ? { before } : {}) }).catch(() => null);
  if (!fetched) return { ok: false, error: "会話の取得に失敗しました。", messages: [] };
  const page = [...fetched.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp || a.id.localeCompare(b.id));
  const humanMsgs = page
    .filter((m) => !m.author?.bot && String(m.content ?? '').trim().length > 0)
    .map((m) => ({
      id: m.id, authorId: m.author.id,
      content: String(m.content ?? '').trim(),
      createdAtMs: m.createdTimestamp,
    }));
  return { ok: true, threadName: ch.name, messages: humanMsgs, nextBefore: page.length === capped ? page[0]?.id : undefined };
}
