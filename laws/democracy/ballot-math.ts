import { meanApprovalPct } from '../../constitution/approval.js';
import type { DecisionAnswer } from '../../constitution/types.js';
import type { CitizenEvaluationEntry, DeterministicSocialScore } from './api.js';

export function clampApprovalPct(value: number): number {
  if (!Number.isFinite(value) || value < 0 || value > 100) throw new Error('Invalid citizen percentage');
  return Math.round(value * 10) / 10;
}

export function approvalFromDecision(answer: DecisionAnswer | undefined) {
  if (answer?.type !== 'noul' || typeof answer.noul !== 'number') throw new Error('Missing citizen percentage');
  const approvalPct = clampApprovalPct(answer.noul * 100);
  return { approvalPct, reason: `公開発言との適合度 ${approvalPct}%` };
}

export function aggregateSocialScores(
  entries: readonly CitizenEvaluationEntry[],
  options: number | {
    readonly totalActiveCitizens?: number;
    readonly batchesExecuted?: number;
    readonly consistencyChecksPassed?: boolean;
    readonly impactBrief?: string;
  } = {},
): DeterministicSocialScore {
  const opts = typeof options === 'number' ? { batchesExecuted: options } : options;
  const evaluatedCitizens = entries.length;
  const totalActiveCitizens = opts.totalActiveCitizens ?? evaluatedCitizens;
  const consistencyChecksPassed = (opts.consistencyChecksPassed ?? true)
    && evaluatedCitizens === totalActiveCitizens
    && new Set(entries.map(e => e.userId)).size === evaluatedCitizens;
  // Add integer tenths so ties never depend on evaluation order.
  const weightedMargin = entries.reduce((sum, e) => sum + Math.round(clampApprovalPct(e.approvalPct) * 10) - 500, 0) / 10;
  const approvalRatePct = meanApprovalPct(weightedMargin, evaluatedCitizens);
  return {
    totalActiveCitizens, evaluatedCitizens, approvalRatePct, weightedMargin,
    recommended: consistencyChecksPassed && totalActiveCitizens > 0 && approvalRatePct > 50,
    consistencyChecksPassed, batchesExecuted: opts.batchesExecuted ?? 0,
    ...(opts.impactBrief?.trim() ? { impactBrief: opts.impactBrief.trim() } : {}),
    entries,
  };
}
