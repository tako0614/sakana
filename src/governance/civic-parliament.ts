import { parallelIssues, syncFeedback } from './civic-feedback.js';
import { ChannelType, type Guild, PermissionFlagsBits } from 'discord.js';
import { db } from '../db.js';
import {
  civicProposalPolicy,
  constitutionForSubject,
  createProposal,
  getActiveConstitution,
  getCurrentLawVersion,
  getGovernanceGuild,
  getProposal,
  getWorkflowInstance,
  listLaws,
  listPendingProposals,
  recordParliamentSession,
  setParliamentSessionMinutes,
  updateGovernanceGuild,
  updateProposal,
  writeAudit,
} from './db.js';
import { createAgendaPost, ensureGovernanceParliamentThread } from './discord.js';
import { claimStandingReview } from './civic-standing.js';
import {
  collectAutonomousSignalSources,
  consumeAutonomousSignals,
  markAutonomousLegislativeRun,
} from './autonomous-loop.js';
import { isAutonomousLoop } from './civic-policy.js';
import { investigateCivicIssue, type InquiryResult } from './civic-inquiry.js';
import { dueProblems, dueRetries, retryItem, deferMissingSources, recoverIncompleteInquiries, problemFor, problemNeedsReview, repeatsProposedEvidence, saveProblem, rescheduleUnanswered } from './civic-problems.js';
import { reviewCivicProblem, reviewDailyCivicIssues } from './llm.js';
import { canonicalJson, sha256 } from './policy.js';
import {
  collectCivicSources,
  consultationDesk,
  type ConsultationFeedbackItem,
  getCivicRestartAt,
  getCivicSourceOrigin,
  isConsultationMessage,
  markCivicForumThreadReviewed,
  markConsultationFeedbackPosted,
  pendingConsultationFeedback,
  queueConsultationFeedback,
  verifyLivePublicCivicSources,
} from './civic-sources.js';
import {
  type CivicDay,
  civicEvent,
  type CivicIssue,
  civicThreadForIssue,
  claimCivicDay,
  completeCivicDay,
  completeCivicExtraRequest,
  findCivicDuplicate,
  finishCivicIssue,
  getCivicIssue,
  issueDecision,
  listCivicIssues,
  markCivicIssueOpen,
  noteCivicMinutes,
  releaseCivicDay,
  storeCivicIssue,
  unpublishedCivicMinutes,
  unpublishedCivicExtraMinutes,
  noteCivicExtraMinutes,
} from './civic-store.js';
import type { CivicIssueDecision, CivicSource, DailyCivicReview, DailyCivicReviewInput } from './civic-review.js';
import type { AgendaOutcome, ParliamentSessionResult } from './parliament.js';
import type { ActiveConstitution, CivicPolicy, GovernanceGuild, Proposal } from './types.js';

import {
  civicDiscussionContent,
  civicDiscussionName,
  civicHourLabel,
  civicMarker,
  civicPublicText,
  decisionLabel,
} from './civic-display.js';

// Discord may have accepted a previous create before the local transaction was
// committed. Locate the exact bot-owned starter instead of creating a second topic.
export async function ensureCivicPost(
  guild: Guild,
  governance: GovernanceGuild,
  proposal: Proposal,
  now: number,
): Promise<Proposal> {
  const civic = civicProposalPolicy(proposal);
  const row = getCivicIssue(proposal.id);
  if (!civic || !row || row.guild_id !== guild.id || row.ended_at !== null) {
    throw new Error('公開する議会事案がありません。');
  }
  if (row.opened_at !== null && row.thread_id === proposal.forum_thread_id) return proposal;
  const forum = await guild.channels.fetch(governance.parliament_forum_id, { force: true, cache: false });
  const bot = await guild.members.fetchMe({ force: true, cache: false });
  const visible = (channel: Pick<NonNullable<typeof forum>, 'permissionsFor'>) => {
    const everyone = channel.permissionsFor(guild.roles.everyone);
    const me = channel.permissionsFor(bot);
    return everyone?.has(PermissionFlagsBits.ViewChannel) &&
      everyone.has(PermissionFlagsBits.ReadMessageHistory) &&
      everyone.has(PermissionFlagsBits.SendMessagesInThreads) &&
      me?.has(PermissionFlagsBits.ViewChannel) && me.has(PermissionFlagsBits.ReadMessageHistory);
  };
  if (forum?.type !== ChannelType.GuildForum || !visible(forum)) {
    throw new Error('公開の議会で話し合えることを確認できません。');
  }
  const directReview = isAutonomousLoop(constitutionForSubject('proposal', proposal));
  const effectiveHours = directReview ? 0 : civic.discussionHours;
  const prefix = civicMarker(row.id);
  const body = civicDiscussionContent(row, effectiveHours, null);
  let threadId = proposal.forum_thread_id;
  if (!threadId) {
    const active = await forum.threads.fetchActive();
    const archived = await forum.threads.fetchArchived({ type: 'public', limit: 100 });
    const threads = [...active.threads.values(), ...archived.threads.values()];
    for (const candidate of threads) {
      if (candidate.parentId !== forum.id || (!candidate.name.startsWith(`事案${row.id}・`) && !candidate.name.startsWith(`議論${row.id}・`))) continue;
      const starter = await candidate.fetchStarterMessage({ force: true, cache: false });
      if (starter?.author.id === bot.id && starter.content.startsWith(prefix)) {
        threadId = candidate.id;
        break;
      }
    }
    if (!threadId) {
      if (
        archived.hasMore &&
        [...archived.threads.values()].every((thread) => (thread.archiveTimestamp ?? now) >= row.created_at)
      ) {
        throw new Error('同じ公示の有無を確認するため、過去の記録の取得が必要です。');
      }
      const post = await createAgendaPost(guild, governance, proposal, {
        title: civicDiscussionName(row),
        content: body,
      });
      threadId = post.threadId;
    }
  }
  const thread = await guild.channels.fetch(threadId, { force: true, cache: false });
  if (
    !thread?.isThread() || thread.parentId !== forum.id || thread.locked || thread.archived || !visible(thread)
  ) {
    throw new Error('事案のスレッドが公開されていません。');
  }
  const starter = await thread.fetchStarterMessage({ force: true, cache: false });
  if (!starter || starter.author.id !== bot.id || !starter.content.startsWith(prefix)) {
    throw new Error('議会の公示を確認できません。');
  }
  // A retry after a successful Discord edit must not restart the published period.
  const duration = effectiveHours * 3_600_000;
  const previous = /^今回の参考にする返信は <t:(\d+):F>/m.exec(starter.content);
  const openedAt = previous
    ? Number(previous[1]) * 1000 - duration
    : Math.ceil(Math.max(now, Date.now(), starter.createdTimestamp) / 1000) * 1000;
  if (
    openedAt < row.created_at || openedAt < starter.createdTimestamp || openedAt > Math.max(now, Date.now()) + 1000
  ) {
    throw new Error('公示の開始日時を確認できません。');
  }
  const text = civicDiscussionContent(row, effectiveHours, openedAt + duration);
  await starter.edit({ content: text, allowedMentions: { parse: [] } });
  const published = await thread.fetchStarterMessage({ force: true, cache: false });
  if (!published || published.id !== starter.id || published.content !== text || published.author.id !== bot.id) {
    throw new Error('意見期間の公示を確認できません。');
  }
  return db.transaction(() => {
    const already = getCivicIssue(proposal.id);
    if (already?.opened_at && already.thread_id !== thread.id) throw new Error('別の公示がすでに有効です。');
    const result = updateProposal(proposal.id, { forum_thread_id: thread.id, forum_message_id: starter.id });
    if (!result) throw new Error('公示先を記録できません。');
    markCivicIssueOpen(proposal.id, thread.id, openedAt, civic, { directReview });
    return result;
  })();
}

type Candidate = { proposal: Proposal; source: CivicSource };
const topic = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[\s\p{P}]/gu, '');

function matchingRequests(item: CivicIssueDecision, candidates: Candidate[]): Candidate[] {
  const cited = candidates.filter((c) => item.evidenceIds.includes(c.source.id));
  if (cited.some((c) => ['operator_civic_request','plain_language_request'].includes(c.proposal.source))) {
    if (cited.length !== 1) throw new Error('対象を指定した改正は他の相談とまとめて起案できません。');
    return cited;
  }
  const equivalent = candidates.filter(({ proposal }) => {
    if (proposal.target_type === 'law' && proposal.target_id && String(item.targetLawId) !== proposal.target_id) {
      return false;
    }
    if (['operator_civic_request','plain_language_request'].includes(proposal.source)) return false;
    return Boolean(topic(item.title) && topic(proposal.title) === topic(item.title)) ||
      (topic(item.summary).length >= 12 && topic(proposal.summary) === topic(item.summary));
  });
  return [...new Set([...cited, ...equivalent])];
}
function pendingRequests(guildId: string): Candidate[] {
  return listPendingProposals(guildId).flatMap((p): Candidate[] => {
    if (
      p.workflow_handler !== 'parliament_agenda' || p.kind !== 'law' || !civicProposalPolicy(p) ||
      getCivicIssue(p.id) || p.source === 'civic_review'
    ) return [];
    const source: CivicSource = {
      id: 'q' + sha256(canonicalJson([guildId, p.id, p.revision, p.summary])).slice(0, 24),
      kind: 'forum_issue',
      observedAt: p.created_at,
      text: `${p.source.startsWith('institution:') ? 'AI機関の提案' : '相談'}　${civicPublicText(p.title, 100)}　${civicPublicText(p.summary, 600)}` +
        (p.source==='plain_language_request' ? `　対象法ID ${p.target_id}。この法律の読みやすさだけを一件ずつ検討。別の法律とまとめない。` : p.source === 'operator_civic_request'
          ? `　対象法ID ${p.target_id}。指定された組織法の改正だけを検討。`
          : ''),
    };
    return [{ proposal: p, source }];
  });
}

// Keep the oldest submissions visible and rotate the remaining places daily.
function dailyCandidates(candidates: Candidate[], now: number): Candidate[] {
  if (candidates.length <= 30) return candidates;
  const remaining = candidates.slice(15);
  const start = Math.floor((now + 9 * 3_600_000) / 86_400_000) * 15 % remaining.length;
  return candidates.slice(0, 15).concat(
    Array.from({ length: 15 }, (_, i) => remaining[(start + i) % remaining.length]!),
  );
}

export const supersededReason =
  '検討の対象になった法令が改正または失効しました。別の法令や新しい条文には引き継がず、この案の審議を終了します。';

/** Never reuse a confirmed selection or a published issue for a different version of a law. */
export const closeSupersededRequest = db.transaction((proposal: Proposal, now: number): Proposal | null => {
  if (
    proposal.kind !== 'law' ||
    ['public_vote', 'law_enactment', 'terminal'].includes(proposal.workflow_handler ?? '')
  ) return null;
  const selection = ['operator_civic_request','plain_language_request'].includes(proposal.source);
  const row = getCivicIssue(proposal.id);
  const target = selection ? proposal.target_id : row ? issueDecision(row).targetLawId : null;
  if (!target && !selection) return null;
  const latest = getCurrentLawVersion(target);
  if (
    latest && latest.guild_id === proposal.guild_id && String(latest.id) === String(target) &&
    (!selection || latest.content_hash === proposal.target_hash)
  ) return null;
  const pinned = constitutionForSubject('proposal', proposal);
  if (!pinned?.rules || (!selection && !civicProposalPolicy(proposal))) return null;
  const closed = updateProposal(proposal.id, {
    status: terminalForAgenda(pinned),
    stage_ends_at: null,
    retry_after: null,
    last_error: null,
    workflowEventType: 'civic.superseded',
    workflowPayload: { target, reason: supersededReason },
  });
  if (!closed) throw new Error('審議を終了する事案を確認できません。');
  if (row) finishCivicIssue(proposal.id, 'superseded', now);
  return closed;
});

function terminalForAgenda(constitution: ActiveConstitution): string {
  const workflow = constitution.rules?.workflows.law;
  const terminal = workflow?.states[workflow.initial]?.on.rejected;
  if (!terminal || workflow?.states[terminal]?.handler !== 'terminal') {
    throw new Error('審議を終了する手続を確認できません。');
  }
  return terminal;
}

function recordDay(input: {
  day: CivicDay;
  constitution: ActiveConstitution;
  policy: CivicPolicy;
  now: number;
  result: DailyCivicReview;
  inquiries: Map<CivicIssueDecision, InquiryResult>;
  due: ReturnType<typeof dueProblems>;
  retries: ReturnType<typeof dueRetries>;
  missing: ReturnType<typeof dueRetries>;
  lawHash: string;
  sources: CivicSource[];
  candidates: Candidate[];
  signalIds?: readonly number[];
  autonomous?: boolean;
  completedSourceIds?: ReadonlySet<string>;
  extraSessionRequestId?: string;
  extraSessionAttempt?: number;
}): Proposal[] {
  const { day, constitution, policy, now, result, sources, candidates, extraSessionRequestId, extraSessionAttempt } = input;
  const guildId = day.guildId;
  return db.transaction(() => {
    const latest = getActiveConstitution(guildId);
    if (
      !latest?.rules || latest.rules_hash !== constitution.rules_hash || latest.id !== constitution.id ||
      getGovernanceGuild(guildId)?.status !== 'active'
    ) throw new Error('国会の審議中に適用法令が変わりました。');
    const currentLaws = listLaws(guildId, {activeOnly:true,limit:10000}).filter(law=>law.effective_at<=Date.now());
    if (input.lawHash !== lawVersions(currentLaws)) throw Error('調査中に法令が変わりました。新しい法令で再調査します。');
    const standing = latest.rules.parliament.standingReview === true;
    const proposals: Proposal[] = [];
    const notes: string[] = [];
    for (const prior of input.retries) {
      const current = db.prepare('SELECT 1 FROM governance_civic_problems WHERE id=? AND guild_id=? AND updated_at=? AND state=?')
        .get(prior.id,guildId,prior.updated_at,'retry');
      if (!current) throw Error('調査の再開中に対象が変更されました。');
    }
    for (const prior of input.missing) {
      deferMissingSources(prior,now);
      notes.push(`**問題 #${prior.id}**　資料または対象法を再確認できません。古い資料で起案せず、現状を再点検します。`);
    }
    const drafting: string[] = [];
    const used = new Set<number>();
    const explicitRequests = new Set(result.issues.flatMap((entry) => entry.evidenceIds));
    const consultationSourceIds = new Set<string>();
    if (input.autonomous) {
      for (const s of sources) {
        if (s.kind !== 'forum_issue') continue;
        const origin = getCivicSourceOrigin(guildId, s.id);
        if (origin?.originKey.startsWith(guildId + ':') && isConsultationMessage(origin.originKey.slice(guildId.length + 1))) {
          consultationSourceIds.add(s.id);
        }
      }
    }
    const consultationFeedback: ConsultationFeedbackItem[] = [];
    const touchesConsultation = (item: CivicIssueDecision) =>
      input.autonomous === true && item.evidenceIds.some((id) => consultationSourceIds.has(id));
    for (const item of result.issues) {
      const inquiry = input.inquiries.get(item);
      if (standing && !inquiry) throw Error('独立調査の記録を確認できません。');
      if (inquiry?.watch) {
        const id = saveProblem(guildId, inquiry, now);
        const saved = problemFor(guildId,item);
        const retryAt = saved?.state==='retry' ? saved.next_at : null;
        if (touchesConsultation(item)) {
          consultationFeedback.push({
            title: civicPublicText(item.title, 72),
            outcome: retryAt ? 'retry' : 'observe',
            reason: civicPublicText(inquiry.reason, 160),
            problemId: id,
          });
        }
        notes.push([
          `**問題 #${id}　${civicPublicText(item.title, 72)}** — ${retryAt ? '調査を再試行' : '経過観察'}`,
          '理由　' + civicPublicText(inquiry.reason, 185),
          retryAt ? `再試行　<t:${Math.ceil(retryAt/1000)}:f> 以降` : '再点検　' + civicPublicText(inquiry.watch, 160),
        ].join('\n'));
        continue;
      }
      const existing = findCivicDuplicate(guildId, item, standing ? getCivicRestartAt(guildId) ?? 0 : 0);
      const requests = matchingRequests(
        item,
        candidates.filter((c) =>
          !used.has(c.proposal.id) &&
          (item.evidenceIds.includes(c.source.id) || !explicitRequests.has(c.source.id))
        ),
      );
      let proposal = requests[0]?.proposal;
      for (const { proposal: pending } of requests) {
        const fresh = getProposal(pending.id);
        if (
          !fresh || fresh.workflow_handler !== 'parliament_agenda' || fresh.revision !== pending.revision ||
          fresh.summary !== pending.summary || getCivicIssue(pending.id)
        ) throw new Error('相談の状態が変わりました。');
        used.add(pending.id);
        if (pending.id !== proposal?.id) {
          updateProposal(pending.id, {
            status: terminalForAgenda(latest),
            workflowEventType: 'civic.merged',
            workflowPayload: { proposalId: proposal?.id },
          });
        }
      }
      if (existing) {
        if (inquiry && existing.ended_at && !existing.proposal_id) saveProblem(guildId, inquiry, now,existing);
        else if (inquiry && problemFor(guildId,item)?.state==='retry') {
          saveProblem(guildId,{...inquiry,watch:'同じ事案の記録を追跡します。',reason:'既に扱った事案と確認できました。'},now);
        }
        civicEvent(existing, 'reconsidered', { evidence: item.evidenceIds, reason: item.reason }, now);
        if (proposal && proposal.id !== existing.proposal_id) {
          updateProposal(proposal.id, { status: terminalForAgenda(latest), workflowEventType: 'civic.duplicate' });
        }
        if (touchesConsultation(item)) {
          consultationFeedback.push({
            title: civicPublicText(item.title, 72),
            outcome: 'duplicate',
            reason: civicPublicText(item.reason, 140),
            issueId: existing.id,
          });
        }
        notes.push(`事案 #${existing.id} の続きとして検討　${civicPublicText(item.reason, 130)}`);
        continue;
      }
      if (
        proposal && ['operator_civic_request','plain_language_request'].includes(proposal.source) && !['maintain', 'guidance'].includes(item.decision) &&
        (item.decision !== 'amend' || String(item.targetLawId) !== proposal.target_id)
      ) {
        throw new Error('改正対象を指定した相談を別の法案に転用できません。');
      }
      const needsLaw = item.decision === 'enact' || item.decision === 'amend';
      if (!needsLaw && proposal) {
        updateProposal(proposal.id, {
          status: terminalForAgenda(latest),
          workflowEventType: 'civic.no_legislation',
        });
        proposal = undefined;
      }
      if (needsLaw && !proposal) {
        proposal = createProposal({
          guildId,
          source: 'civic_review',
          kind: 'law',
          proposerId: null,
          title: civicPublicText(item.title, 100),
          summary: civicPublicText(item.summary, 950),
          status: latest.rules.workflows.law.initial,
          constitutionId: latest.id,
          voteScope: 'all',
          stageStartedAt: now,
        });
      }
      const hash = proposal ? getWorkflowInstance('proposal', proposal.id)?.legal_snapshot_hash ?? null : null;
      const row = storeCivicIssue({
        guildId,
        day: day.day,
        item,
        sources,
        proposalId: proposal?.id ?? null,
        legalHash: hash,
        now,
      });
      if (inquiry) {
        saveProblem(guildId,inquiry,now,row);
        civicEvent(row,'independent_review',{ independent:inquiry.independent, followup:inquiry.followup },now);
      }
      if (proposal) proposals.push(proposal);
      if (touchesConsultation(item)) {
        consultationFeedback.push({
          title: civicPublicText(item.title, 72),
          outcome: item.decision,
          reason: civicPublicText(item.reason, 160),
          issueId: row.id,
        });
      }
      notes.push([
        `**事案 #${row.id}　${civicPublicText(item.title, 72)}** — ${decisionLabel[item.decision]}`,
        `理由: ${civicPublicText(item.reason, 170)}`,
        `別案: ${civicPublicText(item.alternatives, 140)}`,
        ...(inquiry ? ['再検証　' + civicPublicText(inquiry.reason, 160)] : []),
        `考慮: 被害 ${civicPublicText(item.criteria.harm, 48)} / 緊急性 ${civicPublicText(item.criteria.urgency, 42)} / 権利 ${civicPublicText(item.criteria.rights, 42)}`,
        `　　 法の不足 ${civicPublicText(item.criteria.legalGap, 42)} / 実行可能性 ${civicPublicText(item.criteria.feasibility, 42)} / 待機 ${civicPublicText(item.criteria.waiting, 42)}`,
      ].join('\n'));
      if (proposal && ['enact', 'amend'].includes(item.decision)) {
        drafting.push(`事案 #${row.id}　${civicPublicText(item.title, 72)}${item.decision === 'amend' ? `（対象法 #${item.targetLawId}）` : '（新設）'}`);
      }
    }
    if (standing) rescheduleUnanswered(guildId,input.due,now);
    if (input.autonomous) {
      consumeAutonomousSignals(guildId, input.signalIds ?? [], now);
      markAutonomousLegislativeRun(guildId, now);
    }
    const resumeOnly = day.day.includes(':resume-');
    for (const s of sources) {
      const reviewedDeskMsg = input.autonomous === true && !resumeOnly && consultationSourceIds.has(s.id) &&
        (!input.completedSourceIds || input.completedSourceIds.has(s.id));
      if (s.kind !== 'forum_issue' || (!reviewedDeskMsg && standing && !explicitRequests.has(s.id))) continue;
      const origin = getCivicSourceOrigin(guildId, s.id);
      if (origin?.originKey.startsWith(guildId + ':')) {
        markCivicForumThreadReviewed(guildId, origin.originKey.slice(guildId.length + 1), now);
      }
    }
    const remaining = candidates.filter(c=>!explicitRequests.has(c.source.id) && !used.has(c.proposal.id));
    const aiRequests = remaining.filter(c=>c.proposal.source.startsWith('institution:')).length;
    const unreviewed = sources.filter(s => {
      if (s.kind !== 'forum_issue' || explicitRequests.has(s.id)) return false;
      const key = getCivicSourceOrigin(guildId,s.id)?.originKey;
      return key?.startsWith(guildId+':') && db.prepare(`SELECT 1 FROM governance_civic_forum_intakes
        WHERE guild_id=? AND thread_id=? AND accepted=1 AND reviewed_at IS NULL`).get(guildId,key.slice(guildId.length+1));
    }).length;
    const sessionId = recordParliamentSession({
      guildId,
      constitutionId: latest.id,
      agendaCount: proposals.length,
      outcomes: result.issues.map(item => {
        const inquiry = input.inquiries.get(item);
        return { title:item.title, decision:inquiry?.watch ? inquiry.independent ? 'observe' : 'retry' : item.decision,
          reason:inquiry?.watch ? inquiry.reason + ' ' + inquiry.watch : item.reason };
      }),
      startedAt: now,
    });
    if (consultationFeedback.length) {
      queueConsultationFeedback(guildId, sessionId, consultationFeedback, now);
    }
    const minutes = [
      `## ${day.day.slice(0,10)} の${extraSessionRequestId ? '臨時国会' : resumeOnly ? '独立調査の再開' : day.day.includes(':standing-') ? '追加調査' : standing ? '定期点検' : '国会'}　直近${policy.recentDays}日を点検`,
      '**審査結果（議題ごとの判断）**',
      ...(notes.length ? notes : [`対象となる議題なし。${civicPublicText(result.noAgendaReason ?? '新たな議題は確認されませんでした。', 300)}`]),
      ...(standing && !resumeOnly && unreviewed ? [`未確認の公開相談　${unreviewed}件`] : []),
      ...(standing && !resumeOnly && aiRequests ? [`保留中のAI提案　${aiRequests}件`] : []),
      ...(standing && !resumeOnly && remaining.length>aiRequests ? [`保留中の提案　${remaining.length-aiRequests}件`] : []),
      '**起案対象（採決・成立ではありません）**',
      ...(drafting.length ? drafting : ['なし']),
      extraSessionRequestId
        ? 'この臨時会期の所見は通常の法案・公開討論・投票手続を変更しません。'
        : `次の${standing ? '定期' : ''}点検は日本時間の${civicHourLabel(policy.hourJst)}です。議会フォーラムでいつでも話題を出せます。`,
    ].join('\n\n');
    if (extraSessionRequestId) {
      if (!extraSessionAttempt) throw new Error('臨時国会の実行番号がありません。');
      completeCivicExtraRequest(day.guildId, extraSessionRequestId, extraSessionAttempt, sessionId, minutes, now);
    }
    else {
      completeCivicDay(day, sessionId, minutes);
      updateGovernanceGuild(guildId, {
        last_session_at: now,
        session_retry_after: null,
        session_failure_count: 0,
        session_last_error: null,
      });
    }
    writeAudit({
      guildId,
      actorType: 'ai',
      action: extraSessionRequestId ? 'parliament.extra_review' : resumeOnly ? 'parliament.inquiry_resume' : day.day.includes(':standing-') ? 'parliament.standing_review' : 'parliament.daily_review',
      targetType: 'guild',
      targetId: guildId,
      detail: {
        day: day.day,
        sessionId,
        ...(extraSessionRequestId ? { requestId: extraSessionRequestId } : {}),
        judgments: result.issues.map(item => {
          const inquiry = input.inquiries.get(item);
          return inquiry?.watch ? inquiry.independent ? 'observe' : 'retry' : item.decision;
        }),
        noAgendaReason: result.noAgendaReason,
      },
    });
    return proposals;
  })();
}

async function flushConsultationFeedback(guild: Guild, governance: GovernanceGuild): Promise<void> {
  const pending = pendingConsultationFeedback(guild.id);
  if (!pending.length) return;
  const deskId = consultationDesk(guild.id, governance.parliament_forum_id);
  if (!deskId) return;
  const desk = await guild.channels.fetch(deskId, { force: true, cache: false }).catch(() => null);
  if (!desk || !desk.isThread() || !('send' in desk) || desk.archived || desk.locked) return;
  const recent = await desk.messages.fetch({ limit: 50 }).catch(() => null);
  for (const row of pending) {
    const marker = `[相談確認 #${row.session_id}]`;
    const existing = recent
      ? [...recent.values()].find((m) => m.author.id === guild.client.user?.id && m.content.startsWith(`${marker}\n`))
      : undefined;
    if (existing) {
      markConsultationFeedbackPosted(row.session_id, existing.id, Date.now());
      continue;
    }
    let items: ConsultationFeedbackItem[] = [];
    try {
      items = JSON.parse(row.summary_json) as ConsultationFeedbackItem[];
    } catch {
      continue;
    }
    if (!items.length) continue;
    const lines = items.map((entry) => {
      const title = civicPublicText(entry.title, 72);
      const reason = civicPublicText(entry.reason, 140);
      const threadId = entry.issueId ? civicThreadForIssue(guild.id, entry.issueId) : null;
      const link = threadId ? `（[議論を開く](https://discord.com/channels/${guild.id}/${threadId})）` : '';
      if (entry.outcome === 'enact' || entry.outcome === 'amend') {
        return `・**${title}** → 議案を立てて審議を開始しました${link}`;
      }
      if (entry.outcome === 'duplicate') {
        return `・**${title}** → 既存の議論に統合しました${link}`;
      }
      if (entry.outcome === 'guidance') {
        return `・**${title}** → 案内・運用で対応します${link}：${reason}`;
      }
      if (entry.outcome === 'maintain') {
        return `・**${title}** → 現行ルールを維持します${link}：${reason}`;
      }
      return `・**${title}** → 引き続き確認します：${reason}`;
    });
    const content = [`${marker}`, '相談・提案の内容を確認しました。', '', ...lines].join('\n').slice(0, 1950);
    const posted = await desk.send({ content, allowedMentions: { parse: [] } });
    markConsultationFeedbackPosted(row.session_id, posted.id, Date.now());
  }
}

export async function flushCivicMinutes(guild: Guild, governance: GovernanceGuild): Promise<void> {
  const pending = unpublishedCivicMinutes(guild.id).map((row) => ({ ...row, extraId: null as string | null }))
    .concat(unpublishedCivicExtraMinutes(guild.id).map((row) => ({
      session_id: row.session_id, minutes: row.minutes, extraId: row.id,
    })))
    .sort((a, b) => a.session_id - b.session_id).slice(0, 5);
  if (pending.length) {
    const thread = await ensureGovernanceParliamentThread(guild, governance);
    for (const row of pending) {
      const marker = `${row.extraId ? '[臨時国会記録' : '[国会記録'} #${row.session_id}]`;
      const recent = await thread.messages.fetch({ limit: 100 });
      const previous = [...recent.values()].find((m) =>
        m.author.id === guild.client.user.id && m.content.startsWith(`${marker}\n`)
      );
      let content = `${marker}\n${row.minutes}`;
      content = content.replace(/事案 #(\d+)(?!\d)/g, (reference, rawId: string) => {
        const id = Number(rawId);
        const linked = civicThreadForIssue(guild.id, id);
        return linked
          ? `${reference} ([話し合い](https://discord.com/channels/${guild.id}/${linked}))`
          : reference;
      });
      const pages = splitCivicMinutes(content);
      const published = new Map<string, (typeof recent extends Map<unknown, infer T> ? T : never)>();
      for (const existing of recent.values()) {
        if (existing.author.id !== guild.client.user.id) continue;
        const key = existing.content.startsWith(`${marker}\n`)
          ? marker
          : existing.content.match(/^\[(?:臨時)?国会記録 #\d+\] 続き \d+/)?.[0];
        if (key) published.set(key, existing);
      }
      let root = previous;
      for (const [index, page] of pages.entries()) {
        const pageMarker = index === 0 ? marker : `${marker} 続き ${index + 1}`;
        const pageContent = index === 0 ? page : `${pageMarker}\n${page}`;
        const existing = published.get(pageMarker);
        const message = existing ?? await thread.send({ content: pageContent, allowedMentions: { parse: [] } });
        if (index === 0) root = message;
      }
      db.transaction(() => {
        if (root) {
          setParliamentSessionMinutes(row.session_id, root.id);
          if (row.extraId) noteCivicExtraMinutes(row.extraId, root.id);
          else noteCivicMinutes(row.session_id, root.id);
        }
      })();
    }
  }
  await flushConsultationFeedback(guild, governance).catch((error: unknown) =>
    console.error('相談への審査結果通知を再試行します。', error)
  );
}

function splitCivicMinutes(content: string): string[] {
  const blocks = content.split(/\n\n/);
  const pages: string[] = [];
  let page = '';
  for (const block of blocks) {
    const next = page ? `${page}\n\n${block}` : block;
    if (next.length <= 1850) {
      page = next;
      continue;
    }
    if (page) pages.push(page);
    page = block;
  }
  if (page) pages.push(page);
  return pages;
}

function lawVersions(laws: {id: number; content_hash: string}[]) {
  return sha256(canonicalJson(laws.map(l=>[l.id,l.content_hash]).sort()));
}

export async function runCivicSession(
  guild: Guild,
  governance: GovernanceGuild,
  constitution: ActiveConstitution,
  policy: CivicPolicy,
  now: number,
  process: (p: Proposal) => Promise<AgendaOutcome>,
  options: { extraSessionRequestId?: string; extraSessionAttempt?: number } = {},
): Promise<ParliamentSessionResult | null> {
  const extraSessionRequestId = options.extraSessionRequestId;
  if (governance.status !== 'active') return null;
  await flushCivicMinutes(guild, governance).catch((error: unknown) =>
    console.error('国会記録を再掲できませんでした。', error)
  );
  if (!extraSessionRequestId && governance.session_retry_after && governance.session_retry_after > now) return null;
  const standing = constitution.rules?.parliament.standingReview === true;
  const autonomous = isAutonomousLoop(constitution);
  const day = extraSessionRequestId
    ? { guildId: guild.id, day: new Date(now + 9 * 3_600_000).toISOString().slice(0, 10), dueAt: now, owner: extraSessionRequestId }
    : claimCivicDay(guild.id, now, policy) ?? (standing ? claimStandingReview(guild.id, now, policy, { autonomous }) : null);
  if (!day) return null;
  let proposals: Proposal[];
  try {
    for (const request of listPendingProposals(guild.id)) {
      if (
        ['operator_civic_request','plain_language_request'].includes(request.source) && request.workflow_handler === 'parliament_agenda' &&
        !getCivicIssue(request.id)
      ) closeSupersededRequest(request, now);
    }
    const open = constitution.rules?.parliament.openDiscussion === true;
    const restartAt = getCivicRestartAt(guild.id) ?? 0;
    const resumeOnly = day.day.includes(':resume-');
    if (standing) recoverIncompleteInquiries(guild.id,restartAt);
    const retries = standing ? dueRetries(guild.id,now,restartAt) : [];
    const due = standing && !resumeOnly ? dueProblems(guild.id, now, restartAt) : [];
    const waiting = pendingRequests(guild.id).filter(c => c.proposal.created_at >= restartAt);
    const candidates = open ? waiting : dailyCandidates(waiting, now);
    const collected = await collectCivicSources({ guild, governance, constitution, policy, now });
    const signalBatch = autonomous ? collectAutonomousSignalSources(guild.id, now) : { signalIds: [], sources: [] };
    const sources = [
      ...collected,
      ...signalBatch.sources.slice(0, Math.max(0, 500 - collected.length - candidates.length)),
      ...candidates.map(c=>c.source),
    ];
    const batches:CivicSource[][] = [];
    if (!resumeOnly && !open) batches.push(sources);
    else if (!resumeOnly) {
      // Bound individual AI calls, never the number of discussions. Include the
      // public record once and group distinct pending requests without truncation.
      // Under autonomousLoop, group up to 12 short consultation desk messages per batch
      // with current laws so related replies stay together without hitting model output timeouts.
      const context=collected.filter(s=>s.kind!=='forum_issue').concat(signalBatch.sources);
      const lawContext=context.filter(s=>s.kind==='current_law');
      const leads=sources.filter(s=>s.kind==='forum_issue');
      const baseSize = autonomous ? 12 : constitution.policy.legislation.agendaLimit;
      const size=Math.min(baseSize,500-context.length);
      if(size<1) throw Error('議会の資料を分割できません。');
      for(let i=0;i<leads.length || !i;i+=size)
        batches.push([...(i===0 ? context : autonomous ? lawContext : []),...leads.slice(i,i+size)]);
    }
    const laws = listLaws(guild.id, { activeOnly: true, limit: 10000 }).filter((law) => law.effective_at <= now);
    const previousDecisions = listCivicIssues(guild.id, 40)
      .filter((row) => row.created_at >= restartAt && (!row.ended_at || row.ended_at >= now - policy.recentDays * 86_400_000))
      .map((row) => {
        const item = issueDecision(row);
        return {
          title: civicPublicText(item.title, 100),
          decision: item.decision,
          targetLawId: item.targetLawId,
          reason: civicPublicText(item.reason, 240),
          conclusion: row.conclusion,
        };
      });
    const result:DailyCivicReview={issues:[],noAgendaReason:null};
    const inquiries = new Map<CivicIssueDecision,InquiryResult>();
    const investigate = async (queue:CivicIssueDecision[],input:DailyCivicReviewInput) => {
      const checked = new Map<CivicIssueDecision,InquiryResult>();
      // The provider also enforces its global limit. Preserve input order and
      // isolate any incomplete inquiry from other, unrelated problems.
      let next = 0;
      await Promise.all(Array.from({length:Math.min(3,queue.length)},async()=>{
        while (next < queue.length) {
          const item = queue[next++]!;
          try {
            const inquiry = await investigateCivicIssue(item,input,request=>reviewCivicProblem(input,request));
            const prior = problemFor(guild.id,item);
            if (prior && (item.decision==='enact' || item.decision==='amend') &&
              repeatsProposedEvidence(prior,item)) {
              inquiry.watch = '既に検討した案です。別の資料や新たな法令を確認したときに再調査します。';
            }
            checked.set(item,inquiry);
          } catch(error) {
            console.error('立法の独立調査を保留しました。',guild.id,error instanceof Error ? error.name : 'error');
            const reason = error instanceof Error && error.message==='調査対象と根拠の対応を確認できません。'
              ? '独立調査が参照した資料を照合できませんでした。'
              : '独立調査の回答を検証できませんでした。';
            checked.set(item,{item,independent:null,followup:null,reason,watch:'資料を再確認し、独立調査を再試行します。'});
          }
        }
      }));
      for (const item of queue) {
        const entry = checked.get(item)!;
        inquiries.set(item,entry);
        result.issues.push(item);
      }
    };
    const missing: typeof retries = [];
    const retryQueue: CivicIssueDecision[] = [];
    const lawIds=new Set(laws.map(l=>l.id));
    const reserved = new Set(retries.map(p=>p.id));
    for (const prior of retries) {
      const item=retryItem(prior,sources,lawIds);
      if (item) retryQueue.push(item);
      else missing.push(prior);
    }
    // Retrying an incomplete step must not require a second nomination or a public
    // vote. The independent reviewer receives only the subject and current sources.
    if (retryQueue.length) await investigate(retryQueue,{
      guildId:guild.id,constitution,sources,activeLaws:laws,limit:null,
    });
    let completedBatches = 0;
    const completedBatchSourceIds = new Set<string>();
    for (const batch of batches) {
      const input = {
        guildId:guild.id, constitution, sources:batch, activeLaws:laws, previousDecisions,
        dueQuestions: due.map(p=>({ title:p.title, check:p.reopen_when })),
        limit:open ? null : constitution.policy.legislation.agendaLimit,
      };
      let review: DailyCivicReview;
      try {
        review = await reviewDailyCivicIssues(input);
      } catch (error) {
        if (autonomous && completedBatches > 0) {
          console.error(`Batch ${completedBatches + 1}/${batches.length} failed in ${guild.id}; committing ${completedBatches} completed batch(es):`, error);
          break;
        }
        throw error;
      }
      for (const promoted of input.sources) {
        if (!sources.some((existing) => existing.id === promoted.id)) sources.push(promoted);
      }
      if (!standing) result.issues.push(...review.issues);
      else {
        const queue = review.issues.filter(item=>{
          const prior = problemFor(guild.id,item);
          return (!prior || !reserved.has(prior.id)) && problemNeedsReview(prior,item,now);
        });
        await investigate(queue,input);
        for (const promoted of input.sources) {
          if (!sources.some((existing) => existing.id === promoted.id)) sources.push(promoted);
        }
      }
      completedBatches++;
      for (const s of batch) completedBatchSourceIds.add(s.id);
      result.noAgendaReason ??= review.noAgendaReason;
      for(const entry of review.issues) previousDecisions.push({
        title:entry.title,decision:entry.decision,targetLawId:entry.targetLawId,reason:civicPublicText(entry.reason,240),conclusion:null,
      });
    }
    const citedPublicIds = new Set(
      result.issues.flatMap((entry) => entry.evidenceIds).filter((id) => /^c[0-9a-f]{24}$/.test(id)),
    );
    if (citedPublicIds.size) {
      const preCollected = new Set(collected.map((s) => s.id));
      const dynamicallyPromoted = [...citedPublicIds].filter((id) => !preCollected.has(id));
      if (dynamicallyPromoted.length) {
        const verifiedLive = await verifyLivePublicCivicSources(guild, governance, dynamicallyPromoted);
        for (const item of result.issues) {
          if (item.evidenceIds.some((id) => dynamicallyPromoted.includes(id) && !verifiedLive.has(id))) {
            inquiries.set(item, {
              item,
              independent: null,
              followup: null,
              reason: '調査中に参照した公開投稿が削除または非公開されたため、判断を保留しました。',
              watch: '現在の公開資料を再確認し、調査を再試行します。',
            });
          }
        }
      }
    }
    if(result.issues.length) result.noAgendaReason=null;
    else result.noAgendaReason ??= '進行中または経過観察中で、新たに扱う資料はありません。';
    proposals = recordDay({
      day, constitution, policy, now, result, sources, candidates, extraSessionRequestId,
      signalIds: signalBatch.signalIds, autonomous, completedSourceIds: completedBatchSourceIds,
      inquiries, due, retries, missing, lawHash: lawVersions(laws), extraSessionAttempt: options.extraSessionAttempt,
    });
  } catch (error) {
    if (!extraSessionRequestId) releaseCivicDay(day);
    throw error;
  }
  await syncFeedback(guild, governance, policy, now).catch(error => console.error('意見交換の同期に失敗',error));
  if (autonomous) {
    for (let i = 0; i < proposals.length; i++) {
      try {
        proposals[i] = await ensureCivicPost(guild, governance, proposals[i]!, now);
      } catch (error) {
        console.error(`議案 #${proposals[i]!.id} の先行公示を再試行します。`, error);
      }
    }
    await flushCivicMinutes(guild, governance).catch((error: unknown) =>
      console.error('国会記録の先行公示を再試行します。', error)
    );
  }
  const outcomes = await parallelIssues<AgendaOutcome>(proposals, async proposal => {
    try {
      return await process(proposal);
    } catch (error) {
      const { retryPatch } = await import('./service.js');
      updateProposal(proposal.id, retryPatch(getProposal(proposal.id), error));
      console.error(`事案 #${proposal.id} の続きは保存した段階から再開します。`, error);
      return { proposalId: proposal.id, title: proposal.title, decision: 'error' };
    }
  });
  await flushCivicMinutes(guild, governance).catch((error: unknown) =>
    console.error('国会記録の公示を再試行します。', error)
  );
  return { agendaCount: proposals.length, waiting: pendingRequests(guild.id).length, outcomes };
}
