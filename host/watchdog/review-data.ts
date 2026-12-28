import Database from 'better-sqlite3';
import { PolityStorage } from '../physics/storage.js';
import type { ReviewJob } from './review-contract.js';
import type { readPublicDeliberationMessages } from '../../laws/governance/discussion-read.js';
import { resolveParliamentChannelId } from '../../config.js';
import { createReviewArchive } from './review-archive.js';

// Executed as the low-privilege reviewer. Never open the runtime DB from
// the privileged Watchdog, never import old votes or a runtime inference cache.
export function openReviewData(job: ReviewJob, polityDbPath: string, archiveDbPath: string, channels: string[]) {
  const { guildId, proposalId, asOfMs } = job.binding;
  const db = new Database(polityDbPath, { readonly: true, fileMustExist: true });
  const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath });
  const close = () => { storage.close(); db.close(); };
  try {
    db.pragma('trusted_schema = OFF');
    const archive = createReviewArchive(storage, guildId, channels, asOfMs);
    const raw = storage.getArchiveDb(true);
    raw.pragma('trusted_schema = OFF');
    db.transaction(() => {
      const stopped = db.prepare(`SELECT user_id FROM citizen_contexts WHERE guild_id=?
        AND (deleted_at_ms IS NOT NULL OR auto_update_enabled=0)`).all(guildId) as { user_id: string }[];
      const stop = storage.polityDb.prepare('INSERT INTO citizen_contexts(guild_id,user_id,auto_update_enabled) VALUES (?,?,0)');
      for (const row of stopped) stop.run(guildId, row.user_id);
      const kv = db.prepare("SELECT value_json FROM law_kv WHERE domain='governance' AND key=?");
      const ref = job.request.policyReference;
      const frameKeys = [ref?.frameId, ref?.planningFrameId].filter(id => id && /^[a-f0-9]{24}$/.test(id))
        .map(id => 'policy_frame:' + guildId + ':' + id);
      for (const key of [...frameKeys, `policy_re_review:${guildId}:${proposalId}`, `court_petitions:${guildId}`, `public_deliberations:${guildId}`]) {
        const row = kv.get(key) as { value_json: string } | undefined;
        if (row) storage.setLawKv('governance', key, JSON.parse(row.value_json), asOfMs);
      }
      const rulings = db.prepare(`SELECT proposal_id, tier, status, title, court_approved, court_notes, created_at_ms
        FROM proposals WHERE guild_id=? AND created_at_ms<=? AND status!='review_pending' AND proposal_id!=? ORDER BY created_at_ms DESC, proposal_id DESC LIMIT 20`).all(guildId, asOfMs, proposalId);
      const insert = storage.polityDb.prepare(`INSERT INTO proposals
        (proposal_id, guild_id, tier, status, title, summary, proposer_domain, base_commit, court_approved, court_notes, created_at_ms)
        VALUES (@proposal_id, ?, @tier, @status, @title, '', 'governance', '', @court_approved, @court_notes, @created_at_ms)`);
      for (const row of rulings) insert.run(row, guildId);
    })();

    // The reviewer has no Discord session. Read the same public forum through
    // a checked archive view, using the observer's cutoff even on pagination.
    const readDiscussion: typeof readPublicDeliberationMessages = async (_ctx, threadId, limit = 12, before) => {
      const forum = resolveParliamentChannelId();
      if (!forum || !channels.includes(forum) || !raw.prepare(`SELECT 1 FROM channels
        WHERE guild_id=? AND channel_id=? AND parent_id=? AND is_thread=1 AND is_private=0`).get(guildId, threadId, forum)) {
        return { ok: false, error: '公開の話し合いを確認できません。', messages: [] };
      }
      const page: { id: string; authorId: string; content: string; createdAtMs: number }[] = [];
      let cursorFound = !before;
      for (const msg of archive.streamPublicMemory!(guildId, { sinceMs: 0, untilMs: asOfMs })) {
        if (msg.channelId !== threadId) continue;
        if (msg.id === before) { cursorFound = true; break; }
        page.push({ id: msg.id, authorId: msg.authorId, content: msg.content, createdAtMs: msg.createdAtMs });
        if (page.length > limit) page.shift();
      }
      if (!cursorFound) return { ok: false, error: '指定した発言が公開範囲にありません。', messages: [] };
      return { ok: true, messages: page, nextBefore: page.length === limit ? page[0]?.id : undefined };
    };
    return { storage, archive, readDiscussion, close,
      spent: () => PolityStorage.prototype.getDailyNonOpenAiSpendUsd.call({ polityDb: db }) };
  } catch (error) { close(); throw error; }
}

// This is the sole live write by a reviewer. Preserve the existing budget
// and spend ledger without initializing or migrating the operational schema.
export function recordReviewSpend(path: string, rows: readonly Parameters<PolityStorage['recordAiSpend']>[0][]) {
  if (!rows.length) return;
  const db = new Database(path, { fileMustExist: true });
  try {
    db.pragma('trusted_schema = OFF');
    db.transaction(() => {
      for (const row of rows) PolityStorage.prototype.recordAiSpend.call({ polityDb: db }, row);
    })();
  } finally { db.close(); }
}
