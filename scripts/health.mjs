import { spawnSync } from 'node:child_process';
import { devNull } from 'node:os';

// Ignore credentials, production paths and the local dotenv file.
const check = spawnSync(process.execPath, ['--import', 'tsx', 'host/boot.ts', '--health-check'], {
  stdio: 'inherit', env: {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TMPDIR: process.env.TMPDIR,
    DOTENV_CONFIG_PATH: devNull, POLITY_DB_PATH: ':memory:', ARCHIVE_DB_PATH: ':memory:',
    DATABASE_PATH: ':memory:', AGENT_RUNTIME_PATH: ':memory:', MEMORY_DB_PATH: ':memory:',
  },
});
if (check.error) throw check.error;
process.exitCode = check.status ?? 1;
