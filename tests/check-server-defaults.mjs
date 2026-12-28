import './native-storage.mjs';
import assert from 'node:assert/strict';
import { Events, PermissionFlagsBits, PermissionsBitField } from 'discord.js';
import { buildChildConfigEnv, requireGuildScope, resolveAllowedGuildIds, resolvePoliceDryRun } from '../config.ts';
import { DiscordPhysicsGateway } from '../host/physics/discord.ts';
import { PolityStorage } from '../host/physics/storage.ts';
import { resolveSanctionRoleIdForGuild } from '../laws/police/roles-sync.ts';
import { createReviewArchive } from '../host/watchdog/review-archive.ts';
import { resolveDefaultGuildId } from '../worker/src/polity/security.ts';

const id = '100000000000000001', other = '100000000000000002';
const neutral = buildChildConfigEnv({});
for (const k of ['DISCORD_CLIENT_ID','ALLOWED_GUILD_IDS','ARCHIVE_ADMIN_USERS','POLITY_PRIMARY_GUILD_ID',
  'AGENT_BROWSER_TRUSTED_USERS','POLITY_OBSERVER_ROLE_ID','GOVERNANCE_LAW_API_URL','POLITY_PUBLIC_MIRROR_URL',
  'POLITY_REPORT_ROLE_ID','POLITY_PROMO_CHANNEL_ID','POLITY_COURT_CHANNEL_ID']) assert.equal(neutral[k], '', k);
assert.equal(neutral.AGENT_BROWSER, 'false');
assert.equal(neutral.ALLOWED_GUILDS_LEAVE, 'false');
assert.ok(resolvePoliceDryRun(neutral));
assert.throws(() => requireGuildScope({}));
assert.throws(() => requireGuildScope({ ALLOWED_GUILDS: '', DISCORD_GUILD_ID: id }));
assert.throws(() => requireGuildScope({ ALLOWED_GUILDS: id, POLITY_PRIMARY_GUILD_ID: other }));
assert.deepEqual(resolveAllowedGuildIds({ ALLOWED_GUILDS: id + ',bad' }), []);
assert.equal(resolveDefaultGuildId({}), '');
assert.equal(resolveDefaultGuildId({ POLITY_ALLOWED_GUILD_IDS: id }), id);
for (const env of [{ DISCORD_GUILD_ID: id }, { POLITY_PRIMARY_GUILD_ID: id }, { ALLOWED_GUILDS: id + ',' + id }]) {
  const child = buildChildConfigEnv(env);
  assert.deepEqual(requireGuildScope(child), { primaryGuildId: id, allowedGuildIds: [id] });
  assert.equal(child.ALLOWED_GUILDS, id);
  assert.equal(child.ALLOWED_GUILD_IDS, id);
}
const active = { DISCORD_GUILD_ID: id, POLITY_POLICE_DRY_RUN: '0', POLITY_COURT_CHANNEL_ID: other,
  POLITY_ARREST_SANCTION_ROLE_ID: '100000000000000003', POLITY_MUTE_SANCTION_ROLE_ID: '100000000000000004',
  POLITY_BAN_SANCTION_ROLE_ID: '100000000000000005' };
assert.equal(requireGuildScope(active).primaryGuildId, id);
assert.throws(() => requireGuildScope({ ...active, ALLOWED_GUILD_IDS: id + ',' + other }));
assert.deepEqual(requireGuildScope({ ALLOWED_GUILD_IDS: id + ',' + other }).allowedGuildIds, [id, other]);
for (const bad of ['',id,other,active.POLITY_BAN_SANCTION_ROLE_ID]) {
  assert.throws(() => requireGuildScope({ ...active, POLITY_MUTE_SANCTION_ROLE_ID: bad }));
}
assert.throws(() => requireGuildScope({ ...active, POLITY_OBSERVER_ROLE_ID: active.POLITY_BAN_SANCTION_ROLE_ID }));
const guild = { id, roles: { cache: new Map([['same-name', { name: '刑務所' }],
  ['admin', { permissions: new PermissionsBitField(PermissionFlagsBits.Administrator) }]]) } };
assert.equal(resolveSanctionRoleIdForGuild(guild, 'mute', 'wrong'), null);
assert.equal(resolveSanctionRoleIdForGuild(guild, 'mute', 'admin'), null);
const storage = new PolityStorage({polityDbPath:':memory:',databaseDbPath:':memory:',archiveDbPath:':memory:'});
process.env.POLITY_COURT_CHANNEL_ID = process.env.POLITY_INTERNAL_CHANNEL_ID = '';
const db = storage.getArchiveDb();
storage.getArchiveDb = () => db;
db.exec("CREATE TABLE channels(guild_id TEXT, channel_id TEXT, parent_id TEXT, is_thread INTEGER, is_private INTEGER);" +
  "CREATE TABLE messages(message_id TEXT, guild_id TEXT, channel_id TEXT, author_id TEXT, content TEXT, is_bot INTEGER, deleted INTEGER, created_at INTEGER);" +
  "INSERT INTO channels VALUES ('g','public',NULL,0,0),('g','private',NULL,0,1);" +
  "INSERT INTO messages VALUES ('a','g','public','user','visible',0,0,1),('b','g','private','user','hidden',0,0,2);");
const review = createReviewArchive(storage, 'g', ['public', 'private']);
assert.deepEqual([...review.streamPublicMemory('g',{sinceMs:0,untilMs:3})].map(m=>m.id), ['a']);
process.env.ALLOWED_GUILDS_LEAVE='false';
for (const list of [[],[id]]) {
  const gateway = new DiscordPhysicsGateway({ storage, token:'fixture', allowedGuildIds:list });
  try {
    let left = false;
    gateway.client.emit(Events.GuildCreate, { id:other, leave: async () => {left=true;} });
    assert.equal(left,false);
    assert.equal(gateway.isAllowedGuild(other), false);
    assert.equal(gateway.isAllowedGuild(id), list.length>0);
    await assert.rejects(gateway.syncSlashCommands([],other), /allowed Discord server/);
    await assert.rejects(gateway.syncSlashCommands([]), /allowed Discord server/);
  } finally { await gateway.disconnect(); }
}
storage.close();
console.log('[PASS] neutral deployment, guild scope, opt-in enforcement and role identity');
