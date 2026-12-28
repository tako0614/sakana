import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { publicHistory, enactmentAt } from '../host/physics/enactment-history.ts';
import { PolityStorage } from '../host/physics/storage.ts';
import { activateConduct, lawAtEvent, timingForCase } from '../laws/conduct/effect.ts';
import { ruleDetailsPanel } from '../laws/governance/rule-guide.ts';

const start = 1800000000000;
const a = 'a'.repeat(40), b = 'b'.repeat(40), c = 'c'.repeat(40);
const commits = [a,b,c,b];
const state = { activeCommit: b, enactmentHistory: commits.map((commit, i) => ({
  commit, previousCommit: commits[i-1] ?? null, kind: ['genesis','enact','enact','manual_rollback'][i],
  atMs: start + i * 1000, effectiveAtMs: start - 100, reason: 'private-test', sequence: i + 1,
})) };
const rows = publicHistory(state, b);
assert.equal(enactmentAt(rows, start - 1), undefined);
assert.equal(enactmentAt(rows, start + 1999).sequence, 2);
assert.equal(enactmentAt(rows, start + 2000).commit, c);
assert.equal(enactmentAt(rows, start + 3000).sequence, 4);
assert.throws(() => publicHistory(state, a));
assert.throws(() => publicHistory({ ...state, enactmentHistory: state.enactmentHistory.slice(1) }, b));
assert.throws(() => publicHistory({ ...state, enactmentHistory: [...state.enactmentHistory, state.enactmentHistory.at(-1)] }, b));
assert(!JSON.stringify(rows).includes('private-test'));
const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' }, rows);
const rule = 'no-od-drugs';
const now = start + 4000;
const temp = mkdtempSync(join(tmpdir(), 'lexernel-law-'));
try {
  activateConduct(storage, start - 500, a);
  activateConduct(storage, start + 3001, b);
  assert.equal(lawAtEvent(storage, { occurredAtMs: start - 1 }, rule, now), null);
  const timing = lawAtEvent(storage, { occurredAtMs: start + 1890 }, rule, now);
  assert.equal(timing.appliedLaw.commit, a);
  assert.deepEqual(timing.enactment, rows[1]);
  const row = { message_id: null, created_at_ms: now };
  assert.deepEqual(timingForCase(storage, row, timing, rule), timing);
  assert.equal(timingForCase(storage, row, { ...timing, enactment: rows[3] }, rule), null);
  assert.match(JSON.stringify(ruleDetailsPanel('guild', rule, false, storage)), /#4 復元/);
  const path = join(temp, 'state.json');
  writeFileSync(path, JSON.stringify(state));
  const lookup = execFileSync(process.execPath, ['--import','tsx','scripts/law-history.mjs','--state',path,
    '--json','--at',new Date(start + 1200).toISOString()], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(lookup), [rows[1]]);
  console.log('Enactment timeline, case provenance, Discord and CLI passed');
} finally { storage.close(); rmSync(temp, { recursive: true, force: true }); }
