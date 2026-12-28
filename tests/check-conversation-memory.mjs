import './native-storage.mjs';
import assert from 'node:assert/strict';
import { PolityStorage } from '../host/physics/storage.ts';
import { INITIAL_CONSTITUTION } from '../constitution/charter.ts';
import { listActiveContexts, setParticipation } from '../laws/democracy/store.ts';
import { runFinalProposalBallot } from '../laws/democracy/ballot.ts';
import { publicBallot } from '../laws/governance/approval-display.ts';
import { memoryArchive } from './public-memory.mjs';

const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
const now = 1_800_000_000_000;
const guildId = 'g';
const row = (id, content, authorId = 'a', createdAtMs = now - 1) =>
  ({ guildId, id, content, authorId, createdAtMs, channelId: 'general' });
const rows = [
  row('old', '以前は反対でした。', 'a', 1),
  row('q', '通知を一つにまとめますか？', 'b', 2),
  { ...row('reply', '今は賛成です。'), replyToMessageId: 'q' },
  row('quote', '> AIの意見を転載しただけです', 'a'),
  row('ai', 'AI: 投稿を全面禁止すべき', 'a'),
  row('bot-new', '[Lexernel]: 投稿を全面禁止すべき', 'a'),
  row('bot-old', 'Sakana：投稿を全面禁止すべき', 'a'),
  row('notice-new', '【Lexernelの提案】投稿を全面禁止すべき', 'a'),
  row('notice-old', '【Sakanaの提案】投稿を全面禁止すべき', 'a'),
  row('other', 'never-vote', 'departed'),
  row('stop', 'disabled', 'stopped'),
  row('lock', 'manually-locked', 'locked'),
  { ...row('secret', 'hidden'), private: true },
  { ...row('foreign', 'outside'), guildId: 'h' },
];
const archive = memoryArchive(rows);
const currentMemberIds = new Set(['a', 'b', 'stopped', 'locked']);
const read = () => listActiveContexts(storage, guildId, Infinity, { nowMs: now, currentMemberIds, archive, fullHistory: true });
try {
  const seed = storage.polityDb.prepare('INSERT INTO citizen_contexts(guild_id,user_id,human_text,auto_draft,auto_update_enabled,deleted_at_ms) VALUES(?,?,?,?,?,?)');
  seed.run('g','a','private-profile','generated-profile',1,null);
  seed.run('g','stopped','','',1,1);
  seed.run('g','locked','manual','',0,null);
  assert.throws(() => listActiveContexts(storage, guildId, Infinity, { nowMs: now, currentMemberIds, fullHistory: true }), /unavailable/);
  const [one] = read();
  assert.equal(read().length, 1);
  assert.deepEqual(one.memory.selectedIds, ['old', 'reply']);
  assert.match(one.effectiveText, /以前は反対でした。.*返信先・他者.*通知を一つに.*本人.*今は賛成です。/s);
  assert.doesNotMatch(one.effectiveText, /profile|hidden|outside|disabled|manually-locked|never-vote|全面禁止|転載しただけ/);
  let calls = 0;
  let agenticCalls = 0;
  let historyReads = 0;
  const ctx = { now: () => now, log() {}, services: { get: name => name === 'society/archive' ? archive : null }, host: {
    discord: null, canonicalAi: async req => {
      if (req.role === 'ballot_impact_brief') return {
        provider: req.spec.provider, model: req.spec.model,
        text: JSON.stringify({ impactBrief: '【変わること】通知を整理します。\n【対象・対象外】通知方法のみが対象です。\n【良い点】確認が簡単になります。\n【懸念・制約】見落としに注意が必要です。' }),
        toolCalls: [], finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0, estimatedUsd: 0 },
      };
      assert.equal(req.role, 'citizen_slot_eval');
      agenticCalls++;
      assert.deepEqual(req.spec, INITIAL_CONSTITUTION.canonicalBallotModel);
      assert.deepEqual(req.tools.map(tool => tool.function.name).sort(), ['read_personal_history', 'submit_assessment']);
      const userText = req.messages.filter(message => message.role === 'user').map(message => String(message.content ?? '')).join('\n');
      assert.doesNotMatch(userText, /private-profile|generated-profile|manualPolicies|manually-locked|never-vote/);
      assert.match(userText, /PERSONAL_PUBLIC_ORIGINALS/);
      if (userText.includes('資料の件数')) calls++;
      if (req.messages.some(message => message.role === 'tool' && message.name === 'read_personal_history')) historyReads++;
      return { provider: req.spec.provider, model: req.spec.model,
        text: JSON.stringify({ approvalPct: 72, reason: '公開原文との適合度' }), toolCalls: [], finishReason: 'stop',
        usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0, estimatedUsd: 0 } };
    },
  } };
  const vote = () => runFinalProposalBallot({ ctx, storage, guildId, currentMemberIds, proposal: {
    proposalId: 'p', title: '通知', summary: '変更', diffText: '+通知' } });
  const first = await vote();
  assert.deepEqual(first.entries[0].memory, one.memory);
  assert.equal(first.entries[0].approvalPct, 72);
  assert.doesNotMatch(JSON.stringify(publicBallot(first)), /selectedIds|entries|reply/);
  await vote();
  assert.equal(agenticCalls, 1, 'A cached personal assessment is not reevaluated');
  assert.equal(historyReads, 0);
  rows[1].deleted = true;
  assert.doesNotMatch(read()[0].effectiveText, /返信先・他者|まとめますか/);
  await vote();
  assert.equal(calls, 2, 'removing parent invalidates cached evaluation');
  setParticipation(storage, guildId, 'a', false, now);
  assert.equal((await vote()).totalActiveCitizens, 0);
  setParticipation(storage, guildId, 'a', true, now);
  rows.length = 0;
  for (let i = 0; i < 1000; i++) {
    const content = i === 317 ? '通知についての過去の意見' : '普通の会話'.repeat(18);
    rows.push(row('post-' + i, content, 'a', now - 1000 + i));
  }
  const sample = read()[0];
  assert.equal(sample.memory.totalMessages, 1000);
  assert.ok(sample.effectiveText.length <= INITIAL_CONSTITUTION.maxCitizenContextChars);
  assert.ok(sample.memory.selectedIds.length < 1000);
  for (const id of ['post-0', 'post-999']) assert.ok(sample.memory.selectedIds.includes(id), id);
  assert.deepEqual(
    listActiveContexts(storage, guildId, Infinity, { nowMs: now, currentMemberIds, archive, fullHistory: true, proposalDiff: '+反対' })[0].memory,
    sample.memory,
    'proposal vocabulary cannot select a different sample of personal evidence',
  );
  assert.deepEqual(read()[0], sample);
  assert.equal(new Set(sample.memory.selectedIds).size, sample.memory.selectedIds.length);
  let yielded = false;
  setImmediate(() => { yielded = true; });
  const long = await vote();
  assert.ok(yielded, 'large ballots yield to Discord while preparing memory');
  assert.equal(long.entries[0].memory.totalMessages, sample.memory.totalMessages);
  assert.deepEqual(long.entries[0].memory.selectedIds, sample.memory.selectedIds,
    'All selected originals must be present even when the model does not search');
  assert.equal(agenticCalls, 3);
  assert.equal(historyReads, 0, 'A single assessment receives the full selected history');
  console.log('[PASS] public originals, reply separation, visibility, opt-outs and deterministic overflow selection');
} finally { storage.close(); }
