/** Individual scores use tenths. Keep at least five decimals and enough
 * precision for one member's smallest change to survive a large roster. */
export function meanApprovalPct(margin: number, count: number): number {
  if (count <= 0) return 50;
  const precision = Math.max(5, Math.ceil(Math.log10(count)) + 1);
  return Number((50 + margin / count).toFixed(precision));
}
