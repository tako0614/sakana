// Isolated public archive for tests that exercise the governance and voting layers.
export function memoryArchive(rows) {
  const ordered = guildId => rows.filter(m => m.guildId === guildId && !m.deleted && !m.private && !m.bot)
    .sort((a, b) => a.createdAtMs - b.createdAtMs || a.id.localeCompare(b.id));
  return {
    streamPublicMemory(guildId, { sinceMs, untilMs }) {
      return ordered(guildId).filter(m => m.createdAtMs >= sinceMs && m.createdAtMs <= untilMs);
    },
    getPublicMessagesAround(guildId, id, { before = 1, after = 1, includeReplyParent = true } = {}) {
      const all = ordered(guildId);
      const anchor = all.find(m => m.id === id);
      if (!anchor) return [];
      const same = all.filter(m => m.channelId === anchor.channelId);
      const i = same.indexOf(anchor);
      return same.filter((m, j) => (i - before <= j && j <= i + after) ||
        (includeReplyParent && m.id === anchor.replyToMessageId));
    },
  };
}
