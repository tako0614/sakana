import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

const directory = mkdtempSync(join(tmpdir(), 'civic-release-'));
process.env.DATABASE_PATH = join(directory, 'legacy.sqlite');
process.env.DOTENV_CONFIG_PATH = '/dev/null';
const boot = () => execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
  "import { governanceDatabase } from './src/governance/db.ts'; governanceDatabase.close()"]);
try {
  boot();
  const legacy = new Database(process.env.DATABASE_PATH);
  const view = legacy.prepare("SELECT sql FROM sqlite_master WHERE name='civic_pending_releases'").get().sql;
  legacy.exec('DROP VIEW civic_pending_releases');
  legacy.exec(view.replace(",'pardoned'", ''));
  legacy.exec(`
    INSERT INTO civic_role_receipts VALUES('g','u','role','owned','{}','{}',100);
    INSERT INTO governance_civic_judgments
      (case_id,guild_id,user_id,law_id,law_hash,offense_code,panels_json,state,started_at,live)
      VALUES(1,'g','u',1,'hash','test','[]','pardoned',1,1),
            (2,'g','u',1,'hash','test','[]','active',2,1);
    INSERT INTO civic_effect_roles VALUES(1,'g','u','role');
  `);
  assert.equal(legacy.prepare('SELECT 1 FROM civic_unreleased_roles').get(), undefined);
  legacy.close();
  boot();
  const { governanceDatabase: db, civicRolePaused } = await import('../src/governance/db.js');
  assert.equal(civicRolePaused('g','role'), true);
  assert.equal(civicRolePaused('g','other'), false);
  assert.equal(civicRolePaused('other','role'), false);
  db.exec("INSERT INTO civic_effect_roles VALUES(2,'g','u','role')");
  assert.equal(civicRolePaused('g','role'), false);
  db.exec("UPDATE governance_civic_judgments SET state='expired' WHERE case_id=2");
  assert.equal(civicRolePaused('g','role'), true);
  db.exec("DELETE FROM civic_role_receipts");
  assert.equal(civicRolePaused('g','role'), false);
  assert.equal(db.prepare('SELECT 1 FROM civic_effect_roles').get(), undefined);
  db.close();
  console.log('civic release migration and restart passed');
} finally {
  rmSync(directory, { recursive: true, force: true });
}
