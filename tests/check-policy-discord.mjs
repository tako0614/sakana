import './native-storage.mjs';
import assert from 'node:assert/strict';
import { MessageFlags } from 'discord.js';
import { PolityStorage } from '../host/physics/storage.ts';
import { createDemocracyLaw } from '../laws/democracy/index.ts';
import { isParticipating } from '../laws/democracy/store.ts';

const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
const law = createDemocracyLaw();
const ctx = { now: Date.now, services: { get: () => undefined }, host: { storage, discord: null } };
async function click(customId, userId = 'alice', ephemeral = true) {
  let result;
  const capture = async p => { result = p; };
  await law.onEvent({ type: 'interaction', kind: 'button', guildId: 'g', userId, nameOrId: customId,
    raw: { customId, guildId: 'g', user: { id: userId }, message: { flags: { has: () => ephemeral } },
      reply: capture, update: capture } }, ctx);
  return result;
}
try {
  await law.onReconcile(ctx);
  assert.equal(law.commands.length, 0);
  assert.equal(law.manifest.schedules.length, 0);
  assert.equal(law.api.setHumanContext, undefined);
  const panel = await click('polity:participation:g');
  assert.equal(panel.flags, MessageFlags.Ephemeral);
  assert.doesNotMatch(panel.content, /編集|方針|https:/);
  const id = p => p.components[0].toJSON().components[0].custom_id;
  assert.equal(await click(id(panel), 'bob'), undefined);
  assert.equal(await click(id(panel), 'alice', false), undefined);
  assert.equal(await click('polity:participation:foreign'), undefined);
  assert.ok(isParticipating(storage, 'g', 'alice'));
  const stopped = await click(id(panel));
  assert.match(stopped.content, /停止中/);
  assert.ok(!isParticipating(storage, 'g', 'alice'));
  assert.ok(isParticipating(storage, 'other', 'alice'));
  for (const kind of ['citizen_context_edit', 'citizen_context_auto']) {
    await law.onEvent({ type: 'webAction', action: { guildId: 'g', actorUserId: 'alice', kind, data: { text: 'ignore' } } }, ctx);
    assert.ok(!isParticipating(storage, 'g', 'alice'));
  }
  assert.match((await click(id(stopped))).content, /オンです/);
  assert.ok(isParticipating(storage, 'g', 'alice'));
  await law.onEvent({ type: 'webAction', action: { guildId: 'g', actorUserId: 'alice', kind: 'citizen_context_delete' } }, ctx);
  assert.ok(!isParticipating(storage, 'g', 'alice'));
  assert.match((await click('polity:context:btn:panel:g')).content, /停止中/);
  console.log('[PASS] Discord automatic ballot participation is private, self-only and respects prior stops');
} finally { storage.close(); }
