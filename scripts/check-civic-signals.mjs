import assert from 'node:assert/strict';
process.env.DATABASE_PATH=':memory:';
process.env.ARCHIVE_DB_PATH=':memory:';
import { ChannelType, PermissionFlagsBits } from 'discord.js';

const { collectCivicSignals } = await import('../src/governance/civic-signals.ts');
await import('../src/governance/db.ts');
const { db } = await import('../src/db.ts');
const now = 1_800_000_000_000;
const day = 86_400_000;
const allow = () => ({ has: (permission) => permission === PermissionFlagsBits.ViewChannel || permission === PermissionFlagsBits.ReadMessageHistory });
const bot = { id: 'bot' };
const everyone = { id: 'everyone' };
const makeThread = (id, archived = false) => ({ id, guildId:'guild-a', parentId:'forum-id', type:ChannelType.PublicThread, archived, locked: false, archiveTimestamp: now - day,
  permissionsFor: allow });
const threads = [makeThread('court-a')];
const forum = { type: ChannelType.GuildForum, permissionsFor: allow,
  threads: { fetchActive: async () => ({ threads: new Map(threads.map((t) => [t.id, t])) }),
    fetchArchived: async () => ({ threads: new Map(), hasMore: false }) } };
const guild = { id: 'guild-a', roles: { everyone }, members: { fetchMe: async () => bot },
  channels: { fetch: async () => forum } };
const governance = { guild_id: 'guild-a', court_forum_id: 'forum-id' };

const insertCase = db.prepare(`INSERT INTO governance_cases
 (guild_id,kind,reporter_id,summary,status,public_thread_id,verdict_json,created_at,updated_at,finalized_at)
 VALUES(?,?,?,?,?,?,?,?,?,?)`);
const insertJudgment = db.prepare(`INSERT INTO governance_civic_judgments
 (case_id,guild_id,user_id,law_id,law_hash,offense_code,panels_json,state,live) VALUES(?,?,?,?,?,?,?,?,?)`);
const insertAppeal = db.prepare(`INSERT INTO governance_appeals(case_id,appellant_id,grounds,status,created_at)
 VALUES(?,?,?,?,?)`);
for (let i = 0; i < 12; i++) {
  const at = now - day + i;
  insertCase.run('guild-a', 'criminal', `private-user-${i}`, 'private summary', 'final', 'court-a',
    JSON.stringify({ verdict: i < 3 ? 'no_case' : 'responsible' }), at, at, at);
  const caseId = Number(db.prepare('SELECT last_insert_rowid() AS id').get().id);
  insertJudgment.run(caseId, 'guild-a', `private-user-${i}`, 1, 'private-hash', 'private-offense', '{}',
    i >= 9 ? 'overturned' : 'active', 0);
  if (i >= 6) insertAppeal.run(caseId, `private-user-${i}`, 'private grounds', 'granted', at);
}
// Other guilds and non-visible threads must not affect the sample.
for (let i = 0; i < 8; i++) insertCase.run('guild-b', 'criminal', `other-${i}`, 'other', 'final', 'court-a',
  JSON.stringify({ verdict: 'responsible' }), now - day + i, now - day + i, now - day + i);

const sources = await collectCivicSignals(guild, governance, now);
assert.deepEqual(await collectCivicSignals(guild,governance,now,now-500),[]);
assert.equal(sources.length, 2, 'comparison and long-term aggregate are bounded to two sources');
assert(sources.every((source) => source.kind === 'prior_deliberation'));
assert(sources.every((source) => /^[a-z][a-z0-9_-]{0,39}$/i.test(source.id)));
assert.equal(new Set(sources.map((source) => source.id)).size, sources.length);
const output = JSON.stringify(sources);
for (const forbidden of ['private-user', 'private summary', 'private grounds', 'private-offense', 'case_id']) {
  assert(!output.includes(forbidden), `must not expose ${forbidden}`);
}
assert(output.includes('控訴等6件'));
assert(output.includes('救済・取消等3件'));
assert(output.includes('0件・反復だけでは根拠にならない'));

const locked = {...threads[0], locked:true, archived:true};
assert.deepEqual(await collectCivicSignals(guild,governance,now,0,{bot,threads:[locked]}),sources);
for (const invalid of [{guildId:'other'},{parentId:'private'},{type:ChannelType.PrivateThread},{permissionsFor:()=>null}])
  assert.deepEqual(await collectCivicSignals(guild,governance,now,0,{bot,threads:[{...locked,...invalid}]}),[]);
const noReadForum = { ...forum, permissionsFor: () => ({ has: (permission) => permission === PermissionFlagsBits.ViewChannel }) };
assert.deepEqual(await collectCivicSignals({ ...guild, channels: { fetch: async () => noReadForum } }, governance, now), []);
assert.deepEqual(await collectCivicSignals(guild, { ...governance, guild_id: 'elsewhere' }, now), []);
assert.deepEqual(await collectCivicSignals(guild, governance, Number.NaN), []);
console.log('check-civic-signals: ok');
