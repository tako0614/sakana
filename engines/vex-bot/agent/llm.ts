import { providerConfig, requestModel } from '../../shared/ai/provider.js';
import { runAgent as runRuntime, type AgentRequest, type AgentResult, type RunAgentOptions } from '../../shared/ai/runtime.js';
import type { ModelResponse } from '../../shared/ai/types.js';
import { agentConfig } from './config.js';
import { agentFallbackModels, agentProviderPrefs } from './engines.js';
export { runAgent as runAgentRuntime } from '../../shared/ai/runtime.js';

export type UnifiedSocietyAiBridge = (req: {
  readonly model: string;
  readonly messages: AgentRequest['messages'];
  readonly tools: AgentRequest['tools'];
  readonly effort?: string;
  readonly maxOutputTokens: number;
  readonly timeoutMs: number;
  readonly guildId?: string | null;
}) => Promise<ModelResponse | null>;

let societyAiBridge: UnifiedSocietyAiBridge | null = null;

/**
 * Allows `laws/society/vex-bot` to unify Vexちゃん's chat LLM transport onto
 * Polity OS's `host/physics/ai.ts` (supporting OpenAI, DeepSeek, OpenRouter, local-mimic)
 * while preserving fallback compatibility for standalone legacy scripts.
 */
export function setUnifiedSocietyAiBridge(bridge: UnifiedSocietyAiBridge | null): void {
  societyAiBridge = bridge;
}

export function hasUnifiedSocietyAiBridge(): boolean {
  return societyAiBridge !== null;
}

export type AgentRunOptions = Omit<RunAgentOptions, 'request' | 'modelIdentity'> & {
  model?: string;
  effort?: string;
  onModelElapsed?: (elapsedMs: number) => void;
};

export function runAgent({ model = agentConfig.model, effort: effortOverride, onModelElapsed, ...options }: AgentRunOptions): Promise<AgentResult> {
  const request = async ({ messages, tools, effort, deadlineAt, guildId, runId, final, beforeSend, consumeRequest }: AgentRequest) => {
    const start = performance.now();
    let didBeforeSend = false;
    let didConsume = false;
    let consumeResult = 0;
    const onceBeforeSend: NonNullable<AgentRequest['beforeSend']> = async () => {
      if (didBeforeSend) return;
      didBeforeSend = true;
      await beforeSend?.();
    };
    const onceConsumeRequest: NonNullable<AgentRequest['consumeRequest']> = (...args) => {
      if (didConsume) return consumeResult;
      didConsume = true;
      consumeResult = consumeRequest?.(...args) ?? 0;
      return consumeResult;
    };
    const resolvedEffort =
      effort ??
      effortOverride ??
      (process.env.AGENT_REASONING_EFFORT?.trim() || (model.startsWith('gpt-') ? 'high' : agentConfig.reasoningEffort));
    try {
      if (societyAiBridge) {
        await onceBeforeSend();
        const unified = await societyAiBridge({
          model,
          messages,
          tools,
          effort: resolvedEffort,
          maxOutputTokens: agentConfig.maxOutputTokens,
          timeoutMs: agentConfig.httpTimeoutMs,
          guildId,
        });
        if (unified) {
          onceConsumeRequest({ model });
          return unified;
        }
      }
      return await requestModel({
        model,
        fallbackModels: agentFallbackModels(model),
        fallbackStatuses: [429],
        providerPrefs: agentProviderPrefs(model),
        messages,
        tools,
        guildId,
        runId,
        beforeSend: onceBeforeSend,
        consumeRequest: onceConsumeRequest,
        role: 'chat',
        deadlineAt: final ? Infinity : deadlineAt,
        timeoutMs: agentConfig.httpTimeoutMs,
        maxOutputTokens: agentConfig.maxOutputTokens,
        retries: final ? 0 : 2,
        reasoning: agentConfig.thinking ? { effort: resolvedEffort } : { enabled: false },
      });
    } finally {
      onModelElapsed?.(performance.now() - start);
    }
  };
  return runRuntime({
    ...options,
    modelIdentity: societyAiBridge
      ? `polity-physics:${model}`
      : providerConfig.directOpenAI
        ? 'openai-api:gpt-6-luna'
        : `openrouter:${model}`,
    request,
  });
}
