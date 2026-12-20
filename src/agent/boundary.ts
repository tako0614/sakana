// Vexちゃんエージェントから Polity OS（憲法・法律・議案・歴史白書・監査連鎖）を読む読取専用境界。

import Database from 'better-sqlite3';
import { existsSync } from 'node:fs';
import { INITIAL_CONSTITUTION, renderCharterMarkdown } from '../../constitution/charter.js';

export interface GovernanceReservation {
  readonly ok: boolean;
  readonly governed: boolean;
  readonly scope?: 'sanction' | 'user' | 'guild';
  readonly retryAt?: number;
  readonly used?: number;
  readonly limit?: number;
}

export const historyProperties = {
  kind: { type: 'string', description: 'proposals | chronicle | audit | cases' },
  id: { type: 'string', description: '対象のIDまたはキー' },
  query: { type: 'string', description: '検索語' },
} as const;

export class GovernanceHistoryReader {
  readonly guildId: string;
  private checkpointState: unknown[] = [];

  constructor(guildId: string, _scope?: unknown) {
    this.guildId = guildId;
  }

  checkpoint(): unknown[] {
    return [...this.checkpointState];
  }

  restore(data: unknown): void {
    this.checkpointState = Array.isArray(data) ? [...data] : [];
  }

  assertCurrent(): void {
    // Polity OS records are append-only/snapshot-safe.
  }
}

function openPolityReadonly(): Database.Database | null {
  const path = process.env.POLITY_DB_PATH ?? 'polity.sqlite';
  if (!existsSync(path)) return null;
  try {
    return new Database(path, { readonly: true, timeout: 5_000 });
  } catch {
    return null;
  }
}

export function queryPolityGovernanceInfo(guildId: string, args: Record<string, unknown>): string {
  const action = String(args.action ?? 'status');
  if (action === 'constitution') {
    return renderCharterMarkdown();
  }

  const db = openPolityReadonly();
  try {
    if (action === 'status' || action === 'institutions' || action === 'procedures') {
      const proposalCount = db
        ? Number((db.prepare(`SELECT COUNT(*) AS c FROM proposals WHERE guild_id = ?`).get(guildId) as { c?: number } | undefined)?.c ?? 0)
        : 0;
      const docCount = db
        ? Number((db.prepare(`SELECT COUNT(*) AS c FROM chronicle_docs WHERE guild_id = ?`).get(guildId) as { c?: number } | undefined)?.c ?? 0)
        : 0;
      return JSON.stringify(
        {
          system: 'Sakana Polity OS',
          constitutionVersion: INITIAL_CONSTITUTION.version,
          canonicalLawModel: INITIAL_CONSTITUTION.canonicalLawModel,
          maxCitizenContextChars: INITIAL_CONSTITUTION.maxCitizenContextChars,
          proposalCount,
          chronicleDocCount: docCount,
          organs: ['organs/context-democracy', 'organs/chronicle', 'organs/parliament', 'organs/court', 'organs/human-brake'],
        },
        null,
        2,
      );
    }

    if (!db) {
      return JSON.stringify({ info: 'Polity DB is not initialized yet.', constitutionVersion: INITIAL_CONSTITUTION.version });
    }

    if (action === 'proposals' || action === 'proposal') {
      const id = typeof args.id === 'string' ? args.id.trim() : '';
      if (id) {
        const row = db.prepare(`SELECT * FROM proposals WHERE guild_id = ? AND proposal_id = ?`).get(guildId, id);
        return JSON.stringify(row ?? { error: 'proposal not found' }, null, 2);
      }
      const rows = db
        .prepare(`SELECT proposal_id, tier, status, title, summary, created_at_ms FROM proposals WHERE guild_id = ? ORDER BY created_at_ms DESC LIMIT 20`)
        .all(guildId);
      return JSON.stringify({ proposals: rows }, null, 2);
    }

    if (action === 'laws' || action === 'law') {
      const docs = db
        .prepare(`SELECT doc_key, kind, title, version, updated_at_ms FROM chronicle_docs WHERE guild_id = ? ORDER BY updated_at_ms DESC LIMIT 10`)
        .all(guildId);
      return JSON.stringify(
        {
          constitutionVersion: INITIAL_CONSTITUTION.version,
          activeModules: [
            'society/archive',
            'society/vex-bot',
            'society/community-life',
            'society/memory-wiki',
            'society/web-portal',
            'organs/context-democracy',
            'organs/chronicle',
            'organs/parliament',
            'organs/court',
            'organs/human-brake',
            'rules/spam-flood',
            'rules/privacy-doxxing',
            'rules/core-civility',
          ],
          chronicles: docs,
        },
        null,
        2,
      );
    }

    if (action === 'history') {
      const kind = String(args.kind ?? 'chronicle');
      if (kind === 'audit') {
        const rows = db
          .prepare(`SELECT seq, event_type, old_commit, new_commit, entry_hash, created_at_ms FROM audit_chain ORDER BY seq DESC LIMIT 25`)
          .all();
        return JSON.stringify({ auditChain: rows }, null, 2);
      }
      const docs = db
        .prepare(`SELECT doc_key, kind, title, version, content_md, updated_at_ms FROM chronicle_docs WHERE guild_id = ? ORDER BY updated_at_ms DESC LIMIT 5`)
        .all(guildId);
      return JSON.stringify({ chronicles: docs }, null, 2);
    }

    return JSON.stringify({ info: `Unsupported read action: ${action}` });
  } finally {
    db?.close();
  }
}

export const governance = {
  getGovernanceGuild: (guildId: string) => ({ guildId, system: 'polity-os' as const }),
  reserveGovernanceAgentAttempt: (_member: unknown, _messageId: string): GovernanceReservation => ({
    ok: true,
    governed: false,
  }),
};
