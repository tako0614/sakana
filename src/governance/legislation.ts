import { plainAmendment } from './plain-law.js';
import type { Guild } from 'discord.js';
import {
  commitReviewedLegislation, constitutionForSubject, getGovernanceGuild, civicProposalPolicy,
  civicAllRosterHash, proposalElectorate,
  getCurrentLawVersion, getProposal, getWorkflowInstance, listLaws, getActiveConstitution,
  listProposalDeliberations, listProposals, recordProposalDeliberation, setProposalKind,
  threadDiscussion, transitionWorkflowInstance, updateProposal, proposalVoteSummary, rebaseProposalLegalSystem, repairInstitutionProposalScope
} from './db.js';
import { deliberateAgendaItem, draftAmendment, draftBill, ratifyLegislativeDraft, runConstitutionalPanel } from './llm.js';
import { buildLegislativeCandidates } from './relation.js';
import { canonicalJson, sha256 } from './policy.js';
import { closeGovernanceVote, compileConstitution, compileLegalSystem, durationMilliseconds } from './rules.js';
import { runLegalProcedure, type ProcedureOperation } from './procedure-runtime.js';
import { postProposalUpdate } from './discord.js';
import { syncLawSite } from './lawsite.js';
import { dispatchInstitutionEvent } from './institutions.js';
import { recordPostEnactmentSignal } from './autonomous-loop.js';
import { getCivicPolicy, isAutonomousLoop } from './civic-policy.js';
import type { AgendaOutcome } from './parliament.js';
import { db } from '../db.js';
import { advanceCivicBallot } from './civic-ballot-discord.js';
import { closeSupersededRequest, ensureCivicPost, supersededReason } from './civic-parliament.js';
import { civicPublicText } from './civic-display.js';
import { agreedEarlyClosure } from './civic-review.js';
import { selectCivicAgendaSources } from './civic-opinion-batches.js';
import { assessCivicDraft, civicDecisionReasons, civicDue, endCivicReview, readCivicOpinions } from './civic-deliberation.js';
import {
  civicDiscussionInterrupted, finishCivicIssue, getCivicIssue, issueDecision, issueEvidence, markCivicReady, takeCivicSlot, verifyCivicReview
} from './civic-store.js';
import { assertCivicPenaltyCompatibility, civicSentencingContext } from './civic-penalties.js';
import {
  errorText,
  isArray,
  isEffectiveLegalSystem,
  isProposalBody,
  isRecord,
  isStringArray,
  type AgendaDecision,
  type Constitution,
  type HumanAuthoritySnapshot,
  type Institution,
  type PanelResult,
  type Proposal,
  type ProposalBody,
  type ProcedureState,
  type PublicVoteRecord,
  type SeatOutput,
  type WorkflowKey
} from './types.js';

function requireProposal(proposal: Proposal | null | undefined): Proposal {
  if (!proposal) throw new Error('議題の記録が見つかりません。');
  return proposal;
}

// AI 席の結論は llm.js が検査して返す。ここでも手続に使う形を確かめ、崩れていれば
// 何も決めずに失敗させる (保存した段から再試行する)。
function seatOutputs(value: unknown): SeatOutput[] | null {
  return isArray(value) && value.every(isRecord) ? value : null;
}

export function agendaDecision(value: unknown): AgendaDecision {
  const outputs = isRecord(value) ? seatOutputs(value.outputs) : null;
  if (!isRecord(value) || !outputs || typeof value.decision !== 'string'
    || !(value.relation === null || typeof value.relation === 'string')
    || !(value.targetId === null || typeof value.targetId === 'string')
    || !(value.instruction === null || typeof value.instruction === 'string')) {
    throw new Error('国会のAI席の結論を読めませんでした。再試行します。');
  }
  return { ...value, decision: value.decision, relation: value.relation, targetId: value.targetId, instruction: value.instruction, outputs };
}

/** 保存済みの国会の判断。起草に使う項目が無ければ null。 */
function storedDecision(value: unknown): { instruction: string; relation: unknown; targetId: string | null } | null {
  if (!isRecord(value) || typeof value.instruction !== 'string' || !value.instruction) return null;
  return { instruction: value.instruction, relation: value.relation, targetId: typeof value.targetId === 'string' ? value.targetId : null };
}

export function panelResult(value: unknown, label: string): PanelResult {
  const outputs = isRecord(value) ? seatOutputs(value.outputs) : null;
  if (!isRecord(value) || typeof value.panelId !== 'string' || !outputs
    || !(value.verdict === undefined || typeof value.verdict === 'string')) {
    throw new Error(`${label}のAI席の結論を読めませんでした。再試行します。`);
  }
  return { ...value, panelId: value.panelId, verdict: value.verdict, outputs };
}

export function draftBody(value: unknown): ProposalBody {
  if (!isProposalBody(value)) throw new Error('AIの起草結果を読めませんでした。再試行します。');
  return value;
}

/** 席ごとの理由を順に並べる。旧来どおり reasons の無い席は undefined のまま残る。 */
function outputReasons(record: unknown): unknown[] | undefined {
  if (!isRecord(record) || !isArray(record.outputs)) return undefined;
  return record.outputs.flatMap((output) => (isRecord(output) ? output.reasons : undefined));
}

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
}

const running = new Map<string, Promise<AgendaOutcome>>();
export function advanceLegislation(guild: Guild, proposal: Proposal, now = Date.now()): Promise<AgendaOutcome> {
  const key = `${guild.id}:${proposal.id}`;
  const existing = running.get(key);
  if (existing) return existing;
  const task = advance(guild, proposal, now).finally(() => running.delete(key));
  running.set(key, task);
  return task;
}

async function advance(guild: Guild, input: Proposal, now: number, restarts = 0): Promise<AgendaOutcome> {
  let proposal = requireProposal(repairInstitutionProposalScope(input.id));
  if (proposal.guild_id !== guild.id) throw new Error('このサーバーの議案ではありません。');
  const constitution = constitutionForSubject('proposal', proposal);
  const active = getActiveConstitution(guild.id);
  if (active?.rules?.recovery && proposal.source !== 'constitutional_repair') return { proposalId: proposal.id, title: proposal.title, decision: 'pending' };
  if (active?.rules?.recovery && requireConstitution(constitution).rules_hash !== active.rules_hash) {
    rebaseProposalLegalSystem(proposal.id, { reason: 'constitutional_recovery' });
    return advance(guild, requireProposal(getProposal(proposal.id)), now, restarts);
  }
  // 自律統治の憲法は必ず v2 の法体系を持つ。それ以外の議題はここで進めない。
  const rules = constitution?.rules;
  if (!constitution?.policy?.autonomous || !isEffectiveLegalSystem(rules)) throw new Error('旧統治は読取り専用です。法令移行を実行してください。');
  const instance = getWorkflowInstance('proposal', proposal.id);
  if (!instance) throw new Error(`workflow instanceがありません: proposal:${proposal.id}`);
  if (instance.status === 'completed') return { proposalId: proposal.id, title: proposal.title, decision: instance.context.enacted ? 'legislate' : 'reject' };
  if (instance.status === 'queued') {
    const blocking = instance.context.queue?.blockedByProposalId ? getProposal(instance.context.queue.blockedByProposalId) : null;
    if (blocking && blocking.workflow_handler !== 'terminal') return { proposalId: proposal.id, title: proposal.title, decision: 'pending' };
    rebaseProposalLegalSystem(proposal.id, { reason: 'queued_proposal_ready' });
    return advance(guild, requireProposal(getProposal(proposal.id)), now, restarts);
  }
  const workflowKey: WorkflowKey = proposal.kind === 'amendment' ? 'constitutionalAmendment' : 'law';
  const procedure = rules.workflows[workflowKey];
  const civic = civicProposalPolicy(proposal);
  const issue = civic ? getCivicIssue(proposal.id) : null;
  const legalHash = instance.legal_snapshot_hash;
  const verifyContinuity = () => {
    if (!civic) return;
    const current = getWorkflowInstance('proposal',proposal.id);
    if (!current || current.context.civicInterruption !== instance.context.civicInterruption
      || getGovernanceGuild(guild.id)?.status !== 'active') {
      throw new Error('議会の受付状況が変わりました。停止前の処理を破棄し、保存された段階から再開します。');
    }
  };
  const pending = (): AgendaOutcome => ({ proposalId: proposal.id, title: proposal.title, decision: 'pending' });
  if (issue || proposal.source === 'operator_civic_request') {
    const closed = closeSupersededRequest(proposal,now);
    if (closed) {
      if (closed.forum_thread_id) await postProposalUpdate(guild,closed,`## 審議終了\n${supersededReason}`,{state:'不成立'});
      return {...pending(),decision:'reject'};
    }
  }
  if (civic) {
    if (!issue) {
      // Non-daily institutions and operator suggestions enter the same daily comparison.
      if (proposal.workflow_handler === 'parliament_agenda') return pending();
      throw new Error('日次議会で検討された事案の記録がありません。');
    }
    if (!legalHash || legalHash !== issue.legal_hash || issue.guild_id !== guild.id) throw new Error('事案の法令版が一致しません。');
    const governance = getGovernanceGuild(guild.id);
    if (!governance || governance.status !== 'active' || !active || active.rules?.recovery) return pending();
    if (!issue.opened_at) {
      proposal = await ensureCivicPost(guild, governance, proposal, now);
      const openedAt = getCivicIssue(proposal.id)?.opened_at ?? now;
      return advance(guild, proposal, Math.max(now, Date.now(), openedAt), restarts);
    }
    if (issue.thread_id !== proposal.forum_thread_id || !issue.review_until || !issue.opinion_until) {
      throw new Error('公示した意見期間を確認できません。');
    }
    if (civicDiscussionInterrupted(issue)) {
      await endCivicReview(guild, proposal, procedure, now,
        '返信できない期間があったため、意見なしとは扱わず今回の審議を中断しました。採決は行いません。改めて必要性を点検できます。', true);
      return { ...pending(), decision:'reject' };
    }
    if (civicDue(issue, now)) {
      await endCivicReview(guild,proposal,procedure,now,`公開から${civic.reviewHours}時間以内に通常審議を終えられなかったため、今回の立法を見送ります。`);
      return { ...pending(),decision:'reject' };
    }
    if (instance.wake_at && now < instance.wake_at && proposal.workflow_handler !== 'public_vote') return pending();
  }
  const civicItem = issue && issueDecision(issue);
  const laws = listLaws(guild.id, { activeOnly: false, limit: 10000 });
  const activeLaws = laws.filter((law) => law.status === 'active' && (!civic || law.effective_at <= now));
  const discussion: { authorId: string | null; content: string; occurredAt: number; sourceId?:string }[] = issue
    ? issueEvidence(issue).map((s) => ({ sourceId:s.id, authorId:null, content:s.text, occurredAt:s.observedAt ?? issue.created_at }))
    : threadDiscussion(guild.id, proposal.forum_thread_id, 0, 100)
    .map((row) => ({ authorId: row.user_id, content: row.content, occurredAt: row.created_at }));
  if (!issue) discussion.push(...(instance.context.inputHistory ?? instance.context.queue?.inputs ?? []).map((entry) => ({ authorId: entry.userId, content: entry.summary, occurredAt: entry.createdAt })));
  const institution = (definition: ProcedureState): Institution => {
    const name = definition.config.institution;
    const result = name === undefined ? undefined : rules.institutions[name];
    if (!result) throw new Error('法律で機関が設置されていません。');
    return result;
  };
  const currentProposal = (): Proposal => requireProposal(getProposal(proposal.id));
  const operations: Partial<Record<string, ProcedureOperation>> = {
    async parliament_agenda({ definition }) {
      const beforeCutoff = issue?.opinion_until && now < issue.opinion_until;
      if (issue && !beforeCutoff) {
        const opinions = await readCivicOpinions(guild,issue,now);
        discussion.push(...selectCivicAgendaSources(opinions).map((s) => ({ sourceId:s.id, authorId:null, content:s.text, occurredAt:s.observedAt ?? now })));
      }
      const fixedTarget = civicItem?.targetLawId ?? (proposal.source === 'operator_civic_request' ? Number(proposal.target_id) : null);
      const agendaPanel = definition.config.institution ? institution(definition) : rules.panels.parliament;
      const decision = agendaDecision(await deliberateAgendaItem({
        guildId: guild.id, agenda: { title: civicItem?.title ?? proposal.title,
          summary: civicItem ? [civicItem.summary,civicItem.reason,civicItem.alternatives,
            civicItem.targetLawId ? `改正対象の法律ID ${civicItem.targetLawId}` : '既存法の改正を伴わない新設を検討'].join('\n')
            : fixedTarget ? `${proposal.summary}　改正対象は法律ID ${fixedTarget}。内容と対象を固定した方式変更を検討します。` : proposal.summary,
          kind: proposal.kind, origin: civicItem ? 'daily_review' : proposal.source, deferrals: 0 },
        constitution, discussion, previousSessions: listProposalDeliberations(proposal.id),
        activeLaws, candidates: buildLegislativeCandidates({ request: `${proposal.title}\n${proposal.summary}`,
          normalized: { title: proposal.title, summary: proposal.summary, intent: 'amendment' }, proposals: [],
          laws:fixedTarget ? activeLaws.filter((law) => law.id === fixedTarget) : laws, constitution }),
        otherOpenAgenda: listProposals(guild.id, { limit: 1000 }).filter((other) => other.id !== proposal.id && other.workflow_handler !== 'terminal').map((other) => ({ title: other.title, summary: other.summary })),
        panel: agendaPanel, allowDefer: false, investigation: constitution.policy.investigation,
        ...(beforeCutoff && civicItem ? {civicEvidence:civicItem.evidenceIds} : {})
      }));
      if (decision.outputs.length !== decision.seats || decision.failedSeats) throw new Error('国会のAI席が未完了です。再試行します。');
      if (issue && civicItem && issue.opinion_until && issue.review_until && decision.decision !== 'legislate') {
        const required = agendaPanel.required.decision ?? Math.floor(agendaPanel.seats / 2) + 1;
        if (beforeCutoff) {
          const finding = agreedEarlyClosure(decision.outputs,required,civicItem.evidenceIds);
          if (finding) return {outcome:'rejected',context:{decision,earlyClosure:finding,
            reasons:['修正で解決できないため審議を打ち切ります。',civicPublicText(finding.fact,340),civicPublicText(finding.irreparable,340)]}};
          return {suspended:true,wakeAt:issue.opinion_until,context:{preliminaryDecision:decision}};
        }
        if (decision.outputs.filter((seat) => seat.decision === 'reject').length < required) {
          return {suspended:true,wakeAt:issue.review_until,context:{unresolved:decision}};
        }
      }
      if (decision.decision === 'legislate' && (civicItem || proposal.source === 'operator_civic_request')) {
        const targetId = civicItem ? civicItem.targetLawId : Number(proposal.target_id);
        const permitted = targetId ? decision.relation === 'amend_law' && decision.targetId === String(targetId)
          : decision.relation === 'new';
        if (!permitted && beforeCutoff) return {suspended:true,wakeAt:issue!.opinion_until,context:{preliminaryDecision:decision}};
        if (!permitted) return { outcome:'rejected',context:{decision,reasons:['公開した目的や対象法令が変わるため、この議案での起草を見送ります。']} };
      }
      const amendment = decision.relation === 'amend_constitution';
      if (rules.recovery && amendment) throw new Error('暫定権限は代替組織法の起草に限られます。憲法を改変せず法律で修復してください。');
      if (amendment && proposal.kind !== 'amendment') {
        setProposalKind(proposal.id, 'amendment');
        return { restart: true };
      }
      return { outcome: decision.decision === 'legislate' ? 'adopted' : 'rejected', context: { decision } };
    },
    async legislation_draft({ context }) {
      const current = currentProposal();
      if (current.kind !== proposal.kind) throw new Error('改憲手続へ移しました。次の実行で保存した方針から再開します。');
      const decision = storedDecision(context.decision);
      if (!decision?.instruction) throw new Error('起草に必要な国会の判断がありません。');
      const amendment = current.kind === 'amendment';
      // 改正対象は、この議題のサーバーで現行の法律に限る。他サーバーの法令本文を起草へ渡さない。
      const found = decision.relation === 'amend_law' ? getCurrentLawVersion(decision.targetId) : null;
      const target = found?.guild_id === guild.id ? found : null;
      if (decision.relation === 'amend_law' && !target) throw new Error('改正対象の現行法がありません。');
      const request = { title: current.title, summary: current.summary, instruction: decision.instruction,
        previousDraft: current.body, review: context.review ?? context.adoption ?? null,
        ...(rules.recovery ? { recovery: { ...rules.recovery,
          previousDefinitions: rules, inactiveLaws: laws.filter((law) => law.status !== 'active') } } : {}),
        ...(target ? { amendmentTarget: target } : {}) };
      // A guild's mode selection may be accepted or rejected by the AI seats. A drafter
      // cannot substitute another electorate or change unrelated law in that selection.
      const selected = current.source === 'operator_civic_request';
      if (selected && (!current.body || !target || target.content_hash !== current.target_hash
        || current.target_id !== String(target.id))) throw new Error('組織法の変更を確認した対象版が一致しません。');
      const plain=current.source==='plain_language_request' && target && current.target_id===String(target.id) &&
        current.target_hash===target.content_hash ? plainAmendment(target) : null;
      if(current.source==='plain_language_request' && (!plain || canonicalJson(plain)!==canonicalJson(current.body)))
        throw Error('平易化の対象法令または改正案が変わりました。');
      let body: ProposalBody;
      try {
        body = selected || plain ? draftBody(current.body) : draftBody(amendment ? await draftAmendment({ guildId: guild.id, request, constitution })
          : await draftBill({ guildId: guild.id, petition: request, constitution, activeLaws, policy: constitution.policy }));
      } catch (error) {
        if (!selected && !plain && !amendment && civic && errorText(error).includes('civic:')) {
          return { outcome: 'drafted', context: { compilationError: errorText(error), adoption: null, review: null } };
        }
        throw error;
      }
      if (current.body && sha256(canonicalJson(current.body)) === sha256(canonicalJson(body)) && (context.review || context.adoption)) {
        return { outcome: 'drafted', context: { compilationError: `指摘に対する改稿がありません。同一本文の再採決は行いません。${JSON.stringify(request.review)}` } };
      }
      // Validate all declarations in the prospective legal system, not only the bill in isolation.
      try {
        if (amendment) compileConstitution({ content: body.content, laws: activeLaws });
        else {
          const future = compileLegalSystem({ authority: rules.authority,
            laws: [...activeLaws.filter((law) => law.id !== target?.id), { ...body, code: `DRAFT-${proposal.id}` }] });
          if (getCivicPolicy(future) || getCivicPolicy(constitution)) {
            assertCivicPenaltyCompatibility({ ...body, code: `DRAFT-${proposal.id}` }, target,
              civicSentencingContext(getGovernanceGuild(guild.id), constitution.policy, getCivicPolicy(future), future.rules));
          }
          if (!selected && !rules.recovery && canonicalJson(getCivicPolicy(future)) !== canonicalJson(getCivicPolicy(constitution))) {
            throw new Error('サーバーが選んだ投票方式は、対象を固定した方式変更の手続でのみ改正できます。');
          }
        }
      } catch (error) {
        // Compiler feedback is legal drafting work, handled on the law-defined revision path.
        updateProposal(proposal.id, { body });
        return { outcome: 'drafted', context: { compilationError: errorText(error), adoption: null, review: null } };
      }
      updateProposal(proposal.id, { title: body.title, summary: body.summary, body,
        relation_type: decision.relation,
        target_type: amendment ? 'constitution' : target ? 'law' : null,
        target_id: amendment ? String(constitution.id) : target ? String(target.id) : null,
        target_hash: amendment ? constitution.content_hash : target?.content_hash ?? null });
      return { outcome: 'drafted', context: { compilationError: null, adoption: null, review: null, publicVote: null,
        ...(civic ? { necessity:null, draftAnnounced:false } : {}) } };
    },
    async ai_ratification({ state, definition, context }) {
      if (context.compilationError && issue?.opinion_until && now < issue.opinion_until) {
        return {suspended:true,wakeAt:issue.opinion_until};
      }
      if (context.compilationError) return { outcome: 'revision', context: { adoption: { outputs: [{ verdict: 'revise', reasons: [context.compilationError] }] } } };
      const current = currentProposal();
      const target = current.body;
      let necessity;
      if (issue && civic) {
        if (!issue.opinion_until || !issue.opened_at || !issue.review_until) throw new Error('意見の期限を確認できません。');
        const directReview = issue.opinion_until <= issue.opened_at;
        if (!context.draftAnnounced) {
          await postProposalUpdate(guild,current,[
            '## いま検討している案', civicPublicText(current.summary,480),
            directReview
              ? '常時自律審査として、このまま仮想事例検証・採択審査・憲法審査まで進め、公開採決に付します。このスレッドではいつでも意見を書けます。'
              : `このスレッドで何度でも話し合えます。<t:${Math.floor(issue.opinion_until/1000)}:F> より前の返信を今回の参考にします。`,
            '意見がなくても、現状維持や案内の改善と比べて必要性を判断します。'
          ].join('\n'), {files:[{name:'検討中の草案.json',attachment:Buffer.from(JSON.stringify(target,null,2))}]});
        }
        if (now < issue.opinion_until) {
          return {suspended:true,wakeAt:issue.opinion_until,context:{draftAnnounced:true}};
        }
        const freshIssue = getCivicIssue(proposal.id) ?? issue;
        const effectiveNow = Math.max(now, freshIssue.opinion_until ?? now);
        necessity = await assessCivicDraft({guild,proposal:current,policy:civic,constitution,issue:freshIssue,activeLaws,now:effectiveNow});
        const reasons = civicDecisionReasons(necessity);
        if (necessity.verdict === 'close') return {outcome:'rejected',context:{draftAnnounced:true,necessity,reasons}};
        if (necessity.verdict === 'revise') return {outcome:'revision',context:{
          draftAnnounced:true,necessity,review:null,adoption:{outputs:[{verdict:'revise',reasons}]}
        }};
      }
      const result = panelResult(await ratifyLegislativeDraft({ guildId: guild.id, proposalId: proposal.id,
        constitution, institution: institution(definition), target, activeLaws, necessity }), '採択');
      return { outcome: result.verdict, context: { ...(issue && civic ? { draftAnnounced: true } : {}), ...(necessity ? { necessity } : {}), adoption: { ...result, state, institutionId: definition.config.institution } } };
    },
    async constitutional_panel({ state, definition }) {
      const target = currentProposal().body;
      const acting = institution(definition);
      const result = panelResult(await runConstitutionalPanel({ guildId: guild.id, targetType: proposal.kind === 'amendment' ? 'amendment' : 'law',
        targetId: proposal.id, phase: 'pre', constitution, target, institution: acting }), '憲法審査');
      if (result.outputs.length !== acting.seats) throw new Error('憲法審査のAI席がそろいませんでした。');
      // 必要票の定めが無ければ合憲にしない (旧来の `n >= undefined` と同じく false)。
      const passed = result.outputs.filter((output) => output.verdict === 'constitutional').length >= (acting.required.constitutional ?? Infinity);
      return { outcome: passed ? 'constitutional' : 'revision', context: { review: { ...result, targetHash: sha256(canonicalJson(target)), state, institutionId: definition.config.institution } } };
    },
    async public_vote({ state, definition, context }) {
      const target = currentProposal();
      const targetHash = sha256(canonicalJson(target.body));
      if (civic && issue) {
        if (!legalHash || !isRecord(context.adoption) || context.adoption.targetHash !== targetHash
          || !isRecord(context.review) || context.review.targetHash !== targetHash) {
          throw new Error('公示対象の同じ本文に対する採択・合憲判断を確認できません。');
        }
        const checked = verifyCivicReview(proposal.id,legalHash,targetHash);
        if (checked.thread_id !== target.forum_thread_id) throw new Error('審議と採決の議会スレッドが異なります。');
        const at = Math.max(now,Date.now());
        markCivicReady(proposal.id,legalHash,targetHash,at);
        if (!takeCivicSlot(proposal.id,civic.maxBallots,at)) return {suspended:true,context:{publicVote:null}};
        if (civic.voteMode === 'observer') {
          const result = await advanceCivicBallot({guild,proposal:target,policy:civic,legalHash,targetHash,now:at});
          const vote: PublicVoteRecord | null = result.openedAt && result.deadline ? {
            state,targetHash,openedAt:result.openedAt,deadline:result.deadline,announced:true,veto:null,
            closed:result.status !== 'waiting',summary:result.summary ?? null,
            result:{ passed:result.status === 'passed',vetoed:result.status === 'rejected' }
          } : null;
          const update = { publicVote:vote, civicBallotId:result.ballotId ?? null,
            ...(result.status === 'rejected' ? { reasons:['observerの反対が賛成を上回りました。'] } : {}) };
          if (result.status === 'waiting') return { suspended:true,context:update };
          return { outcome:result.status,context:update };
        }
        if (proposal.vote_scope !== 'all') throw new Error('通常法の全体投票に限定された名簿は使用できません。');
      }
      const all = civic?.voteMode === 'all';
      const duration = durationMilliseconds(definition.duration);
      let vote: PublicVoteRecord | null | undefined = context.publicVote;
      const persistVote = (frozen: PublicVoteRecord, eventType: string) => {
        verifyContinuity();
        transitionWorkflowInstance({subjectType:'proposal',subjectId:proposal.id,toState:state,eventType,
          context:{...context,publicVote:frozen},wakeAt:null,actorType:'system'});
      };
      if (all && vote && vote.targetHash !== targetHash) throw new Error('採決開始後に投票対象の本文が変更されました。');
      if (!vote || vote.targetHash !== targetHash) {
        const { buildElectorateSnapshot, snapshotHumanAuthority } = await import('./service.js');
        const frozen = all ? proposalElectorate(proposal.id) : [];
        const electorate = frozen.length ? frozen : await buildElectorateSnapshot(guild, proposal.id);
        if (all && !electorate.length) throw new Error('全体投票の名簿が空です。');
        const vetoRule = rules.votes[workflowKey].humanVeto;
        const veto: HumanAuthoritySnapshot | null = vetoRule ? await snapshotHumanAuthority(guild, vetoRule) : null;
        vote = {state,targetHash,openedAt:all ? 0 : now,deadline:all ? 0 : now + duration,announced:false,veto};
        if (all) persistVote(vote,'civic.electorate_frozen');
      }
      if (all && !vote.closed) {
        const { ensureCivicAllVote } = await import('./civic-all-vote.js');
        let checked = await ensureCivicAllVote(guild,currentProposal(),vote,duration,Math.max(now,Date.now()));
        if (!checked.announced && checked.card && checked.card.messageId !== vote.card?.messageId) {
          persistVote(checked,'civic.card_staged');
          checked = await ensureCivicAllVote(guild,currentProposal(),checked,duration,Math.max(now,Date.now()));
        }
        if (!checked.announced) return {suspended:true,context:{publicVote:checked}};
        if (!checked.card || checked.card.rosterHash !== civicAllRosterHash(proposal.id)
          || checked.targetHash !== targetHash || checked.deadline - checked.openedAt < duration) {
          throw new Error('公示した全体採決の期間、本文または名簿が一致しません。');
        }
        const verified = { ...checked, firstOpenedAt: vote.firstOpenedAt ?? checked.openedAt };
        if (canonicalJson(verified) !== canonicalJson(vote)) persistVote(verified, 'civic.card_verified');
        vote = verified;
      }
      if (!all && !vote.announced) {
        await postProposalUpdate(guild, target, `## AIの採択・憲法審査が完了しました\n${target.title}\n添付の同一案について公開投票を行います。締切: <t:${Math.floor(vote.deadline / 1000)}:F>`, {
          state: '投票', files: [{ name: '投票対象全文.json', attachment: Buffer.from(JSON.stringify(target.body, null, 2)) }]
        });
        vote = { ...vote, announced: true };
      }
      const summary = proposalVoteSummary(proposal.id);
      const rule = rules.votes[workflowKey];
      const early = !rule.humanVeto && rule.earlyClose === 'all_ballots_cast' && summary.electorate > 0
        && summary.yes + summary.no + summary.abstain === summary.electorate;
      const result = closeGovernanceVote({ kind: proposal.kind, scope: proposal.vote_scope, ...summary }, rules);
      if (!vote.closed && now < vote.deadline && !early && !result.humanVetoed) return { suspended: true, context: { publicVote: vote } };
      let closed: PublicVoteRecord = { ...vote, closed:true, result, summary };
      if (all) {
        // Freeze before Discord I/O. A failed result post must retry the same tally.
        if (vote.closed && (canonicalJson(vote.result) !== canonicalJson(result) || canonicalJson(vote.summary) !== canonicalJson(summary))) {
          throw new Error('締切後に票または集計条件が変更されました。');
        }
        if (!vote.closed) persistVote(closed,'civic.tally_frozen');
        const { publishCivicAllResult } = await import('./civic-all-vote.js');
        const resultMessageId=await publishCivicAllResult(guild,currentProposal(),closed);
        closed = {...closed,resultMessageId,resultPublishedAt:Math.max(now,Date.now())};
      }
      return { outcome: result.passed ? 'passed' : 'rejected', context: { publicVote: closed } };
    },
    async law_enactment({ context }) {
      const current = currentProposal();
      let record: { kind: string; id: number };
      await postProposalUpdate(guild, current, `## 成立前の全文公示\n${current.title}\n採択・審査を終えた本文と実行定義を公示します。`, {
        files: [{ name: '法令全文.json', attachment: Buffer.from(JSON.stringify(current.body, null, 2)) }]
      });
      try {
        record = commitReviewedLegislation(proposal.id, { targetHash: sha256(canonicalJson(current.body)), adoption: context.adoption, review: context.review });
      } catch (error) {
        if (errorCode(error) === 'LEGAL_STALE') {
          // Never discard votes or silently retarget a civic selection to another law.
          if (civic || proposal.source === 'operator_civic_request' || getCivicPolicy(getActiveConstitution(guild.id))) {
            return { outcome: 'stale', context: { reasons: ['改正対象または手続の根拠が変わりました。旧案の投票を保存し、この案の成立を見送ります。'] } };
          }
          rebaseProposalLegalSystem(proposal.id);
          return { restart: true };
        }
        throw error;
      }
      syncLawSite(guild);
      dispatchInstitutionEvent(guild.id, 'law_enacted', record, `${record.kind}:${record.id}`);
      if (record.kind === 'law' && isAutonomousLoop(getActiveConstitution(guild.id))) {
        recordPostEnactmentSignal(guild.id, record.id, current.title, Math.max(now, Date.now()));
      }
      return { outcome: 'enacted', context: { enacted: record } };
    },
    async notice({ definition }) {
      const text = definition.config.text ?? procedure.mandate;
      if (text === undefined) throw new Error('通知する本文が定められていません。');
      await postProposalUpdate(guild, requireProposal(getProposal(proposal.id)), text);
      return { outcome: 'completed' };
    }
  };
  const result = await runLegalProcedure({
    procedure, state: instance.current_state, context: instance.context, wakeAt: instance.wake_at, now,
    identity: `proposal:${proposal.id}`, operations,
    async persist({ state, context, wakeAt, completed, event, operationKey }) {
      db.transaction(() => {
        verifyContinuity();
        if (issue && legalHash && event === 'constitutional' && procedure.states[state]?.handler === 'public_vote') {
          const hash = sha256(canonicalJson(currentProposal().body));
          if (!isRecord(context.adoption) || context.adoption.targetHash !== hash || !isRecord(context.review)
            || context.review.targetHash !== hash) throw new Error('採択と合憲審査の対象が一致しません。');
          markCivicReady(proposal.id,legalHash,hash,Math.max(now,Date.now()));
        }
        transitionWorkflowInstance({ subjectType: 'proposal', subjectId: proposal.id, toState: state,
          context, wakeAt, completed, eventType: `legal.${event ?? 'completed'}`,
          payload: { operationKey: operationKey ?? null }, actorType: 'ai' });
        updateProposal(proposal.id, { status: state, stage_ends_at: procedure.states[state]?.handler === 'public_vote' ? (context.publicVote?.announced ? context.publicVote.deadline : null) : wakeAt ?? null, retry_after: null, last_error: null });
        if (issue && (completed || procedure.states[state]?.handler === 'terminal')) {
          finishCivicIssue(proposal.id, context.enacted ? 'enacted' : context.earlyClosure ? 'withdrawn' : 'rejected', Math.max(now,Date.now()));
        }
      })();
    }
  });
  if (result.restarted) return restarts < 2 ? advance(guild, currentProposal(), now, restarts + 1)
    : { proposalId: proposal.id, title: currentProposal().title, decision: 'pending' };
  const current = currentProposal();
  const enacted = result.context.enacted;
  const decision = enacted ? 'legislate' : result.completed ? 'reject' : 'pending';
  const contextReasons = result.context.reasons;
  const reasons: unknown[] = result.context.exhausted ? [result.context.exhausted.reason]
    : (isArray(contextReasons) ? contextReasons : undefined) ?? outputReasons(result.context.review)
      ?? outputReasons(result.context.adoption)
      ?? (isRecord(result.context.decision) && isStringArray(result.context.decision.reasons) ? result.context.decision.reasons : undefined) ?? [];
  if (result.completed) {
    recordProposalDeliberation({ proposalId: proposal.id, revision: current.revision, outcome: decision,
      discussion: civic ? [] : discussion, decision: { ...result.context, reasons } });
    const body = current.body;
    if (!enacted) await postProposalUpdate(guild, current, ['## 不採択',
      current.title, ...reasons.map((reason) => `- ${String(reason)}`)].join('\n'), {
      state: enacted ? '成立' : '不成立',
      files: body ? [{ name: current.kind === 'amendment' ? '憲法改正案全文.json' : '法律全文.json', attachment: Buffer.from(JSON.stringify(body, null, 2)) }] : []
    });
  }
  return { proposalId: proposal.id, title: current.title, decision };
}

function requireConstitution(constitution: Constitution | null): Constitution {
  if (!constitution) throw new Error('議題の憲法が見つかりません。');
  return constitution;
}
