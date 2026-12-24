/**
 * Barrel Export for Modular Polity Views (`worker/src/polity/views.ts`).
 * Split into focused modules under `worker/src/polity/views/` for clean human & AI editing.
 */

export {
  isProposalActive,
  type AuditRow,
  type CharterMeta,
  type ChronicleRow,
  type ChronicleSummary,
  type CitizenEvalRow,
  type CodeFileRow,
  type CodeFileSummary,
  type ExecutiveRunRow,
  type LawModuleMeta,
  type PoliceCaseRow,
  type PoliceCaseStatRow,
  type ProposalRow,
  type WorkspaceTreeData,
} from './views/shared.ts';
export { renderAuditWorkspaceView, renderChronicleWorkspaceView, renderCodeBlobView } from './views/workspace.ts';
export { renderParliamentView, renderProposalDetailView } from './views/parliament.ts';
export { renderCourtView } from './views/court.ts';
export { renderContextView } from './views/context.ts';
