import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadOrCreateSigningKey } from '../physics/signing.js';
import { PolityStorage } from '../physics/storage.js';
import { PolityWatchdog } from './index.js';
import { WatchdogIpcServer } from './ipc.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

function resolveRuntimeIds(): { uid?: number; gid?: number } {
  const user = process.env.POLITY_RUNTIME_USER?.trim();
  if (!user) return {};
  try {
    const uid = Number(execFileSync('id', ['-u', user], { encoding: 'utf8' }).trim());
    const gid = Number(execFileSync('id', ['-g', user], { encoding: 'utf8' }).trim());
    if (Number.isInteger(uid) && Number.isInteger(gid)) return { uid, gid };
  } catch (error) {
    console.warn(`[watchdog:runner] Failed to resolve runtime user "${user}": ${String(error)}`);
  }
  return {};
}

function main(): void {
  const repoDir = process.env.POLITY_REPO_DIR?.trim() || REPO_ROOT;
  const runtimeRootDir = process.env.POLITY_RUNTIME_ROOT?.trim() || resolve(REPO_ROOT, 'polity-runtime');
  const signingKey = loadOrCreateSigningKey();
  const socketPath = process.env.POLITY_WATCHDOG_SOCK?.trim() || join(runtimeRootDir, 'watchdog.sock');
  const storage = new PolityStorage();

  const ids = resolveRuntimeIds();

  const watchdog = new PolityWatchdog({
    repoDir,
    runtimeRootDir,
    signingKey,
    entryRelPath: 'host/boot.ts',
    publicMirrorRemote: process.env.POLITY_PUBLIC_MIRROR_REMOTE?.trim() || undefined,
    publicMirrorBranch: process.env.POLITY_PUBLIC_MIRROR_BRANCH?.trim() || 'main',
    autoDeployWorker: process.env.POLITY_AUTO_DEPLOY_WORKER === '1',
    childUid: ids.uid,
    childGid: ids.gid,
  });

  if (!watchdog.readState()) {
    const state = watchdog.initializeGenesis();
    console.log(`[watchdog:runner] Initialized Genesis slot=${state.activeSlot} version=${state.activeVersion ?? 'v1.0.0'} commit=${state.activeCommit}`);
  } else {
    const state = watchdog.readState()!;
    console.log(`[watchdog:runner] Resuming active slot=${state.activeSlot} version=${state.activeVersion ?? 'v1.0.0'} commit=${state.activeCommit}`);
    watchdog.retryPendingMirrorSync(true);
  }

  // Start Privileged IPC Signer & Enactment Server.
  // ONLY this parent Watchdog process holds `signing.key`; child slot NEVER receives it.
  const ipcServer = new WatchdogIpcServer({
    socketPath,
    watchdog,
    storage,
    signingKey,
    socketMode: 0o660,
    socketGid: ids.gid,
  });
  console.log(`[watchdog:runner] Privileged IPC socket listening at ${socketPath}`);

  if (ids.uid !== undefined && ids.gid !== undefined) {
    console.log(`[watchdog:runner] Dropping child slot privileges to uid=${ids.uid} gid=${ids.gid}`);
  }

  let forwardedOpenAiKey: string | undefined;
  if (ids.uid !== undefined && !process.env.OPENAI_API_KEY && process.env.CREDENTIALS_DIRECTORY) {
    try {
      forwardedOpenAiKey = readFileSync(join(process.env.CREDENTIALS_DIRECTORY, 'openai-api-key'), 'utf8').trim();
    } catch {
      // Ignore if credential is absent.
    }
  }

  watchdog.watchAndRunActiveProcess({
    pollIntervalMs: Number(process.env.POLITY_WATCHDOG_POLL_MS ?? 2000),
    crashGraceMs: Number(process.env.POLITY_WATCHDOG_CRASH_GRACE_MS ?? 15_000),
    exitOnCrashLoop: true,
    childUid: ids.uid,
    childGid: ids.gid,
    stripSecretsFromChild: true,
    env: {
      POLITY_REPO_DIR: repoDir,
      POLITY_RUNTIME_ROOT: runtimeRootDir,
      POLITY_WATCHDOG_SOCK: socketPath,
      ...(forwardedOpenAiKey ? { OPENAI_API_KEY: forwardedOpenAiKey, CREDENTIALS_DIRECTORY: '' } : {}),
    },
    onTransition: (ev) => {
      console.log(`[watchdog:runner] Slot transition kind=${ev.kind} slot=${ev.slot} commit=${ev.commit}${ev.reason ? ` reason=${ev.reason}` : ''}`);
    },
  });

  const stop = (sig: string) => {
    console.log(`[watchdog:runner] ${sig} received; stopping active slot and IPC cleanly.`);
    void watchdog
      .stopAll(10_000)
      .then(() => ipcServer.close())
      .finally(() => {
        storage.close();
        process.exit(0);
      });
  };
  process.once('SIGTERM', () => stop('SIGTERM'));
  process.once('SIGINT', () => stop('SIGINT'));
}

main();
