import { CHAT_REPLY_CHARS } from '../../../engines/vex-bot/agent/format.js';
import type { ButtonInteraction, Client, Message } from 'discord.js';
import type { AiMessage, AiModelSpec, AiToolCall, AiToolDefinition, LawCommandSpec, LawExecutionContext, LawModule, RuntimeEvent } from '../../../constitution/types.js';
import { agentCommands } from '../../../engines/vex-bot/agent/commands.js';
import { agentEnabled } from '../../../engines/vex-bot/agent/config.js';
import { handleAgentRequest, isAgentRequest } from '../../../engines/vex-bot/agent/index.js';
import { sweepStaleIndicators } from '../../../engines/vex-bot/agent/indicators.js';
import { setUnifiedSocietyAiBridge } from '../../../engines/vex-bot/agent/llm.js';
import { setVexLawPolicyProvider } from '../../../engines/vex-bot/agent/prompt.js';
import { isAgentBanned, pruneCalls } from '../../../engines/vex-bot/agent/ratelimit.js';
import { canBotSpeak } from '../../../engines/archive/permissions.js';
import { handleModelSwitchButton, mimicCommands } from '../../../engines/vex-bot/mimic/command.js';
import { AmbientJudge, type VexMessage } from '../../../engines/vex-bot/vex/ambient.js';
import { vexCommands } from '../../../engines/vex-bot/vex/command.js';
import type { VexBotLawApi, VexBotLawPolicy } from './api.js';

/**
 * Self-amendable Law Policy governing Vexちゃん.
 * AI Parliament can evolve these rules, persona addendum, or hooks via Tier 1 patches.
 */
export const VEX_BOT_LAW_POLICY: VexBotLawPolicy = {
  enabled: true,
  allowAmbientParticipation: true,
  maxReplyChars: CHAT_REPLY_CHARS,
  allowedSocietyProviders: ['openai', 'deepseek', 'openrouter', 'local-mimic'],
  personaAddendum: '前置きや説教を避けて端的に返す。記録と食い違う発言にツッコむときは、前後の事情とその後の訂正も確かめる。',
  reportMentionPrefixes: ['@通報', '通報:'],
};

function normalizeRole(role: string): AiMessage['role'] {
  return role === 'system' || role === 'user' || role === 'assistant' || role === 'tool' ? role : 'user';
}

function normalizeToolCalls(raw: unknown): AiToolCall[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: AiToolCall[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const fn = rec.function && typeof rec.function === 'object' ? (rec.function as Record<string, unknown>) : null;
    if (typeof rec.id === 'string' && fn && typeof fn.name === 'string' && typeof fn.arguments === 'string') {
      out.push({ id: rec.id, type: 'function', function: { name: fn.name, arguments: fn.arguments } });
    }
  }
  return out.length > 0 ? out : undefined;
}

function normalizeTools(
  tools: readonly { readonly function: { readonly name: string; readonly description?: string; readonly parameters?: unknown } }[] | null | undefined,
): AiToolDefinition[] | undefined {
  if (!tools?.length) return undefined;
  return tools.map((t) => ({
    type: 'function' as const,
    function: {
      name: t.function.name,
      ...(t.function.description ? { description: t.function.description } : {}),
      parameters:
        t.function.parameters && typeof t.function.parameters === 'object' && !Array.isArray(t.function.parameters)
          ? (t.function.parameters as Record<string, unknown>)
          : {},
    },
  }));
}

function normalizeReasoningEffort(effort?: string): AiModelSpec['reasoningEffort'] {
  if (effort === 'low' || effort === 'medium' || effort === 'high') return effort;
  const envEffort = process.env.AGENT_REASONING_EFFORT?.trim();
  if (envEffort === 'low' || envEffort === 'medium' || envEffort === 'high') return envEffort;
  return 'high';
}

function resolveSocietySpec(model: string, effort?: string): AiModelSpec {
  if (model.startsWith('deepseek:') || model === 'deepseek-chat' || model === 'deepseek-reasoner' || model === 'deepseek-v4-flash') {
    return { provider: 'deepseek', model: model.replace(/^deepseek:/, '') };
  }
  if (model.startsWith('gpt-') || process.env.SAKANA_AI_PROVIDER === 'openai') {
    return {
      provider: 'openai',
      model: model.startsWith('gpt-') ? model : 'gpt-6-luna',
      reasoningEffort: normalizeReasoningEffort(effort),
    };
  }
  return { provider: 'openrouter', model };
}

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
      title: 'Vexちゃん（AI対話・口調モデル）',
      version: '1.0.0',
      summary: 'メンションや会話へのAI応答、検索・Web参照、モデル切替（/model・/as・/mimic）を提供します。',
      capabilities: ['discord.read', 'discord.send', 'discord.commands', 'ai.society', 'db.archive.read', 'db.polity.read'],
      dependsOn: ['society/archive'],
      schedules: [{ id: 'prune-agent-calls', intervalMs: 6 * 60 * 60_000, timeoutMs: 30_000 }],
      eventTimeoutMs: 120_000,
    },
    api: {
      getPolicy: () => VEX_BOT_LAW_POLICY,
    },
    commands: [...wrapCommands(agentCommands), ...wrapCommands(vexCommands), ...wrapCommands(mimicCommands)],
    onReconcile(ctx) {
      setVexLawPolicyProvider(() => VEX_BOT_LAW_POLICY);
      if (ctx.host.societyAi) {
        const societyAi = ctx.host.societyAi;
        setUnifiedSocietyAiBridge(async (req) => {
          // Only unify plain string/text message lists cleanly; multimodal image arrays fall through safely to legacy adapter.
          const hasMultipart = req.messages.some((m) => Array.isArray(m.content));
          if (hasMultipart) return null;
          const spec = resolveSocietySpec(req.model, req.effort);
          if (!(VEX_BOT_LAW_POLICY.allowedSocietyProviders as readonly string[]).includes(spec.provider)) return null;
          const res = await societyAi({
            spec,
            messages: req.messages.map((m): AiMessage => {
              const toolCalls = normalizeToolCalls(m.tool_calls);
              const toolCallId = typeof m.tool_call_id === 'string' ? m.tool_call_id : undefined;
              const reasoningDetails = Array.isArray(m.reasoning_details) ? m.reasoning_details : undefined;
              return {
                role: normalizeRole(m.role),
                content: typeof m.content === 'string' ? m.content : m.content == null ? null : String(m.content),
                ...(toolCalls ? { tool_calls: toolCalls } : {}),
                ...(toolCallId ? { tool_call_id: toolCallId } : {}),
                ...(reasoningDetails ? { reasoning_details: reasoningDetails } : {}),
              };
            }),
            tools: normalizeTools(req.tools),
            maxOutputTokens: req.maxOutputTokens,
            timeoutMs: req.timeoutMs,
            guildId: req.guildId ?? null,
            domain: 'society/vex-bot',
            role: 'vex_chat',
            strictCanonical: false,
          });
          return {
            id: res.id,
            model: res.model,
            provider: res.provider,
            usage: {
              prompt_tokens: res.usage.promptTokens,
              completion_tokens: res.usage.completionTokens,
              prompt_cache_hit_tokens: res.usage.cachedTokens,
              cost: res.usage.estimatedUsd,
            },
            choices: [
              {
                finish_reason: res.finishReason === 'tool_calls' ? 'tool_calls' : 'stop',
                message: {
                  content: res.text,
                  ...(res.toolCalls.length ? { tool_calls: [...res.toolCalls] } : {}),
                  ...(res.reasoningDetails ? { reasoning_details: [...res.reasoningDetails] } : {}),
                },
              },
            ],
          };
        });
      }
    },
    onShutdown() {
      setVexLawPolicyProvider(null);
      setUnifiedSocietyAiBridge(null);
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

      if (event.type === 'interaction' && event.kind === 'button') {
        const btn = event.raw as ButtonInteraction | undefined;
        if (btn && typeof btn.isButton === 'function' && btn.isButton()) {
          await handleModelSwitchButton(btn);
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
