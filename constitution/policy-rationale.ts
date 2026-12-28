/** Public, proposal-level account of the issue, change, expected burden and observable result. */
export interface PolicyRationale {
  readonly issue: string;
  readonly currentState: string;
  readonly proposedChange: string;
  readonly expectedBurden: string;
  readonly observableResult: string;
}

export const RATIONALE_FIELDS = ['issue', 'currentState', 'proposedChange', 'expectedBurden', 'observableResult'] as const;
export function validatePolicyRationale(raw: unknown): PolicyRationale | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  const fields = RATIONALE_FIELDS.map(key => typeof value[key] === 'string' ? value[key].replace(/\s+/g, ' ').trim().slice(0, 500) : '');
  if (fields.some(field => !field)) return undefined;
  return { issue: fields[0]!, currentState: fields[1]!, proposedChange: fields[2]!, expectedBurden: fields[3]!, observableResult: fields[4]! };
}

