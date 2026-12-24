/**
 * Re-export of the single canonical Static Security Scanner (`constitution/security-scan.ts`).
 * Zero duplicated regex tables between Sandbox pre-check and isolated `H_old` gatekeeper.
 */
export {
  scanUnifiedDiffForSecurity,
  type PatchSecurityFinding,
  type PatchSecurityScanResult,
} from '../../constitution/security-scan.js';
