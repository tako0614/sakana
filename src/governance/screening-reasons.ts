import { isRecord, type Law } from './types.js';
import type { ScreeningPanel } from './types-service.js';

export type ScreeningDecline =
  | { kind: 'no_rule' | 'context' | 'unavailable' | 'outside_period' }
  | { kind: 'missing_element'; lawId: number; offenseCode: string; elementNumber: number };

// Never copy a seat's prose, the report, or the alleged post into a public explanation.
export function readDecline(raw: unknown, laws: readonly Law[]): ScreeningDecline | null {
  if (!isRecord(raw)) return null;
  const kind = raw['kind'];
  if (kind === 'no_rule' || kind === 'context' || kind === 'unavailable' || kind === 'outside_period')
    return Object.keys(raw).length === 1 ? {kind} : null;
  if (kind !== 'missing_element' || Object.keys(raw).length !== 4) return null;
  const law = laws.find(l=>l.status==='active' && l.id===raw['lawId']);
  const offense = law?.provisions.offenses?.find(o=>o.code===raw['offenseCode']);
  const n = raw['elementNumber'];
  if (!law || !offense || typeof n !== 'number' || !Number.isSafeInteger(n) || n<1 || !offense.elements?.[n-1]) return null;
  return {kind,lawId:law.id,offenseCode:offense.code,elementNumber:n};
}

export function screeningDeclineReason(panel: ScreeningPanel, laws: readonly Law[]): string | null {
  const votes = new Map<string,number>();
  if (!Number.isSafeInteger(panel.required) || panel.required<1 || panel.candidates.length) return null;
  for (const output of panel.outputs) {
    const reason = !output.candidates.length && readDecline(output.decline,laws);
    if (!reason) continue;
    const key = JSON.stringify(reason);
    const count = (votes.get(key) ?? 0)+1;
    votes.set(key,count);
    if (count < panel.required) continue;
    switch (reason.kind) {
      case 'no_rule': return '確認した現行法に、報告された行為へ適用できる違反規定がありませんでした。事件化はしていません。該当する規定がないと思われる場合は、公開の議会手続で法改正を提案してください。';
      case 'context': return '前後の公開投稿を確認しても、違反の有無を判断する状況が分かりませんでした。事件化はしていません。判断に必要な文脈が公開記録にない場合は、個人情報を含めず公開の場で補足してから、対象投稿への返信で @通報 を再度実行してください。';
      case 'unavailable': return '審査席が対象投稿を公開記録から取得できず、内容を確認できませんでした。事件化はしていません。投稿が公開されていることを確認し、その投稿への返信で @通報 を再度実行してください。';
      case 'outside_period': return '対象投稿が法律の施行後に作成されたものと確認できず、適用できるか判断できませんでした。事件化はしていません。日時が分かる公開記録があれば、対象投稿への返信で @通報 を再度実行してください。';
      case 'missing_element': {
        const law = laws.find(l=>l.id===reason.lawId)!;
        const offense = law.provisions.offenses!.find(o=>o.code===reason.offenseCode)!;
        const element = offense.elements![reason.elementNumber-1]!;
        const source = law.title+element;
        const label = '法律 #'+law.id;
        if (source.length>260 || /[\n\r<>@\x60*~|_\[\]\\]|https?:|\d{17,20}/iu.test(source))
          return label+'の第'+reason.elementNumber+'要件を示す公開記録を確認できませんでした。事件化はしていません。該当要件を確認できる公開記録があれば、対象投稿への返信で @通報 を再度実行してください。';
        const detail = offense.code !== 'AK_OD_OR_DRUG_ABUSE' ? '' :
          element === '本法の公示及び施行後に本人が自ら行った行為である'
            ? '投稿が施行後でも、書かれた行為が施行後だったとは限りません。' :
          element === '本人が薬物を意図的に過量摂取し、又は薬物を乱用したことが、本人自身の公開投稿により具体的に示されている'
            ? '「OD」という単語や他人の話だけでは、本人が意図的に行ったとは確認できません。' :
          element === '当該公開投稿は冗談、風聞、過去の体験談、適正な服薬、救助要請又は相談だけを示すものではない'
            ? '相談や救助要請、適正な服薬の話だけで違反とすることはできません。' : '';
        return '適用候補の「'+law.title+'」（'+label+'）では、「'+element+'」が違反の成立に必要です。'+detail+'今回の確認では、その要件を裏づける公開記録が見つかりませんでした。事件化はしていません。該当要件を確認できる公開記録があれば、対象投稿への返信で @通報 を再度実行してください。';
      }
    }
  }
  // Do not publish one seat's unconfirmed claim. Explain whether the panel
  // lacked a shared reason or lacked a supported candidate consensus.
  const validDeclines = [...votes.values()].reduce((sum, count) => sum + count, 0);
  if (panel.outputs.some(output => output.candidates.length)) {
    return '審査席の支持が一致せず、必要な票数を満たす違反候補を確認できませんでした。事件化はしていません。対象投稿と関連する公開記録を整理し、必要であれば対象投稿への返信で @通報 を再度実行してください。';
  }
  if (validDeclines >= panel.required) {
    return '審査席の見解が分かれ、必要数が一致する具体的な理由を確認できませんでした。事件化はしていません。確認してほしい公開記録を整理し、対象投稿への返信で @通報 を再度実行してください。';
  }
  return '審査席から必要数の一致した理由を得られず、違反の有無を確定できませんでした。事件化はしていません。時間をおいて、対象投稿への返信で @通報 を再度実行してください。';
}
