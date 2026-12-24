import { db } from '../../shared/db.js';

export type AgentRagState = { enabled: boolean; revision: string };

type RagRow = { enabled: number; revision: number };

db.exec(`
  CREATE TABLE IF NOT EXISTS agent_rag_settings (
    guild_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    revision INTEGER NOT NULL CHECK (revision > 0),
    updated_at INTEGER NOT NULL,
    updated_by TEXT NOT NULL
  )
`);

function envDefault(): boolean {
  const raw = process.env.AGENT_RAG_ENABLED;
  if (raw === undefined || raw.trim() === '') return true;
  switch (raw.trim().toLowerCase()) {
    case '1': case 'true': case 'yes': case 'on': return true;
    case '0': case 'false': case 'no': case 'off': return false;
    default: throw new Error(`Invalid AGENT_RAG_ENABLED value: ${raw}`);
  }
}

export function getAgentRagState(guildId: string): AgentRagState {
  const row = db.prepare<[string], RagRow>('SELECT enabled, revision FROM agent_rag_settings WHERE guild_id = ?').get(guildId);
  if (row) return { enabled: row.enabled === 1, revision: `guild:${row.revision}` };
  const enabled = envDefault();
  return { enabled, revision: `env:${enabled ? 'on' : 'off'}` };
}

export function setAgentRagEnabled(guildId: string, enabled: boolean, updatedBy: string): AgentRagState {
  if (typeof enabled !== 'boolean') throw new TypeError('enabled must be a boolean');
  const transaction = db.transaction(() => {
    const row = db.prepare<[string], { revision: number }>('SELECT revision FROM agent_rag_settings WHERE guild_id = ?').get(guildId);
    const revision = (row?.revision ?? 0) + 1;
    db.prepare(`INSERT INTO agent_rag_settings (guild_id, enabled, revision, updated_at, updated_by)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(guild_id) DO UPDATE SET enabled=excluded.enabled, revision=excluded.revision,
        updated_at=excluded.updated_at, updated_by=excluded.updated_by`)
      .run(guildId, enabled ? 1 : 0, revision, Date.now(), updatedBy);
    return { enabled, revision: `guild:${revision}` };
  });
  return transaction();
}

export function assertAgentRagCurrent(guildId: string, state: AgentRagState): void {
  const current = getAgentRagState(guildId);
  if (current.revision !== state.revision || current.enabled !== state.enabled) {
    const error = new Error('Agent RAG state changed during this run') as Error & { code: string };
    error.code = 'AGENT_CONTEXT_INVALIDATED';
    throw error;
  }
}

export function ragExecutionId(baseRunId: string, state: AgentRagState): string {
  return `${baseRunId}:rag:${encodeURIComponent(state.revision)}`;
}
