import 'dotenv/config';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadOrCreateSigningKey } from '../physics/signing.js';
import { PolityWatchdog } from './index.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

function main(): void {
  const repoDir = process.env.POLITY_REPO_DIR?.trim() || REPO_ROOT;
  const runtimeRootDir = process.env.POLITY_RUNTIME_ROOT?.trim() || resolve(REPO_ROOT, 'polity-runtime');
  const signingKey = loadOrCreateSigningKey();

  const watchdog = new PolityWatchdog({
    repoDir,
    runtimeRootDir,
    signingKey,
    entryRelPath: 'host/boot.ts',
  });

  if (!watchdog.readState()) {
    const state = watchdog.initializeGenesis();
    console.log(`[watchdog:runner] Initialized Genesis slot=${state.activeSlot} commit=${state.activeCommit}`);
  } else {
    const state = watchdog.readState()!;
    console.log(`[watchdog:runner] Resuming active slot=${state.activeSlot} commit=${state.activeCommit}`);
  }

  watchdog.startActiveProcess({
    env: {
      POLITY_REPO_DIR: repoDir,
      POLITY_RUNTIME_ROOT: runtimeRootDir,
      POLITY_SIGNING_KEY: signingKey,
    },
  });

  const stop = (sig: string) => {
    console.log(`[watchdog:runner] ${sig} received; stopping active slot.`);
    watchdog.stopActiveProcess();
    process.exit(0);
  };
  process.once('SIGTERM', () => stop('SIGTERM'));
  process.once('SIGINT', () => stop('SIGINT'));
}

main();
