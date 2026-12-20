import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const scratch = mkdtempSync(join(process.env.TMPDIR ?? '/root/dev/tmp', 'sakana-civic-extra-'));
process.env.DATABASE_PATH = join(scratch, 'main.sqlite');
process.env.ARCHIVE_DB_PATH = join(scratch, 'archive.sqlite');
process.env.MEMORY_DB_PATH = join(scratch, 'memory.sqlite');

try {
  const { db } = await import('../src/db.js');
  const store = await import('../src/governance/civic-store.js');
  const { CIVIC_LIMITS } = await import('../src/governance/civic-policy.js');
  const { hasCurrentHumanObserverApproval } = await import('../src/governance/civic-extra-session.js');

  const DAY = 86_400_000;
  const HOUR = 3_600_000;
  const now = Date.UTC(2027, 0, 5, 0, 0, 0); // 09:00 JST
  const policy = { version: 1, voteMode: 'all', observerRoleId: null, ...CIVIC_LIMITS, hourJst: 9 };
  const guildId = '123456789012345679';
  const requester = '123456789012345680';
  const approver = '123456789012345681';
  const roleId = '123456789012345682';

  // The extra request shares neither a row nor a claim with the once-per-JST-day schedule.
  const daily = store.claimCivicDay(guildId, now, policy);
  assert.ok(daily);
  assert.equal(daily.day, '2027-01-05');
  const request = store.createCivicExtraRequest({ guildId, requesterId: requester, observerRoleId: roleId, now, id: 'extra-1' });
  assert.equal(request.status, 'pending');
  assert.equal(request.approvals, 1);
  assert.equal(store.claimCivicDay(guildId, now, policy), null, 'one daily claim remains the only same-day claim');
  assert.equal(store.claimCivicDay(guildId, now + DAY, policy)?.day, '2027-01-06', 'extra session must not consume tomorrow');
  store.releaseCivicDay(daily);

  // Re-display is idempotent; the requester cannot supply the second approval.
  assert.equal(store.createCivicExtraRequest({ guildId, requesterId: approver, observerRoleId: roleId, now, id: 'extra-replay' }).id, request.id);
  const selfApproval = store.addCivicExtraApproval({ id: request.id, guildId, approverId: requester, now: now + 1 });
  assert.equal(selfApproval.status, 'pending');
  assert.equal(selfApproval.approvals, 1);

  const convened = store.addCivicExtraApproval({ id: request.id, guildId, approverId: approver, now: now + 2 });
  assert.equal(convened.status, 'convened');
  assert.equal(convened.claimed, true);
  assert.equal(convened.attempt, 1);
  const replay = store.addCivicExtraApproval({ id: request.id, guildId, approverId: approver, now: now + 3 });
  assert.equal(replay.status, 'convened');
  assert.equal(replay.claimed, false, 'a running session can only be claimed once');

  // A failed technical attempt is retryable within the one-hour request, but drops the second signature.
  store.failCivicExtraRequest(guildId, request.id, 1);
  assert.deepEqual(JSON.parse(store.getCivicExtraRequest(request.id).approvals_json), [requester]);
  const retry = store.addCivicExtraApproval({ id: request.id, guildId, approverId: approver, now: now + 4 });
  assert.equal(retry.attempt, 2);
  store.failCivicExtraRequest(guildId, request.id, 1);
  assert.equal(store.getCivicExtraRequest(request.id).status, 'running', 'stale attempt cannot release a newer claim');
  store.completeCivicExtraRequest(guildId, request.id, 2, 41, '臨時会期の記録', now + 5);
  assert.equal(store.createCivicExtraRequest({ guildId, requesterId: requester, observerRoleId: roleId, now: now + 6, id: 'extra-cooldown' }).status, 'completed');

  // Requests expire after one hour, and an expired two-signature request cannot convene.
  const later = now + DAY + 10;
  const expired = store.createCivicExtraRequest({ guildId, requesterId: requester, observerRoleId: roleId, now: later, id: 'extra-expiry' });
  const expiredApproval = store.addCivicExtraApproval({ id: expired.id, guildId, approverId: approver, now: later + HOUR });
  assert.equal(expiredApproval.status, 'expired');

  const fakeGuild = (user) => ({
    id: guildId,
    roles: { fetch: async (id) => id === roleId ? {
      id, managed: false, permissions: { has: () => false },
    } : null },
    members: { fetch: async (options) => {
      assert.deepEqual(options, { user: user.id, force: true, cache: false });
      return {
        id: user.id,
        user: { bot: user.bot },
        roles: { cache: { has: (id) => user.roles.includes(id) } },
      };
    } },
  });
  assert.equal(await hasCurrentHumanObserverApproval(fakeGuild({ id: requester, bot: false, roles: [roleId] }), requester, roleId), true);
  assert.equal(await hasCurrentHumanObserverApproval(fakeGuild({ id: requester, bot: true, roles: [roleId] }), requester, roleId), false);
  assert.equal(await hasCurrentHumanObserverApproval(fakeGuild({ id: requester, bot: false, roles: [] }), requester, roleId), false);
  assert.equal(await hasCurrentHumanObserverApproval(fakeGuild({ id: requester, bot: false, roles: [roleId] }), approver, roleId), false);

  db.close();
  console.log('check-civic-extra-session: replay, expiry, daily schedule independence, attempt lease, cooldown, and current human observer checks passed');
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
