import { db } from '../db.js';
import {
  type CaseDecisionInput,
  getCase,
  lawForCase,
  listCaseEvidence,
  listCurrentCaseSubmissions,
  recordCaseDecision,
} from './db.js';
import { canonicalJson, sha256 } from './policy.js';
import type { CaseDecision, CaseEvidenceRow, CaseRecord, CaseSubmissionRow, Law } from './types.js';

export interface CivicSeatCaseFile {
  caseId: number;
  guildId: string;
  accusedId: string | null;
  offenseCode: string | null;
  allegedAt: number | null;
  summary: string;
  caseProcedureVersion: number;
  caseHash: string;
  phase: string;
  acquiredAt: number;
  lawId: number;
  lawVersion: number;
  lawHash: string;
  lawTextHash: string;
  evidence: CaseEvidenceRow[];
  submissions: CaseSubmissionRow[];
  fileHash: string;
}
interface Receipt {
  case_id: number;
  panel_id: string;
  phase: string;
  seat: number;
  acquired_at: number;
  case_procedure_version: number;
  case_hash: string;
  law_id: number;
  law_version: number;
  law_hash: string;
  law_text_hash: string;
  file_hash: string;
  file_json: string;
  input_hash: string;
  cited_ids_json: string;
}
db.exec(`CREATE TABLE IF NOT EXISTS civic_seat_case_reads (
  case_id INTEGER NOT NULL, panel_id TEXT NOT NULL, phase TEXT NOT NULL, seat INTEGER NOT NULL,
  acquired_at INTEGER NOT NULL, law_id INTEGER NOT NULL, law_version INTEGER NOT NULL,
  case_procedure_version INTEGER NOT NULL, case_hash TEXT NOT NULL,
  law_hash TEXT NOT NULL, law_text_hash TEXT NOT NULL, file_hash TEXT NOT NULL,
  file_json TEXT NOT NULL, input_hash TEXT NOT NULL, cited_ids_json TEXT NOT NULL,
  PRIMARY KEY(panel_id,seat));`);
function ensure(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(`司法席の証拠取得を確認できません。${message}`);
}
const textHash = (law: Law) => sha256(canonicalJson([law.text, law.provisions]));
const caseHash = (record: CaseRecord) =>
  sha256(canonicalJson([
    record.id,
    record.guild_id,
    record.accused_id,
    record.offense_code,
    record.law_id,
    record.constitution_id,
    record.procedure_version,
    record.summary,
    record.alleged_at,
  ]));
const visibleEvidence = (caseId: number, phase: string, at: number) =>
  listCaseEvidence(caseId)
    .filter((row) => phase === 'police' || (row.disclosed_at !== null && row.disclosed_at <= at))
    // Context text can include an undisclosed third-party statement. It is not a case exhibit.
    .map((row) => ({
      ...row,
      conversation_json: null,
      // A police exhibit can be disclosed after referral. Disclosure is not a
      // change to what the police seat read at its earlier review.
      disclosed_at: phase === 'police' ? null : row.disclosed_at,
    }));
function content(file: Omit<CivicSeatCaseFile, 'fileHash'>) {
  return {
    caseId: file.caseId,
    guildId: file.guildId,
    accusedId: file.accusedId,
    offenseCode: file.offenseCode,
    allegedAt: file.allegedAt,
    summary: file.summary,
    caseProcedureVersion: file.caseProcedureVersion,
    caseHash: file.caseHash,
    phase: file.phase,
    acquiredAt: file.acquiredAt,
    lawId: file.lawId,
    lawVersion: file.lawVersion,
    lawHash: file.lawHash,
    lawTextHash: file.lawTextHash,
    evidence: file.evidence,
    submissions: file.submissions,
  };
}
function checkFile(file: CivicSeatCaseFile) {
  ensure(file.fileHash === sha256(canonicalJson(content(file))), '取得記録のhashが一致しません。');
  ensure(
    file.evidence.every((row) =>
      row.case_id === file.caseId && row.content_hash === sha256(row.content) &&
      (file.phase === 'police' || (row.disclosed_at !== null && row.disclosed_at <= file.acquiredAt))
    ),
    '未開示または破損した証拠が含まれています。',
  );
  ensure(
    file.submissions.every((row) =>
      row.case_id === file.caseId && row.content_hash === sha256(row.content) &&
      row.superseded_at === null
    ),
    '答弁の取得記録が破損しています。',
  );
}

/** Independent DB read for one seat. This is not a model tool call. */
export function acquireCivicSeatEvidence(caseId: number, phase: string, expectedLaw: Law): CivicSeatCaseFile {
  const record = getCase(caseId);
  ensure(record, '事件がありません。');
  const law = lawForCase(record);
  ensure(
    law.id === expectedLaw.id && law.version === expectedLaw.version &&
      law.content_hash === expectedLaw.content_hash && textHash(law) === textHash(expectedLaw),
    '適用法の版が変わりました。',
  );
  const acquiredAt = Date.now();
  const base = {
    caseId,
    guildId: record.guild_id,
    accusedId: record.accused_id,
    offenseCode: record.offense_code,
    allegedAt: record.alleged_at,
    summary: record.summary,
    caseProcedureVersion: record.procedure_version,
    caseHash: caseHash(record),
    phase,
    acquiredAt,
    lawId: law.id,
    lawVersion: law.version,
    lawHash: law.content_hash,
    lawTextHash: textHash(law),
    evidence: visibleEvidence(caseId, phase, acquiredAt),
    submissions: listCurrentCaseSubmissions(caseId),
  };
  const file = { ...base, fileHash: sha256(canonicalJson(base)) };
  checkFile(file);
  return file;
}

/** Save the decision and its case-file read in one transaction. */
export const recordCivicSeatDecision = db.transaction(
  (file: CivicSeatCaseFile, input: CaseDecisionInput): void => {
    checkFile(file);
    ensure(
      input.caseId === file.caseId && input.phase === file.phase && input.lawId === file.lawId &&
        input.offenseCode === file.offenseCode,
      '判断対象が取得記録と一致しません。',
    );
    const current = getCase(file.caseId);
    ensure(
      current && current.guild_id === file.guildId && current.accused_id === file.accusedId &&
        current.offense_code === file.offenseCode && current.alleged_at === file.allegedAt &&
        current.summary === file.summary &&
        current.procedure_version === file.caseProcedureVersion && caseHash(current) === file.caseHash,
      '事件が取得後に変わりました。',
    );
    const law = lawForCase(current);
    ensure(
      law.id === file.lawId && law.version === file.lawVersion &&
        law.content_hash === file.lawHash && textHash(law) === file.lawTextHash,
      '適用法が取得後に変わりました。',
    );
    ensure(
      canonicalJson(visibleEvidence(file.caseId, file.phase, Date.now())) === canonicalJson(file.evidence) &&
        canonicalJson(listCurrentCaseSubmissions(file.caseId)) === canonicalJson(file.submissions),
      '事件ファイルが取得後に変わりました。',
    );
    const cited = Array.isArray(input.evidenceIds) ? input.evidenceIds : [];
    ensure(
      cited.every((id) => Number.isSafeInteger(id) && file.evidence.some((row) => row.id === id)),
      '席が取得していない証拠を引用しました。',
    );
    recordCaseDecision(input);
    db.prepare(`INSERT INTO civic_seat_case_reads
    (case_id,panel_id,phase,seat,acquired_at,case_procedure_version,case_hash,
     law_id,law_version,law_hash,law_text_hash,file_hash,file_json,input_hash,cited_ids_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      file.caseId,
      input.panelId,
      file.phase,
      input.seat,
      file.acquiredAt,
      file.caseProcedureVersion,
      file.caseHash,
      file.lawId,
      file.lawVersion,
      file.lawHash,
      file.lawTextHash,
      file.fileHash,
      canonicalJson(content(file)),
      input.inputHash,
      canonicalJson(cited),
    );
  },
);

/** Recheck every cited record before its vote contributes to a civic judgment. */
export function verifyCivicSeatEvidence(
  record: CaseRecord,
  phase: string,
  panelId: string,
  seat: number,
  decision: CaseDecision,
): void {
  const receipt = db.prepare<[string, number], Receipt>(
    'SELECT * FROM civic_seat_case_reads WHERE panel_id=? AND seat=?',
  ).get(panelId, seat);
  ensure(
    receipt && receipt.case_id === record.id && receipt.phase === phase &&
      decision.panel_id === panelId && decision.seat === seat && decision.case_id === record.id &&
      decision.phase === phase && decision.input_hash === receipt.input_hash &&
      decision.created_at >= receipt.acquired_at,
    '判断席と独立取得記録が対応しません。',
  );
  const base = JSON.parse(receipt.file_json) as Omit<CivicSeatCaseFile, 'fileHash'>;
  const file = { ...base, fileHash: receipt.file_hash };
  checkFile(file);
  ensure(
    file.caseId === record.id && file.phase === phase && file.acquiredAt === receipt.acquired_at &&
      file.caseProcedureVersion === receipt.case_procedure_version && file.caseHash === receipt.case_hash &&
      file.lawId === receipt.law_id && file.lawVersion === receipt.law_version &&
      file.lawHash === receipt.law_hash && file.lawTextHash === receipt.law_text_hash &&
      file.guildId === record.guild_id && file.accusedId === record.accused_id &&
      file.offenseCode === record.offense_code && file.allegedAt === record.alleged_at &&
      file.summary === record.summary &&
      file.caseProcedureVersion === record.procedure_version && file.caseHash === caseHash(record),
    '事件または法令の取得記録が一致しません。',
  );
  const law = lawForCase(record);
  ensure(
    law.id === file.lawId && law.version === file.lawVersion &&
      law.content_hash === file.lawHash && textHash(law) === file.lawTextHash,
    '法令版が取得記録と一致しません。',
  );
  const cited = JSON.parse(receipt.cited_ids_json) as unknown;
  ensure(
    Array.isArray(cited) && canonicalJson(cited) === canonicalJson(decision.evidenceIds) &&
      cited.every((id) => Number.isSafeInteger(id) && file.evidence.some((row) => row.id === id)),
    '引用証拠が席の取得記録にありません。',
  );
  const current = visibleEvidence(record.id, phase, Date.now());
  for (const id of cited) {
    const saved = file.evidence.find((row) => row.id === id)!;
    ensure(
      current.some((row) => row.id === id && canonicalJson(row) === canonicalJson(saved)),
      '引用証拠が取得後に変更されました。',
    );
  }
}
