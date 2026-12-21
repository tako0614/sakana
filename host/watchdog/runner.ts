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
    publicMirrorRemote: process.env.POLITY_PUBLIC_MIRROR_REMOTE?.trim() || undefined,
  });

  if (!watchdog.readState()) {
    const state = watchdog.initializeGenesis();
    console.log(`[watchdog:runner] Initialized Genesis slot=${state.activeSlot} commit=${state.activeCommit}`);
  } else {
    const state = watchdog.readState()!;
    console.log(`[watchdog:runner] Resuming active slot=${state.activeSlot} commit=${state.activeCommit}`);
  }

  watchdog.watchAndRunActiveProcess({
    pollIntervalMs: Number(process.env.POLITY_WATCHDOG_POLL_MS ?? 2000),
    crashGraceMs: Number(process.env.POLITY_WATCHDOG_CRASH_GRACE_MS ?? 15_000),
    env: {
      POLITY_REPO_DIR: repoDir,
      POLITY_RUNTIME_ROOT: runtimeRootDir,
      POLITY_SIGNING_KEY: signingKey,
    },
    onTransition: (ev) => {
      console.log(`[watchdog:runner] Slot transition kind=${ev.kind} slot=${ev.slot} commit=${ev.commit}${ev.reason ? ` reason=${ev.reason}` : ''}`);
    },
  });

  const stop = (sig: string) => {
    console.log(`[watchdog:runner] ${sig} received; stopping active slot gracefully.`);
    void watchdog.stopAll(10_000).finally(() => process.exit(0));
  };
  process.once('SIGTERM', () => stop('SIGTERM'));
  process.once('SIGINT', () => stop('SIGINT'));
}

main();
