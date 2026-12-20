import type { Guild, Message } from 'discord.js';
import { db } from '../db.js';
import { getGovernanceGuild, writeAudit } from './db.js';
import { civicPublicNoticeChannel } from './civic-role-manifest.js';

interface ClosedCard {
  case_id: number;
  channel_id: string;
  message_id: string;
  original: string;
  decision: string;
  target_hash: string | null;
  round: number | null;
}
// Do not depend on Discord's recent-messages window. An old review can stay open
// for weeks. Only remove controls after the underlying right is irreversibly closed.
db.exec(`CREATE TABLE IF NOT EXISTS civic_retired_cards (
  guild_id TEXT NOT NULL, channel_id TEXT NOT NULL, message_id TEXT NOT NULL,
  retired_at INTEGER NOT NULL, PRIMARY KEY (guild_id,channel_id,message_id)
)`);

function closedCards(guildId: string, channelId: string) {
  return db.prepare<{ guildId: string; channelId: string }, ClosedCard>(`
    WITH finished AS (
      SELECT a.case_id, a.channel_id, a.message_id, a.card_text AS original,
        CASE WHEN a.status='passed' THEN '承認成立' WHEN a.status='denied' THEN '承認不成立'
          ELSE '受付終了' END AS decision, a.target_hash, NULL AS round
      FROM civic_serious_approvals a JOIN governance_civic_judgments j USING(case_id,guild_id)
      WHERE a.guild_id=@guildId AND a.channel_id=@channelId AND a.message_id IS NOT NULL
        AND j.state NOT IN ('ready','applying')
      UNION ALL
      SELECT t.case_id,t.channel_id,t.message_id,t.notice_text,'この期の意見受付は終了しました。',NULL,t.round
      FROM civic_life_terms t JOIN governance_civic_judgments j USING(case_id)
      WHERE j.guild_id=@guildId AND t.channel_id=@channelId AND
        (j.state NOT IN ('active','applying') OR t.deadline<j.ends_at)
    )
    SELECT f.* FROM finished f WHERE NOT EXISTS (
      SELECT 1 FROM civic_retired_cards r WHERE r.guild_id=@guildId AND r.channel_id=f.channel_id AND r.message_id=f.message_id
    ) ORDER BY f.case_id,round LIMIT 20`).all({ guildId, channelId });
}
function expectedControls(card: ClosedCard): string[] {
  if (card.round !== null) return [`gov:civic-review:${card.case_id}:${card.round}`];
  return ['approve', 'reject'].map((s) =>
    `gov:civic-serious:${card.case_id}:${card.target_hash?.slice(0, 16)}:${s}`
  );
}
function matches(m: Message, card: ClosedCard) {
  const ids = m.components.flatMap((r) =>
    'components' in r ? r.components.map((b) => 'customId' in b ? b.customId : null) : []
  );
  const expected = expectedControls(card);
  return m.content === card.original && ids.length === expected.length && expected.every((id, i) => ids[i] === id);
}
const mark = db.prepare('INSERT OR IGNORE INTO civic_retired_cards VALUES(?,?,?,?)');
const retiring = new Set<string>();
/** Cosmetic only. The DB check in each interaction is authoritative, even on edit failure. */
export async function retireCivicCourtCards(guild: Guild): Promise<void> {
  if (retiring.has(guild.id)) return;
  const governance = getGovernanceGuild(guild.id);
  if (!governance) return;
  const channelIds = [...new Set([governance.procedure_channel_id, civicPublicNoticeChannel(governance)].filter(
    (id): id is string => !!id,
  ))];
  const cards = channelIds.flatMap((channelId) => closedCards(guild.id, channelId));
  if (!cards.length) return;
  retiring.add(guild.id);
  try {
    for (const card of cards) {
      try {
        const channel = await guild.channels.fetch(card.channel_id, { force: true, cache: false }).catch(() => null);
        if (
          !channel || channel.id !== card.channel_id || channel.guildId !== guild.id || !channel.isTextBased() ||
          !('messages' in channel)
        ) continue;
        const message = await channel.messages.fetch({ message: card.message_id, force: true, cache: false });
        if (
          !message || message.id !== card.message_id || message.channelId !== card.channel_id ||
          message.author.id !== guild.client.user.id
        ) continue;
        const suffix = `\n**${card.decision}**`;
        const closed = card.original.length + suffix.length <= 2000 ? card.original + suffix : card.original;
        if (message.content !== closed || message.components.length) {
          if (!matches(message, card)) continue;
          await message.edit({ content: closed, components: [], allowedMentions: { parse: [] } });
        }
        mark.run(guild.id, card.channel_id, card.message_id, Date.now());
      } catch (error) {
        if (typeof error === 'object' && error && 'code' in error && error.code === 10008) {
          mark.run(guild.id, card.channel_id, card.message_id, Date.now());
        } else {writeAudit({
            guildId: guild.id,
            actorType: 'system',
            targetType: 'case',
            targetId: card.case_id,
            action: 'civic.court.card_update_pending',
            detail: { messageId: card.message_id },
          });}
      }
    }
  } finally {
    retiring.delete(guild.id);
  }
}
