import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  SlashCommandBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Client,
  type GuildMember,
  type Message,
} from 'discord.js';
import type { LawExecutionContext, LawModule, RuntimeEvent } from '../../../constitution/types.js';
import type { PolityStorage } from '../../../host/physics/storage.js';
import { handleDesireRequest, isDesireRequest } from '../../../engines/community-life/desire.js';
import { handleEmotionRequest, isEmotionRequest } from '../../../engines/community-life/emotion.js';
import type { CommunityLifeLawApi, CommunityLifePolicy, XpLeaderboardEntry } from './api.js';

/**
 * Self-amendable Society Policy for daily community life.
 * Genesis defaults contain ZERO private server or personal hardcodes; configure via env
 * or evolve wording, XP rates, welcome channel, and perks via Tier 1 Law Patches.
 */
export const COMMUNITY_LIFE_POLICY: CommunityLifePolicy = {
  textXpCooldownMs: 60_000,
  textXpMin: 15,
  textXpMax: 25,
  voiceXpMinPerMin: 15,
  voiceXpMaxPerMin: 25,
  welcomeGuildId: (process.env.WELCOME_GUILD_ID ?? '').trim(),
  welcomeChannelId: (process.env.WELCOME_CHANNEL_ID ?? '').trim(),
  welcomeIntroChannelUrl: (process.env.WELCOME_INTRO_URL ?? '').trim(),
  welcomeMessage: (process.env.WELCOME_MESSAGE ?? '').trim(),
  ossTargetUsername: (process.env.OSS_TARGET_USERNAME ?? '').trim(),
  ossTriggerText: (process.env.OSS_TRIGGER_TEXT ?? 'oss').trim(),
  ossResponseText: (process.env.OSS_RESPONSE_TEXT ?? 'oss!').trim(),
};

const MAX_VOICE_SESSION_MINUTES = 24 * 60;

function ensureXpTables(storage: PolityStorage): void {
  const db = storage.getDatabaseDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS guild_users (
      guild_id TEXT,
      user_id TEXT,
      xp_text INTEGER DEFAULT 0,
      xp_voice INTEGER DEFAULT 0,
      PRIMARY KEY (guild_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS xp_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT,
      user_id TEXT,
      type TEXT,
      amount INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS community_voice_sessions (
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      joined_at_ms INTEGER NOT NULL,
      PRIMARY KEY (guild_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS community_life_kv (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
  `);
}

function getPersistedKv(storage: PolityStorage, key: string): string | null {
  const row = storage.getDatabaseDb().prepare(`SELECT value FROM community_life_kv WHERE key = ?`).get(key) as
    | { value?: string }
    | undefined;
  return typeof row?.value === 'string' ? row.value : null;
}

function setPersistedKv(storage: PolityStorage, key: string, value: string, nowMs: number): void {
  storage
    .getDatabaseDb()
    .prepare(
      `INSERT INTO community_life_kv (key, value, updated_at_ms) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at_ms = excluded.updated_at_ms`,
    )
    .run(key, value, nowMs);
}

function getPersistedVoiceSession(storage: PolityStorage, guildId: string, userId: string): number | null {
  const row = storage
    .getDatabaseDb()
    .prepare(`SELECT joined_at_ms FROM community_voice_sessions WHERE guild_id = ? AND user_id = ?`)
    .get(guildId, userId) as { joined_at_ms?: number } | undefined;
  return typeof row?.joined_at_ms === 'number' && Number.isFinite(row.joined_at_ms) ? row.joined_at_ms : null;
}

function setPersistedVoiceSession(storage: PolityStorage, guildId: string, userId: string, joinedAtMs: number): void {
  storage
    .getDatabaseDb()
    .prepare(
      `INSERT INTO community_voice_sessions (guild_id, user_id, joined_at_ms) VALUES (?, ?, ?)
       ON CONFLICT(guild_id, user_id) DO UPDATE SET joined_at_ms = excluded.joined_at_ms`,
    )
    .run(guildId, userId, joinedAtMs);
}

function deletePersistedVoiceSession(storage: PolityStorage, guildId: string, userId: string): void {
  storage.getDatabaseDb().prepare(`DELETE FROM community_voice_sessions WHERE guild_id = ? AND user_id = ?`).run(guildId, userId);
}

function periodFilter(period: string): string {
  if (period === 'day') return "AND created_at >= datetime('now', '-1 day')";
  if (period === 'week') return "AND created_at >= datetime('now', '-7 days')";
  if (period === 'month') return "AND created_at >= datetime('now', '-30 days')";
  return '';
}

function addXp(storage: PolityStorage, guildId: string, userId: string, type: 'text' | 'voice', amount: number): void {
  const db = storage.getDatabaseDb();
  if (type === 'text') {
    db.prepare(`
      INSERT INTO guild_users (guild_id, user_id, xp_text, xp_voice) VALUES (?, ?, ?, 0)
      ON CONFLICT(guild_id, user_id) DO UPDATE SET xp_text = xp_text + excluded.xp_text
    `).run(guildId, userId, amount);
  } else {
    db.prepare(`
      INSERT INTO guild_users (guild_id, user_id, xp_text, xp_voice) VALUES (?, ?, 0, ?)
      ON CONFLICT(guild_id, user_id) DO UPDATE SET xp_voice = xp_voice + excluded.xp_voice
    `).run(guildId, userId, amount);
  }
  db.prepare(`INSERT INTO xp_log (guild_id, user_id, type, amount) VALUES (?, ?, ?, ?)`).run(guildId, userId, type, amount);
}

function queryTopXp(
  storage: PolityStorage,
  guildId: string,
  type: 'text' | 'voice',
  period: string,
  limit = 5,
): XpLeaderboardEntry[] {
  const db = storage.getDatabaseDb();
  const rows = db
    .prepare(
      `SELECT user_id AS userId, SUM(amount) AS xp
       FROM xp_log
       WHERE guild_id = ? AND type = ? ${periodFilter(period)}
       GROUP BY user_id
       HAVING xp > 0
       ORDER BY xp DESC
       LIMIT ?`,
    )
    .all(guildId, type, limit) as Array<{ userId: string; xp: number }>;
  return rows.map((r) => ({ userId: String(r.userId), xp: Number(r.xp) }));
}

function queryUserRank(
  storage: PolityStorage,
  guildId: string,
  userId: string,
  type: 'text' | 'voice',
  period: string,
): { rank: number | '-'; xp: number } {
  const db = storage.getDatabaseDb();
  const filter = periodFilter(period);
  const totalRow = db
    .prepare(`SELECT SUM(amount) AS xp FROM xp_log WHERE guild_id = ? AND user_id = ? AND type = ? ${filter}`)
    .get(guildId, userId, type) as { xp?: number | null } | undefined;
  const xp = Number(totalRow?.xp ?? 0);
  if (!xp) return { rank: '-', xp: 0 };
  const rankRow = db
    .prepare(
      `SELECT COUNT(*) AS count FROM (
         SELECT SUM(amount) AS total_xp FROM xp_log WHERE guild_id = ? AND type = ? ${filter} GROUP BY user_id
       ) WHERE total_xp > ?`,
    )
    .get(guildId, type, xp) as { count?: number } | undefined;
  return { rank: Number(rankRow?.count ?? 0) + 1, xp };
}

function randInt(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

const topCommandBuilder = new SlashCommandBuilder()
  .setName('top')
  .setDescription('サーバーのスコアランキングを表示します')
  .addStringOption((o) =>
    o
      .setName('type')
      .setDescription('確認したいランキングの種類')
      .setRequired(false)
      .addChoices({ name: 'テキスト', value: 'text' }, { name: '通話', value: 'voice' }, { name: 'すべて', value: 'all' }),
  )
  .addStringOption((o) =>
    o
      .setName('period')
      .setDescription('確認したい集計期間')
      .setRequired(false)
      .addChoices(
        { name: '過去24時間', value: 'day' },
        { name: '過去7日', value: 'week' },
        { name: '過去30日', value: 'month' },
        { name: '全期間', value: 'all' },
      ),
  );

function buildTopLeaderboardPayload(
  storage: PolityStorage,
  guildId: string,
  userId: string,
  type: 'all' | 'text' | 'voice',
  period: 'day' | 'week' | 'month' | 'all',
): { readonly embeds: EmbedBuilder[]; readonly components: ActionRowBuilder<ButtonBuilder>[] } {
  const periodLabel =
    period === 'day'
      ? '（過去24時間）'
      : period === 'week'
        ? '（過去7日）'
        : period === 'month'
          ? '（過去30日）'
          : '（全期間）';

  const formatField = (list: XpLeaderboardEntry[], self: { rank: number | '-'; xp: number }): string => {
    if (list.length === 0) return `該当なし\n**#${self.rank} | <@${userId}> XP:** \`${self.xp}\``;
    const lines = list.map((u, idx) => {
      const entry = `#${idx + 1} | <@${u.userId}> XP: \`${u.xp}\``;
      return u.userId === userId ? `**${entry}**` : entry;
    });
    if (!list.some((u) => u.userId === userId)) {
      lines.push(`**#${self.rank} | <@${userId}> XP:** \`${self.xp}\``);
    }
    return lines.join('\n');
  };

  const embed = new EmbedBuilder().setColor('#2b2d31').setTitle(`スコアランキング${periodLabel}`);
  if (type === 'all' || type === 'text') {
    const limit = type === 'text' ? 10 : 5;
    embed.addFields({
      name: 'テキスト',
      value: formatField(
        queryTopXp(storage, guildId, 'text', period, limit),
        queryUserRank(storage, guildId, userId, 'text', period),
      ),
      inline: type === 'all',
    });
  }
  if (type === 'all' || type === 'voice') {
    const limit = type === 'voice' ? 10 : 5;
    embed.addFields({
      name: '通話',
      value: formatField(
        queryTopXp(storage, guildId, 'voice', period, limit),
        queryUserRank(storage, guildId, userId, 'voice', period),
      ),
      inline: type === 'all',
    });
  }

  const periodRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
    (['day', 'week', 'month', 'all'] as const).map((p) =>
      new ButtonBuilder()
        .setCustomId(`polity:top:${userId}:${type}:${p}`)
        .setLabel(p === 'day' ? '24時間' : p === 'week' ? '7日' : p === 'month' ? '30日' : '全期間')
        .setStyle(period === p ? ButtonStyle.Primary : ButtonStyle.Secondary),
    ),
  );
  const typeRow = new ActionRowBuilder<ButtonBuilder>().addComponents(
    (['all', 'text', 'voice'] as const).map((t) =>
      new ButtonBuilder()
        .setCustomId(`polity:top:${userId}:${t}:${period}`)
        .setLabel(t === 'all' ? 'すべて' : t === 'text' ? 'テキスト' : '通話')
        .setStyle(type === t ? ButtonStyle.Primary : ButtonStyle.Secondary),
    ),
  );
  return { embeds: [embed], components: [periodRow, typeRow] };
}

export function createCommunityLifeLaw(): LawModule<CommunityLifeLawApi> {
  const textCooldowns = new Map<string, number>();
  let storageRef: PolityStorage | null = null;

  const api: CommunityLifeLawApi = {
    getPolicy: () => COMMUNITY_LIFE_POLICY,
    getTopXp: (guildId, type, period, limit = 5) => {
      if (!storageRef) return [];
      ensureXpTables(storageRef);
      return queryTopXp(storageRef, guildId, type, period, limit);
    },
  };

  return {
    manifest: {
      domain: 'society/community-life',
      title: 'コミュニティ生活（XP・ランキング）',
      version: '1.1.0',
      summary: 'テキスト・通話のスコア（XP）、/top ランキング、日次ランキング通知、日常の遊び応答を提供します。',
      capabilities: ['discord.read', 'discord.send', 'discord.commands', 'db.xp', 'ai.society'],
      schedules: [{ id: 'daily-leaderboard-check', intervalMs: 60_000, timeoutMs: 30_000 }],
      eventTimeoutMs: 45_000,
    },
    api,
    commands: [
      {
        name: 'top',
        dataJson: topCommandBuilder.toJSON() as unknown as Record<string, unknown>,
        async execute(rawInteraction, ctx) {
          const interaction = rawInteraction as ChatInputCommandInteraction;
          const storage = ctx.host.storage as PolityStorage;
          storageRef = storage;
          ensureXpTables(storage);
          if (!interaction.guildId) {
            await interaction.reply({ content: 'サーバー内で使ってください。', flags: MessageFlags.Ephemeral });
            return;
          }
          const rawType = interaction.options.getString('type') || 'all';
          const rawPeriod = interaction.options.getString('period') || 'all';
          const type: 'all' | 'text' | 'voice' = rawType === 'text' || rawType === 'voice' ? rawType : 'all';
          const period: 'day' | 'week' | 'month' | 'all' =
            rawPeriod === 'day' || rawPeriod === 'week' || rawPeriod === 'month' ? rawPeriod : 'all';
          const payload = buildTopLeaderboardPayload(storage, interaction.guildId, interaction.user.id, type, period);
          await interaction.reply(payload);
        },
      },
    ],
    onReconcile(ctx) {
      storageRef = ctx.host.storage as PolityStorage;
      if (storageRef) ensureXpTables(storageRef);
    },
    async onEvent(event: RuntimeEvent, ctx: LawExecutionContext) {
      const storage = ctx.host.storage as PolityStorage | null;
      if (storage) {
        storageRef = storage;
        ensureXpTables(storage);
      }

      if (event.type === 'interaction' && event.kind === 'button') {
        const btn = event.raw as ButtonInteraction | undefined;
        if (!btn || !btn.guildId || !btn.customId.startsWith('polity:top:') || !storage) return;
        const parts = btn.customId.split(':');
        const ownerId = parts[2] ?? '';
        const rawType = parts[3] ?? 'all';
        const rawPeriod = parts[4] ?? 'all';
        if (ownerId && ownerId !== btn.user.id) {
          await btn.reply({ content: 'このランキングは実行した本人だけ切り替えられます（`/top` で自分用を開けます）。', flags: MessageFlags.Ephemeral }).catch(() => {});
          return;
        }
        const type: 'all' | 'text' | 'voice' = rawType === 'text' || rawType === 'voice' ? rawType : 'all';
        const period: 'day' | 'week' | 'month' | 'all' =
          rawPeriod === 'day' || rawPeriod === 'week' || rawPeriod === 'month' ? rawPeriod : 'all';
        const payload = buildTopLeaderboardPayload(storage, btn.guildId, btn.user.id, type, period);
        await btn.update(payload).catch(() => {});
        return;
      }

      if (event.type === 'messageCreate') {
        const snap = event.message as {
          guildId: string;
          authorId: string;
          authorUsername: string;
          authorIsBot: boolean;
          content: string;
          isThreadStarter: boolean;
          raw: unknown;
        };
        if (!snap || snap.authorIsBot || snap.isThreadStarter) return;

        if (storage) {
          const now = ctx.now();
          const key = `${snap.guildId}-${snap.authorId}`;
          const last = textCooldowns.get(key) ?? 0;
          if (now - last >= COMMUNITY_LIFE_POLICY.textXpCooldownMs) {
            addXp(storage, snap.guildId, snap.authorId, 'text', randInt(COMMUNITY_LIFE_POLICY.textXpMin, COMMUNITY_LIFE_POLICY.textXpMax));
            textCooldowns.set(key, now);
          }
        }

        const rawMsg = snap.raw as Message | undefined;
        if (rawMsg && typeof rawMsg.inGuild === 'function') {
          if (isEmotionRequest(rawMsg)) {
            await handleEmotionRequest(rawMsg);
            return;
          }
          if (isDesireRequest(rawMsg)) {
            await handleDesireRequest(rawMsg);
            return;
          }
          if (
            COMMUNITY_LIFE_POLICY.ossTargetUsername &&
            COMMUNITY_LIFE_POLICY.ossTriggerText &&
            snap.authorUsername === COMMUNITY_LIFE_POLICY.ossTargetUsername &&
            snap.content.trim().toLowerCase() === COMMUNITY_LIFE_POLICY.ossTriggerText.toLowerCase() &&
            'send' in rawMsg.channel
          ) {
            await rawMsg.channel.send(COMMUNITY_LIFE_POLICY.ossResponseText).catch(() => {});
          }
        }
        return;
      }

      if (event.type === 'voiceStateUpdate') {
        const guildId = String(event.guildId ?? '');
        const userId = String(event.userId ?? '');
        const isBot = Boolean(event.isBot);
        const oldCh = (event.oldChannelId as string | null) ?? null;
        const newCh = (event.newChannelId as string | null) ?? null;
        if (!guildId || !userId || isBot || !storage) return;

        if ((!oldCh && newCh) || (oldCh && newCh && oldCh !== newCh && getPersistedVoiceSession(storage, guildId, userId) === null)) {
          setPersistedVoiceSession(storage, guildId, userId, ctx.now());
        } else if (oldCh && !newCh) {
          const joinedAt = getPersistedVoiceSession(storage, guildId, userId);
          deletePersistedVoiceSession(storage, guildId, userId);
          if (joinedAt !== null) {
            const mins = Math.min(MAX_VOICE_SESSION_MINUTES, Math.floor((ctx.now() - joinedAt) / 60_000));
            if (mins > 0) {
              let xp = 0;
              for (let i = 0; i < mins; i++) {
                xp += randInt(COMMUNITY_LIFE_POLICY.voiceXpMinPerMin, COMMUNITY_LIFE_POLICY.voiceXpMaxPerMin);
              }
              addXp(storage, guildId, userId, 'voice', xp);
            }
          }
        }
        return;
      }

      if (event.type === 'guildMemberAdd') {
        const member = event.raw as GuildMember | undefined;
        if (!member || Boolean(event.isBot) || member.user?.bot) return;
        if (!COMMUNITY_LIFE_POLICY.welcomeChannelId) return;
        if (COMMUNITY_LIFE_POLICY.welcomeGuildId && member.guild?.id !== COMMUNITY_LIFE_POLICY.welcomeGuildId) return;
        const ch = await member.guild.channels.fetch(COMMUNITY_LIFE_POLICY.welcomeChannelId).catch(() => null);
        if (ch && ch.isTextBased()) {
          const customMsg = COMMUNITY_LIFE_POLICY.welcomeMessage
            ? COMMUNITY_LIFE_POLICY.welcomeMessage.replace(/\{user\}/g, `<@${member.id}>`)
            : `<@${member.id}> さん、ようこそ！`;
          const lines = [customMsg, COMMUNITY_LIFE_POLICY.welcomeIntroChannelUrl].filter(Boolean);
          await ch
            .send({
              content: lines.join('\n'),
              allowedMentions: { users: [member.id] },
            })
            .catch(() => {});
        }
      }
    },
    async onSchedule(scheduleId, ctx) {
      if (scheduleId !== 'daily-leaderboard-check') return;
      const nowMs = ctx.now();
      for (const [k, lastAt] of textCooldowns.entries()) {
        if (nowMs - lastAt > COMMUNITY_LIFE_POLICY.textXpCooldownMs * 2) {
          textCooldowns.delete(k);
        }
      }
      const channelId = process.env.LEADERBOARD_CHANNEL_ID;
      const client = (ctx.host.discord as { client?: Client } | null)?.client;
      const storage = ctx.host.storage as PolityStorage | null;
      if (!channelId || !client?.isReady() || !storage) return;

      // Fire once per JST day in the 00:00..00:14 JST window, persisted in SQLite so slot switches never double-post.
      const jst = new Date(nowMs + 9 * 60 * 60_000);
      if (jst.getUTCHours() !== 0 || jst.getUTCMinutes() >= 15) return;
      const dayKey = jst.toISOString().slice(0, 10);

      const ch = await client.channels.fetch(channelId).catch(() => null);
      if (!ch || !ch.isTextBased() || ch.isDMBased()) return;
      ensureXpTables(storage);
      const kvKey = `last_leaderboard_day:${ch.guildId}`;
      if (getPersistedKv(storage, kvKey) === dayKey) return;
      setPersistedKv(storage, kvKey, dayKey, nowMs);

      const topText = queryTopXp(storage, ch.guildId, 'text', 'day', 5);
      const topVoice = queryTopXp(storage, ch.guildId, 'voice', 'day', 5);
      const fmt = (list: XpLeaderboardEntry[]) =>
        list.length ? list.map((u, i) => `#${i + 1} | <@${u.userId}> XP: \`${u.xp}\``).join('\n') : '該当なし';
      const embed = new EmbedBuilder()
        .setColor('#2b2d31')
        .setTitle('過去24時間のランキング')
        .addFields(
          { name: 'テキスト TOP 5', value: fmt(topText), inline: true },
          { name: '通話 TOP 5', value: fmt(topVoice), inline: true },
        );
      await ch.send({ embeds: [embed] }).catch(() => {});
    },
  };
}
