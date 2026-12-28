export type StabilityMode = 'off' | 'paired' | 'paired_single';

export interface StabilitySummary {
  count: number;
  aTenths: number;
  lowerTenths: number;
  neutralizedTenths: number;
}

const MAX_PERSON_TENTHS = 1000;
const THRESHOLD_TENTHS = 500;

function assertIntegerTotal(value: unknown, name: string, maximum: number): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > maximum) {
    throw new Error(`Invalid stability ${name}`);
  }
}

function validateSummary(summary: StabilitySummary): void {
  if (!summary || typeof summary !== 'object') throw new Error('Invalid stability summary');
  if (!Number.isSafeInteger(summary.count) || summary.count <= 0) {
    throw new Error('Invalid stability count');
  }
  const maxTotal = summary.count * MAX_PERSON_TENTHS;
  if (!Number.isSafeInteger(maxTotal)) throw new Error('Invalid stability count');
  assertIntegerTotal(summary.aTenths, 'A total', maxTotal);
  assertIntegerTotal(summary.lowerTenths, 'lower total', maxTotal);
  assertIntegerTotal(summary.neutralizedTenths, 'neutralized total', maxTotal);
  if (summary.lowerTenths > summary.aTenths) throw new Error('Inconsistent stability lower total');

  // neutralizedTenths removes the largest single positive deviation above 50%
  // from the per-person minima. Such a deviation is at most 500 tenths. If it
  // is d, one lower rating is 500+d and all others are at most that value.
  const removed = summary.lowerTenths - summary.neutralizedTenths;
  if (removed < 0 || removed > THRESHOLD_TENTHS) {
    throw new Error('Inconsistent stability neutralized total');
  }
  if (removed === 0) {
    if (summary.lowerTenths > summary.count * THRESHOLD_TENTHS) {
      throw new Error('Inconsistent stability neutralized total');
    }
  } else if (
    summary.lowerTenths < THRESHOLD_TENTHS + removed
    || summary.lowerTenths > summary.count * (THRESHOLD_TENTHS + removed)
  ) {
    throw new Error('Inconsistent stability neutralized total');
  }
}

/** Summarize paired 0–100 ratings as exact sums of individually rounded tenths. */
export function summarizeStability(
  rows: readonly { userId: string; a: number; b: number }[],
  expectedIds: readonly string[],
): StabilitySummary {
  if (!Array.isArray(rows) || !Array.isArray(expectedIds) || expectedIds.length === 0) {
    throw new Error('Stability roster must be nonempty');
  }

  const expected = new Set<string>();
  for (const id of expectedIds) {
    if (typeof id !== 'string' || id.length === 0 || expected.has(id)) {
      throw new Error('Invalid or duplicate expected stability user');
    }
    expected.add(id);
  }

  if (rows.length !== expected.size) throw new Error('Stability roster size mismatch');
  const seen = new Set<string>();
  let aTenths = 0;
  let lowerTenths = 0;
  let largestLowerPositiveDeviation = 0;

  for (const row of rows) {
    if (!row || typeof row.userId !== 'string' || row.userId.length === 0) {
      throw new Error('Invalid stability row');
    }
    if (!expected.has(row.userId)) throw new Error('Unexpected stability user');
    if (seen.has(row.userId)) throw new Error('Duplicate stability user');
    seen.add(row.userId);
    for (const value of [row.a, row.b]) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) {
        throw new Error('Invalid stability percentage');
      }
    }
    const a = Math.round(row.a * 10);
    const b = Math.round(row.b * 10);
    aTenths += a;
    lowerTenths += Math.min(a, b);
    largestLowerPositiveDeviation = Math.max(
      largestLowerPositiveDeviation,
      Math.min(a, b) - THRESHOLD_TENTHS,
      0,
    );
  }

  if (seen.size !== expected.size) throw new Error('Stability roster mismatch');
  return {
    count: seen.size,
    aTenths,
    lowerTenths,
    neutralizedTenths: lowerTenths - largestLowerPositiveDeviation,
  };
}

/** Apply the selected stability rule using strict, unrounded mean thresholds. */
export function stabilityDecision(
  summary: StabilitySummary,
  mode: StabilityMode,
): 'pass' | 'reject' | 'hold' {
  validateSummary(summary);
  if (mode !== 'off' && mode !== 'paired' && mode !== 'paired_single') {
    throw new Error('Invalid stability mode');
  }

  const threshold = summary.count * THRESHOLD_TENTHS;
  if (summary.aTenths <= threshold) return 'reject';
  if (mode === 'off') return 'pass';
  if (summary.lowerTenths <= threshold) return 'hold';
  if (mode === 'paired_single' && summary.neutralizedTenths <= threshold) return 'hold';
  return 'pass';
}
