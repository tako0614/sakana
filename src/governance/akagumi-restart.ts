import { db } from '../db.js';
import { setCivicRestartAt } from './civic-sources.js';
import { civicEvent, finishCivicIssue } from './civic-store.js';
import {
  getActiveConstitution,
  getConstitution,
  getGovernanceGuild,
  getLaw,
  getWorkflowInstance,
  listLaws,
  listPendingProposals,
  registerSanctionDefinitions,
  updateGovernanceGuild,
  updateProposal,
  writeAudit,
} from './db.js';
import { AKAGUMI_GUILD_ID } from './akagumi-laws.js';
import type { BootstrapDocuments } from './config.js';
import { compileConstitution } from './rules.js';
import { canonicalJson, sha256 } from './policy.js';

export interface RestartAkagumiInput {
  documents: BootstrapDocuments;
  expectedConstitutionId: number;
  expectedLawIds: readonly number[];
  expectedPendingIds: readonly number[];
  now: number;
  actorId: string;
}

export interface AkagumiRestartResult {
  constitutionId: number;
  lawIds: number[];
  endedProposalIds: number[];
  restartedAt: number;
}

const listIds = (values: readonly number[]): number[] => [...values].map(Number).sort((a, b) => a - b);

/** Atomically end the prior legal period and install the owner-authorized shadow restart. */
const restartAkagumiTransaction = db.transaction((input: RestartAkagumiInput): AkagumiRestartResult => {
  if (!input || !input.documents || !Array.isArray(input.documents.laws) || !input.documents.laws.length) {
    throw new Error('再出発に必要な憲法と組織法がありません。');
  }
  if (!Number.isSafeInteger(input.now) || input.now < 0 || !String(input.actorId ?? '').trim()) {
    throw new Error('再出発の実行者または時刻が不正です。');
  }
  if (!Number.isSafeInteger(input.expectedConstitutionId) ||
    input.expectedLawIds.some((id) => !Number.isSafeInteger(id)) ||
    input.expectedPendingIds.some((id) => !Number.isSafeInteger(id))) {
    throw new Error('再出発前の法令・議案確認値が不正です。');
  }

  const guildId = AKAGUMI_GUILD_ID;
  const guild = getGovernanceGuild(guildId);
  if (!guild) throw new Error('Akagumiの統治設定がありません。');
  if (Number(guild.active_constitution_id) !== input.expectedConstitutionId) {
    throw new Error('再出発の確認後に現行憲法が変わりました。');
  }
  const current = getActiveConstitution(guildId);
  if (!current || current.id !== input.expectedConstitutionId) throw new Error('現行憲法を確認できません。');
  if (current.rules?.recovery) throw new Error('現行法体系が修復中のため再出発できません。');

  const oldLaws = listLaws(guildId, { activeOnly: true, limit: 10000 });
  if (canonicalJson(listIds(oldLaws.map((law) => law.id))) !== canonicalJson(listIds(input.expectedLawIds))) {
    throw new Error('再出発の確認後に現行法令が変わりました。');
  }

  const pending = listPendingProposals(guildId);
  const pendingIds = listIds(pending.map((proposal) => proposal.id));
  if (canonicalJson(pendingIds) !== canonicalJson(listIds(input.expectedPendingIds))) {
    throw new Error('再出発の確認後に未終了議案が変わりました。');
  }
  if (pending.some((proposal) => proposal.workflow_handler === 'public_vote')) {
    throw new Error('公開投票中の議案があるため再出発できません。');
  }

  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='governance_civic_ballots'").get() &&
    db.prepare("SELECT 1 FROM governance_civic_ballots WHERE guild_id=? AND status IN ('preparing','posting','open','blocked') LIMIT 1").get(guildId)) {
    throw Error('公開投票中の採決があります。');
  }
  if (db.prepare("SELECT 1 FROM governance_civic_extra_sessions WHERE guild_id=? AND status IN ('running','pending') AND expires_at>?").get(guildId,input.now)) {
    throw Error('臨時調査が進行中です。');
  }
  const openCase = db.prepare<[string], { id: number }>(`
    SELECT c.id FROM governance_cases c
    LEFT JOIN governance_workflow_instances w ON w.subject_type='case' AND w.subject_id=CAST(c.id AS TEXT)
    WHERE c.guild_id=? AND (c.finalized_at IS NULL OR w.status='active') LIMIT 1
  `).get(guildId);
  if (openCase) throw new Error(`係争中の事件 #${openCase.id} があるため再出発できません。`);

  const executingSanction = db.prepare<[string, string], { id: number }>(`
    SELECT s.id FROM governance_sanctions s
    WHERE s.guild_id=? AND s.status IN ('queued','executing','applying','active')
    UNION ALL
    SELECT o.id FROM governance_outbox o
    WHERE o.guild_id=? AND o.action_type='sanction_execute' AND o.status IN ('pending','running','error')
    LIMIT 1
  `).get(guildId, guildId);
  if (executingSanction) throw new Error('執行中または実行待ちの処分があるため再出発できません。');

  const activeRestriction = db.prepare<[string, number, string, number], { id: number }>(`
    SELECT id FROM governance_active_restrictions WHERE guild_id=? AND status='active' AND ends_at>?
    UNION ALL
    SELECT d.id FROM governance_detentions d WHERE d.guild_id=? AND d.status='active' AND d.ends_at>?
    LIMIT 1
  `).get(guildId, input.now, guildId, input.now);
  if (activeRestriction) throw new Error('期間中の処分があるため再出発できません。');

  const activeJudgment = db.prepare<[string], { case_id: number }>(`
    SELECT case_id FROM governance_civic_judgments WHERE guild_id=? AND state IN ('applying','active','suspended') LIMIT 1
  `).get(guildId);
  if (activeJudgment) throw new Error('執行中または有効期間中の裁判処分があるため再出発できません。');

  const activeCustody = db.prepare<[string], { case_id: number }>(`
    SELECT case_id FROM civic_preservations WHERE guild_id=? AND state IN ('applying','active','releasing') LIMIT 1
  `).get(guildId);
  if (activeCustody) throw new Error('継続中の身柄処分があるため再出発できません。');

  const interimProtection = db.prepare<[string, number], { id: number }>(`
    SELECT id FROM governance_interim_protections WHERE guild_id=? AND status='active' AND ends_at>?
    LIMIT 1
  `).get(guildId, input.now);
  if (interimProtection) throw new Error('有効期間中の暫定処分があるため再出発できません。');

  const compiled = compileConstitution({ content: input.documents.constitution, laws: input.documents.laws });
  if (!compiled.policy || canonicalJson(compiled.policy) !== canonicalJson(input.documents.policy)) {
    throw new Error('再出発文書の憲法と組織法の組が検証できません。');
  }
  if (input.documents.constitution !== current.content ||
    !compiled.rules || compiled.rules.$schema !== 'sakana.legal-system/v2' || !compiled.rules.parliament.standingReview ||
    compiled.rules.parliament.civic?.observerRoleId !== '1255803402898898964') {
    throw Error('現行憲法の保障、常設調査または投票対象を確認できません。');
  }
  const activeCodes = new Set<string>();
  for (const law of input.documents.laws) {
    if (!law.code || activeCodes.has(law.code)) throw new Error('再出発法令のコードが重複しています。');
    activeCodes.add(law.code);
  }

  if (canonicalJson([...activeCodes].sort()) !== canonicalJson(oldLaws.map(l=>l.code).sort())) {
    throw Error('再出発前後で法令の構成が異なります。');
  }
  // Each prior proposal receives its own legal terminal event. The event records
  // administrative re-establishment, not an AI rejection or a public vote.
  for (const proposal of pending) {
    const instance = getWorkflowInstance('proposal', proposal.id);
    if (!instance || instance.status === 'completed') throw Error('旧議案の手続を確認できません。');
    const proposalConstitution = getConstitution(instance.constitution_id);
    const workflowKey = proposal.kind === 'amendment' ? 'constitutionalAmendment' : 'law';
    const rejected = proposalConstitution?.rules?.workflows?.[workflowKey]?.states?.rejected;
    if (!rejected || rejected.handler !== 'terminal') {
      throw new Error(`議案 #${proposal.id} に合法な再設立終了先がありません。`);
    }
    updateProposal(proposal.id, {
      status: 'rejected',
      stage_ends_at: null, retry_after: null, last_error: null,
      workflowEventType: 'akagumi.owner_restart.proposal_ended',
      workflowPayload: {
        reason: 'owner_authorized_reestablishment',
        recordedAt: input.now,
        aiReviewOutcome: null,
        publicVoteOutcome: null,
      },
      workflowIdempotencyKey: `akagumi-owner-restart:${input.now}:${proposal.id}`,
    });
  }

  db.prepare("UPDATE governance_laws SET status='superseded', ended_at=? WHERE guild_id=? AND status='active'")
    .run(input.now, guildId);
  db.prepare("UPDATE governance_constitutions SET status='superseded' WHERE guild_id=? AND status='active'")
    .run(guildId);

  const nextVersion = db.prepare<[string], { version: number }>(
    'SELECT COALESCE(MAX(version),0)+1 AS version FROM governance_constitutions WHERE guild_id=?',
  ).get(guildId)!.version;
  const insertedConstitution = db.prepare(`
    INSERT INTO governance_constitutions
      (guild_id,version,content,policy_json,content_hash,policy_hash,status,enacted_by,enacted_at,
       source_format,rules_json,rules_hash,compiler_version)
    VALUES (?,?,?,?,?,?,'active',?,?,?,?,?,?)
  `).run(
    guildId,
    nextVersion,
    input.documents.constitution,
    canonicalJson(compiled.policy),
    sha256(input.documents.constitution),
    sha256(canonicalJson(compiled.policy)),
    input.actorId,
    input.now,
    compiled.sourceFormat,
    canonicalJson(compiled.rules),
    compiled.rulesHash,
    compiled.compilerVersion,
  );
  const constitutionId = Number(insertedConstitution.lastInsertRowid);

  // This source/status explicitly identifies an owner restart. It is not a
  // passed proposal: no ballot, deliberation, or adoption result is fabricated.
  const restartRecord = db.prepare(`
    INSERT INTO governance_proposals
      (guild_id,kind,source,title,summary,body_json,status,proposer_id,constitution_id,vote_scope,created_at,updated_at)
    VALUES (?,'amendment','owner_restart',?,?,?,'enacted',?,?, 'none',?,?)
  `).run(
    guildId,
    '憲法と初期法令の整備',
    '管理者の指示で憲法と初期法令を整備。採決・AI採択の記録ではない。',
    canonicalJson({ source: 'owner_restart', constitutionHash: sha256(input.documents.constitution), lawCodes: [...activeCodes] }),
    input.actorId,
    constitutionId,
    input.now,
    input.now,
  );
  const restartProposalId = Number(restartRecord.lastInsertRowid);
  db.prepare('UPDATE governance_constitutions SET proposal_id=? WHERE id=?').run(restartProposalId, constitutionId);

  updateGovernanceGuild(guildId, {
    active_constitution_id: constitutionId,
    enforcement_mode: 'shadow',
    status: 'active',
  });

  const insertLaw = db.prepare(`
    INSERT INTO governance_laws
      (guild_id,proposal_id,code,title,text,provisions_json,content_hash,constitution_id,
       status,effective_at,enacted_at,root_law_id,supersedes_law_id,version)
    VALUES (?,?,?,?,?,?,?,?,'active',?,?,?,?,?)
  `);
  const foundingRecord = db.prepare(`INSERT INTO governance_proposals
    (guild_id,kind,source,title,summary,body_json,status,proposer_id,constitution_id,vote_scope,created_at,updated_at)
    VALUES (?,'law','founding',?,?,?,'enacted',?,?,'none',?,?)`);
  const lawIds: number[] = [];
  for (const law of input.documents.laws) {
    const record = foundingRecord.run(guildId,law.title,law.summary,canonicalJson(law),
      input.actorId,constitutionId,input.now,input.now);
    const prior = oldLaws.find(old => old.code === law.code)!;
    const result = insertLaw.run(
      guildId,
      Number(record.lastInsertRowid),
      law.code,
      law.title,
      law.text,
      canonicalJson(law.provisions),
      sha256(`${law.text}\n${canonicalJson(law.provisions)}`),
      constitutionId,
      input.now,
      input.now,
      prior.root_law_id ?? prior.id, prior.id, (prior.version ?? 1) + 1,
    );
    const lawId = Number(result.lastInsertRowid);
    const createdLaw = getLaw(lawId);
    if (!createdLaw) throw new Error('再出発法令を保存できません。');
    registerSanctionDefinitions(createdLaw);
    lawIds.push(lawId);
  }

  const openIssues = db.prepare<[string], { id: number; proposal_id: number | null }>(`
    SELECT id,proposal_id FROM governance_civic_issues WHERE guild_id=? AND ended_at IS NULL ORDER BY id
  `).all(guildId);
  for (const issue of openIssues) {
    const detail = { conclusion: 'owner_restart', recordedAt: input.now, voteOutcome: null };
    if (issue.proposal_id !== null) {
      finishCivicIssue(issue.proposal_id, 'owner_restart', input.now);
    } else {
      const changed = db.prepare(`UPDATE governance_civic_issues SET ended_at=?,conclusion='owner_restart'
        WHERE guild_id=? AND id=? AND ended_at IS NULL`).run(input.now, guildId, issue.id);
      if (changed.changes) civicEvent({ id: issue.id, guild_id: guildId }, 'closed', detail, input.now);
    }
  }

  if (listPendingProposals(guildId).length || pending.some(p=>getWorkflowInstance('proposal',p.id)?.status!=='completed')) {
    throw Error('議案の終了を確認できません。');
  }
  setCivicRestartAt(guildId, input.now);
  writeAudit({
    guildId,
    actorType: 'operator',
    actorId: input.actorId,
    action: 'governance.owner_restart',
    targetType: 'constitution',
    targetId: constitutionId,
    detail: {
      source: 'owner_restart',
      restartProposalId,
      endedProposalIds: pendingIds,
      previousConstitutionId: current.id,
      previousLawIds: oldLaws.map((law) => law.id),
      lawIds,
      contentHash: sha256(input.documents.constitution),
      enforcementMode: 'shadow',
      voteOutcome: null,
    },
  });

  return { constitutionId, lawIds, endedProposalIds: pendingIds, restartedAt: input.now };
});

/** The transaction uses BEGIN IMMEDIATE so stale preflight data cannot race a concurrent writer. */
export function restartAkagumi(input: RestartAkagumiInput): AkagumiRestartResult {
  return restartAkagumiTransaction.immediate(input);
}
