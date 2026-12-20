import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const directory = mkdtempSync(join(tmpdir(), 'sakana-seat-evidence-'));
process.env.DATABASE_PATH = join(directory, 'governance.sqlite');
process.env.ARCHIVE_DB_PATH = join(directory, 'archive.sqlite');
process.env.MEMORY_DB_PATH = join(directory, 'memory.sqlite');
process.env.MEMORY_EMBEDDINGS = '0';
process.env.OPENROUTER_API_KEY = 'check';
try {
  const { db } = await import('../src/db.js');
  const gov = await import('../src/governance/db.js');
  const { canonicalJson, sha256 } = await import('../src/governance/policy.js');
  const seat = await import('../src/governance/civic-seat-evidence.js');
  const at = Date.now();
  const provisions = { articles: [], offenses: [], sanctionDefinitions: [], governance: [] };
  const lawText = 'fixture law';
  const lawHash = sha256(`${lawText}\n${canonicalJson(provisions)}`);
  const lawId = Number(
    db.prepare(`INSERT INTO governance_laws
    (guild_id,proposal_id,code,title,text,provisions_json,content_hash,constitution_id,status,effective_at,version)
    VALUES ('g',1,'L','law',?,?,?,?, 'active',?,1)`).run(
      lawText,
      canonicalJson(provisions),
      lawHash,
      1,
      at - 10000,
    ).lastInsertRowid,
  );
  const caseId = Number(
    db.prepare(`INSERT INTO governance_cases
    (guild_id,kind,reporter_id,accused_id,law_id,offense_code,summary,status,alleged_at,created_at,updated_at)
    VALUES ('g','criminal','reporter','accused',?,'O','case','trial',?,?,?)`)
      .run(lawId, at - 5000, at, at).lastInsertRowid,
  );
  const law = gov.getLaw(lawId);
  assert.ok(law);
  const disclosed = gov.addCaseEvidence({
    caseId,
    submittedBy: 'reporter',
    content: 'public exhibit',
    messageId: 'm1',
    channelId: 'c',
    authorId: 'accused',
    occurredAt: at - 5000,
    conversation: { secret: 'not an exhibit' },
  });
  gov.markEvidenceDisclosed(disclosed, at - 1000);
  const hidden = gov.addCaseEvidence({
    caseId,
    submittedBy: 'reporter',
    content: 'undisclosed exhibit',
    messageId: 'm2',
    channelId: 'c',
    authorId: 'accused',
    occurredAt: at - 5000,
  });
  const file = seat.acquireCivicSeatEvidence(caseId, 'trial', law);
  assert.deepEqual(file.evidence.map((row) => row.id), [disclosed]);
  assert.equal(file.evidence[0].conversation_json, null);
  const policeFile = seat.acquireCivicSeatEvidence(caseId, 'police', law);
  assert.deepEqual(policeFile.evidence.map((row) => row.id), [disclosed, hidden]);
  assert.ok(policeFile.evidence.every((row) => row.disclosed_at === null));
  const decision = (panelId, evidenceIds) => ({
    caseId,
    panelId,
    phase: 'trial',
    seat: 1,
    model: 'fixture',
    verdict: 'responsible',
    lawId,
    offenseCode: 'O',
    evidenceIds,
    reasons: ['checked'],
    inputHash: 'input-' + panelId,
    output: { verdict: 'responsible', lawId, offenseCode: 'O', evidenceIds, reasons: ['checked'] },
  });
  assert.throws(() => seat.recordCivicSeatDecision(file, decision('hidden', [hidden])), /取得していない/);
  assert.equal(gov.listCaseDecisions(caseId).length, 0);
  seat.recordCivicSeatDecision(file, decision('valid', [disclosed]));
  seat.verifyCivicSeatEvidence(gov.getCase(caseId), 'trial', 'valid', 1, gov.listCaseDecisions(caseId)[0]);
  seat.recordCivicSeatDecision(policeFile, { ...decision('police', [hidden]), phase: 'police' });
  gov.markEvidenceDisclosed(hidden, at);
  const police = gov.listCaseDecisions(caseId, 'police')[0];
  seat.verifyCivicSeatEvidence(gov.getCase(caseId), 'police', 'police', 1, police);
  const stale = seat.acquireCivicSeatEvidence(caseId, 'trial', law);
  db.prepare('UPDATE governance_case_evidence SET content=?, content_hash=? WHERE id=?')
    .run('changed', sha256('changed'), disclosed);
  assert.throws(() => seat.recordCivicSeatDecision(stale, decision('stale', [disclosed])), /取得後に変わりました/);
  assert.throws(
    () => seat.verifyCivicSeatEvidence(gov.getCase(caseId), 'trial', 'valid', 1, gov.listCaseDecisions(caseId)[0]),
    /取得後に変更されました/,
  );
  gov.recordCaseDecision(decision('unread', [disclosed]));
  assert.throws(
    () =>
      seat.verifyCivicSeatEvidence(
        gov.getCase(caseId),
        'trial',
        'unread',
        1,
        gov.listCaseDecisions(caseId).find((row) => row.panel_id === 'unread'),
      ),
    /独立取得記録が対応しません/,
  );
  console.log('civic seat evidence: independent reads, disclosure, atomic record, stale check ok');
} finally {
  rmSync(directory, { recursive: true, force: true });
}
