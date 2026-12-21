import type { Client, Message } from 'discord.js';
import type { LawCommandSpec, LawExecutionContext, LawModule, RuntimeEvent } from '../../../constitution/types.js';
import { agentCommands } from '../../../src/agent/commands.js';
import { agentEnabled } from '../../../src/agent/config.js';
import { handleAgentRequest, isAgentRequest } from '../../../src/agent/index.js';
import { sweepStaleIndicators } from '../../../src/agent/indicators.js';
import { setVexLawPolicyProvider } from '../../../src/agent/prompt.js';
import { isAgentBanned, pruneCalls } from '../../../src/agent/ratelimit.js';
import { canBotSpeak } from '../../../src/archive/permissions.js';
import { mimicCommands } from '../../../src/mimic/command.js';
import { AmbientJudge, type VexMessage } from '../../../src/vex/ambient.js';
import { vexCommands } from '../../../src/vex/command.js';
import type { VexBotLawApi, VexBotLawPolicy } from './api.js';

/**
 * Self-amendable Law Policy governing Vexちゃん.
 * AI Parliament can evolve these rules, persona addendum, or hooks via Tier 1 patches.
 */
export const VEX_BOT_LAW_POLICY: VexBotLawPolicy = {
  enabled: true,
  allowAmbientParticipation: true,
  allowedSocietyProviders: ['openai', 'deepseek', 'openrouter', 'local-mimic'],
  personaAddendum: '市民の日常会話に寄り添い、根拠のない断定を避けて簡潔・自然に返す。',
  reportMentionPrefixes: ['@通報', '通報:'],
};

function wrapCommands(list: readonly { data: { name: string; toJSON(): unknown }; execute(i: never): Promise<unknown>; autocomplete?(i: never): Promise<unknown> }[]): LawCommandSpec[] {
  return list.map((cmd) => ({
    name: cmd.data.name,
    dataJson: cmd.data.toJSON() as Record<string, unknown>,
    execute: async (rawInteraction) => {
      await cmd.execute(rawInteraction as never);
    },
    ...(cmd.autocomplete
      ? {
          autocomplete: async (rawInteraction) => {
            await cmd.autocomplete?.(rawInteraction as never);
          },
        }
      : {}),
  }));
}

export function createVexBotLaw(): LawModule<VexBotLawApi> {
  let discordClient: Client | null = null;
  let ambientJudge: AmbientJudge | null = null;

  const ensureAmbient = (client: Client): AmbientJudge => {
    if (!ambientJudge) {
      ambientJudge = new AmbientJudge({
        selfId: () => client.user?.id ?? null,
        canSpeak: async (message) => {
          const guild = client.guilds.cache.get(message.guildId ?? '');
          const me = guild?.members.me ?? (await guild?.members.fetchMe().catch(() => null));
          const channel = guild?.channels.cache.get(message.channelId);
          return Boolean(me && channel && canBotSpeak(channel as never, me));
        },
        join: (message, join) =>
          handleAgentRequest(message as unknown as Message<true>, client as Client<true>, join ? { ambient: join } : {}),
      });
    }
    return ambientJudge;
  };

  return {
    manifest: {
      domain: 'society/vex-bot',
      category: 'society',
      title: 'VexちゃんAI対話法',
      version: '1.0.0',
      statuteSummary: 'Vexちゃん（AI対話・自発参加・ブラウザ/検索ツール・ローカルmimicモデル）を法モジュールとして定義。',
      capabilities: ['discord.read', 'discord.send', 'discord.commands', 'ai.society', 'db.archive.read', 'db.memory', 'db.polity.read'],
      dependsOn: ['society/archive'],
      schedules: [{ id: 'prune-agent-calls', intervalMs: 6 * 60 * 60_000, timeoutMs: 30_000 }],
      eventTimeoutMs: 120_000,
    },
    api: {
      getPolicy: () => VEX_BOT_LAW_POLICY,
    },
    commands: [...wrapCommands(agentCommands), ...wrapCommands(vexCommands), ...wrapCommands(mimicCommands)],
    onReconcile() {
      setVexLawPolicyProvider(() => VEX_BOT_LAW_POLICY);
    },
    onShutdown() {
      setVexLawPolicyProvider(null);
    },
    async onEvent(event: RuntimeEvent, ctx: LawExecutionContext) {
      if (!VEX_BOT_LAW_POLICY.enabled) return;

      if (event.type === 'ready') {
        const client = event.rawClient as Client<true> | undefined;
        if (client) {
          discordClient = client;
          ensureAmbient(client);
          ctx.log('info', agentEnabled ? 'Vexちゃん law module active' : 'Vexちゃん ready (no legacy OpenRouter key; physics AI available)');
          sweepStaleIndicators(client).catch(() => {});
        }
        return;
      }

      if (event.type === 'messageCreate') {
        const snap = event.message as {
          guildId: string;
          channelId: string;
          authorId: string;
          authorIsBot: boolean;
          content: string;
          isThreadStarter: boolean;
          raw: unknown;
        };
        if (!snap || snap.isThreadStarter) return;
        const rawMsg = snap.raw as Message | undefined;
        const client = discordClient ?? (ctx.host.discord as { client?: Client } | null)?.client ?? null;
        if (!rawMsg || !client || !rawMsg.inGuild()) return;

        const judge = ensureAmbient(client);
        if (snap.authorIsBot) {
          judge.cancel(snap.channelId);
          if (snap.authorId === client.user?.id) {
            judge.noteOwn(snap.channelId, snap.content);
          }
          return;
        }

        // Yield explicit report mentions to Court / Rule organs.
        const trimmed = snap.content.trim();
        const reportRoleId = process.env.POLITY_REPORT_ROLE_ID?.trim();
        if (
          VEX_BOT_LAW_POLICY.reportMentionPrefixes.some((p) => trimmed.startsWith(p)) ||
          (Boolean(reportRoleId) && trimmed.includes(`<@&${reportRoleId}>`))
        ) {
          return;
        }

        if (isAgentRequest(rawMsg, client)) {
          judge.cancel(snap.channelId);
          await handleAgentRequest(rawMsg, client as Client<true>);
          return;
        }

        if (VEX_BOT_LAW_POLICY.allowAmbientParticipation && !isAgentBanned(snap.guildId, snap.authorId)) {
          judge.observe(rawMsg as unknown as VexMessage);
        }
      }
    },
    async onSchedule(scheduleId) {
      if (scheduleId === 'prune-agent-calls') {
        pruneCalls();
      }
    },
  };
}
