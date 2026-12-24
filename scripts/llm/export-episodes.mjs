// Private, read-only canonical archive -> reply-preserving episodes and SFT views.
// node scripts/llm/export-episodes.mjs --db SNAPSHOT.sqlite --guild-id ID \
//   --speakers corpus-v13/speakers.json --private-channels include|exclude \
//   --out PRIVATE_NEW_DIRECTORY
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, chmodSync, statSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import path from 'node:path';
import { normalize, messageText } from '../../laws/society/vex-bot/mimic/serialize.js';

function args(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i]?.startsWith('--') || !argv[i + 1]) throw Error('expected --db --guild-id --speakers --private-channels --out');
    result[argv[i].slice(2)] = argv[i + 1];
  }
  for (const key of ['db', 'guild-id', 'speakers', 'private-channels', 'out']) if (!result[key]) throw Error(`missing --${key}`);
  if (!['include', 'exclude'].includes(result['private-channels'])) throw Error('--private-channels must be include or exclude');
  return result;
}

const options = args(process.argv.slice(2));
const dbPath = path.resolve(options.db);
const out = path.resolve(options.out);
if (!existsSync(dbPath)) throw Error(`snapshot missing: ${dbPath}`);
if (existsSync(`${dbPath}-wal`) && statSync(`${dbPath}-wal`).size > 0) {
  throw Error('snapshot has a nonempty WAL sidecar; take a consistent SQLite backup first');
}
if (existsSync(out)) throw Error(`output must be a new directory: ${out}`);
const sourceStat = statSync(dbPath);
const sourceHash = createHash('sha256');
for await (const chunk of createReadStream(dbPath)) sourceHash.update(chunk);
const snapshotId = sourceHash.digest('hex');
const registry = JSON.parse(await (await import('node:fs/promises')).readFile(options.speakers, 'utf8'));
if (!Array.isArray(registry) || registry.length !== 147) throw Error('expected the 147-person source-ID registry');
const speakerById = new Map();
const speakerTokens = new Set();
for (const row of registry) {
  if (!row.userId || !Number.isInteger(row.rank) || row.rank < 0 || row.rank >= 147 ||
      row.token !== `<|s${row.rank}|>` || speakerById.has(String(row.userId)) || speakerTokens.has(row.token)) {
    throw Error('invalid or duplicate speaker registry');
  }
  speakerById.set(String(row.userId), row.token);
  speakerTokens.add(row.token);
}
if (speakerTokens.size !== 147) throw Error('incomplete speaker token registry');
const db = new Database(dbPath, { readonly: true, fileMustExist: true });
db.pragma('query_only = ON');
db.exec('BEGIN');
const required = ['messages', 'channels', 'message_versions', 'message_reactions'];
for (const table of required) if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) throw Error(`missing ${table}`);
const sourceCount = db.prepare('SELECT count(*) AS n FROM messages WHERE guild_id=?').get(options['guild-id']).n;
if (!sourceCount) throw Error('selected guild has no messages; refusing empty corpus');

// Metadata pass: non-overlapping channel sessions form episodes. Union every exact
// reply edge across sessions before assigning split, so branches cannot straddle it.
const meta = new Map();
const episodes = [];
let current = null;
const botAuthors = new Set();
const maxMessages = 80;
const gapMs = 60 * 60 * 1000;
const includePrivate = options['private-channels'] === 'include';
// is_private is Discord's PrivateThread type, not an @everyone permission
// snapshot. A missing thread parent leaves visibility unknown; an explicitly
// private full-guild export may retain it without claiming public visibility.
const channelRows = new Map(db.prepare('SELECT channel_id, parent_id, is_private FROM channels WHERE guild_id=?')
  .all(options['guild-id']).map(r => [r.channel_id, r]));
const visibilityCache = new Map();
function visibility(id, seen = new Set()) {
  if (visibilityCache.has(id)) return visibilityCache.get(id);
  const row = channelRows.get(id);
  if (!row || seen.has(id)) return 'unknown';
  if (row.is_private) { visibilityCache.set(id, 'private'); return 'private'; }
  if (!row.parent_id) { visibilityCache.set(id, 'guild'); return 'guild'; }
  const above = visibility(row.parent_id, new Set([...seen, id]));
  const result = above === 'private' ? 'private' : above === 'unknown' ? 'unknown' : 'guild';
  visibilityCache.set(id, result);
  return result;
}
const visibilityCounts = { guild: 0, private: 0, unknown: 0 };
for (const row of db.prepare(`SELECT message_id, channel_id, author_id, is_bot, created_at, reply_to, deleted
  FROM messages WHERE guild_id=? ORDER BY channel_id, created_at, message_id`).iterate(options['guild-id'])) {
  const scope = visibility(row.channel_id);
  visibilityCounts[scope]++;
  if (!channelRows.has(row.channel_id)) throw Error('message channel missing from scoped channel registry');
  if (!includePrivate && scope !== 'guild') continue;
  if (row.is_bot) botAuthors.add(row.author_id);
  if (!current || current.channelId !== row.channel_id || current.ids.length >= maxMessages ||
      row.created_at - current.lastAt > gapMs) {
    if (current) current.termination = current.channelId !== row.channel_id ? 'channel_end'
      : current.ids.length >= maxMessages ? 'message_cap' : 'observed_gap';
    current = { index: episodes.length, channelId: row.channel_id, ids: [], lastAt: row.created_at };
    episodes.push(current);
  }
  current.ids.push(row.message_id);
  current.lastAt = row.created_at;
  meta.set(row.message_id, { episode: current.index, channelId: row.channel_id,
    createdAt: row.created_at, replyTo: row.reply_to, deleted: Boolean(row.deleted) });
}
if (current) current.termination = 'archive_end';
if (!meta.size) throw Error('selected guild has no permitted messages');
const registeredBots = new Set([...botAuthors].filter(id => speakerById.has(id)));
const parent = episodes.map((_, i) => i);
function root(x) { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; }
function union(a, b) { a = root(a); b = root(b); if (a !== b) parent[Math.max(a, b)] = Math.min(a, b); }
for (const m of meta.values()) {
  const p = meta.get(m.replyTo);
  if (p) union(m.episode, p.episode);
}
const groupCounts = new Map();
for (let i = 0; i < episodes.length; i++) groupCounts.set(root(i), (groupCounts.get(root(i)) ?? 0) + 1);
function split(i) {
  const anchor = episodes[root(i)].ids[0];
  const n = createHash('sha256').update(`${options['guild-id']}:${anchor}`).digest().readUInt32BE(0);
  return n % 20 === 0 ? 'val' : 'train';
}
const episodeSplit = episodes.map((_, i) => split(i));
// Channel ranks are fitted on train only; val never influences the model's metadata vocabulary.
const channelCounts = new Map();
for (const m of meta.values()) if (episodeSplit[m.episode] === 'train') {
  channelCounts.set(m.channelId, (channelCounts.get(m.channelId) ?? 0) + 1);
}
const channelRegistry = [...channelCounts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  .map(([id, count], rank) => ({ id, rank, count, token: rank < 16 ? `<|c${rank}|>` : '<|cx|>' }));
const channelTokens = new Map(channelRegistry.map(x => [x.id, x.token]));
mkdirSync(out, { recursive: false, mode: 0o700 });
chmodSync(out, 0o700);
const sinks = Object.fromEntries(['episodes.jsonl', 'train.txt', 'val.txt', 'train.spans.jsonl', 'val.spans.jsonl']
  .map(name => [name, createWriteStream(path.join(out, name), { mode: 0o600 })]));
async function write(name, value) { if (!sinks[name].write(value)) await once(sinks[name], 'drain'); }
const versions = db.prepare('SELECT content, edited_at, deleted, observed_until FROM message_versions WHERE message_id=? ORDER BY id');
const parentRow = db.prepare('SELECT message_id, guild_id, channel_id, parent_id, author_id, is_bot, content, created_at, edited_at, deleted, reply_to, structure_json FROM messages WHERE message_id=?');
const reactions = db.prepare('SELECT emoji, count FROM message_reactions WHERE message_id=? ORDER BY emoji');
const channels = new Map(db.prepare('SELECT channel_id, parent_id, is_thread, is_private, complete, oldest_id, newest_id, message_count, updated_at FROM channels WHERE guild_id=?')
  .all(options['guild-id']).map(r => [r.channel_id, r]));
const stats = { schema: 'sakana.episode.v1', guildId: options['guild-id'], sourceMessages: sourceCount,
  permittedMessages: meta.size, visibilityCounts, privateChannelsMode: options['private-channels'],
  privateMessagesExcluded: includePrivate ? 0 : visibilityCounts.private,
  unknownVisibilityExcluded: includePrivate ? 0 : visibilityCounts.unknown,
  unknownVisibilityIncluded: includePrivate ? visibilityCounts.unknown : 0,
  visibilityMeaning: 'private_thread_type_and_parent_metadata_not_permission_overwrites',
  discordPermissionSnapshot: 'unavailable_non_private_does_not_mean_public',
  policyFilter: 'none_available_in_archive_schema',
  episodes: { train: 0, val: 0 }, views: { train: 0, val: 0 },
  replyEdges: 0, parentStates: {}, editedOriginalUnavailable: 0, deletedExcluded: 0, forwardedExcluded: 0,
  registeredBotAuthors: registeredBots.size, registeredBotTargetsExcluded: 0,
  missingSpeakers: new Set(), presentRegistry: new Set(), newAuthors: new Set(),
  splitComponents: groupCounts.size,
  largestSplitComponentEpisodes: [...groupCounts.values()].reduce((max, n) => Math.max(max, n), 0) };
const used = new Map();
function structure(row) {
  try { return JSON.parse(row.structure_json || '{}') || {}; } catch { return { metadata: 'invalid_structure_json' }; }
}
function publicMessage(row, order, episodeIndex, countParent = true) {
  const s = structure(row);
  const m = meta.get(row.message_id);
  const exact = s.reference?.messageId ?? row.reply_to ?? null;
  const p = exact ? meta.get(exact) : null;
  let parentState = 'none';
  if (exact) parentState = !p ? (parentRow.get(exact) ? 'outside_scope' : 'not_fetched')
    : p.deleted ? 'deleted' : (p.createdAt > m.createdAt ||
      (p.createdAt === m.createdAt && exact >= row.message_id)) ? 'future_or_invalid' :
      p.episode === episodeIndex ? 'in_episode' : 'outside_episode';
  if (countParent && exact) {
    stats.replyEdges++;
    stats.parentStates[parentState] = (stats.parentStates[parentState] ?? 0) + 1;
  }
  const history = versions.all(row.message_id).map(v => ({ editedAt: v.edited_at,
    deleted: Boolean(v.deleted), observedUntil: v.observed_until,
    content: row.deleted || v.deleted ? null : v.content }));
  // A prior unedited version is the only defensible training view for edited text.
  const original = row.edited_at ? history.find(v => v.editedAt == null && !v.deleted)?.content ?? null : row.content;
  const body = row.deleted ? null : row.content;
  const safeStructure = row.deleted ? { version: s.version ?? null, messageType: s.messageType ?? null,
    reference: s.reference ?? null, thread: s.thread ?? null,
    forwardedCount: s.forwarded?.length ?? 0, metadata: 'deleted_tombstone' } : s;
  const record = { id: row.message_id, snapshotId, order, guildId: row.guild_id, channelId: row.channel_id,
    threadId: row.parent_id ? row.channel_id : null, parentChannelId: row.parent_id,
    authorId: row.author_id, isBot: Boolean(row.is_bot), speakerToken: speakerById.get(row.author_id) ?? null,
    createdAt: row.created_at, editedAt: row.edited_at, deleted: Boolean(row.deleted),
    body, history, originalAvailable: !row.edited_at || original !== null,
    reply: { exactParentId: exact, kind: s.reference?.kind ?? (exact ? 'unknown_reference' : 'none'),
      state: parentState, sourceAvailability: s.reference?.availability ?? null },
    structure: safeStructure, supplemental: row.deleted ? null : { text: row.extra, attribution: 'embed_attachment_or_quoted_material' },
    reactionSnapshot: { total: row.reaction_count, items: reactions.all(row.message_id), meaning: 'metadata_not_reward' } };
  return { record, original };
}
function tokenFor(authorId, roles) {
  const named = speakerById.get(authorId);
  if (named) return named;
  if (!roles.has(authorId)) roles.set(authorId, roles.size < 8 ? `<|${'abcdefgh'[roles.size]}|>` : '<|z|>');
  return roles.get(authorId);
}
function view(target, episodeRows, episodeIndex) {
  const t = target.record;
  if (t.deleted || !target.original || t.reply.kind === 'forward' || t.structure.forwarded?.length) return null;
  const at = episodeRows.findIndex(x => x.record.id === t.id);
  const before = episodeRows.slice(Math.max(0, at - 15), at).filter(x => !x.record.deleted && x.original &&
    x.record.reply.kind !== 'forward' && !x.record.structure.forwarded?.length);
  const parentId = t.reply.exactParentId;
  if (parentId && !before.some(x => x.record.id === parentId) &&
      (t.reply.state === 'in_episode' || t.reply.state === 'outside_episode')) {
    let fetched = episodeRows.slice(0, at).find(x => x.record.id === parentId);
    if (!fetched && t.reply.state === 'outside_episode') {
      const source = parentRow.get(parentId);
      if (source && !source.deleted && (source.created_at < t.createdAt ||
          (source.created_at === t.createdAt && parentId < t.id)) &&
          episodeSplit[meta.get(parentId).episode] === episodeSplit[episodeIndex]) {
        fetched = publicMessage({ ...source, extra: '', reaction_count: 0 }, -1, episodeIndex, false);
      }
    }
    if (fetched?.original && !fetched.record.deleted && fetched.record.reply.kind !== 'forward' &&
        !fetched.record.structure.forwarded?.length) before.unshift(fetched);
  }
  const distinct = [...new Map(before.map(x => [x.record.id, x])).values()];
  const roles = new Map();
  const refs = new Map(distinct.map((x, i) => [x.record.id, `m${i}`]));
  const turns = distinct.map((x, i) => {
    const r = x.record;
    const ref = r.reply.exactParentId ? refs.get(r.reply.exactParentId) : null;
    const reply = r.reply.exactParentId && r.reply.kind !== 'forward' ? `<|re|>${ref ?? 'unknown'}` : '';
    return `m${i} ${tokenFor(r.authorId, roles)}${reply}<|body|>${messageText(x.original)}`;
  }).join('');
  const targetRef = parentId && t.reply.kind !== 'forward' ? `<|re|>${refs.get(parentId) ?? 'unknown'}` : '';
  const header = `${tokenFor(t.authorId, roles)}${targetRef}<|body|>`;
  const body = normalize(target.original);
  if (!body) return null;
  const prefix = `${channelTokens.get(t.channelId) ?? '<|cx|>'}<|conv|>${turns}${header}`;
  const line = `${prefix}${body}<|end|>`;
  const start = Buffer.byteLength(prefix);
  const end = start + Buffer.byteLength(body);
  return { line, span: { episode: episodeIndex, targetId: t.id, persona: t.speakerToken,
    bodyStart: start, bodyEnd: end, endLabel: 'single_view_response_end', parentState: t.reply.state } };
}
const query = db.prepare(`SELECT m.* FROM messages m WHERE m.guild_id=? ORDER BY m.channel_id, m.created_at, m.message_id`);
let activeIndex = -1;
let episodeRows = [];
async function flush() {
  if (activeIndex < 0) return;
  const ep = episodes[activeIndex];
  const category = episodeSplit[activeIndex];
  stats.episodes[category]++;
  await write('episodes.jsonl', JSON.stringify({ schema: 'sakana.episode.v1', split: category,
    id: `episode-${activeIndex}`, snapshotId, component: root(activeIndex), guildId: options['guild-id'],
    channelId: ep.channelId, visibility: visibility(ep.channelId),
    channelCoverage: channels.get(ep.channelId) ?? null,
    termination: ep.termination, terminal: ep.termination === 'message_cap' ? 'truncated' : 'unknown',
    messages: episodeRows.map(x => x.record) }) + '\n');
  for (const target of episodeRows) {
    const r = target.record;
    if (r.deleted) { stats.deletedExcluded++; continue; }
    if (!target.original) { stats.editedOriginalUnavailable++; continue; }
    if (r.reply.kind === 'forward' || r.structure.forwarded?.length) { stats.forwardedExcluded++; continue; }
    if (registeredBots.has(r.authorId)) { stats.registeredBotTargetsExcluded++; continue; }
    if (!r.speakerToken) continue;
    const item = view(target, episodeRows, activeIndex);
    if (!item) continue;
    await write(`${category}.txt`, item.line + '\n');
    await write(`${category}.spans.jsonl`, JSON.stringify(item.span) + '\n');
    stats.views[category]++;
  }
  episodeRows = [];
}
for (const row of query.iterate(options['guild-id'])) {
  const m = meta.get(row.message_id);
  if (!m) continue;
  if (m.episode !== activeIndex) { await flush(); activeIndex = m.episode; }
  const x = publicMessage(row, episodeRows.length, activeIndex);
  episodeRows.push(x);
  used.set(row.author_id, (used.get(row.author_id) ?? 0) + 1);
  if (speakerById.has(row.author_id)) stats.presentRegistry.add(row.author_id);
  else stats.newAuthors.add(row.author_id);
}
await flush();
await Promise.all(Object.values(sinks).map(s => new Promise((resolve, reject) => s.end(error => error ? reject(error) : resolve()))));
if (!stats.views.train || !stats.views.val) throw Error(`split produced no train or val persona views: ${JSON.stringify(stats.views)}`);
const finalStat = statSync(dbPath);
if (finalStat.size !== sourceStat.size || finalStat.mtimeMs !== sourceStat.mtimeMs ||
    finalStat.ino !== sourceStat.ino) throw Error('snapshot changed during export');
stats.snapshotSha256 = snapshotId;
stats.snapshotPath = dbPath;
stats.snapshotFileBytes = sourceStat.size;
stats.snapshotFileMtimeMs = sourceStat.mtimeMs;
stats.speakerRegistry = { expected: 147, present: stats.presentRegistry.size,
  missing: registry.filter(x => !stats.presentRegistry.has(String(x.userId))).map(x => x.userId),
  newAuthors: stats.newAuthors.size, newAuthorMessages: [...used].filter(([id]) => !speakerById.has(id)).reduce((n, [, count]) => n + count, 0) };
delete stats.presentRegistry; delete stats.newAuthors; delete stats.missingSpeakers;
stats.namedChannels = Math.min(16, channelRegistry.length);
stats.unknownParentCount = (stats.parentStates.not_fetched ?? 0) +
  (stats.parentStates.outside_scope ?? 0) + (stats.parentStates.future_or_invalid ?? 0);
stats.unknownParentRate = stats.replyEdges ? stats.unknownParentCount / stats.replyEdges : 0;
writeFileSync(path.join(out, 'stats.json'), JSON.stringify(stats, null, 2) + '\n', { mode: 0o600 });
writeFileSync(path.join(out, 'speakers.json'), JSON.stringify(registry, null, 2) + '\n', { mode: 0o600 });
writeFileSync(path.join(out, 'channels.json'), JSON.stringify(channelRegistry, null, 2) + '\n', { mode: 0o600 });
db.exec('ROLLBACK');
db.close();
console.log(JSON.stringify({ out, snapshotSha256: stats.snapshotSha256, episodes: stats.episodes,
  views: stats.views, speakers: stats.speakerRegistry, unknownParentRate: stats.unknownParentRate }));
