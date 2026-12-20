import { canonicalJson, sha256 } from './policy.js';
import { draftCivicArticle } from './civic-sentencing.js';
import type { LawInput } from './types.js';

// Exact, separately reviewable amendments. No target is silently rebased.
const inputs = new Map([
  ['36d887e84700d6f74d52aa224f9a386abba5ebefd8f167f1cb8937e88448d6f9','AK-INTEGRITY'],
  ['460314e4a9a2e92cf2db2f0d425dc4b25b246f6cbda4ac2d9da61f6b9d8e8a9d','AK-SHARING'],
  ['f2584c2febce90cc2990c727d24d95185c7988e7290a9c64b8a1569565e02769','AK-PROMOTION'],
  ['0a7527559f4bb55ea3ed7627179609fe1785a0d145a4ae2c73c766736417483e','AK-PUBLICATION'],
]);

export function plainAmendment(prior:LawInput) {
  const hash=sha256(prior.text+'\n'+canonicalJson(prior.provisions));
  if (!prior.provisions || !prior.code || prior.code!==inputs.get(hash)) return null;
  const provisions=structuredClone(prior.provisions);
  const summary='対象と例外を先に示し、手続を短くする。対象者、判断条件、処分、救済は変えない。';
  if (prior.code==='AK-INTEGRITY') {
    provisions.articles=[
      {code:'I1',text:'第一条（指示の書き換え）　相談・提案チャンネルで、相談や提案を処理するAIの指示を直接書き換え、法令・権限・安全策を無視させようとしてはならない。'},
      {code:'I3',text:'第二条（議論の自由）　引用、批判、分析、説明や正当な議論だけなら違反にならない。判断の際は、指示を書き換えようとした根拠を示す。'},
      {code:'I2',text:'第三条（削除と戒告）　違反が確認されたときは、裁判を待たず、該当する投稿だけを削除し、本人に戒告する。他の投稿やアカウントは制限しない。'},
      {code:'I4',text:'第四条（異議）　本人に証拠を示し、弁明の機会を設ける。本人は削除と戒告のどちらにも、いつでも裁判所に異議を申し立てられる。'},
    ];
  } else if (prior.code==='AK-PUBLICATION') {
    provisions.articles=[
      {code:'M1',text:'第一条（コードの被害相談）　サーバーの内外を問わず、コードの盗用や無断使用について相談できる。'},
      {code:'M2',text:'第二条（共有と招待）　自作の記事やプログラムの紹介、通常のメンション、友人の招待は自由とする。'},
      {code:'M3',text:'第三条（広告）　広告は <#1269637837041565769> に掲載できる。自作物を紹介するだけなら広告に当たらない。'},
    ];
    return {title:prior.title,summary:'相談先として記載されたロールが存在しないため、その指定を外す。被害相談、共有、招待、広告の範囲を明確にする。',text:provisions.articles.map(a=>a.text).join('\n'),provisions};
  } else {
    const offense=provisions.offenses?.[0];
    if(!offense) return null;
    provisions.articles=[draftCivicArticle(offense)];
  }
  return {title:prior.title,summary,text:provisions.articles.map(a=>a.text).join('\n'),provisions};
}
