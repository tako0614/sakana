// 事実を聞かれたのに、何も調べずに答えそうなとき、答える前に1回だけ確かめさせる。
//
// 過去ログや人の言動を聞かれたとき、推測で答えないように1回だけ確かめさせる。
// 言及や過去形ではなく、具体的な対象への調査・整理の依頼だけを拾う。

const LOOKUP_REQUEST = /(?:掘り返して|昔の話を?して|(?:過去ログ|発言|黒歴史|やらかし(?:エピ(?:ソード)?)?)(?:を)?(?:教えて|探して|調べて))(?:くれ(?:る)?|ください|ほしい|もらえる)?[。！!？?\s]*$/u;
const FACT_QUESTION = /(?:って\s*(?:誰|だれ|どんな人|いつ[^。！？?\n]{0,24})|(?:黒歴史|やらかし|エピソード)(?:って)?(?:は|が)?ある|(?:誰|だれ)が(?:言った|決めた)|何を?した)[。！？?\s]*$/u;
const RESEARCH_ACTION = /(?:調べ(?:て|てほしい|てください|てくれ|てくれる|てみて|ろ)|調査(?:して|する|をして|を行って)|まとめて(?:ほしい|ください|くれ|くれる|みて)?|整理して|分析して|比較して|一覧に(?:して|まとめて)|ランキングを(?:作って|作成して|出して)|順位(?:を)?付けて|ランク付けして)/u;
const EVIDENCE_SUBJECT = /(?:サーバー|過去ログ|ログ|履歴|チャンネル|犯罪|事件|凶悪|発言|実際|具体的|税金|収益|市場|制度|出来事|人間関係|経緯)/u;

/** 過去ログの依頼や、根拠が要る具体的な質問だけを検索のやり直し対象にする。 */
export function lookupAdvised(request: string): boolean {
  const text = request.replace(/<@!?\d+>/g, '').replace(/https?:\/\/\S+/g, '')
    // 引用した依頼文や、言い回しそのものへの言及を調査指示として扱わない。
    .replace(/[「『“"].*?[」』”"]/gu, ' ')
    .trim();
  if (text.length < 4) return false;
  if (LOOKUP_REQUEST.test(text) || FACT_QUESTION.test(text)) return true;
  if (/(?:想像で|架空の|小説の)/u.test(text)) return false;
  // 具体的な事実対象を指定し、調査・整理を明示した依頼は文が複数でも対象にする。
  return RESEARCH_ACTION.test(text) && EVIDENCE_SUBJECT.test(text);
}

/**
 * 調べたことになる道具か。memory_focus は思い出したいことを伝えるだけで、何も取ってこない
 * (呼んだだけで「調べた」扱いになり、事実を聞かれても調べずに答えられていた)。
 */
const EVIDENCE_TOOLS = new Set(['search', 'read', 'governance', 'browser']);

/** A tool call is not evidence until a usable result has come back. */
export const countsAsLookup = (toolName: string): boolean => EVIDENCE_TOOLS.has(toolName);

/**
 * Ignore failed/empty protocol responses and informational tools. Empty search
 * results are usable: they establish that the requested source was checked,
 * while the answer must still describe the missing-evidence boundary.
 */
export function hasUsableLookupResult(toolName: string, result: unknown): boolean {
  if (!countsAsLookup(toolName)) return false;
  const text = typeof result === 'string' ? result :
    result && typeof result === 'object' && 'text' in result && typeof result.text === 'string'
      ? result.text
      : result && typeof result === 'object' && 'content' in result && typeof result.content === 'string'
        ? result.content : '';
  const normalized = text.trim();
  if (!normalized || normalized === '(結果なし)') return false;
  if (/(?:ツールの実行に失敗しました|クエリが不正です|検索条件を1つ以上指定してください|引数が不正です|閲覧できません|そのツールはありません)/u.test(normalized)) return false;
  return true;
}

export const LOOKUP_HINT = '質問で答えが変わる事実や、明示された調査依頼は、関連する原文・ログ・情報源を読んで根拠を確かめて。過去の合意・人物の発言は検索結果の要約だけで断定せず、該当投稿と返信先・前後の会話を read で開き、訂正や撤回があればそれも読む。結果が抜粋・先頭ページ・標本ならその範囲と続きを明記し、見つからない・読めない資料を別の会話で補わず未確認と答える。要点と辿れる根拠を示して答えて。';

/**
 * runtime の validate に渡す関数を作る。最初の答えが道具なしで、依頼が事実を聞いているときだけ1回やり直させる
 * (runtime は投げられたエラーの governanceRetryHint を「RETRY: …」として足して、もう1往復させる)。
 */
export function lookupGuard({ request, usedTool }: { request: string; usedTool: () => boolean }):
  (message: { content?: unknown }) => unknown {
  const shouldCheck = lookupAdvised(request);
  let asked = false;
  return (message) => {
    if (shouldCheck && !asked && !usedTool()) {
      asked = true;
      throw Object.assign(new Error('lookup advised'), { governanceRetryHint: LOOKUP_HINT });
    }
    return message.content;
  };
}
