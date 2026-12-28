import assert from 'node:assert/strict';
import { PolityStorage } from '../host/physics/storage.ts';
import { activateConduct } from '../laws/conduct/effect.ts';
import { createPoliceLaw } from '../laws/police/index.ts';
import { applyPoliceSanction, expireDuePoliceSanctions, filePoliceCase, revokePoliceSanction,
  restorePoliceSanctionsOnJoin } from '../laws/police/cases.ts';

const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
activateConduct(storage, 1, 'fixture-genesis');
const db = storage.polityDb;
let now = 1_800_000_000_000, ready = false, denied = true, failRestore = true;
const removed = [], added = [];
const member = { roles: {
  async remove(id) { if (denied) throw Error('missing permission'); removed.push(id); },
  async add(id) { if (id === 'dev' && failRestore) throw Error('unavailable'); added.push(id); },
} };
const client = { isReady: () => ready,
  guilds: { fetch: async () => ({ id: 'g', members: { fetch: async () => member } }) } };
const ctx = { now: () => now, log() {}, services: new Map(), host: { storage, discord: { client } } };
const pending = () => db.prepare("SELECT COUNT(*) n FROM law_kv WHERE domain='police' AND key GLOB 'release:*'").get().n;
const seed = (id, role, expiry) => db.prepare(`INSERT INTO law_sanctions VALUES
  (?, 'g', ?, 'u', 'role', ?, 'test', ?, 'active', ?, ?)`).run(id, id, role, expiry, now, now);
const tick = () => expireDuePoliceSanctions(ctx, storage);
const prior = process.env.POLITY_POLICE_DRY_RUN;
try {
  process.env.POLITY_POLICE_DRY_RUN = '0';
  const identity = { guildId: 'g', targetUserId: 'u' };
  const record = await filePoliceCase(ctx, storage, { ...identity, initialStatus: 'sanctioned',
    severity: 'medium', ruleId: 'police/short-burst-flood', occurredAtMs: now, evidenceSummary: 'test' });
  const input = { ...identity, caseId: record.caseId, sanctionTier: 'mute', roleId: 'mute', durationMs: 60_000, reason: 'test' };
  assert.equal((await applyPoliceSanction(ctx, storage, input)).status, 'failed');
  assert.equal(db.prepare('SELECT status FROM law_sanctions').get().status, 'failed');
  seed('short', 'mute', now + 1);
  seed('long', 'mute', now + 10_000);
  assert.equal(await restorePoliceSanctionsOnJoin(ctx, storage, 'g', 'u'), 0);
  storage.setLawKv('police', 'stripped_roles:g:u', { roleIds: ['member', 'dev'] }, now);
  now++;
  assert.equal(await tick(), 1);
  assert.equal(pending(), 1);
  ready = true;
  assert.equal(await tick(), 0);
  assert.equal(pending(), 0);
  assert.deepEqual(removed, []);
  assert.deepEqual(added, []);

  ready = false;
  assert.equal(await revokePoliceSanction(ctx, storage, 'long', 'acquitted'), true);
  assert.equal(await revokePoliceSanction(ctx, storage, 'long'), false);
  assert.equal(pending(), 1);
  ready = true;
  process.env.POLITY_POLICE_DRY_RUN = '1';
  const reconnect = () => createPoliceLaw().onEvent({ type: 'ready', guildIds: [] }, ctx);
  await reconnect();
  assert.equal(pending(), 1);
  assert.deepEqual(added, []);
  denied = false;
  await Promise.all([reconnect(), tick()]);
  assert.deepEqual(removed, ['mute']);
  assert.deepEqual(added, ['member']);
  assert.deepEqual(storage.getLawKv('police', 'stripped_roles:g:u').roleIds, ['dev']);
  failRestore = false;
  await tick();
  assert.equal(pending(), 0);
  assert.deepEqual(added, ['member', 'dev']);
  assert.equal(storage.getLawKv('police', 'stripped_roles:g:u'), null);
  const writes = removed.length;
  await reconnect();
  assert.equal(removed.length, writes);

  seed('higher', 'strong', now + 1);
  seed('lower', 'weak', now + 100);
  now++;
  await tick();
  assert.equal(removed.at(-1), 'strong');
  assert.equal(added.includes('weak'), false);
  process.env.POLITY_POLICE_DRY_RUN = '0';
  await tick();
  assert.equal(added.at(-1), 'weak');
  assert.equal(pending(), 0);
  console.log('[PASS] disconnected application, durable release retries, overlap, paused enforcement and partial role restoration');
} finally {
  storage.close();
  if (prior === undefined) delete process.env.POLITY_POLICE_DRY_RUN;
  else process.env.POLITY_POLICE_DRY_RUN = prior;
}
