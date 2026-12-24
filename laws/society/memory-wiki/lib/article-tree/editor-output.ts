import type { ChatMessage } from '../../../shared/ai/types.js';

const TRUNCATED_OUTPUT = 'AI output was truncated';

export function isTruncatedArticleOutput(error: unknown): boolean {
  return error instanceof Error && error.message === TRUNCATED_OUTPUT;
}

/** Reasoning and tool arguments share the provider's output allowance. */
export async function requestArticleEdit<T>(messages: readonly ChatMessage[],
  send: (messages: readonly ChatMessage[], maxOutputTokens: number) => Promise<T>): Promise<T> {
  try {
    return await send(messages, 8_000);
  } catch (error) {
    if (!isTruncatedArticleOutput(error)) throw error;
  }
  const smallerEdit: readonly ChatMessage[] = [...messages, { role: 'user', content:
    '一度に完成させなくていい。今回の save_articles では1〜2記事に絞り、各記事は短い1〜2段落と必要な出典だけ送る。トップを編集する場合はトップだけを送り、見出しを保ったまま項目ごとの説明を短くする。未整理の題材は次の呼び出しで続ける。' }];
  try {
    return await send(smallerEdit, 16_000);
  } catch (error) {
    if (!isTruncatedArticleOutput(error)) throw error;
  }
  return send(smallerEdit, 32_000);
}
