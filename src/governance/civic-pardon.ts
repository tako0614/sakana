import { db } from '../db.js';
import { getActiveConstitution, getGovernanceGuild } from './db.js';
import { getCivicPolicy } from './civic-policy.js';
import { pardonAuthority } from './civic-penalties.js';
import { isPermanentLife, pardonLife } from './civic-justice.js';

export interface Pardon {
  id: number;
  guild_id: string;
  case_id: number;
  proposer_id: string;
  observer_role_id: string;
  reason: string;
  opened_at: number;
  closes_at: number;
  state: 'open' | 'passed' | 'failed' | 'cancelled';
  eligible: number;
  yes: number;
}

db.exec(`
  CREATE TABLE IF NOT EXISTS civic_pardons (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL, case_id INTEGER NOT NULL, proposer_id TEXT NOT NULL, reason TEXT NOT NULL,
    observer_role_id TEXT NOT NULL, opened_at INTEGER NOT NULL, closes_at INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('open','passed','failed','cancelled'))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS civic_pardon_open_case
    ON civic_pardons(guild_id,case_id) WHERE state='open';
  CREATE TABLE IF NOT EXISTS civic_pardon_observers (
    pardon_id INTEGER NOT NULL REFERENCES civic_pardons(id),
    user_id TEXT NOT NULL, choice TEXT CHECK(choice IN ('yes','no')),
    PRIMARY KEY(pardon_id,user_id)
  );
`);

const tally = `
  SELECT p.*, count(*) AS eligible,
    count(*) FILTER (WHERE o.choice='yes') AS yes
  FROM civic_pardons p JOIN civic_pardon_observers o ON o.pardon_id=p.id
  WHERE p.guild_id=?`;
const lookup = db.prepare<[string, number], Pardon>(tally + ' AND p.id=? GROUP BY p.id');
const pending = db.prepare<[string], Pardon>(tally + " AND p.state='open' GROUP BY p.id ORDER BY p.id");

export function getPardon(guildId: string, id: number): Pardon | null {
  return lookup.get(guildId, id) ?? null;
}

export function openPardons(guildId: string): Pardon[] {
  return pending.all(guildId);
}

function activePolicy(guildId: string) {
  if (getGovernanceGuild(guildId)?.status !== 'active') return null;
  const legal = getActiveConstitution(guildId);
  return pardonAuthority(guildId, legal?.rules) ? getCivicPolicy(legal) : null;
}

export function eligiblePardonCase(guildId: string, caseId: number): boolean {
  return !!db.prepare(`SELECT 1 FROM governance_civic_judgments
    WHERE guild_id=? AND case_id=? AND state='active' AND ends_at IS NULL`).get(guildId, caseId) &&
    isPermanentLife(caseId);
}

/** The Discord adapter supplies only verified human observers. Proposing counts only for a rostered observer. */
export function proposePardon(
  guildId: string,
  caseId: number,
  proposerId: string,
  observerIds: readonly string[],
  reason: string,
  now = Date.now(),
): Pardon {
  const observers = new Set(observerIds);
  if (!observers.size || [...observers].some((id) => !id.trim())) {
    throw new Error('observer名簿が空または不正です。');
  }
  if (observers.size < 2) throw Error('恩赦にはobserverが2人以上必要です。');
  if (!reason.trim() || !proposerId.trim()) throw new Error('恩赦の提案者と理由が必要です。');
  return db.transaction(() => {
    expirePardons(guildId, now);
    const policy = activePolicy(guildId);
    if (!policy?.observerRoleId) throw new Error('observerを指定した市民手続が有効ではありません。');
    if (!eligiblePardonCase(guildId, caseId)) throw new Error('執行中の無期限の終身刑だけが恩赦の対象です。');
    if (
      db.prepare("SELECT 1 FROM civic_pardons WHERE guild_id=? AND case_id=? AND state='open'").get(
        guildId,
        caseId,
      )
    ) {
      throw new Error('この事件の恩赦は既に提案されています。');
    }
    const result = db.prepare(`INSERT INTO civic_pardons
      (guild_id,case_id,proposer_id,reason,observer_role_id,opened_at,closes_at,state) VALUES(?,?,?,?,?,?,?,'open')`)
      .run(guildId, caseId, proposerId, reason.trim(), policy.observerRoleId, now, now + 86_400_000);
    const id = Number(result.lastInsertRowid);
    const add = db.prepare('INSERT INTO civic_pardon_observers(pardon_id,user_id,choice) VALUES(?,?,?)');
    for (const userId of observers) add.run(id, userId, userId === proposerId ? 'yes' : null);
    return lookup.get(guildId, id)!;
  }).immediate();
}

export function cancelPardon(guildId: string, id: number): void {
  db.prepare("UPDATE civic_pardons SET state='cancelled' WHERE guild_id=? AND id=? AND state='open'").run(
    guildId,
    id,
  );
}

export function consentPardon(guildId: string, id: number, userId: string, now?: number): Pardon {
  return db.transaction(() => {
    const p = getPardon(guildId, id);
    // A concurrent writer can hold the lock across the deadline. Check after acquiring it.
    const at = now ?? Date.now();
    if (!p || p.state !== 'open' || at < p.opened_at || at >= p.closes_at) throw Error('恩赦の受付期間外です。');
    if (activePolicy(guildId)?.observerRoleId !== p.observer_role_id || !eligiblePardonCase(guildId, p.case_id)) {
      throw Error('現在は恩赦の対象外です。');
    }
    const change = db.prepare(
      "UPDATE civic_pardon_observers SET choice='yes' WHERE pardon_id=? AND user_id=? AND choice IS NULL",
    ).run(id, userId);
    if (!change.changes) throw Error('すでに同意済みか、提案時のobserver名簿に含まれていません。');
    if (getPardon(guildId, id)!.yes === 2) {
      if (
        !db.prepare("UPDATE civic_pardons SET state='passed' WHERE guild_id=? AND id=? AND state='open'").run(
          guildId,
          id,
        ).changes
      ) throw Error('提案の状態が変わりました。');
      pardonLife(guildId, p.case_id);
    }
    return getPardon(guildId, id)!;
  }).immediate();
}

export function expirePardons(guildId: string, now = Date.now()) {
  db.prepare("UPDATE civic_pardons SET state='failed' WHERE guild_id=? AND state='open' AND closes_at<=?").run(
    guildId,
    now,
  );
}
