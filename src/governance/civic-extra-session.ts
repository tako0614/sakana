import { randomUUID } from 'node:crypto';
import type { Guild } from 'discord.js';
import { getActiveConstitution, getGovernanceGuild } from './db.js';
import { getCivicPolicy } from './civic-policy.js';
import { validObserverRole } from './civic-observer.js';
import {
  addCivicExtraApproval,
  createCivicExtraRequest,
  getCivicExtraRequest,
  type CivicExtraState,
} from './civic-store.js';

function activeObserverPolicy(guildId: string) {
  const governance = getGovernanceGuild(guildId);
  const constitution = getActiveConstitution(guildId);
  const policy = constitution ? getCivicPolicy(constitution) : null;
  const observerRoleId = policy?.observerRoleId;
  if (!governance || governance.status !== 'active' || !constitution || constitution.rules?.recovery || !observerRoleId) return null;
  return { governance, constitution, policy, observerRoleId };
}

export async function hasCurrentHumanObserverApproval(
  guild: Guild,
  userId: string,
  observerRoleId: string,
): Promise<boolean> {
  try {
    if (!await validObserverRole(guild, observerRoleId)) return false;
    const member = await guild.members.fetch({ user: userId, force: true, cache: false });
    return member.id === userId && !member.user.bot && member.roles.cache.has(observerRoleId);
  } catch {
    return false;
  }
}

function unavailable(id = ''): CivicExtraState {
  return { id, status: 'unavailable', approvals: 0, expiresAt: null };
}

/** The requester is the first human approval. Retrying returns the same pending request. */
export async function createCivicExtraSessionRequest(
  guild: Guild,
  requesterId: string,
  now = Date.now(),
): Promise<CivicExtraState> {
  const current = activeObserverPolicy(guild.id);
  if (
    !current || !await hasCurrentHumanObserverApproval(guild, requesterId, current.observerRoleId)
  ) return unavailable();
  return createCivicExtraRequest({
    guildId: guild.id,
    requesterId,
    observerRoleId: current.observerRoleId,
    now,
    id: randomUUID(),
  });
}

/**
 * Rechecks both human approvals against the current active observer role before
 * atomically claiming the existing civic parliament pipeline.
 */
export async function approveCivicExtraSessionRequest(
  guild: Guild,
  requestId: string,
  approverId: string,
  now = Date.now(),
  onClaim?: () => Promise<void>,
): Promise<CivicExtraState> {
  const request = getCivicExtraRequest(requestId);
  if (!request || request.guild_id !== guild.id) return unavailable(requestId);
  if (request.status === 'completed') {
    return { id: request.id, status: 'completed', approvals: 2, expiresAt: request.expires_at,
      ...(request.session_id === null ? {} : { sessionId: request.session_id }) };
  }
  if (request.status === 'expired' || now >= request.expires_at) {
    return { id: request.id, status: 'expired', approvals: 0, expiresAt: request.expires_at };
  }
  const current = activeObserverPolicy(guild.id);
  if (
    !current || current.observerRoleId !== request.observer_role_id ||
    !await hasCurrentHumanObserverApproval(guild, request.requester_id, request.observer_role_id) ||
    !await hasCurrentHumanObserverApproval(guild, approverId, request.observer_role_id)
  ) return unavailable(requestId);

  const latest = activeObserverPolicy(guild.id);
  if (
    !latest || latest.observerRoleId !== request.observer_role_id ||
    latest.constitution.id !== current.constitution.id
  ) return unavailable(requestId);

  const state = addCivicExtraApproval({ id: requestId, guildId: guild.id, approverId, now });
  if (state.status !== 'convened' || !state.claimed || !state.attempt) return state;
  // The card acknowledges the two signatures before the potentially long review.
  if (onClaim) await onClaim().catch(() => console.warn('臨時国会の審議中表示を更新できませんでした。'));
  try {
    const { runParliamentSession } = await import('./parliament.js');
    const result = await runParliamentSession(guild, current.governance, now, {
      manual: true,
      extraSessionRequestId: requestId,
      extraSessionAttempt: state.attempt,
      extraSessionObserverRoleId: request.observer_role_id,
    });
    const completed = getCivicExtraRequest(requestId);
    if (completed?.status === 'completed') {
      return {
        id: requestId,
        status: 'completed',
        approvals: JSON.parse(completed.approvals_json).length,
        expiresAt: completed.expires_at,
        ...(completed.session_id === null ? {} : { sessionId: completed.session_id }),
      };
    }
    if (result === null) {
      const { failCivicExtraRequest } = await import('./civic-store.js');
      failCivicExtraRequest(guild.id, requestId, state.attempt);
      return { ...state, status: "pending", approvals: 1, claimed: false };
    }
    throw new Error('臨時国会の記録を確認できません。');
  } catch {
    const { failCivicExtraRequest } = await import('./civic-store.js');
    failCivicExtraRequest(guild.id, requestId, state.attempt);
    return { ...state, status: "pending", approvals: 1, claimed: false };
  }
}
