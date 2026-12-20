import { hasThreeLevels, pardonAuthority } from './civic-penalties.js';
import { retireCivicCourtCards } from './civic-court-cards.js';
import { requireCivicHearing } from './civic-hearing.js';
import type { Client, Guild } from 'discord.js';
import { db } from '../db.js';
import {
  civicReview,
  civicRolePaused,
  constitutionForSubject,
  createAppeal,
  enqueueAction,
  getActiveConstitution,
  getAppeal,
  getCase,
  getCaseDetention,
  getCaseSanction,
  getGovernanceGuild,
  lawForCase,
  updateAppeal,
  updateCase,
  writeAudit,
} from './db.js';
import { canonicalJson } from './policy.js';
import { durationMilliseconds } from './rules.js';
import { getCivicPolicy } from './civic-policy.js';
import { civicCharge, type PanelProof, verifyCivicPanel } from './civic-verdict.js';
import { civicCustodyBindings, type CivicRestrictionBinding, civicRoleBindings } from './civic-role-manifest.js';
import { type CivicSentence, readCivicStatute, sentenceLabel, seriousSentence } from './civic-sentencing.js';
import { advanceSeriousApproval, requireSeriousApproval } from './civic-serious.js';
import { openLifeTerm, requireLifeTerm, reviewLifeTerm } from './civic-life.js';
import {
  considerPreservation,
  type CustodyPort,
  maintainPreservations,
  objectToPreservation,
  preservationCredit,
  preservationGround,
  requestPreservationStop,
  stopPreservation,
} from './civic-custody.js';
import { civicManagedUsers, reconcileCivicMember, TargetDeparted } from './civic-role-adapter.js';
import type { CivicRoleGround, CivicRoleRegistration } from './civic-roles.js';
import type { CaseRecord } from './types.js';

type JudgmentState =
  | 'referred'
  | 'pending'
  | 'appealed'
  | 'ready'
  | 'applying'
  | 'reprimanded'
  | 'suspended'
  | 'active'
  | 'simulated'
  | 'expired'
  | 'overturned'
  | 'unenforceable'
  | 'pardoned'
  | 'revoked';
interface Judgment {
  case_id: number;
  guild_id: string;
  user_id: string;
  law_id: number;
  law_hash: string;
  offense_code: string;
  panels_json: string;
  state: JudgmentState;
  appeal_until: number | null;
  started_at: number | null;
  ends_at: number | null;
  resumed_by: number | null;
  live: number;
  reason: string | null;
}
const now = () => Date.now();
function ensure(test: unknown, message: string): asserts test {
  if (!test) throw new Error(message);
}

const lookup = db.prepare<[number], Judgment>('SELECT * FROM governance_civic_judgments WHERE case_id=?');
export function civicJudgment(id: number): Judgment | null {
  return lookup.get(id) ?? null;
}
export function mandatoryReview(id: number) {
  const row = civicJudgment(id);
  return !!row && automatic(checkJudgment(row).sentence);
}
function judgment(id: number) {
  const row = civicJudgment(id);
  ensure(row, '判決記録がありません。');
  return row;
}
function fresh(id: number) {
  const c = getCase(id);
  ensure(c, '事件を確認できません。');
  return c;
}
function move(id: number, status: string, patch: Record<string, unknown> = {}): CaseRecord {
  const updated = updateCase(id, { status, retry_after: null, failure_count: 0, last_error: null, ...patch });
  ensure(updated, '事件が失われました。');
  return updated;
}
function audit(row: Judgment, event: string, detail: Record<string, unknown> = {}) {
  writeAudit({
    guildId: row.guild_id,
    actorType: 'system',
    targetType: 'case',
    targetId: row.case_id,
    action: 'civic.judgment.' + event,
    detail: { lawId: row.law_id, offenseCode: row.offense_code, ...detail },
  });
}
function notice(row: Judgment, text: string) {
  enqueueAction({
    guildId: row.guild_id,
    actionType: 'civic_court_notice',
    targetId: row.case_id,
    payload: { text, state: row.state, resumedBy: row.resumed_by, endsAt: row.ends_at },
    idempotencyKey: `civic-court:${row.case_id}:${row.state}:${row.resumed_by ?? 0}:${row.ends_at ?? 0}`,
  });
}
function setState(row: Judgment, state: JudgmentState, reason: string | null = null) {
  ensure(
    db.prepare('UPDATE governance_civic_judgments SET state=?,reason=? WHERE case_id=? AND state=?')
      .run(state, reason, row.case_id, row.state).changes === 1,
    '判決の状態が変わりました。',
  );
  audit(row, state, { reason });
  return judgment(row.case_id);
}

function proofs(row: Judgment): PanelProof[] {
  return JSON.parse(row.panels_json) as PanelProof[];
}
function threeLevels(c: CaseRecord) {
  return hasThreeLevels(constitutionForSubject('case', c)?.rules);
}
function automatic(s: CivicSentence) {
  return seriousSentence(s) && s.approvals === 0;
}
function checkJudgment(row: Judgment): PanelProof {
  const c = fresh(row.case_id);
  const law = lawForCase(c);
  const legal = constitutionForSubject('case', c);
  ensure(
    civicCharge(c) && c.guild_id === row.guild_id && c.accused_id === row.user_id && law.id === row.law_id &&
      c.offense_code === row.offense_code && law.content_hash === row.law_hash && !getCaseSanction(c.id) &&
      !getCaseDetention(c.id) && legal?.rules && !legal.rules.recovery,
    '事件・適用法・執行権限が変わりました。',
  );
  const chain = proofs(row);
  ensure(
    chain.length >= 1 && chain.length <= (threeLevels(c) ? 4 : 3) &&
      new Set(chain.map((p) => p.panelId)).size === chain.length,
    '裁判の記録が不完全です。',
  );
  let original: CivicSentence | undefined;
  for (const [index, proof] of chain.entries()) {
    ensure(proof.phase === ['police', 'trial', 'appeal', 'appeal'][index], '判断の順序が不正です。');
    if (index >= 2 && threeLevels(c)) {
      const review = civicReview(c.id, index);
      ensure(
        review && review.panel_id === chain[index - 1]?.panelId && review.status === 'upheld' &&
          review.decided_at &&
          (review.appellant_id === row.user_id ||
            (review.appellant_id === '' && original && automatic(original))) &&
          proof.stage === (index === 3 ? 'final_review' : 'appeal'),
        '上級審の記録が一致しません。',
      );
    }
    const checked = verifyCivicPanel(c, proof.phase, proof.panelId, proof.stage, original);
    ensure(canonicalJson(checked) === canonicalJson(proof), '保存された審査結果を再現できません。');
    original = proof.sentence;
  }
  return chain[chain.length - 1]!;
}

export const referCivicCase = db.transaction((id: number, panelId: string): CaseRecord => {
  const c = fresh(id);
  ensure(
    c.workflow_handler === 'police_review' && c.panel_id === panelId && c.accused_id && c.offense_code &&
      !getCaseSanction(id) && !getCaseDetention(id) && !civicJudgment(id),
    '送検の前提が変わりました。',
  );
  const proof = verifyCivicPanel(c, 'police', panelId);
  const law = lawForCase(c);
  const g = getGovernanceGuild(c.guild_id);
  ensure(g?.status === 'active', '処理を一時停止しています。');
  db.prepare(
    `INSERT INTO governance_civic_judgments(case_id,guild_id,user_id,law_id,law_hash,offense_code,panels_json,state,live)
    VALUES(?,?,?,?,?,?,?,'referred',?)`,
  ).run(
    id,
    c.guild_id,
    c.accused_id,
    law.id,
    law.content_hash,
    c.offense_code,
    canonicalJson([proof]),
    Number(g.enforcement_mode === 'live'),
  );
  audit(judgment(id), 'referred', { panelId });
  return move(id, 'filing');
});

/** Saved police and trial findings can be read again without trusting a mutable verdict field. */
export function civicOriginalChoice(id: number) {
  const previous = checkJudgment(judgment(id));
  return { type: 'civic', definitionCode: previous.sentence.kind };
}

export const decideCivicCase = db.transaction((id: number, phase: 'trial' | 'appeal', panelId: string) => {
  const row = judgment(id);
  const c = fresh(id);
  const at = now();
  const trial = phase === 'trial';
  ensure(
    c.workflow_handler === 'judicial_panel' && c.panel_id === panelId &&
      row.state === (trial ? 'referred' : 'appealed') &&
      (trial ? !getAppeal(id) : getAppeal(id)?.status === 'pending'),
    '裁判の段階が変わりました。',
  );
  requireCivicHearing(c, phase);
  const previous = checkJudgment(row);
  ensure(
    previous.phase === (trial ? 'police' : c.workflow_state === 'final_review' ? 'appeal' : 'trial'),
    '直前の判断が不明です。',
  );
  const proof = verifyCivicPanel(c, phase, panelId, undefined, previous.sentence);
  db.prepare(`UPDATE governance_civic_judgments SET panels_json=? WHERE case_id=?`).run(
    canonicalJson([...proofs(row), proof]),
    id,
  );
  const nextWindow = trial ||
    (threeLevels(c) && c.workflow_state === 'appeal' &&
      !(seriousSentence(proof.sentence) && proof.sentence.approvals > 0));
  if (!trial && threeLevels(c)) {
    const active = civicReview(id, c.workflow_state === 'final_review' ? 3 : 2);
    ensure(active?.status === 'pending' && active.panel_id === previous.panelId, '上級審の対象が変わりました。');
  }
  if (nextWindow) db.prepare('UPDATE governance_civic_judgments SET appeal_until=NULL WHERE case_id=?').run(id);
  const updated = setState(row, nextWindow ? 'pending' : 'ready');
  if (!trial) updateAppeal(id, { status: 'upheld', decided_at: at });
  const record = move(id, nextWindow ? 'appeal_window' : 'execution', {
    defense_until: null,
    decision_due_at: null,
    response_completed_at: null,
  });
  audit(updated, phase, { panelId, decisionId: proof.decisionId, sentence: proof.sentence });
  return record;
});

interface JudgmentNotice {
  case_id: number;
  panel_id: string;
  thread_id: string;
  message_id: string;
  announced_at: number;
  deadline: number | null;
}
export function judgmentNotice(record: CaseRecord) {
  if (!record.panel_id) return null;
  return db.prepare<[number, string], JudgmentNotice>(
    'SELECT * FROM civic_judgment_notices WHERE case_id=? AND panel_id=?',
  )
    .get(record.id, record.panel_id) ?? null;
}
export function appealPeriodOf(c: CaseRecord): number {
  const clock = constitutionForSubject('case', c)?.rules?.workflows.criminalCase.states[c.workflow_state];
  ensure(clock?.handler === 'appeal_window' && clock.duration, '法定の上訴期間がありません。');
  const period = durationMilliseconds(clock.duration);
  ensure(period > 0, '上訴期間が短すぎます。');
  return period;
}
export function judgmentNoticeText(record: CaseRecord) {
  const row = judgment(record.id), proof = checkJudgment(row);
  ensure(proof.phase !== 'police' && proof.panelId === record.panel_id, '裁判記録が一致しません。');
  const offense = lawForCase(record).provisions.offenses!.find((o) => o.code === record.offense_code)!;
  const label = sentenceLabel(proof.sentence);
  const guidance = readCivicStatute(offense).guidance;
  const action = record.workflow_handler === 'appeal_window'
    ? `この通知の掲載後、${appealPeriodOf(record) / 60000}分間は本人が${
      proof.phase === 'trial' ? '控訴' : '上告'
    }できます。${
      automatic(proof.sentence) ? '申立てがなくても期限後に次の審級で自動審査します。' : ''
    }確定までは権限を変更しません。`
    : record.workflow_state === 'execution' && proof.stage === 'final_review'
    ? '第三審の結論です。執行の可否を確認します。'
    : '上訴審の結論です。執行の可否を確認します。';
  return `<@${record.accused_id}> ${label}\n改善の指針　${guidance}\n${action}`;
}
export const confirmJudgmentNotice = db.transaction(
  (id: number, panelId: string, threadId: string, messageId: string) => {
    const c = fresh(id);
    const row = judgment(id);
    const at = now();
    ensure(
      c.panel_id === panelId && c.public_thread_id === threadId && threadId && messageId &&
        (row.state === 'pending' || row.state === 'ready'),
      '判決通知の対象が変更されました。',
    );
    if (judgmentNotice(c)) return c;
    const proof = checkJudgment(row);
    ensure(
      proof.panelId === panelId &&
        proof.phase === (row.state === 'pending' && c.workflow_state !== 'final_window' ? 'trial' : 'appeal'),
      '通知の判決が一致しません。',
    );
    const deadline = row.state === 'pending' ? at + appealPeriodOf(c) : null;
    db.prepare('INSERT INTO civic_judgment_notices VALUES(?,?,?,?,?,?)').run(
      id,
      panelId,
      threadId,
      messageId,
      at,
      deadline,
    );
    if (deadline !== null) {
      db.prepare('UPDATE governance_civic_judgments SET appeal_until=? WHERE case_id=?').run(deadline, id);
      updateCase(id, { decision_due_at: deadline, retry_after: null, last_error: null, failure_count: 0 });
    }
    audit(row, 'notice', { panelId, threadId, messageId, at, deadline });
    return fresh(id);
  },
);
export const interruptAppealNotice = db.transaction((id: number, previousMessageId: string) => {
  const c = fresh(id), row = judgment(id);
  const current = judgmentNotice(c);
  if (row.state !== 'pending' || current?.message_id !== previousMessageId || !available(c)) return;
  db.prepare('DELETE FROM civic_judgment_notices WHERE case_id=? AND panel_id=?').run(id, current.panel_id);
  db.prepare('UPDATE governance_civic_judgments SET appeal_until=NULL WHERE case_id=?').run(id);
  updateCase(id, { decision_due_at: null });
  audit(row, 'appeal_window_interrupted', { previousMessageId });
});
function served(row: Judgment, c: CaseRecord) {
  const n = judgmentNotice(c);
  return n && n.thread_id === c.public_thread_id && n.message_id && n.deadline === row.appeal_until &&
    n.deadline && n.deadline - n.announced_at === appealPeriodOf(c);
}

export const clearCivicCase = db.transaction((id: number, appealed: boolean): CaseRecord => {
  const row = judgment(id);
  ensure(
    row.state === (appealed ? 'appealed' : 'referred') && fresh(id).workflow_handler === 'judicial_panel',
    '審理の段階が変わりました。',
  );
  if (appealed) updateAppeal(id, { status: 'overturned', decided_at: now() });
  setState(row, 'overturned', appealed ? 'appeal' : 'acquittal');
  return move(id, appealed ? 'overturned' : 'acquitted', { finalized_at: now() });
});

function available(c: CaseRecord) {
  if (c.workflow_state === 'final_window') {
    return threeLevels(c) && civicReview(c.id, 2)?.status === 'upheld' && !civicReview(c.id, 3);
  }
  return !getAppeal(c.id);
}
function openReview(row: Judgment, c: CaseRecord, userId: string, grounds: string) {
  const proof = checkJudgment(row);
  const level = c.workflow_state === 'final_window' ? 3 : 2;
  ensure(
    proof.panelId === c.panel_id && proofs(row).length === level &&
      (userId === row.user_id || (!userId && automatic(proof.sentence))),
    '上訴の対象が違います。',
  );
  if (threeLevels(c)) {
    db.prepare(
      "INSERT INTO civic_reviews(case_id,level,appellant_id,grounds,status,panel_id,created_at) VALUES(?,?,?,?,'pending',?,?)",
    )
      .run(c.id, level, userId, grounds, proof.panelId, now());
  } else {
    ensure(userId && !automatic(proof.sentence), '三審制が施行されていません。');
    createAppeal(c.id, userId, grounds);
  }
  setState(row, 'appealed');
  audit(row, 'review_opened', { level, automatic: !userId });
  return move(c.id, 'appeal', { defense_until: null, decision_due_at: null, response_completed_at: null });
}
export const beginCivicAppeal = db.transaction(
  (guildId: string, id: number, userId: string, grounds: string): CaseRecord => {
    const row = judgment(id);
    const c = fresh(id);
    const at = now();
    ensure(
      row.guild_id === guildId && row.user_id === userId && c.accused_id === userId,
      '被告本人だけが上訴できます。',
    );
    ensure(
      row.state === 'pending' && c.workflow_handler === 'appeal_window' && served(row, c) && row.appeal_until &&
        row.appeal_until > at &&
        row.appeal_until === c.decision_due_at && available(c),
      '上訴受付中ではありません。',
    );
    ensure(grounds.trim() && grounds.length <= 4000, '上訴の理由が必要です。');
    return openReview(row, c, userId, grounds.trim());
  },
);

export const endCivicAppealWindow = db.transaction((id: number, withdrawnBy?: string) => {
  const row = judgment(id);
  const c = fresh(id);
  if (withdrawnBy !== undefined) {
    const appeal = getAppeal(id);
    ensure(
      row.state === 'appealed' && c.status === 'appeal' && row.user_id === withdrawnBy &&
        appeal?.appellant_id === withdrawnBy &&
        appeal.status === 'pending',
      '上訴した本人だけが取り下げられます。',
    );
    ensure(!automatic(checkJudgment(row).sentence), '法定の自動審査は取り下げられません。');
    updateAppeal(id, { status: 'withdrawn', decided_at: now() });
    writeAudit({
      guildId: row.guild_id,
      actorType: 'member',
      actorId: withdrawnBy,
      action: 'appeal.withdrawn',
      targetType: 'case',
      targetId: id,
    });
  } else {
    ensure(
      row.state === 'pending' && c.workflow_handler === 'appeal_window' && served(row, c) && row.appeal_until &&
        row.appeal_until <= now() &&
        c.decision_due_at === row.appeal_until && available(c),
      '上訴期間は終了していません。',
    );
    if (automatic(checkJudgment(row).sentence)) return openReview(row, c, '', '');
  }
  setState(row, 'ready');
  return move(id, 'execution', { defense_until: null, decision_due_at: null, response_completed_at: null });
});

function enforceable(row: Judgment): PanelProof {
  const c = fresh(row.case_id);
  const proof = checkJudgment(row);
  const a = getAppeal(c.id);
  const n = judgmentNotice(c);
  const chain = proofs(row);
  const level = chain.length - 1;
  ensure(
    n && n.thread_id === c.public_thread_id && n.message_id && c.panel_id === proof.panelId && level >= 1,
    '判決の公示を確認できません。',
  );
  if (automatic(proof.sentence)) {
    ensure(
      threeLevels(c) && level === 3 &&
        chain.slice(1).every((p) => canonicalJson(p.sentence) === canonicalJson(proof.sentence)),
      '重大処分の三審が完了していません。',
    );
  }
  for (let i = 1; i < level; i++) {
    const served = db.prepare<[number, string], JudgmentNotice>(
      'SELECT * FROM civic_judgment_notices WHERE case_id=? AND panel_id=?',
    ).get(c.id, chain[i]!.panelId);
    const review = threeLevels(c) ? civicReview(c.id, i + 1) : a;
    ensure(
      served && served.thread_id === c.public_thread_id && served.deadline && served.message_id &&
        review?.status === 'upheld' && review.decided_at &&
        review.created_at >= served.announced_at && review.decided_at >= review.created_at &&
        review.decided_at <= n.announced_at &&
        (review.appellant_id === row.user_id
          ? review.created_at < served.deadline
          : review.appellant_id === '' && review.created_at >= served.deadline),
      '上級審の申立てと通知が一致しません。',
    );
  }
  if (n.deadline !== null) {
    const filed = threeLevels(c) ? civicReview(c.id, level + 1) : a;
    ensure(
      n.deadline === row.appeal_until &&
        (filed
          ? filed.status === 'withdrawn' && filed.appellant_id === row.user_id && !!filed.decided_at
          : n.deadline <= now()),
      '判決が確定していません。',
    );
  } else {ensure(
      level === 3 ||
        (level === 2 && (!threeLevels(c) || seriousSentence(proof.sentence) && proof.sentence.approvals > 0)),
      '上訴機会を確認できません。',
    );}
  ensure(
    (c.workflow_handler === 'sanction_execution' && ['ready', 'applying'].includes(row.state) &&
      !c.finalized_at) ||
      (c.workflow_handler === 'terminal' && c.status === 'final' && !!c.finalized_at &&
        ['suspended', 'active'].includes(row.state)),
    '執行前提が変わりました。',
  );
  const legal = constitutionForSubject('case', c);
  ensure(
    legal?.rules && !Object.values(legal.rules.workflows.criminalCase.states)
      .some((stage) => stage.handler === 'human_approval' && stage.config.veto),
    '法律上必要な別の承認を省略できません。',
  );
  return proof;
}
function currentAuthority(guildId: string) {
  const g = getGovernanceGuild(guildId), legal = getActiveConstitution(guildId);
  const civic = getCivicPolicy(legal);
  ensure(g?.status === 'active' && civic && legal && !legal.rules?.recovery, '市民手続を実行できない状態です。');
  return { g, civic, legal };
}
function binding(row: Judgment, sentence: CivicSentence): CivicRestrictionBinding {
  ensure(row.live === 1 && sentence.kind !== 'reprimand', '機能制限の根拠がありません。');
  const { g, civic, legal } = currentAuthority(row.guild_id);
  const kind = sentence.kind === 'suspended' ? sentence.effect : sentence.kind;
  ensure(
    g.enforcement_mode === 'live' && legal.policy.judiciary.allowedSanctions.includes('restriction') &&
      (sentence.kind === 'life' && sentence.reviewSeconds === null
        ? sentence.approvals === 0 && pardonAuthority(g.guild_id, legal.rules)
        : Number(sentence.kind === 'life' ? sentence.reviewSeconds : sentence.durationSeconds) <=
          legal.policy.judiciary.maximumRestrictionSeconds),
    '有効な執行権限がありません。',
  );
  if (seriousSentence(sentence)) {
    ensure(
      (sentence.approvals === 0
        ? legal.rules?.workflows.criminalCase.states.appeal?.on.appeal_window === 'final_window'
        : sentence.approvals >=
          Math.max(legal.policy.judiciary.kickApprovals, legal.policy.judiciary.banApprovals)) &&
        (sentence.kind !== 'life' || sentence.reviewSeconds === null ||
          Number(legal.policy.judiciary.maximumLifeReviewSeconds) >= sentence.reviewSeconds),
      '現行法の重大処分の要件を満たしていません。',
    );
  }
  const roles = seriousSentence(sentence)
    ? civicCustodyBindings(g, civic.observerRoleId)
    : civicRoleBindings(g, civic.observerRoleId);
  const role = roles.find((b) => b.kind === kind && b.profileHash === sentence.profileHash);
  ensure(role, '登録範囲が判決と一致しません。');
  return role;
}

const relevant = db.prepare<[string, string], Judgment>(
  `SELECT * FROM governance_civic_judgments WHERE guild_id=? AND user_id=?
    AND state IN ('applying','active','suspended') ORDER BY case_id`,
);
function groundFor(row: Judgment, at: number) {
  const proof = enforceable(row);
  const s = proof.sentence;
  ensure(
    s.kind !== 'reprimand' && row.started_at && row.started_at <= at &&
      (s.kind === 'life' && s.reviewSeconds === null ? row.ends_at === null : !!row.ends_at && row.ends_at > at),
    '期間の根拠が無効です。',
  );
  const c = fresh(row.case_id);
  const credit = preservationCredit(c);
  if (seriousSentence(s) && s.approvals > 0) requireSeriousApproval(c, s);
  if (s.kind === 'life') { if (s.reviewSeconds !== null) requireLifeTerm(row, s); }
  else {ensure(
      row.ends_at === row.started_at + s.durationSeconds * 1000 - (s.kind === 'prison' ? credit : 0),
      '法定期間が一致しません。',
    );}
  const role = binding(row, s);
  if (s.kind === 'suspended') {
    const other = judgment(row.resumed_by ?? 0);
    const subsequent = enforceable(other).sentence;
    const act = fresh(other.case_id).alleged_at;
    const original = originalProbation(row);
    ensure(
      other.state === 'active' && other.case_id !== row.case_id && other.guild_id === row.guild_id &&
        other.law_id === row.law_id && other.offense_code === row.offense_code && other.user_id === row.user_id &&
        subsequent.kind === s.effect && act && act >= original && act < original + s.probationSeconds * 1000 &&
        row.started_at < original + s.probationSeconds * 1000,
      '猶予取消の要件を満たしていません。',
    );
  }
  const ground: CivicRoleGround = {
    id: row.case_id,
    caseId: row.case_id,
    guildId: row.guild_id,
    userId: row.user_id,
    kind: role.kind,
    status: 'active',
    lawId: row.law_id,
    provisionCode: row.offense_code,
    decisionId: proof.decisionId,
    decisionVersion: proofs(row).length,
    profileHash: role.profileHash,
    startedAt: row.started_at,
    endsAt: s.kind === 'life' ? null : row.ends_at,
    durationKind: s.kind === 'life' ? 'indefinite' : 'finite',
  };
  return { ground, role };
}
function originalProbation(row: Judgment) {
  const c = fresh(row.case_id);
  ensure(c.finalized_at, '猶予の開始が不明です。');
  return c.finalized_at;
}
function authority(guildId: string, userId: string) {
  const registry: CivicRoleRegistration[] = [];
  const profiles: CivicRestrictionBinding['profile'][] = [];
  const grounds: CivicRoleGround[] = [];
  try {
    const preserved = preservationGround(guildId, userId, custody);
    if (preserved) {
      const { role, ground } = preserved;
      registry.push({
        kind: role.kind,
        roleId: role.profile.roleId,
        profileHash: role.profileHash,
        registrationLawId: ground.lawId,
        provisionCode: ground.provisionCode,
      });
      profiles.push(role.profile);
      grounds.push(ground);
    }
  } catch { /* a failed proof can only release a previously managed role */ }
  for (const row of relevant.all(guildId, userId)) {
    if (row.state === 'suspended') continue;
    try {
      const { role, ground } = groundFor(row, now());
      if (!registry.some((r) => r.kind === role.kind)) {
        registry.push({
          kind: role.kind,
          roleId: role.profile.roleId,
          profileHash: role.profileHash,
          registrationLawId: row.law_id,
          provisionCode: row.offense_code,
        });
        profiles.push(role.profile);
      }
      grounds.push(ground);
    } catch { /* an unproved ground cannot authorize Discord writes */ }
  }
  return { registry, profiles, grounds };
}

function finish(row: Judgment, state: JudgmentState, reason: string | null, at: number) {
  const updated = setState(row, state, reason);
  const c = move(row.case_id, state === 'unenforceable' ? 'unenforceable' : 'final', { finalized_at: at });
  const selected = state === 'active' ? proofs(row).at(-1)?.sentence : null;
  const outcome = state === 'expired'
    ? '保全期間の算入により刑期は満了しました。新たな制限は行いません。'
    : state === 'simulated'
    ? '記録のみ。実際の処分はありません。'
    : state === 'unenforceable'
    ? reason === 'independent_approval_denied'
      ? '独立承認が成立しなかったため執行しません。別の処分には変更しません。'
      : '未執行。必要な権限または登録内容を確認できません。別の処分への変更はありません。'
    : state === 'reprimanded'
    ? '戒告が確定しました。権限は変わりません。'
    : state === 'suspended'
    ? '執行猶予が確定しました。猶予中は権限を制限しません。'
    : '登録済みの機能だけを制限しました。既存の役職は維持しています。';
  const term = updated.ends_at && ['suspended', 'active'].includes(state)
    ? ` ${selected?.kind === 'life' ? '次の司法審査期限' : '期限'} <t:${Math.floor(updated.ends_at / 1000)}:F>`
    : '';
  notice(updated, outcome + term);
  return c;
}

function resumeProbations(current: Judgment, at: number) {
  const act = fresh(current.case_id).alleged_at;
  const selected = enforceable(current).sentence;
  for (const row of relevant.all(current.guild_id, current.user_id)) {
    if (
      row.state !== 'suspended' || row.law_id !== current.law_id || row.offense_code !== current.offense_code ||
      !act || !row.started_at || act < row.started_at || !row.ends_at || at >= row.ends_at || act >= row.ends_at
    ) continue;
    const s = enforceable(row).sentence;
    if (s.kind !== 'suspended' || s.effect !== selected.kind) continue;
    db.prepare(
      `UPDATE governance_civic_judgments SET state='active',started_at=?,ends_at=?,resumed_by=? WHERE case_id=? AND state='suspended'`,
    )
      .run(at, at + s.durationSeconds * 1000, current.case_id, row.case_id);
    // The resumed judgment shares the repeat case's grant from this transaction onward.
    const linked = db.prepare(`INSERT INTO civic_effect_roles(case_id,guild_id,user_id,role_id)
      SELECT ?,e.guild_id,e.user_id,e.role_id FROM civic_effect_roles e
      JOIN civic_role_receipts r USING(guild_id,user_id,role_id)
      WHERE e.case_id=? AND e.guild_id=? AND e.user_id=? AND r.state='owned'`)
      .run(row.case_id, current.case_id, current.guild_id, current.user_id);
    ensure(linked.changes === 1, '猶予取消の対象ロールを確認できません。');
    audit(row, 'probation_revoked', { subsequentCase: current.case_id, until: at + s.durationSeconds * 1000 });
    notice(
      judgment(row.case_id),
      '猶予中の同一要件について、別の確定判決を受けたため猶予を取り消しました。期間を合算せず同時に執行します。',
    );
  }
}

const prepare = db.transaction((id: number) => {
  const row = judgment(id);
  const at = now();
  if (row.state === 'applying') return null;
  ensure(
    row.state === 'ready' && fresh(id).workflow_handler === 'sanction_execution',
    '執行待ちの判決がありません。',
  );
  let s: CivicSentence;
  let credit = 0;
  try {
    s = enforceable(row).sentence;
    const { g, legal } = currentAuthority(row.guild_id);
    if (!row.live || g.enforcement_mode !== 'live') return finish(row, 'simulated', null, at);
    ensure(legal.policy.judiciary.allowedSanctions.includes('warning'), '戒告の授権がありません。');
    credit = preservationCredit(fresh(id));
    if (s.kind !== 'reprimand') {
      const role = binding(row, s);
      if (s.kind !== 'suspended') {
        ensure(
          !civicRolePaused(row.guild_id, role.profile.roleId),
          '同じロールの解除または付与結果を確認中です。',
        );
      }
    }
    if (seriousSentence(s) && s.approvals > 0) requireSeriousApproval(fresh(id), s);
  } catch (error) {
    return finish(row, 'unenforceable', String(error), at);
  }
  if (s.kind === 'reprimand') return finish(row, 'reprimanded', null, at);
  const suspended = s.kind === 'suspended';
  const seconds = s.kind === 'suspended'
    ? s.probationSeconds
    : s.kind === 'life'
    ? s.reviewSeconds
    : s.durationSeconds;
  const remaining = seconds === null ? null : seconds * 1000 - (s.kind === 'prison' ? credit : 0);
  if (s.kind === 'prison' && credit > 0) {
    audit(row, 'preservation_credit', { milliseconds: credit, remaining: Math.max(0, remaining ?? 0) });
  }
  if (remaining !== null && remaining <= 0) return finish(row, 'expired', 'time_served', at);
  const until = remaining === null ? null : at + remaining;
  db.prepare('UPDATE governance_civic_judgments SET started_at=?,ends_at=? WHERE case_id=?').run(at, until, id);
  if (suspended) return finish(row, 'suspended', null, at);
  setState(row, 'applying');
  return null;
});

const running = new Map<string, Promise<void>>();
async function reconcile(guild: Guild, userId: string) {
  const key = guild.id + '/' + userId;
  const prior = running.get(key) ?? Promise.resolve();
  const task = prior.catch(() => {}).then(async () => {
    const read = () => authority(guild.id, userId);
    const plan = await reconcileCivicMember(guild, userId, read);
    const after = read();
    const expected = new Set(after.registry.map((r) => r.roleId));
    ensure(
      plan.required.length === expected.size && plan.required.every((r) => expected.has(r)),
      '執行中に前提が変わりました。',
    );
  });
  running.set(key, task);
  try {
    await task;
  } finally {
    if (running.get(key) === task) running.delete(key);
  }
}

const custody: CustodyPort = {
  reconcile,
  referral(id) {
    const row = judgment(id);
    ensure(row.state === 'referred' && row.live === 1, '保全は実運用中に送致された事件に限ります。');
    return checkJudgment(row);
  },
};
export async function considerCivicPreservation(guild: Guild, c: CaseRecord) {
  await considerPreservation(guild, c, custody);
}
export async function objectCivicPreservation(guild: Guild, id: number, userId: string) {
  return objectToPreservation(guild, id, userId, custody);
}
export async function endCivicPreservation(guild: Guild, id: number, reason: string) {
  return stopPreservation(guild, id, reason, custody);
}
const executing = new Map<number, Promise<CaseRecord>>();
export async function executeCivicJudgment(guild: Guild, id: number): Promise<CaseRecord> {
  ensure(judgment(id).guild_id === guild.id, '別のサーバーの事件です。');
  const inFlight = executing.get(id);
  if (inFlight) return inFlight;
  const task = executeOnce(guild, id).finally(() => executing.delete(id));
  executing.set(id, task);
  return task;
}
async function executeOnce(guild: Guild, id: number): Promise<CaseRecord> {
  let row = judgment(id);
  if (row.state === 'ready' && row.live && getGovernanceGuild(guild.id)?.enforcement_mode === 'live') {
    let chosen: CivicSentence;
    try {
      chosen = enforceable(row).sentence;
    } catch (error) {
      return db.transaction(() => finish(row, 'unenforceable', String(error), now()))();
    }
    if (seriousSentence(chosen) && chosen.approvals > 0) {
      const before = fresh(id);
      try {
        binding(row, chosen);
        preservationCredit(before);
      } catch (error) {
        return db.transaction(() => finish(row, 'unenforceable', String(error), now()))();
      }
      // An availability error keeps the case pending. It must not count as a human vote.
      const result = await advanceSeriousApproval(guild, before, chosen);
      row = judgment(id);
      if (row.state !== 'ready' || result === 'pending') return fresh(id);
      if (result === 'denied') {
        return db.transaction(() => finish(row, 'unenforceable', 'independent_approval_denied', now()))();
      }
    }
  }
  const completed = prepare(id);
  if (completed) return completed;
  try {
    const applying = judgment(id);
    const selected = enforceable(applying).sentence;
    if (selected.kind === 'life' && selected.reviewSeconds !== null) {
      binding(applying, selected);
      if (selected.approvals > 0) requireSeriousApproval(fresh(id), selected);
      await openLifeTerm(guild, applying, selected);
    }
    groundFor(judgment(id), now());
    await reconcile(guild, row.user_id);
    return db.transaction(() => {
      const current = judgment(id);
      const at = now();
      ensure(current.state === 'applying', '執行中に判決が変わりました。');
      const { role } = groundFor(current, at);
      ensure(
        !civicRolePaused(current.guild_id, role.profile.roleId),
        '同じロールの解除または付与結果を確認中です。',
      );
      const result = finish(current, 'active', null, at);
      resumeProbations(judgment(id), current.started_at!);
      return result;
    })();
  } catch (error) {
    // Absence changes Discord membership, not the judgment or its original deadline.
    if (error instanceof TargetDeparted) return fresh(id);
    const result = db.transaction(() => {
      const current = judgment(id);
      if (current.state !== 'applying') return fresh(id);
      return finish(current, 'unenforceable', String(error), now());
    })();
    await reconcile(guild, row.user_id).catch((e) => audit(row, 'release_pending', { reason: String(e) }));
    return result;
  }
}

const open = db.prepare<[string], Judgment>(`SELECT * FROM governance_civic_judgments WHERE guild_id=?
  AND state IN ('active','suspended','applying') ORDER BY case_id`);

/** Stop legal authority atomically, even when the Discord API is unavailable. */
export const overturnCivicJudgments = db.transaction((guildId: string, kind: 'case' | 'law', id: number) => {
  const matches = db.prepare<[string, number], Judgment>(`SELECT * FROM governance_civic_judgments
    WHERE guild_id=? AND ${kind === 'law' ? 'law_id' : 'case_id'}=? AND state!='overturned'`).all(guildId, id);
  const users = new Set<string>();
  for (const row of matches) {
    const c = fresh(row.case_id);
    ensure(
      c.guild_id === guildId && c.accused_id === row.user_id && c.law_id === row.law_id,
      '取消対象の正本が一致しません。',
    );
    const reason = kind === 'law' ? 'law_unconstitutional' : 'case_unconstitutional';
    requestPreservationStop(c.id, reason);
    const changed = setState(row, 'overturned', reason);
    if (getAppeal(c.id)?.status === 'pending') updateAppeal(c.id, { status: 'overturned', decided_at: now() });
    move(c.id, kind === 'law' && !c.finalized_at ? 'dismissed' : 'overturned', {
      finalized_at: now(),
      decision_due_at: null,
      defense_until: null,
      verdict: { verdict: 'overturned', reason, previous: c.verdict },
    });
    notice(changed, '違憲判決により、この事件の処分と保全の効力を取り消しました。');
    users.add(row.user_id);
  }
  return [...users];
});

function permanent(row: Judgment) {
  const s = proofs(row).at(-1)?.sentence;
  return row.live === 1 && row.ends_at === null && !!row.started_at && s?.kind === 'life' &&
    s.reviewSeconds === null && s.approvals === 0 && proofs(row).length === 4;
}
export function isPermanentLife(id: number): boolean {
  const row = civicJudgment(id);
  return !!row && row.state === 'active' && permanent(row);
}
export function pardonLife(guildId: string, id: number) {
  const row = judgment(id);
  ensure(db.inTransaction && row.guild_id === guildId && isPermanentLife(id), '恩赦の対象ではありません。');
  const changed = setState(row, 'pardoned', 'observer_pardon');
  notice(changed, '恩赦が成立し、この事件の終身刑は終了しました。');
  return row.user_id;
}
function expire(row: Judgment, at: number) {
  if (row.ends_at === null && permanent(row)) return false;
  if (row.ends_at && row.ends_at > at) return false;
  db.transaction(() => {
    const updated = setState(row, 'expired');
    if (row.state === 'applying') move(row.case_id, 'final', { finalized_at: at });
    notice(updated, row.state === 'suspended' ? '執行猶予が満了しました。' : '執行の許可期間が満了しました。');
  })();
  return true;
}
async function settleMember(guild: Guild, userId: string, checkActive: boolean) {
  try {
    await reconcile(guild, userId);
  } catch (error) {
    if (error instanceof TargetDeparted) return;
    const detail = String(error);
    if (checkActive) {
      const remaining = relevant.all(guild.id, userId).filter((r) => r.state === 'active');
      for (const row of remaining) {
        if (permanent(row)) continue;
        const failed = setState(row, 'unenforceable', detail);
        notice(failed, '機能制限を確認できなくなったため執行を停止しました。既存の役職は変更しません。');
      }
      const hold = db.prepare<[string, string], { case_id: number }>(`SELECT case_id FROM civic_preservations
        WHERE guild_id=? AND user_id=? AND state IN ('active','applying')`).get(guild.id, userId);
      if (hold) await endCivicPreservation(guild, hold.case_id, 'role_unverified');
      if (remaining.length) await reconcile(guild, userId).catch(() => {});
    }
    writeAudit({
      guildId: guild.id,
      actorType: 'system',
      action: 'civic.role.recheck_failed',
      targetType: 'member',
      targetId: userId,
      detail: { reason: detail, releasePending: civicManagedUsers(guild.id).includes(userId) },
    });
  }
}

/** Re-read this account's authority on join. Never restore unrelated or historical roles. */
export async function restoreCivicOnJoin(guild: Guild, userId: string) {
  const rows = relevant.all(guild.id, userId);
  const hold = db.prepare(`SELECT 1 FROM civic_preservations WHERE guild_id=? AND user_id=?
    AND state='active' AND ends_at>?`).get(guild.id, userId, now());
  if (!hold && !rows.some(row => row.state !== 'suspended')) return;
  for (const row of rows) {
    if (row.state === 'suspended' || expire(row, now())) continue;
    if (row.state === 'applying') await executeCivicJudgment(guild, row.case_id);
  }
  await settleMember(guild, userId, false);
}

/** Relief and deadline checks must never queue behind AI deliberations. */
export async function releaseCivicEffects(guild: Guild, extra: readonly string[] = []): Promise<void> {
  const users = new Set(extra);
  const at = now();
  for (const row of open.all(guild.id)) {
    if (expire(row, at) && row.state !== 'suspended') users.add(row.user_id);
  }
  await maintainPreservations(guild, custody, true);
  if (/^[1-9]\d{16,19}$/.test(guild.id)) {
    for (const id of civicManagedUsers(guild.id)) {
      // Retry orphaned releases on the next tick even if the normal scheduler is busy.
      const needed = authority(guild.id, id).registry.map((r) => r.roleId);
      const owned = db.prepare<[string, string], { role_id: string }>(
        'SELECT role_id FROM civic_role_receipts WHERE guild_id=? AND user_id=?',
      ).all(guild.id, id);
      if (owned.some((r) => !needed.includes(r.role_id))) users.add(id);
    }
  }
  await Promise.all([...users].map((user) => settleMember(guild, user, false)));
}
const sweeping = new Map<string, Promise<void>>();
export async function runCivicExpirySweep(client: Client): Promise<void> {
  const guilds = db.prepare<[], { guild_id: string }>(
    `SELECT guild_id FROM governance_civic_judgments WHERE state IN ('active','suspended','applying')
    UNION SELECT guild_id FROM civic_preservations WHERE state IN ('requested','applying','active','releasing')
    UNION SELECT guild_id FROM civic_role_receipts`,
  ).all();
  await Promise.all(guilds.map(async ({ guild_id: id }) => {
    if (sweeping.has(id)) return;
    const work = (async () => {
      const guild = client.guilds.cache.get(id) ?? await client.guilds.fetch(id).catch(() => null);
      if (guild && guild.available !== false) await releaseCivicEffects(guild);
    })().catch((error) => console.error('Civic deadline check failed in ' + id, error)).finally(() =>
      sweeping.delete(id)
    );
    sweeping.set(id, work);
    await work;
  }));
}

/** Runs even during pause and recovery. A stopped or unverifiable effect cannot silently restart. */
export async function maintainCivicJudgments(guild: Guild): Promise<void> {
  await maintainPreservations(guild, custody);
  const users = new Set<string>(/^[1-9]\d{16,19}$/.test(guild.id) ? civicManagedUsers(guild.id) : []);
  for (const initial of open.all(guild.id)) {
    const row = judgment(initial.case_id);
    if (!['active', 'applying', 'suspended'].includes(row.state)) continue;
    const at = now();
    if (row.state !== 'suspended') users.add(row.user_id);
    if (expire(row, at)) continue;
    if (row.state === 'applying') {
      if (!running.has(guild.id + '/' + row.user_id)) await executeCivicJudgment(guild, row.case_id);
      continue;
    }
    let reason: string | null = null;
    try {
      if (row.state === 'active') {
        groundFor(row, at);
        const s = proofs(row).at(-1)?.sentence;
        if (s?.kind === 'life' && s.reviewSeconds !== null) {
          const result = await reviewLifeTerm(guild, row, s, () => {
            const latest = judgment(row.case_id);
            ensure(latest.state === 'active' && latest.ends_at === row.ends_at, '執行の根拠が変わりました。');
            const { role } = groundFor(latest, now());
            ensure(
              !civicRolePaused(latest.guild_id, role.profile.roleId),
              '同じロールの解除または付与結果を確認中のため延長できません。',
            );
          });
          if (result === 'release') reason = 'life_review_not_proved';
          if (result === 'extended') {
            const renewed = judgment(row.case_id);
            notice(
              renewed,
              `裁判所の全席が継続の必要性を認めました。次の審査期限は <t:${
                Math.floor(renewed.ends_at! / 1000)
              }:F> です。`,
            );
          }
        }
      } else {
        const s = enforceable(row).sentence;
        const { g } = currentAuthority(row.guild_id);
        ensure(
          s.kind === 'suspended' && row.started_at === originalProbation(row) &&
            row.ends_at === row.started_at + s.probationSeconds * 1000 && g.enforcement_mode === 'live',
          '猶予の根拠が変わりました。',
        );
      }
    } catch (error) {
      reason = String(error);
    }
    const latest = judgment(row.case_id);
    // A failed permission check can pause enforcement but cannot extinguish a permanent judgment.
    // Judicial invalidation uses overturnCivicJudgments, independent of the Discord role.
    if (reason && latest.state === 'active' && permanent(latest)) continue;
    if (reason && latest.state === row.state && latest.ends_at === row.ends_at) {
      const changed = setState(latest, 'revoked', reason);
      notice(
        changed,
        reason === 'life_review_not_proved'
          ? '定期審査で継続の必要性を確認できないため、制限を終了します。'
          : '執行の根拠を確認できないため、制限または猶予を終了します。',
      );
    }
  }
  for (const userId of users) {
    if (!running.has(guild.id + '/' + userId)) await settleMember(guild, userId, true);
  }
  await retireCivicCourtCards(guild);
}
