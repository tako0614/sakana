// vex (会話に自分から入る・名前で呼ばれたら動く) の設定。すべて環境変数で、既定はオフ。
//
import { providerConfig } from '../../shared/ai/provider.js';

function number(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}
function flag(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === '') return fallback;
  return !['0', 'false', 'no', 'off'].includes(String(value).toLowerCase());
}
function list(value: string | undefined): string[] {
  return String(value ?? '').split(/[\s,]+/).filter(Boolean);
}

const directOpenAI = providerConfig.directOpenAI;
const origin = (() => {
  try { return new URL(providerConfig.baseUrl).origin; } catch { return 'https://openrouter.ai'; }
})();

/**
 * 呼び名が出た発言をどう扱うか。
 *   off     何もしない
 *   mention メンションと同じ。確定で答える (判定モデルは使わない)
 *   judge   判定モデルに文脈で決めさせる (確定では答えない)
 */
export type CallMode = 'off' | 'mention' | 'judge';

export interface VexConfig {
  /** 発言にこの名前 (英字の単語として) が出たときの扱いの対象。 */
  names: string[];
  callMode: CallMode;
  /** 名前を持っている (callMode が off 以外)。プロンプトの自己紹介に使う。 */
  call: boolean;
  ambient: boolean;
  /** 判定モデルを通った場面 (と、名前の無い続きの発言) を、LLM の審判が会話の履歴と記憶の概要を読んで決める。 */
  arbiter: boolean;
  /** 自発参加してよいチャンネル。空なら自発参加はどこでもしない。 */
  channels: Set<string>;
  model: string;
  directOpenAI: boolean;
  fallbacks: string[];
  endpoint: string;
  apiKey: string;
  /** 判定の確率がこれ以上なら入る。 */
  threshold: number;
  /** 名前が出た発言の閾値。名前は呼ばれている強い手がかりなので、自発参加より低い。 */
  nameThreshold: number;
  /** 名前が出てから判定するまでの待ち (ms)。続けて書かれる発言を拾うだけで、静かになるまでは待たない。 */
  nameDelayMs: number;
  /** 最後の発言からこれだけ静かになったら判定する (ms)。 */
  quietMs: number;
  /** 同じチャンネルで、入ったあとこれだけ空ける (ms)。 */
  cooldownMs: number;
  maxPerHour: number;
  contextMessages: number;
  timeoutMs: number;
  /** 判定 (Decisions API) の1日の費用の上限 (USD)。 */
  dailyDecisionUsd: number;
}

/** VEX_CALL: judge なら文脈で判定、0/false/off/空ならオフ、それ以外 (1・true・mention) はメンション扱い。 */
function callMode(value: string | undefined): CallMode {
  if (String(value ?? '').toLowerCase() === 'judge') return 'judge';
  return flag(value, false) ? 'mention' : 'off';
}

export function loadVexConfig(env: NodeJS.ProcessEnv = process.env): VexConfig {
  const mode = callMode(env.VEX_CALL);
  return {
    names: list(env.VEX_NAMES ?? 'vexちゃん').map((name) => name.toLowerCase()),
    callMode: mode,
    call: mode !== 'off',
    ambient: flag(env.VEX_AMBIENT, false),
    arbiter: flag(env.VEX_ARBITER, true),
    channels: new Set(list(env.VEX_CHANNELS)),
    model: directOpenAI ? providerConfig.model : env.VEX_MODEL ?? 'perplexity/pplx-decider-flash-v1.2',
    fallbacks: directOpenAI ? [] : list(env.VEX_FALLBACK_MODELS ?? 'typesafe/jev-1.14,inception/mercury-decide:free'),
    directOpenAI,
    endpoint: directOpenAI ? `${origin}/api/alpha/decisions` : env.VEX_API_URL ?? `${origin}/api/alpha/decisions`,
    apiKey: providerConfig.apiKey,
    threshold: number(env.VEX_THRESHOLD, 0.6),
    nameThreshold: number(env.VEX_NAME_THRESHOLD, 0.45),
    nameDelayMs: number(env.VEX_NAME_DELAY_MS, 2000),
    quietMs: number(env.VEX_QUIET_MS, 90_000),
    cooldownMs: number(env.VEX_COOLDOWN_MS, 15 * 60_000),
    maxPerHour: number(env.VEX_MAX_PER_HOUR, 3),
    // 評価 (docs/vex.md) は直近 6 件で測った。増やすと費用が増える (6→20 件で約 1.5 倍) わりに、精度は測っていない
    contextMessages: Math.max(2, Math.min(50, number(env.VEX_CONTEXT_MESSAGES, 6))),
    timeoutMs: number(env.VEX_TIMEOUT_MS, 4000),
    dailyDecisionUsd: number(env.VEX_DAILY_USD, 0.05)
  };
}

export const vexConfig: VexConfig = loadVexConfig();
