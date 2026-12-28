import type { AiToolDefinition, LawExecutionContext } from '../../constitution/types.js';

/**
 * Shared Japanese Statute Lookup Tools (`laws/shared/japan-law-tools.ts`).
 *
 * Exposes the host-pinned official Digital Agency e-Gov Law API v2 (`ctx.host.japanLaw`)
 * to Police, Independent Bill Evaluation, Constitutional Court, and Parliament agents.
 * Strictly read-only, gated by the `japan_law.read` constitutional capability.
 */

export const JAPAN_LAW_TOOLS: readonly AiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'search_japan_laws',
      description:
        '日本の現行法令を公式 e-Gov 法令API v2 で検索する。法令名（例: 刑法・不正アクセス禁止法・個人情報保護法・著作権法）または本文キーワード（例: 脅迫・詐欺・名誉毀損・不正指令電磁的記録）で実在の現行法を検索し、lawId・法令名・法令番号・抜粋を取得する。',
      parameters: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: '法令名または一般的な略称（例: 刑法 / 不正アクセス禁止法 / 個人情報保護法 / 著作権法 / ストーカー規制法）',
          },
          keyword: {
            type: 'string',
            description: 'title を指定しない場合の本文全文キーワード検索（例: 脅迫 / 詐欺 / 名誉毀損 / リベンジポルノ）',
          },
          lawType: {
            type: 'string',
            enum: ['Act', 'CabinetOrder', 'MinisterialOrdinance', 'All'],
            description: '法令種別フィルタ（通常は Act＝法律。省略時は title 検索なら全種別優先順位付き、keyword 検索なら Act）',
          },
          limit: {
            type: 'integer',
            description: '取得上限（1〜15、既定 8）',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_japan_law_article',
      description:
        '日本の現行法令の具体的な条文本文を公式 e-Gov 法令API v2 から取得する。法令名（例: 刑法）または lawId と、条番号（例: "222", "第230条", "168の2", "222-223"）または条文内キーワード（例: "脅迫"）を指定して、記憶に頼らず実在の条文と構成要件を確認する。',
      parameters: {
        type: 'object',
        properties: {
          lawIdOrTitle: {
            type: 'string',
            description: '法令名（例: 刑法 / 不正アクセス禁止法 / 著作権法）または search_japan_laws で得た lawId',
          },
          article: {
            type: 'string',
            description: '取得したい条番号（例: "222", "第246条", "168の2", "222,223", "230-231"）',
          },
          keyword: {
            type: 'string',
            description: 'article を指定しない場合、その法令内で見出し・本文に一致する条文を抽出するキーワード（例: "詐欺", "脅迫", "不正アクセス"）',
          },
          maxChars: {
            type: 'integer',
            description: '返却本文の最大文字数（800〜9000、既定 4500）',
          },
        },
        required: ['lawIdOrTitle'],
      },
    },
  },
];

export function isJapanLawToolName(name: string): boolean {
  return name === 'search_japan_laws' || name === 'read_japan_law_article';
}

export async function executeJapanLawTool(
  ctx: LawExecutionContext,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const api = ctx.host.japanLaw;
  if (!api) {
    return {
      ok: false,
      error: '日本の法令API（japan_law.read）が現在の実行環境に接続されていません。',
    };
  }
  try {
    if (name === 'search_japan_laws') {
      const res = await api.searchLaws({
        title: typeof args.title === 'string' ? args.title : undefined,
        keyword: typeof args.keyword === 'string' ? args.keyword : undefined,
        lawType:
          args.lawType === 'Act' ||
          args.lawType === 'CabinetOrder' ||
          args.lawType === 'MinisterialOrdinance' ||
          args.lawType === 'All'
            ? args.lawType
            : undefined,
        limit: typeof args.limit === 'number' ? args.limit : undefined,
      });
      return { ok: true, ...res };
    }
    if (name === 'read_japan_law_article') {
      const res = await api.readLawArticle({
        lawIdOrTitle: String(args.lawIdOrTitle ?? ''),
        article: typeof args.article === 'string' ? args.article : undefined,
        keyword: typeof args.keyword === 'string' ? args.keyword : undefined,
        maxChars: typeof args.maxChars === 'number' ? args.maxChars : undefined,
      });
      return { ok: true, ...res };
    }
    return { ok: false, error: `Unknown japan law tool: ${name}` };
  } catch (err) {
    return {
      ok: false,
      error: `e-Gov 法令API参照エラー: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

// A search result, a table of contents, or a failed lookup is not an article.
// Keep citations local to the decision that actually requested the text.
export function verifiedArticleCitations(name: string, result: Record<string, unknown>): string[] {
  if (name !== 'read_japan_law_article' || !result.ok || result.source !== 'e-gov-v2' ||
      (result.matchedBy !== 'article' && result.matchedBy !== 'keyword') ||
      typeof result.lawTitle !== 'string' || !result.lawTitle.trim() || !Array.isArray(result.articles)) return [];
  const citations: string[] = [];
  for (const article of result.articles) {
    if (typeof article?.text !== 'string' || !article.text.trim()) continue;
    const title = typeof article.articleTitle === 'string' ? article.articleTitle.trim() : '';
    if (title) citations.push(result.lawTitle + title);
  }
  return citations;
}
