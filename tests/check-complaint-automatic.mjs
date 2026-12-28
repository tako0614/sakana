import assert from 'node:assert/strict';

import { PolityStorage } from '../host/physics/storage.ts';
import { activateConduct } from '../laws/conduct/effect.ts';
import { runPolicePatrol } from '../laws/police/patrol.ts';
import { investigateChannelReport } from '../laws/police/investigation.ts';
import { resetRealtimeTriageState, triageRealtimeSignal } from '../laws/police/triage.ts';

const usage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0, estimatedUsd: 0 };
let callId = 0;
const call = (name, args) => ({
  id: `test-${name}-${++callId}`, type: 'function',
  function: { name, arguments: JSON.stringify(args) },
});
const result = (...toolCalls) => ({ provider: 'test', model: 'test', text: '', finishReason: 'tool_calls', usage, toolCalls });
const article = (number) => ({
  source: 'e-gov-v2', matchedBy: 'article', lawId: 'test-criminal-code', lawTitle: '刑法',
  articles: [{ articleTitle: `第${number}条`, text: `合成テスト用の第${number}条本文。` }],
});

function context(canonicalAi) {
  return {
    host: {
      canonicalAi, repoDir: process.cwd(), discord: null,
      japanLaw: { async readLawArticle(input) { return article(input.article); } },
    },
    services: { get: (name) => name === 'society/archive' ? archive : undefined },
    now: () => 1_900_000_000_000,
    log() {},
  };
}

const archiveMessages = [
  { id: 'patrol-insult', guildId: 'g', channelId: 'c', authorId: 'u-insult', content: 'お前は最低だ。', createdAtMs: 1_899_999_999_000 },
  { id: 'patrol-legacy-insult', guildId: 'g', channelId: 'c', authorId: 'u-legacy-insult', content: 'その発言は気に入らない。', createdAtMs: 1_899_999_999_050 },
  { id: 'patrol-defamation', guildId: 'g', channelId: 'c', authorId: 'u-defamation', content: 'Aは犯罪者だ。', createdAtMs: 1_899_999_999_075 },
  { id: 'patrol-complaint-only', guildId: 'g', channelId: 'c', authorId: 'u-complaint', content: '親告要件のある罪だと主張された。', createdAtMs: 1_899_999_999_080 },
  { id: 'patrol-threat', guildId: 'g', channelId: 'c', authorId: 'u-threat', content: '今夜お前の家に火をつける。', createdAtMs: 1_899_999_999_100 },
];
const archive = {
  getArchiveDbPath: () => ':memory:',
  getPublicMessagesAfter: (_guild, options) => archiveMessages.filter((m) => m.createdAtMs >= options.sinceMs).slice(0, options.limit),
  getRecentPublicMessages: () => archiveMessages,
  getPublicMessagesAround: () => [],
};

const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
activateConduct(storage, 1, 'fixture-genesis');
try {
  // Patrol must reject complaint-required labels and legacy article-only reasons,
  // while continuing to file an independent threat from the same scan.
  const patrolTurns = [
    result(
      call('read_japan_law_article', { lawIdOrTitle: '刑法', article: '231' }),
      call('read_japan_law_article', { lawIdOrTitle: '刑法', article: '230' }),
    ),
    result(
      call('file_patrol_violation', { messageId: 'patrol-insult', ruleId: 'police/japan-law-compliance', offense: 'insult', severity: 'medium', reason: '刑法第231条の侮辱' }),
      call('file_patrol_violation', { messageId: 'patrol-legacy-insult', ruleId: 'police/patrol-harassment', severity: 'medium', reason: '刑法第231条の侮辱' }),
      call('file_patrol_violation', { messageId: 'patrol-defamation', ruleId: 'police/japan-law-compliance', offense: 'defamation', severity: 'high', reason: '刑法第230条の名誉毀損' }),
      call('file_patrol_violation', { messageId: 'patrol-complaint-only', ruleId: 'police/japan-law-compliance', offense: 'complaint_required', severity: 'medium', reason: '親告が必要な条文だけを根拠とする' }),
      call('file_patrol_violation', { messageId: 'patrol-threat', ruleId: 'police/japan-law-compliance', offense: 'other', severity: 'high', reason: '侮辱ではなく具体的脅迫（刑法第222条）' }),
    ),
    result(call('finish_patrol', { summary: '確認完了' })),
  ];
  const patrol = await runPolicePatrol(context(async () => patrolTurns.shift()), storage, 'g', { force: true });
  assert.equal(patrol.casesFiled, 1, 'patrol files the independent threat only');
  assert.equal(storage.polityDb.prepare('SELECT COUNT(*) AS n FROM law_cases WHERE message_id = ?').get('patrol-insult').n, 0);
  assert.equal(storage.polityDb.prepare('SELECT COUNT(*) AS n FROM law_cases WHERE message_id = ?').get('patrol-legacy-insult').n, 0);
  assert.equal(storage.polityDb.prepare('SELECT COUNT(*) AS n FROM law_cases WHERE message_id = ?').get('patrol-defamation').n, 0);
  assert.equal(storage.polityDb.prepare('SELECT COUNT(*) AS n FROM law_cases WHERE message_id = ?').get('patrol-complaint-only').n, 0);
  assert.equal(storage.polityDb.prepare('SELECT COUNT(*) AS n FROM law_cases WHERE message_id = ?').get('patrol-threat').n, 1);

  // Realtime triage receives a successful Article 231-only lookup. Insults in both
  // current and legacy model formats must not indict or nudge; independent threats remain actionable.
  const signal = { signalKind: 'attack-or-illegal', statuteId: 'japan-law-compliance', confidence: 'high', matchedCues: ['test'], summary: 'test' };
  const triage = async (messageId, offense, reason, independentArticle = false, decision = 'indict', complaintArticle = '231') => {
    const turns = [
      result(call('read_japan_law_article', { lawIdOrTitle: '刑法', article: complaintArticle })),
      ...(independentArticle ? [result(call('read_japan_law_article', { lawIdOrTitle: '刑法', article: '222' }))] : []),
      result(call('decide_realtime_triage', { decision, severity: 'medium', offense, reason })),
    ];
    let filed = 0;
    let nudged = 0;
    resetRealtimeTriageState();
    const outcome = await triageRealtimeSignal(context(async () => turns.shift()), storage, {
      guildId: 'triage-g', channelId: 'c', messageId, authorId: `author-${messageId}`,
      occurredAtMs: archiveMessages.find((message) => message.id === messageId)?.createdAtMs ?? 1_899_999_999_000,
      content: independentArticle ? '侮辱の言葉と独立した危害の予告。' + reason : reason, signal, rawMessage: { async reply() { nudged += 1; } },
      api: { fileCase: async () => { filed += 1; return { caseId: 'synthetic' }; }, applySanction: async () => { nudged += 1; } },
    });
    return { outcome, filed, nudged };
  };
  for (const [id, offense, reason, decision] of [
    ['triage-insult', 'insult', '個人だけに向けられた発言'],
    ['triage-abbreviated', 'other', '第231条違反', 'soft_nudge'],
    ['triage-mislabeled', 'other', '刑法第231条によるもの', 'soft_nudge'],
    ['triage-incomplete', 'other', '根拠として読んだ法令は一つだけ'],
    ['triage-legacy-insult', undefined, '刑法第231条の侮辱', 'soft_nudge'],
  ]) {
    const observed = await triage(id, offense, reason, false, decision ?? 'indict');
    assert.equal(observed.outcome.decision, 'dismiss');
    assert.equal(observed.filed, 0);
    assert.equal(observed.nudged, 0);
  }
  for (const [id, offense, reason] of [
    ['triage-defamation', 'defamation', '刑法第230条の名誉毀損'],
    ['triage-complaint-only', 'complaint_required', '親告要件のある条文だけを独立根拠にする'],
  ]) {
    const observed = await triage(id, offense, reason, false, 'indict', '230');
    assert.equal(observed.outcome.decision, 'dismiss', JSON.stringify(observed.outcome));
    assert.equal(observed.filed, 0);
    assert.equal(observed.nudged, 0);
  }
  const threat = await triage('triage-threat', 'other', '刑法第231条の侮辱ではなく、刑法第222条の脅迫が成立', true);
  assert.equal(threat.outcome.decision, 'indict', JSON.stringify(threat.outcome));
  assert.equal(threat.filed, 1, 'Article 231 lookup does not suppress an independent threat');
  const defamationAndThreat = await triage('triage-defamation-threat', 'other', '名誉毀損の主張と独立した具体的脅迫（刑法第222条）', true, 'indict', '230');
  assert.equal(defamationAndThreat.outcome.decision, 'indict', JSON.stringify(defamationAndThreat.outcome));
  assert.equal(defamationAndThreat.filed, 1, 'Article 230 complaint requirement does not suppress an independent threat');

  // Channel report likewise drops insult-only findings and keeps the threat finding.
  const reportCandidates = [
    { messageId: 'report-insult', authorId: 'reporter-insult', authorName: 'a', content: 'お前は最低だ。', createdAtMs: 1_899_999_999_000, isReporter: false },
    { messageId: 'report-legacy-insult', authorId: 'reporter-legacy', authorName: 'b', content: '刑法第231条の侮辱', createdAtMs: 1_899_999_999_010, isReporter: false },
    { messageId: 'report-defamation', authorId: 'reporter-defamation', authorName: 'd', content: 'Aは犯罪者だ。', createdAtMs: 1_899_999_999_015, isReporter: false },
    { messageId: 'report-complaint-only', authorId: 'reporter-complaint', authorName: 'e', content: '親告要件のある条文だけを根拠にする。', createdAtMs: 1_899_999_999_017, isReporter: false },
    { messageId: 'report-threat', authorId: 'reporter-threat', authorName: 'c', content: '今夜お前の家に火をつける。', createdAtMs: 1_899_999_999_020, isReporter: false },
  ];
  const reportTurns = [result(
    call('report_violation', { messageId: 'report-insult', offense: 'insult', reason: '刑法第231条の侮辱' }),
    call('report_violation', { messageId: 'report-legacy-insult', reason: '刑法第231条の侮辱' }),
    call('report_violation', { messageId: 'report-defamation', offense: 'defamation', reason: '刑法第230条の名誉毀損' }),
    call('report_violation', { messageId: 'report-complaint-only', offense: 'complaint_required', reason: '親告要件のある条文だけを根拠とする' }),
    call('report_violation', { messageId: 'report-threat', statuteId: 'japan-law-compliance', offense: 'other', reason: '具体的な脅迫' }),
    call('finish_investigation', { summary: '確認完了' }),
  )];
  const report = await investigateChannelReport(context(async () => reportTurns.shift()), storage, {
    guildId: 'report-g', channelId: 'c', reporterUserId: 'reporter', reportMessageText: '確認依頼', candidates: reportCandidates,
  });
  assert.equal(report.needsComplaint, true);
  assert.equal(report.findings.length, 1);
  assert.equal(report.findings[0].messageId, 'report-threat');
} finally {
  storage.close();
}

console.log('[PASS] complaint cases do not trigger automatic measures, independent violations remain actionable');
