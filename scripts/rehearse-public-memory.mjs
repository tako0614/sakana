import Database from 'better-sqlite3';
import { INITIAL_CONSTITUTION } from '../constitution/charter.ts';
import { createReviewArchive } from '../host/watchdog/review-archive.ts';
import { readBallotContexts } from '../laws/democracy/store.ts';
import { sanitizeUntrustedText } from '../host/physics/prompt-guard.ts';
import { renderBallotBlock, evaluateCitizen, prepareBallotProposal } from '../laws/democracy/ballot-agent.ts';

// In-process only. The caller supplies a current roster and ACL snapshot before
// either DB is opened. No network client, transcript, score or write API here.
export async function rehearsePublicMemory({
  archivePath, polityPath, guildId, currentMemberIds, publicChannelIds, asOfMs,
}) {
  if (!guildId || !(currentMemberIds instanceof Set) || !Array.isArray(publicChannelIds) ||
      !Number.isSafeInteger(asOfMs) || asOfMs < 0) throw new Error('Missing rehearsal scope');
  const databases = [];
  function openReadOnly(path) {
    const db = new Database(path, { readonly: true, fileMustExist: true, timeout: 5000 });
    databases.push(db);
    db.pragma('query_only = ON');
    db.exec('BEGIN');
    return db;
  }
  try {
    const polityDb = openReadOnly(polityPath);
    const archiveDb = openReadOnly(archivePath);
    const storage = { polityDb, getArchiveDb: () => archiveDb };
    const archive = createReviewArchive(storage, guildId, publicChannelIds, asOfMs);
    const totals = { humans: currentMemberIds.size, publicChannels: publicChannelIds.length,
      eligible: 0, recentPublicPosts: 0, publicPostsScanned: 0, eligibleHistory: 0,
      selected: 0, initialView: 0, fullHistoryFits: 0, replyContexts: 0,
      selectedChars: 0, largestSelectionChars: 0 };
    const scan = archive.streamPublicMemory;
    archive.streamPublicMemory = function* (guild, options) {
      for (const post of scan(guild, options)) {
        if (options.sinceMs === 0) totals.publicPostsScanned++;
        else totals.recentPublicPosts++;
        yield post;
      }
    };
    const slots = await readBallotContexts(storage, guildId, { nowMs: asOfMs, currentMemberIds, archive });
    const seen = new Set();
    const proposal = prepareBallotProposal('検証用。採点しない。');
    for (const slot of slots) {
      if (seen.has(slot.userId) || !currentMemberIds.has(slot.userId) || slot.guildId !== guildId ||
          slot.updatedAtMs > asOfMs || slot.updatedAtMs < asOfMs - INITIAL_CONSTITUTION.activeCitizenWindowMs ||
          slot.effectiveText.length > INITIAL_CONSTITUTION.maxCitizenContextChars ||
          slot.originalBlocks.length !== new Set(slot.memory.selectedIds).size) {
        throw new Error('Rehearsal evidence invariant failed');
      }
      seen.add(slot.userId);
      totals.eligible++;
      totals.eligibleHistory += slot.memory.totalMessages;
      totals.selected += slot.originalBlocks.length;
      totals.selectedChars += slot.effectiveText.length;
      totals.largestSelectionChars = Math.max(totals.largestSelectionChars, slot.effectiveText.length);
      totals.fullHistoryFits += Number(slot.memory.totalMessages === slot.originalBlocks.length);
      totals.replyContexts += slot.originalBlocks.filter(block => block.includes('\n')).length;
      // Check the content of the actual initial request, not its advertised count.
      // Interrupt at the model boundary, without returning a synthetic vote.
      const complete = new Error('Rehearsal complete');
      const ctx = { host: { canonicalAi: async request => {
        const body = request.messages[1];
        const material = sanitizeUntrustedText(slot.originalBlocks.map(renderBallotBlock).join('\n'), Infinity);
        if (!material || body?.role !== 'user' || !body.content.slice(body.cachePrefixChars).includes(material)) {
          throw new Error('Selected originals missing from the initial private evidence');
        }
        totals.initialView += slot.originalBlocks.length;
        throw complete;
      } } };
      try {
        await evaluateCitizen(ctx, guildId, 'A', proposal, slot);
        throw new Error('Unexpected rehearsal score');
      } catch (error) { if (error !== complete) throw error; }
    }
    return { asOfMs, ...totals };
  } finally {
    for (const db of databases.reverse()) db.close();
  }
}
