// Each check gets its own process, temporary databases and test-only credentials.
// Nothing here opens a Discord connection or runs the live deployment checks.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const checks = [
  'autonomous-loop',
  'civic-inquiry',
  'civic-standing',
  'civic-signals',
  'akagumi-restart-laws',
  'akagumi-restart',
  'civic-rule-guide',
  'governance',
  'agentic-governance',
  'autonomous-governance',
  'governance-recovery',
  'parliament',
  'manual-execution',
  'lawsite',
  'civic-release-migration',
  'civic-policy',
  'civic-instance-law',
  'civic-setup',
  'akagumi-laws',
  'akagumi-integrity',
  'akagumi-deployment',
  'akagumi-alignment',
  'civic-store',
  'civic-review',
  'civic-opinion-batches',
  'civic-sources',
  'civic-cleanup',
  'screening-reasons',
  'civic-report-reasons',
  'civic-concurrency',
  'civic-extra-session',
  'civic-extra-discord',
  'civic-forum',
  'civic-ballots',
  'civic-all-vote',
  'civic-legality',
  'civic-intake',
  'civic-roles',
  'civic-role-access',
  'civic-role-manifest',
  'civic-role-adapter',
  'civic-penalties',
  'civic-sentencing',
  'civic-seat-evidence',
  'civic-trial',
  'civic-constitutional',
  'civic-order-panel',
  'civic-serious',
  'civic-effects',
  'civic-pardon',
  'civic-personal',
  'civic-adoption',
  'civic-cycle',
  'civic-scheduler',
  'governance-history',
  'governance-history-tools',
  'governance-v1-demo',
];
for (const name of checks) {
  const dir = mkdtempSync(join(tmpdir(), 'sakana-governance-'));
  try {
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/check-' + name + '.mjs'], {
      cwd: root,
      stdio: 'inherit',
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        TMPDIR: dir,
        TEMP: dir,
        TMP: dir,
        NODE_ENV: 'test',
        DOTENV_CONFIG_PATH: process.platform === 'win32' ? 'NUL' : '/dev/null',
        DATABASE_PATH: join(dir, 'main.sqlite'),
        ARCHIVE_DB_PATH: join(dir, 'archive.sqlite'),
        MEMORY_DB_PATH: join(dir, 'memory.sqlite'),
        MEMORY_ARTICLE_TREE_DB_PATH: join(dir, 'articles.sqlite'),
        AGENT_RUNTIME_PATH: join(dir, 'runtime.sqlite'),
        AGENT_DB_PATH: join(dir, 'agent.sqlite'),
        MEMORY_EMBEDDINGS: '0',
        AGENT_BROWSER: '0',
        SEMANTIC_SEARCH: '0',
        OPENROUTER_API_KEY: 'check',
      },
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(name + ' failed (' + (result.signal ?? result.status) + ')');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
console.log('check:governance-civic passed (' + checks.length + ' isolated checks)');
