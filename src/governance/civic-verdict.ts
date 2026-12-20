import { ChannelType, type Guild, PermissionFlagsBits } from 'discord.js';
import { db } from '../db.js';
import { canonicalJson, sha256, validateAutomaticTrigger } from './policy.js';
import {
  civicLawAtTime,
  constitutionForSubject,
  getGovernanceGuild,
  getLaw,
  getWorkflowInstance,
  lawForCase,
  listCaseDecisions,
  listCaseEvidence,
} from './db.js';
import { type CaseRecord, isEffectiveLegalSystem, isRecord, type Law, type Offense } from './types.js';
import { verifyCivicSeatEvidence } from './civic-seat-evidence.js';
import { requireCivicHearing } from './civic-hearing.js';
import { civicSentencingContext } from './civic-penalties.js';
import { getCivicPolicy } from './civic-policy.js';
import {
  matchingCivicArticle,
  civicChoice,
  type CivicSentence,
  leastCivicChoice,
  readCivicStatute,
  validateCivicPenalLaw,
} from './civic-sentencing.js';
import type { CaseEvidenceSubmission } from './types-service.js';

const snowflake = /^[1-9]\d{16,19}$/;
const same = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
function verify(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error('市民手続の確認に失敗しました。' + reason);
}

export function civicCharge(record: CaseRecord): boolean {
  if (record.kind !== 'criminal' || !record.law_id || !record.offense_code) return false;
  return !!getLaw(record.law_id)?.provisions.offenses?.some((o) =>
    o.code === record.offense_code && o.civic !== undefined
  ) &&
    !!getCivicPolicy(constitutionForSubject('case', record));
}

db.exec(`CREATE TABLE IF NOT EXISTS civic_charged_acts (
  guild_id TEXT NOT NULL, case_id INTEGER NOT NULL, user_id TEXT NOT NULL, law_id INTEGER NOT NULL,
  offense_code TEXT NOT NULL, message_id TEXT NOT NULL, channel_id TEXT NOT NULL, occurred_at INTEGER NOT NULL,
  content_hash TEXT NOT NULL, law_hash TEXT NOT NULL, proof_hash TEXT NOT NULL,
  PRIMARY KEY (guild_id, user_id, law_id, offense_code, message_id)
);
CREATE INDEX IF NOT EXISTS civic_charged_acts_by_case ON civic_charged_acts(case_id, message_id);`);

interface Act {
  guild_id: string;
  user_id: string;
  law_id: number;
  offense_code: string;
  message_id: string;
  channel_id: string;
  occurred_at: number;
  content_hash: string;
  law_hash: string;
}

/** Evidence revalidated at the intake boundary is still checked for public scope here.
 * A contextual quote, a reply by another member, and an added exhibit are never silently charged. */
export async function verifyCivicIntake(
  guild: Guild,
  userId: string,
  law: Law,
  offense: Offense,
  rows: CaseEvidenceSubmission[],
  automatic: boolean,
): Promise<Act[]> {
  const config = getGovernanceGuild(guild.id);
  verify(config && law.guild_id === guild.id && snowflake.test(userId), 'サーバー・当事者が一致しません。');
  const article = matchingCivicArticle(offense, law.text);
  verify(
    law.text === article.text && same(law.provisions.articles, [article]),
    '公開条文が一致しません。',
  );
  const member = await guild.members.fetch(userId);
  verify(
    member && member.id === userId && member.user?.bot === false && !member.user.system,
    '対象は人間のメンバーに限ります。',
  );
  const ids = new Set(
    [
      config.category_id,
      config.court_chat_channel_id,
      config.statute_forum_id,
      config.court_forum_id,
      config.parliament_forum_id,
      config.records_channel_id,
      config.procedure_channel_id,
      config.operations_thread_id,
      config.enforcement_thread_id,
      config.parliament_thread_id,
    ].filter(Boolean),
  );
  const acts: Act[] = [];
  const checked = new Set<string>();
  for (const row of rows) {
    verify(
      row.channelId && snowflake.test(row.channelId) && row.messageId && snowflake.test(row.messageId) &&
        row.content.trim() && row.occurredAt && row.occurredAt <= Date.now() &&
        civicLawAtTime(guild.id, law.id, row.occurredAt)?.content_hash === law.content_hash,
      '投稿の出所・行為時刻・法令版を特定できません。',
    );
    if (!checked.has(row.channelId)) {
      const channel = await guild.channels.fetch(row.channelId, { force: true });
      verify(
        channel && channel.id === row.channelId && (!channel.guildId || channel.guildId === guild.id) &&
          channel.isTextBased() && channel.type !== ChannelType.PrivateThread &&
          !ids.has(channel.id) && !ids.has(channel.parentId) && guild.roles.everyone &&
          channel.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel) &&
          channel.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.ReadMessageHistory),
        '公開された通常の会話だけを対象にできます。',
      );
      checked.add(row.channelId);
    }
    if (row.authorId !== userId) continue;
    acts.push({
      guild_id: guild.id,
      user_id: userId,
      law_id: law.id,
      offense_code: offense.code,
      message_id: row.messageId,
      channel_id: row.channelId,
      occurred_at: row.occurredAt,
      content_hash: sha256(row.content),
      law_hash: law.content_hash,
    });
  }
  verify(
    acts.length && new Set(acts.map((a) => a.message_id)).size === acts.length,
    '本人による重複のない投稿が必要です。',
  );
  if (automatic) {
    const trigger = offense.automaticTrigger;
    const times = acts.map((a) => a.occurred_at);
    verify(
      validateAutomaticTrigger(trigger) && acts.length >= trigger.minimumMessages &&
        new Set(acts.map((a) => a.channel_id)).size === 1 &&
        Math.max(...times) - Math.min(...times) <= trigger.windowSeconds * 1000,
      '法定の自動審査条件が成立していません。',
    );
  }
  return acts.sort((a, b) => a.occurred_at - b.occurred_at);
}

export function pinCivicActs(record: CaseRecord, acts: readonly Act[]): void {
  const insert = db.prepare(`INSERT OR IGNORE INTO civic_charged_acts
    (case_id,guild_id,user_id,law_id,offense_code,message_id,channel_id,occurred_at,content_hash,law_hash,proof_hash)
    VALUES (@case_id,@guild_id,@user_id,@law_id,@offense_code,@message_id,@channel_id,@occurred_at,@content_hash,@law_hash,@proof_hash)`);
  for (const act of acts) {
    verify(
      record.guild_id === act.guild_id && record.accused_id === act.user_id && record.law_id === act.law_id &&
        record.offense_code === act.offense_code &&
        civicLawAtTime(record.guild_id, act.law_id, act.occurred_at)?.content_hash === act.law_hash,
      '受付中に法令または対象が変わりました。',
    );
    verify(
      insert.run({ ...act, case_id: record.id, proof_hash: sha256(canonicalJson([record.id, act])) }).changes ===
        1,
      '同じ投稿・同じ要件の事件はすでに受け付けています。',
    );
  }
}

export interface PanelProof {
  panelId: string;
  stage: string;
  phase: 'police' | 'trial' | 'appeal';
  decisionId: number;
  digest: string;
  sentence: CivicSentence;
}
export function chargedEvidenceIds(record: CaseRecord): Set<number> {
  const law = lawForCase(record);
  const evidence = listCaseEvidence(record.id);
  const acts = db.prepare<[number], Act & { proof_hash: string }>(
    `SELECT guild_id,user_id,law_id,offense_code,message_id,
    channel_id,occurred_at,content_hash,law_hash,proof_hash FROM civic_charged_acts WHERE case_id=? ORDER BY message_id`,
  ).all(record.id);
  verify(
    acts.length > 0 && Math.max(...acts.map((a) => a.occurred_at)) === record.alleged_at,
    '行為の時点を特定できません。',
  );
  return new Set(acts.map(({ proof_hash, ...act }) => {
    const row = evidence.find((e) =>
      e.message_id === act.message_id && e.channel_id === act.channel_id && e.author_id === act.user_id
    );
    verify(
      row && row.occurred_at === act.occurred_at && sha256(row.content) === act.content_hash &&
        row.content_hash === act.content_hash &&
        record.guild_id === act.guild_id && record.accused_id === act.user_id &&
        record.offense_code === act.offense_code && law.id === act.law_id &&
        law.content_hash === act.law_hash && proof_hash === sha256(canonicalJson([record.id, act])) &&
        civicLawAtTime(record.guild_id, law.id, act.occurred_at),
      '本人投稿と開示された証拠が一致しません。',
    );
    return row.id;
  }));
}

/** Derive the outcome from the actual complete, pinned panel, both before and after an appeal. */
export function verifyCivicPanel(
  record: CaseRecord,
  phase: PanelProof['phase'],
  panelId: string,
  stageName = getWorkflowInstance('case', record.id)?.current_state,
  original?: CivicSentence,
): PanelProof {
  const legal = constitutionForSubject('case', record);
  verify(
    legal && getCivicPolicy(legal) && isEffectiveLegalSystem(legal.rules) && stageName,
    '事件の適用法が不明です。',
  );
  const stage = legal.rules.workflows.criminalCase.states[stageName];
  const panel = stage?.config.institution && legal.rules.institutions[stage.config.institution];
  verify(
    stage?.handler === (phase === 'police' ? 'police_review' : 'judicial_panel') &&
      (phase === 'appeal') === (stage.config.phase === 'appeal') && panel && panel.seats > 0 &&
      Number.isSafeInteger(panel.required.responsible) && Number(panel.required.responsible) > 0,
    '法定の合議体ではありません。',
  );
  const law = lawForCase(record);
  const offense = law.provisions.offenses?.find((o) => o.code === record.offense_code);
  verify(offense && law.text === matchingCivicArticle(offense, law.text).text, '法令本文または構成要件が一致しません。');
  validateCivicPenalLaw(
    law,
    civicSentencingContext(getGovernanceGuild(record.guild_id), legal.policy, getCivicPolicy(legal), legal.rules),
  );
  const statute = readCivicStatute(offense);
  const rows = listCaseDecisions(record.id, phase).filter((r) => r.panel_id === panelId);
  verify(
    rows.length === panel.seats && rows.every((r, i) =>
      r.seat === i + 1 && r.law_id === law.id &&
      r.offense_code === offense.code && r.input_hash && r.model && isRecord(r.output) &&
      r.output.verdict === r.verdict && same(r.output.sanction, r.sanction) &&
      same(r.output.evidenceIds, r.evidenceIds) &&
      r.output.offenseCode === offense.code && r.output.lawId === law.id
    ),
    '判断席が不足しているか別の事件の判断です。',
  );
  if (phase !== 'police') {
    const closed = requireCivicHearing(record, phase, stageName);
    verify(rows.every((row) => row.created_at >= closed), '答弁の終了前に行った判断は使用できません。');
  }
  const positive = rows.filter((r) => r.verdict === 'responsible');
  verify(positive.length >= Number(panel.required.responsible), '必要な認定票がありません。');
  const charged = chargedEvidenceIds(record);
  const evidence = listCaseEvidence(record.id);
  const cited = new Set<number>();
  for (const row of rows) verifyCivicSeatEvidence(record, phase, panelId, row.seat, row);
  for (const row of positive) {
    const output = row.output;
    verify(
      isRecord(output) && Array.isArray(output.elementFindings) &&
        output.elementFindings.length === offense.elements?.length &&
        Array.isArray(row.evidenceIds) && row.evidenceIds.some((id) => charged.has(id)) &&
        Array.isArray(row.reasons) && row.reasons.length > 0 &&
        same(row.reasons, output.reasons),
      '被申立人の行為・認定要件・判断理由が不足しています。',
    );
    const findings = new Set<number>();
    for (const [i, finding] of output.elementFindings.entries()) {
      verify(
        isRecord(finding) && finding.proved === true && finding.element === offense.elements?.[i] &&
          typeof finding.reason === 'string' && finding.reason.trim() && Array.isArray(finding.evidenceIds) &&
          finding.evidenceIds.length > 0,
        '全部の要件が立証されていません。',
      );
      for (const id of finding.evidenceIds) findings.add(id);
    }
    verify(
      findings.size === row.evidenceIds.length && row.evidenceIds.every((id) => findings.has(id)),
      '証拠の引用が一致しません。',
    );
    for (const id of findings) {
      const item = evidence.find((e) => e.id === id);
      verify(
        item && item.content_hash === sha256(item.content) && (phase === 'police' ||
          (item.disclosed_at && item.disclosed_at <= row.created_at)),
        '未開示または変更された証拠です。',
      );
      cited.add(id);
    }
  }
  const choice = leastCivicChoice(
    statute,
    positive.map((r) => r.sanction),
    original ? { type: 'civic', definitionCode: original.kind } : null,
  );
  if (phase !== 'police' && (choice.definitionCode === 'prison' || choice.definitionCode === 'life')) {
    verify(
      positive.length === panel.seats && positive.every((r) => same(r.sanction, choice)),
      '重大処分は全席が同一の処分を必要と認めた場合に限ります。',
    );
  }
  const decision = positive.find((r) => same(r.sanction, choice));
  verify(decision, '選択された処分の根拠がありません。');
  const exhibits = evidence.filter((e) => cited.has(e.id)).map(({ disclosed_at, ...other }) =>
    phase === 'police' ? other : { ...other, disclosed_at }
  );
  return {
    phase,
    stage: stageName,
    panelId,
    decisionId: decision.id,
    sentence: civicChoice(statute, choice),
    digest: sha256(
      canonicalJson([record.guild_id, record.accused_id, law.content_hash, legal.rules_hash, rows, exhibits]),
    ),
  };
}
