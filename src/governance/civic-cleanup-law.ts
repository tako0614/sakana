import type { LawInput } from './types.js';

export const CLEANUP_GUILD = '1255359848644608035';
export const CLEANUP_CODE = 'DUPLICATE_CLEANUP_V1';
export const CLEANUP_TEXT = '第一条（重複投稿の整理）　同一の会員が、公開の一般テキストチャンネル一か所に、空白を除き八文字以上の同一の本文を十五秒以内に六回以上投稿したときは、裁判を経ずに六件目以降の新着投稿だけを削除できる。統治用の場、通報、命令、返信、引用、メンション、添付、編集済み又は固定済みの投稿は対象外とする。削除の根拠を記録し、本人への通知を試みる。本人は裁判所に異議を申し立てることができる。';
export const CLEANUP_INSTRUCTION = `
公開の同文連投について、会話への具体的な支障、正当な反復、現行法、現状維持とより軽い対策を比較する。集計だけで意図や被害を推定しない。必要性がなくなれば廃止を検討する。
技術上可能な非刑罰の整理措置は次の一種類。これは法源ではない。憲法上許され、必要性と相当性を立証できる場合だけ通常の立法手続に付す。単独法案で articles は ${JSON.stringify([{code:CLEANUP_CODE,text:CLEANUP_TEXT}])}、text はこの条文と完全一致、offenses、sanctionDefinitions、governance は各 [] とする。個人指定、処罰、他の削除条件は実装できない。正式公示・施行前は動作しない。`;

export function matchesCleanupLaw(law: LawInput): boolean {
  const p = law.provisions;
  const a = p?.articles?.[0];
  return law.text === CLEANUP_TEXT && !!p && p.articles?.length === 1 &&
    a?.code === CLEANUP_CODE && a.text === CLEANUP_TEXT && Object.keys(a).length === 2 &&
    Object.keys(p).length === 4 && [p.offenses,p.sanctionDefinitions,p.governance].every(v => Array.isArray(v) && !v.length);
}
