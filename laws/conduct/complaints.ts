// 親告は、本人による対象投稿の指定と明示的な申立ての両方を必要とする。
const requestAction = '本人として裁判を求める';
export const complaintRule = {
  statuteId: 'japan-law-compliance',
  publicRule: '侮辱・名誉毀損などの親告罪は、被害を受けた本人だけが通報し、裁判を求められます。',
  condition: '侮辱（刑法第231条）、名誉毀損（第230条）など告訴を要する行為は、被害を受けた本人からのみ受け付けます。第三者からの通報や巡回では、別に成立する違反だけを扱います。',
  how: '被害を受けた本人が対象投稿に「@通報」と返信するか、投稿メニューから通報し、「' + requestAction + '」を押すと親告になります。返信先やメンションで宛先を一人に特定でき、通報者と申立人がその本人であることが条件です。',
  independentOnly: '親告の当事者による投稿指定は確認されていない。親告を要する行為は調査・起訴せず、独立して成立する違反だけを調べる。',
  action: requestAction,
  confirm: (url: string) => '本人からの通報を確認しました。[対象の投稿](<' + url + '>)について、裁判を希望する場合は下のボタンを押してください。裁判は公開されます。',
  missing: '通報を確認しました。親告を受け付けるには、対象の投稿の宛先本人がその投稿を指定して通報する必要があります。',
  revised: '受付後に投稿が変更されたため、この申し立てを元の案件に追加できません。',
  ineligible: '第三者の通報では親告を受け付けません。この投稿の宛先本人が自分で投稿を指定して通報してください。',
  unclear: '通報を確認しました。対象の投稿の返信先やメンションから被害を受けた本人を特定できないため、裁判には進みません。',
  separate: '本人の親告が確認できません。親告を要する行為を除いても成立する別の違反があれば、その根拠だけを判断してください。',
  dismissal: 'この投稿について被害を受けた本人の親告を確認できないため、処分しません。',
} as const;

const personalOffenses = {
  insult: { name: '侮辱', article: /刑法(?:第)?(?:231|二百三十一)条(?!の[一二三四五六七八九十\d])/u },
  defamation: { name: '名誉毀損', article: /刑法(?:第)?(?:230|二百三十)条(?!の[一二三四五六七八九十\d])/u },
} as const;
type NamedOffense = keyof typeof personalOffenses;
const named = Object.keys(personalOffenses) as NamedOffense[];
export type Offense = NamedOffense | 'complaint_required' | 'other';

export const offenseField = {
  offense: {
    type: 'string', enum: [...named, 'complaint_required', 'other'],
    description: named.map(key => personalOffenses[key].name + 'は ' + key).join('、') +
      '。他の行為は適用条文と例外を確認し、告訴を要する場合は complaint_required。独立して成立する違反は other とし、その根拠だけを記す。',
  },
};

export function complaintNotice(confirmed: boolean): string {
  return (confirmed ? '対象の投稿の宛先本人から申し立てあり。実際にその本人が被害を受けたかを確認する。'
    : '対象の投稿について本人の親告は確認されていない。') +
    '親告を要する行為だけでは自動の注意・削除・仮拘束をしない。親告なしに起訴・処分しない。' +
    '別に脅迫、集団攻撃、拒否後の接触などが成立するときは、その行為だけを独立に判断する。';
}

interface Finding {
  readonly offense?: unknown;
  readonly reason?: unknown;
  readonly statuteId?: unknown;
  readonly ruleId?: unknown;
}
const normalized = (s: unknown) => typeof s === 'string' ? s.normalize('NFKC').replace(/[\s\p{Cf}]/gu, '') : '';
const citedOffense = (text: string) => named.find(key => personalOffenses[key].article.test(text));

// The exclusion and the procedural requirement are not independent offenses.
function articleSupports(citation: string, offense: Offense): boolean {
  const text = normalized(citation);
  if (/刑法(?:第)?(?:(?:230|二百三十)条の(?:2|二)|(?:232|二百三十二)条)/u.test(text)) return false;
  const cited = citedOffense(text);
  return cited ? cited === offense : offense === 'other' || offense === 'complaint_required';
}

export function independentArticle(citation: string): boolean {
  return articleSupports(citation, 'other');
}

// Use only the finding, never the raw chat or the reporter's account. Explicit
// article numbers also protect older cases and the unstructured JSON fallback.
function offenseOf(finding: Finding): Offense {
  const labels = [finding.offense, finding.statuteId, finding.ruleId].map(id => normalized(id).replace(/^police\//u, ''));
  const declared = named.find(key => labels.includes(key) || labels.includes(personalOffenses[key].name));
  if (declared) return declared;

  // Ignore an expressly excluded ground before matching statutory citations.
  // Bare article numbers in a decision are conservative fallbacks, never
  // sufficient to prove the applicable law at trial.
  const grounds = normalized(finding.reason).replace(/名誉(?:を)?(?:き|棄|毀)損/gu, '名誉毀損')
    .replace(/(?:(?:刑法)?第?[\d一二三四五六七八九十百]{1,8}条(?:の)?(?:侮辱|名誉毀損)?|侮辱|名誉毀損|親告罪)(?:罪)?(?:ではな|でな|に当たらな|を除|とは別)/gu, '');
  const cited = citedOffense(grounds.replace(/(?<![法律令則約])第(?=[\d一二三四五六七八九十百]{1,8}条)/gu, '刑法第'));
  if (cited) return cited;
  if (labels.includes('complaint_required')) return 'complaint_required';
  if (finding.offense === 'other' && /刑法(?:第)?[\d一二三四五六七八九十百]{1,8}条/u.test(grounds)
      && independentArticle(grounds)) return 'other';
  return named.find(key => grounds.includes(personalOffenses[key].name)) ??
    (grounds.includes('親告罪') ? 'complaint_required' : 'other');
}

interface PostScope {
  readonly guildId: string;
  readonly channelId: string;
  readonly messageId: string;
  readonly targetUserId: string;
  readonly revision: number;
}
export interface PersonalReport extends PostScope {
  readonly basis: 'recipient-request';
  readonly requestId: string;
}
export interface ComplaintReceipt extends PersonalReport {
  readonly caseId: string;
  readonly ruleId: string;
}

export function reportStanding(post: PostScope, reporterId: string, recipients: ReadonlySet<string> | null, requestId?: string) {
  const addressed = recipients?.size === 1 && !recipients.has(post.targetUserId);
  const eligible = !!reporterId && addressed && recipients.has(reporterId);
  const claim: PersonalReport | undefined = requestId && eligible ? { ...post, basis: 'recipient-request', requestId } : undefined;
  return { claim, eligible, addressed, canClose: recipients?.size === 0 || !!claim };
}

// Store no reporter ID. Older receipts only attested to a third-party report.
// A receipt is valid for exactly one case, source post, author and route.
export function bindComplaint(scope: {
  caseId: string; ruleId: string; guildId: string; targetUserId: string; channelId?: string | null; messageId?: string | null;
}, claim?: PersonalReport): ComplaintReceipt | undefined {
  if (claim?.basis !== 'recipient-request' || typeof claim.requestId !== 'string' || !claim.requestId ||
      !Number.isSafeInteger(claim.revision) || claim.revision < 0 || !scope.messageId || !scope.channelId ||
      claim.guildId !== scope.guildId || claim.channelId !== scope.channelId ||
      claim.messageId !== scope.messageId || claim.targetUserId !== scope.targetUserId) return undefined;
  return { basis: claim.basis, requestId: claim.requestId, revision: claim.revision, caseId: scope.caseId,
    ruleId: scope.ruleId, guildId: scope.guildId, targetUserId: scope.targetUserId, channelId: scope.channelId, messageId: scope.messageId };
}

export interface ComplaintCaseRow {
  case_id: string; guild_id: string; target_user_id: string; channel_id: string | null; message_id: string | null; rule_id: string;
}
export function bindCaseComplaint(row: ComplaintCaseRow, claim: PersonalReport): ComplaintReceipt | undefined {
  return bindComplaint({ caseId: row.case_id, ruleId: row.rule_id, guildId: row.guild_id,
    targetUserId: row.target_user_id, channelId: row.channel_id, messageId: row.message_id }, claim);
}

export function complaintForCase(row: ComplaintCaseRow, receipt: unknown): ComplaintReceipt | undefined {
  const r = receipt as ComplaintReceipt | null;
  if (r?.caseId !== row.case_id || r.ruleId !== row.rule_id) return undefined;
  return bindCaseComplaint(row, r);
}

export function assessCharge(finding: Finding, complaint?: PersonalReport) {
  const offense = offenseOf(finding);
  const personal = offense !== 'other';
  return {
    offense, needsComplaint: personal && !complaint, mayDetain: !personal,
    statuteId: personal ? complaintRule.statuteId : undefined,
  };
}

export function caseCharge(row: ComplaintCaseRow, decision: Finding & { complaint?: unknown; arrestRuleId?: unknown }) {
  const complaint = complaintForCase(row, decision.complaint);
  const charge = assessCharge({ ...decision, ruleId: row.rule_id }, complaint);
  const ruleId = charge.statuteId ?? (row.rule_id === 'police/member-report'
    ? String(decision.statuteId ?? decision.arrestRuleId ?? row.rule_id) : row.rule_id);
  return { ...charge, ruleId, complaint };
}

// Recheck both the original referral and the judgment. Reading a different
// article or changing the label at trial cannot supply a missing complaint.
export function judgmentBasis(prior: ReturnType<typeof caseCharge>, decision: Finding,
  statute: { id: string; sanctionGuideline: { japanLawVerifyRequired?: boolean } } | undefined,
  citations: Iterable<string>) {
  const current = assessCharge(decision, prior.complaint);
  const charge = prior.statuteId ? prior : current;
  const articles = [...citations].filter(c => articleSupports(c, charge.offense));
  let refusal: string | undefined;
  if (charge.needsComplaint) {
    refusal = complaintRule.dismissal;
  } else if (!statute || (charge.statuteId && charge.statuteId !== statute.id)) {
    refusal = '適用できる条文を確認できなかったため、無罪としました。';
  } else if (prior.statuteId && current.offense !== prior.offense) {
    refusal = '申し立ての対象と判断の根拠が一致しないため、処分しません。';
  } else if ((charge.statuteId || statute.sanctionGuideline.japanLawVerifyRequired) && !articles.length) {
    refusal = '根拠となる法令の条文を確認できなかったため、無罪としました。';
  }
  return { offense: charge.offense, articles, refusal };
}
