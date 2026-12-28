import './native-storage.mjs';
import assert from 'node:assert/strict';
import { PolityStorage } from '../host/physics/storage.ts';
import { createReviewArchive } from '../host/watchdog/review-archive.ts';
import { createArchiveLaw } from '../laws/society/archive/index.ts';
import { readUserCaseHistory } from '../laws/shared/investigate-tools.ts';
import { createPlannerToolExecutor } from '../laws/governance/planner-tools.ts';
import { publicEvidence } from '../laws/governance/review-evidence.ts';
import { adjudicateInitialReport } from '../laws/police/investigation.ts';
import { caseContext } from '../laws/police/evidence.ts';
import { runPolicePatrol } from '../laws/police/patrol.ts';
import { activateConduct } from '../laws/conduct/effect.ts';

process.env.POLITY_COURT_CHANNEL_ID = 'court';
process.env.POLITY_INTERNAL_CHANNEL_ID = 'internal';
const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
const guildId = 'synthetic', channelId = 'open', now = 1_810_000_000_000;
const tool = (name, args, id = name) => ({ type: 'function', id, function: { name, arguments: JSON.stringify(args) } });
const response = (...toolCalls) => ({ finishReason: 'tool_calls', text: '', toolCalls });
const audits = [];
const ctx = {
  host: { storage, auditAppend: a => audits.push(a), discord: null, repoDir: process.cwd() },
  now: () => now, services: new Map(), log() {},
};
try {
  activateConduct(storage, now - 90_000, 'test-genesis');
  const db = storage.getArchiveDb();
  storage.getArchiveDb = () => db;
  db.exec(
    'CREATE TABLE channels(channel_id TEXT PRIMARY KEY, guild_id TEXT, parent_id TEXT, name TEXT, is_thread INTEGER, is_private INTEGER, message_count INTEGER DEFAULT 0);' +
    'CREATE TABLE messages(message_id TEXT PRIMARY KEY, guild_id TEXT, channel_id TEXT, author_id TEXT, is_bot INTEGER,' +
    ' content TEXT, created_at INTEGER, deleted INTEGER, reply_to TEXT, edited_at INTEGER);'
  );
  for (const [id, parent, priv] of [['open', null, 0], ['other', null, 0], ['private', null, 1], ['court', null, 0],
    ['internal', null, 0], ['thread', 'open', 0], ['restricted', 'private', 0], ['court-thread', 'court', 0],
    ['missing-parent', 'absent', 0]]) {
    db.prepare('INSERT INTO channels VALUES(?,?,?,?,?,?,0)').run(id, guildId, parent, id, Number(!!parent), priv);
  }
  const insert = db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?,?)');
  const t = now - 4000;
  const post = (id, text, time, author = 'person', channel = channelId, parent = null) =>
    insert.run(id, guildId, channel, author, 0, text, time, 0, parent, null);
  post('target', '最初の発言', t, 'source');
  for (let i = 0; i < 36; i++) post('p' + String(i).padStart(2, '0'), '一般の会話 KEY', t + 1 + Math.floor(i / 3), 'speaker-' + i);
  post('fix', '後からの訂正', t + 30, 'source');
  post('reply', '直接の返信', t + 31, 'respondent', channelId, 'target');
  post('late', '申告後に投稿者が書いた文', t + 100, 'source');
  post('elsewhere', '別の会話', t + 20, 'source', 'other');
  post('long', 'あ'.repeat(800) + '末尾の重要な補足', t + 30, 'third');
  post('literal', '一致記号 %_ を含む', t + 50);
  post('short', '拒否', t + 101, 'short-author');
  post('blank', '', t + 102);
  post('thread-public', '公開スレッド', t + 3, 'source', 'thread');
  for (const channel of ['private', 'restricted', 'internal', 'court', 'court-thread', 'missing-parent', 'unlisted']) {
    post('excluded-' + channel, 'KEY 非公開の本文', t + 15, 'source', channel, 'target');
  }
  for (const [id, g, bot, deleted] of [['bot', guildId, 1, 0], ['unknown', guildId, null, 0],
    ['deleted', guildId, 0, 1], ['different', 'other-guild', 0, 0]]) {
    insert.run(id, g, channelId, 'source', bot, 'KEY 非公開の本文', t + 23, deleted, 'target', null);
  }
  const archiveLaw = createArchiveLaw();
  await archiveLaw.onReconcile({ host: { storage } });
  const archive = archiveLaw.api;
  ctx.services.set('society/archive', archive);
  assert.equal(caseContext(ctx, {
    guildId, channelId, messageId: 'target', targetUserId: 'different-person',
  }).status, 'anchor_missing');
  assert.equal(caseContext(ctx, {
    guildId, channelId: 'other', messageId: 'target', targetUserId: 'source',
  }).messages.length, 0);
  const oldWindow = archive.getPublicMessagesAround(guildId, 'target', { before: 5, after: 5, includeReplyParent: true });
  assert.ok(oldWindow.every(m => !['reply', 'fix'].includes(m.id)));
  const history = archive.sampleHistoricalStrata(guildId, { epochCount: 1, samplesPerEpoch: 5 })[0];
  assert.equal(history.sampledMessages.length, 5, 'fallback sampling must stay within the requested size');
  assert.ok(history.uniqueAuthorsInEpoch >= 36, 'the size of the sample is not the epoch population');

  assert.deepEqual(archive.getPublicMessagesAround(guildId, 'excluded-court-thread'), []);
  assert.deepEqual(archive.getPublicMessagesAround(guildId, 'excluded-unlisted'), []);
  assert.deepEqual(archive.getPublicMessagesAround(guildId, 'excluded-restricted'), []);
  const review = createReviewArchive(storage, guildId, ['open', 'other', 'private', 'restricted', 'thread', 'court', 'court-thread', 'internal'], t + 80);
  for (const source of [archive, review]) {
    const all = [];
    let before;
    do {
      const page = source.searchPublicEvidence(guildId, { query: 'KEY', limit: 7, before });
      assert.ok(!JSON.stringify(page).includes('非公開の本文'));
      all.push(...page.messages.map(m => m.id));
      before = page.nextBefore;
      assert.ok(all.length <= 36);
    } while (before);
    assert.equal(all.length, 36);
    assert.deepEqual(all, Array.from({ length: 36 }, (_, n) => 'p' + String(35 - n).padStart(2, '0')));
    const find = options => source.searchPublicEvidence(guildId, { ...options, limit: 10 }).messages.map(m => m.id);
    assert.deepEqual(find({ query: '%_' }), ['literal']);
    assert.deepEqual(find({ authorId: 'source', channelId, sinceMs: t + 1, untilMs: t + 35 }), ['fix']);
    assert.deepEqual(find({ replyToMessageId: 'target' }), ['reply']);
    assert.deepEqual(find({ query: '公開スレッド' }), ['thread-public']);
    assert.throws(() => find({}));
    assert.throws(() => find({ query: 'KEY', before: { createdAtMs: 'bad', messageId: '0' } }));
    assert.throws(() => find({ channelId, sinceMs: 100, untilMs: 1 }));
  }
  assert.deepEqual(review.searchPublicEvidence(guildId, { query: '申告後', limit: 5 }).messages, []);
  assert.throws(() => review.searchPublicEvidence('other-guild', { query: 'KEY', limit: 5 }));
  assert.equal(publicEvidence(ctx, guildId, 'search_archive', { authorId: 'source' }).ok, false);
  const anon = publicEvidence(ctx, guildId, 'search_archive', { query: 'KEY', limit: 7 });
  assert.match(anon, /nextBefore/);
  assert.doesNotMatch(anon, /authorId|speaker-|非公開の本文/);
  const planner = createPlannerToolExecutor({ ctx, storage, guildId, guild: null, reason: 'fixture', actions: [], amendmentPlans: [] });
  const planSearch = await planner('search_archive', { query: 'KEY', limit: 5 });
  const next = JSON.parse(planSearch.split('\n')[0]).nextBefore;
  assert.ok(next?.messageId && next.createdAtMs);
  assert.match(planSearch, /id=p35/);
  assert.doesNotMatch(planSearch, /speaker-|非公開の本文/);
  const more = await planner('search_archive', { query: 'KEY', limit: 5, before: next });
  assert.match(more, /id=p30/);
  assert.doesNotMatch(more, /id=p3[1-5]/);
  const lengthy = await planner('search_archive', { query: '補足', textOffset: 780 });
  assert.match(lengthy, /末尾の重要な補足/);
  const absent = publicEvidence({ ...ctx, services: new Map() }, guildId, 'search_archive', { query: 'KEY' });
  assert.equal(absent.ok, false);

  const cases = storage.polityDb.prepare("INSERT INTO law_cases (case_id,guild_id,target_user_id,rule_id,status,severity,evidence_summary,created_at_ms,updated_at_ms) VALUES (?, ?, 'source', 'police/member-report', ?, 'low', '', ?, ?)");
  for (let i = 0; i < 13; i++) cases.run('prior-' + i, guildId, 'sanctioned', t - 500 + i, t - 480 + i);
  for (let i = 0; i < 8; i++) cases.run('other-' + i, guildId, 'acquitted', t - 50 + i, t - 40 + i);
  cases.run('later', guildId, 'sanctioned', t - 80, t);
  cases.run('remote', guildId, 'sanctioned', t - 31 * 86400000, t - 31 * 86400000);
  for (const limit of [1, 10, 20]) {
    assert.equal(readUserCaseHistory(storage, guildId, 'source', limit, t).priorSanctionedLast30d, 13);
  }

  let phase = 0;
  const requests = [];
  ctx.host.canonicalAi = async req => {
    requests.push(req);
    switch (++phase) {
      case 1: return response(tool('search_archive', { replyToMessageId: 'target' }),
        tool('indict_or_dismiss', { guilty: true, reason: 'premature', statuteId: 'anti-spam-harassment' }));
      case 2: return response(tool('read_message_context', { messageId: 'long', limit: 0 }));
      case 3: return response(tool('search_archive', { query: 'NOT-FOUND' }, 'empty'),
        tool('read_message_context', { messageId: 'absent' }, 'unavailable'),
        tool('search_archive', { query: '', limit: -1 }, 'invalid'));
      default: return response(tool('indict_or_dismiss', { guilty: false, reason: '後の訂正と返信を確認した。', offense: 'other', statuteId: null }));
    }
  };
  const reviewResult = await adjudicateInitialReport(ctx, storage, {
    guildId, channelId, messageId: 'target', targetUserId: 'source', occurredAtMs: t, reportedAtMs: t + 40,
    evidenceSummary: '調査の依頼', reportNote: 'あ'.repeat(450) + '通報末尾の確認事項',
  });
  assert.equal(phase, 4);
  assert.equal(reviewResult.guilty, false);
  const first = requests[0].messages.find(m => m.role === 'user').content;
  assert.match(first, /後からの訂正/);
  assert.match(first, /直接の返信/);
  assert.match(first, /通報末尾の確認事項/);
  assert.doesNotMatch(first, /非公開の本文|別の会話|申告後に投稿者/);
  const last = requests.at(-1).messages.filter(m => m.role === 'tool');
  assert.ok(last.some(m => m.content.includes('末尾の重要な補足')));
  assert.ok(last.some(m => m.content.includes('deferred')));
  const evidenceAudit = audits.find(a => a.eventType === 'police_investigation');
  assert.deepEqual(evidenceAudit.payload, { phase: 'report_initial_adjudication', turns: 4, completion: 'decision',
    searches: 3, conversations: 2, matches: 2, empty: 1, unavailable: 1, invalid: 1, presentedInFull: 3 });
  assert.doesNotMatch(JSON.stringify(evidenceAudit), /後から|訂正|NOT-FOUND|respondent|target|通報末尾/);

  const scans = [];
  ctx.host.canonicalAi = async req => {
    scans.push(req);
    return response(tool('finish_patrol', { summary: 'synthetic-private-summary' }));
  };
  const patrol = await runPolicePatrol(ctx, storage, guildId, { force: true });
  assert.equal(patrol.casesFiled, 0);
  assert.ok(scans[0].tools.some(t => t.function.name === 'search_archive'));
  assert.match(scans[0].messages[1].content, /msgId=short /);
  assert.doesNotMatch(scans[0].messages[1].content, /非公開の本文/);
  assert.ok(audits.some(a => a.eventType === 'police_patrol_completed' && a.payload.casesFiled === 0));
  assert.ok(!JSON.stringify(audits).includes('synthetic-private-summary'));
  post('media-blank', '', now - 1, 'image-only');
  const skipped = await runPolicePatrol(ctx, storage, guildId, { force: true });
  assert.equal(skipped.scannedMessages, 0);
  assert.equal(scans.length, 1);
  assert.ok(audits.some(a => a.eventType === 'police_patrol_skipped' && a.payload.withoutText === 1));
  console.log('[PASS] report follow-ups, paged public evidence, history totals, short text, audit safety and epoch authors');
} finally { storage.close(); }
