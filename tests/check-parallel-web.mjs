import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';
import { CloudflarePhysicsBridge } from '../host/physics/cloudflare.ts';
import { PolityStorage } from '../host/physics/storage.ts';
import { signHumanAction, verifyHumanAction } from '../host/physics/signing.ts';
import { pollAndDispatchWebActions } from '../host/sync.ts';
import { handleHostSyncApi } from '../worker/src/polity/sync-api.ts';

const dir = mkdtempSync(join(tmpdir(), 'web-poll-'));
const paths = { polityDbPath: join(dir, 'polity.sqlite') };
const db = new Database(':memory:');
const originalFetch = globalThis.fetch;
let storage = new PolityStorage(paths);
try {
  db.exec(`CREATE TABLE polity_signed_web_actions(
    action_id TEXT PRIMARY KEY, guild_id TEXT, timestamp_ms INTEGER, signature TEXT,
    kind TEXT DEFAULT 'observer_vote_approve', actor_user_id TEXT DEFAULT 'voter',
    target_id TEXT DEFAULT 'proposal', source TEXT DEFAULT 'web_oauth'
  )`);
  const guildId = 'test-guild';
  const key = 'test-only-signing-key';
  const insert = db.prepare('INSERT INTO polity_signed_web_actions(action_id,guild_id,timestamp_ms,signature) VALUES (?, ?, ?, ?)');
  function enqueue(actionId, timestampMs, forged = false) {
    const { signature } = signHumanAction({
      actionId, guildId, timestampMs, actorRoleIds: [], data: {},
      kind: 'observer_vote_approve', actorUserId: 'voter', targetId: 'proposal', source: 'web_oauth',
    }, key);
    insert.run(actionId, guildId, timestampMs, forged ? '0'.repeat(64) : signature);
  }
  const env = {
    GOVERNANCE_LAW_API_TOKEN: 'test',
    LAWS: { prepare(sql) {
      const stmt = db.prepare(sql);
      return { bind(...args) {
        return { all: () => ({ results: stmt.all(Object.fromEntries(args.map((arg, i) => [i + 1, arg]))) }) };
      } };
    } },
  };
  globalThis.fetch = async (url, init) => handleHostSyncApi(new Request(url, init), env, new URL(url));
  const checked = [];
  let failing = true;
  const cloudflare = new CloudflarePhysicsBridge({
    baseUrl: 'https://fixture.invalid', apiToken: 'test',
    ipcClient: { async call(method, { action }) {
      assert.equal(method, 'verify_web_action');
      checked.push(action.actionId);
      if (!verifyHumanAction(action, key)) throw new Error('Invalid HMAC signature on Web action');
      if (action.actionId === 'a' && failing) throw new Error('temporary role check failure');
      return { ...action, actionId: action.actionId + ':verified' };
    } },
  });
  const delivered = [];
  const runtime = { async dispatchEvent({ action }) { delivered.push(action.actionId); } };
  const poll = (sinceMs = 0) => pollAndDispatchWebActions({ guildId, sinceMs, storage, runtime, cloudflare });
  function restart() {
    storage.close();
    storage = new PolityStorage(paths);
  }
  enqueue('a', 1000);
  enqueue('b', 1001);
  enqueue('forged', 1000, true);
  await poll();
  assert.deepEqual(delivered, ['b:verified']);
  restart();
  failing = false;
  globalThis.fetch = async () => new Response(null, { status: 503 });
  await poll(1001);
  assert.deepEqual(delivered, ['b:verified']);
  globalThis.fetch = async (url, init) => handleHostSyncApi(new Request(url, init), env, new URL(url));
  assert.equal(await poll(1001), 1001);
  assert.deepEqual(delivered, ['b:verified', 'a:verified']);
  assert.ok(checked.includes('forged'));
  enqueue('c', 1001);
  await poll();
  await poll();
  assert.deepEqual(checked.filter(id => id !== 'forged'), ['a', 'b', 'a', 'c']);
  assert.deepEqual(delivered, ['b:verified', 'a:verified', 'c:verified']);

  // More than five full pages with ties must survive both the poll budget and a restart.
  for (let i = 0; i < 1001; i++) enqueue('item-' + String(i).padStart(4, '0'), 1002);
  await poll();
  assert.equal(delivered.length, 1001);
  restart();
  assert.equal(await poll(), 1002);
  assert.equal(delivered.length, 1004);
  assert.equal(new Set(delivered).size, 1004);
  assert.equal(checked.filter(id => id.startsWith('item-')).length, 1001);
  console.log('PASS web actions retry, restart, deduplication, HMAC rejection and tied pagination');
} finally {
  globalThis.fetch = originalFetch;
  storage.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
