import assert from 'node:assert/strict';

import { INITIAL_CONSTITUTION } from '../constitution/charter.ts';
import { ConstitutionalRuntime } from '../constitution/runtime.ts';

const quietHost = { activeCommit: 'test', repoDir: '/tmp', storage: {}, discord: null };
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function checkTimeoutKeepsOwnership() {
  let release;
  let runs = 0;
  const blocked = new Promise((resolve) => { release = resolve; });
  const runtime = new ConstitutionalRuntime({
    modules: [{
      manifest: {
        domain: 'society/schedule-lock-test', title: 'schedule lock test', version: '1', summary: '',
        capabilities: [], schedules: [{ id: 'slow', intervalMs: 1_000, timeoutMs: 10 }],
      },
      async onSchedule() {
        runs += 1;
        if (runs === 1) await blocked;
      },
    }],
    host: quietHost,
  });

  const releaseTimer = setTimeout(release, 50);
  await runtime.runSchedule('society/schedule-lock-test', 'slow');
  assert.equal(runs, 1, 'the first invocation must time out while remaining in flight');
  await runtime.runSchedule('society/schedule-lock-test', 'slow');
  assert.equal(runs, 1, 'a timed out invocation must retain its lock until it settles');
  release();
  clearTimeout(releaseTimer);
  await pause(0);
  await runtime.runSchedule('society/schedule-lock-test', 'slow');
  assert.equal(runs, 2, 'the lock must release once the original invocation settles');
}

async function checkTrippedPoliceCleanupIsNarrow() {
  let expiryRuns = 0;
  let otherRuns = 0;
  const runtime = new ConstitutionalRuntime({
    modules: [{
      manifest: {
        domain: 'police', title: 'police test', version: '1', summary: '', capabilities: [],
        schedules: [
          { id: 'expire-sanctions', intervalMs: 1_000, timeoutMs: 100 },
          { id: 'ai-review', intervalMs: 1_000, timeoutMs: 100 },
        ],
      },
      async onSchedule(id) {
        if (id === 'ai-review') throw new Error('AI provider unavailable');
        if (id === 'expire-sanctions') expiryRuns += 1;
        else otherRuns += 1;
      },
    }],
    host: quietHost,
    policy: { ...INITIAL_CONSTITUTION, circuitBreakerThreshold: 1 },
  });

  await runtime.runSchedule('police', 'ai-review');
  assert.equal(runtime.getStatus().trippedDomains.some(({ domain }) => domain === 'police'), true);
  await runtime.runSchedule('police', 'expire-sanctions');
  await runtime.runSchedule('police', 'ai-review');
  await runtime.runSchedule('police', 'not-registered');
  assert.equal(expiryRuns, 1, 'registered police sanction expiry must run while police AI work is tripped');
  assert.equal(otherRuns, 0, 'the tripped exception must not allow other schedules through');
  assert.equal(runtime.getStatus().trippedDomains.some(({ domain }) => domain === 'police'), true,
    'successful cleanup must not clear the circuit for failed AI work');
}

await checkTimeoutKeepsOwnership();
await checkTrippedPoliceCleanupIsNarrow();
console.log('Schedule ownership checks passed.');
