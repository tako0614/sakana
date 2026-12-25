import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type {
  AiMessage,
  AiToolDefinition,
  CanonicalModelSpec,
  LawExecutionContext,
} from '../../constitution/types.js';

/**
 * Shared Tool-Calling Agent Loop (`laws/shared/agent-loop.ts`).
 *
 * Single uniform execution engine reused by every constitutional organ
 * (Parliament, Independent Court, Police Patrol/Adjudication, Chronicle).
 * Separation of powers is enforced strictly by the toolset passed to each organ,
 * never by rigid hardcoded outer batch workflows.
 */

export interface AgentToolExecutionResult<TResult> {
  readonly output: unknown;
  readonly done?: boolean;
  readonly result?: TResult;
}

export interface RunAgentLoopOptions<TResult> {
  readonly ctx: LawExecutionContext;
  readonly spec?: CanonicalModelSpec;
  readonly guildId: string;
  readonly domain: string;
  readonly role: string;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly tools: readonly AiToolDefinition[];
  readonly maxTurns: number;
  readonly maxOutputTokens?: number;
  readonly maxToolOutputChars?: number;
  readonly executeTool: (
    name: string,
    args: Record<string, unknown>,
    meta: { readonly turn: number; readonly remainingTurns: number },
  ) => Promise<AgentToolExecutionResult<TResult>>;
  readonly onNoToolCalls?: (text: string, finishReason: string) => TResult | undefined;
  readonly onTurnLimit?: () => TResult | undefined;
}

export interface AgentLoopOutcome<TResult> {
  readonly turns: number;
  readonly toolCallsExecuted: number;
  readonly finishedByTool: boolean;
  readonly lastText: string;
  readonly result: TResult | undefined;
}

export async function runAgentLoop<TResult = void>(
  options: RunAgentLoopOptions<TResult>,
): Promise<AgentLoopOutcome<TResult>> {
  const { ctx, guildId, domain, role, tools, executeTool } = options;
  const maxTurns = Math.max(1, options.maxTurns);
  const maxToolOutputChars = options.maxToolOutputChars ?? 12_000;

  if (!ctx.host.canonicalAi) {
    return {
      turns: 0,
      toolCallsExecuted: 0,
      finishedByTool: false,
      lastText: '',
      result: undefined,
    };
  }

  const messages: AiMessage[] = [
    { role: 'system', content: options.systemPrompt },
    { role: 'user', content: options.userPrompt },
  ];

  let turns = 0;
  let toolCallsExecuted = 0;
  let lastText = '';

  for (let step = 0; step < maxTurns; step += 1) {
    turns += 1;
    const remainingTurns = maxTurns - step - 1;

    const aiRes = await ctx.host.canonicalAi({
      spec: options.spec ?? INITIAL_CONSTITUTION.canonicalLawModel,
      tools: tools.length > 0 ? tools : undefined,
      strictCanonical: true,
      guildId,
      domain,
      role,
      maxOutputTokens: options.maxOutputTokens ?? 6000,
      messages,
    });

    lastText = String(aiRes.text ?? '');
    const toolCalls = aiRes.toolCalls ?? [];

    if (toolCalls.length === 0) {
      const fallback = options.onNoToolCalls?.(lastText, aiRes.finishReason);
      return {
        turns,
        toolCallsExecuted,
        finishedByTool: false,
        lastText,
        result: fallback,
      };
    }

    messages.push({
      role: 'assistant',
      content: aiRes.text || null,
      tool_calls: toolCalls,
      ...(aiRes.reasoningDetails ? { reasoning_details: aiRes.reasoningDetails } : {}),
    });

    let finished = false;
    let finalResult: TResult | undefined;

    for (const tc of toolCalls) {
      toolCallsExecuted += 1;
      let args: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(tc.function.arguments || '{}') as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>;
        }
      } catch {
        args = {};
      }

      let toolPayload: unknown;
      try {
        const execRes = await executeTool(tc.function.name, args, { turn: step + 1, remainingTurns });
        toolPayload = execRes.output;
        if (execRes.done) {
          finished = true;
          finalResult = execRes.result;
        }
      } catch (err) {
        toolPayload = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }

      const serialized =
        typeof toolPayload === 'string'
          ? toolPayload
          : JSON.stringify(
              !finished && remainingTurns > 0 && remainingTurns <= 3 && toolPayload && typeof toolPayload === 'object' && !Array.isArray(toolPayload)
                ? { ...(toolPayload as Record<string, unknown>), _turnBudgetWarning: `残り ${remainingTurns} ターンです。結論・終了ツールを呼んでください。` }
                : toolPayload,
            );

      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        name: tc.function.name,
        content: serialized.slice(0, maxToolOutputChars),
      });

      if (finished) break;
    }

    if (finished) {
      return {
        turns,
        toolCallsExecuted,
        finishedByTool: true,
        lastText,
        result: finalResult,
      };
    }
  }

  return {
    turns,
    toolCallsExecuted,
    finishedByTool: false,
    lastText,
    result: options.onTurnLimit?.(),
  };
}
