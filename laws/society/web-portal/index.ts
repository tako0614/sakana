import { POLITY_CONFIG } from '../../../config.js';
import type { LawExecutionContext, LawModule } from '../../../constitution/types.js';
import type { CloudflarePhysicsBridge } from '../../../host/physics/cloudflare.js';
import type { WebPortalSyncApi } from './api.js';

export function createWebPortalLaw(): LawModule<WebPortalSyncApi> {
  let bridgeRef: CloudflarePhysicsBridge | null = null;

  const basePublicUrl = (): string | null => {
    const raw = (
      process.env.GOVERNANCE_LAW_PUBLIC_URL ??
      process.env.GOVERNANCE_LAW_SITE_URL ??
      bridgeRef?.baseUrl ??
      POLITY_CONFIG.web.publicUrl
    )
      .trim()
      .replace(/\/$/, '');
    return raw || null;
  };

  const api: WebPortalSyncApi = {
    isConfigured: () => Boolean(bridgeRef?.isConfigured()),
    proposalUrl: (guildId, proposalId) => {
      const base = basePublicUrl();
      return base ? `${base}/${encodeURIComponent(guildId)}/parliament/${encodeURIComponent(proposalId)}` : null;
    },
    parliamentUrl: (guildId) => {
      const base = basePublicUrl();
      return base ? `${base}/${encodeURIComponent(guildId)}/parliament` : null;
    },
    courtUrl: (guildId) => {
      const base = basePublicUrl();
      return base ? `${base}/${encodeURIComponent(guildId)}/court` : null;
    },
    contextUrl: (guildId) => {
      const base = basePublicUrl();
      return base ? `${base}/${encodeURIComponent(guildId)}/context` : null;
    },
    chronicleUrl: (guildId) => {
      const base = basePublicUrl();
      return base ? `${base}/${encodeURIComponent(guildId)}/chronicle` : null;
    },
    auditUrl: (guildId) => {
      const base = basePublicUrl();
      return base ? `${base}/${encodeURIComponent(guildId)}/audit` : null;
    },
    rulesUrl: (guildId) => {
      const base = basePublicUrl();
      return base ? `${base}/${encodeURIComponent(guildId)}/rules` : null;
    },
    codeUrl: (guildId, relPath) => {
      const base = basePublicUrl();
      if (!base) return null;
      const clean = relPath ? relPath.replace(/^\/+/, '') : '';
      return clean
        ? `${base}/${encodeURIComponent(guildId)}/blob/${clean}`
        : `${base}/${encodeURIComponent(guildId)}/code`;
    },
    treeUrl: (guildId, dirPath) => {
      const base = basePublicUrl();
      if (!base) return null;
      const clean = dirPath ? dirPath.replace(/^\/+|\/+$/g, '') : '';
      return clean
        ? `${base}/${encodeURIComponent(guildId)}/tree/${clean}`
        : `${base}/${encodeURIComponent(guildId)}/code`;
    },
    commitsUrl: (guildId) => {
      const base = basePublicUrl();
      return base ? `${base}/${encodeURIComponent(guildId)}/commits` : null;
    },
    commitUrl: (guildId, sha) => {
      const base = basePublicUrl();
      return base ? `${base}/${encodeURIComponent(guildId)}/commit/${encodeURIComponent(sha)}` : null;
    },
    async syncProposal(payload) {
      if (!bridgeRef?.isConfigured()) return false;
      return (await bridgeRef.pushJson('/api/polity/proposal', payload)).ok;
    },
    async syncProposalCitizenEvals(payload) {
      if (!bridgeRef?.isConfigured()) return false;
      const entries = payload.entries ?? [];
      if (entries.length === 0) return true;
      let allOk = true;
      for (let i = 0; i < entries.length; i += 100) {
        const res = await bridgeRef.pushJson('/api/polity/proposal-evals', {
          guildId: payload.guildId,
          proposalId: payload.proposalId,
          entries: entries.slice(i, i + 100),
        });
        if (!res.ok) allOk = false;
      }
      return allOk;
    },
    async syncChronicle(payload) {
      if (!bridgeRef?.isConfigured()) return false;
      return (await bridgeRef.pushJson('/api/polity/chronicle', payload)).ok;
    },
    async pruneChronicles(payload) {
      if (!bridgeRef?.isConfigured()) return false;
      return (await bridgeRef.pushJson('/api/polity/chronicle-prune', payload)).ok;
    },
    async syncAuditBlock(payload) {
      if (!bridgeRef?.isConfigured()) return false;
      return (await bridgeRef.pushJson('/api/polity/audit', payload)).ok;
    },
    async syncCitizenContext(payload) {
      if (!bridgeRef?.isConfigured()) return false;
      return (await bridgeRef.pushJson('/api/polity/context', payload)).ok;
    },
    async syncPoliceCase(payload) {
      if (!bridgeRef?.isConfigured()) return false;
      return (await bridgeRef.pushJson('/api/polity/police-case', payload)).ok;
    },
    async syncCourtPetitions(payload) {
      if (!bridgeRef?.isConfigured()) return false;
      return (await bridgeRef.pushJson('/api/polity/court-petitions', payload)).ok;
    },
    async syncExecutiveRun(payload) {
      if (!bridgeRef?.isConfigured()) return false;
      return (await bridgeRef.pushJson('/api/polity/executive-run', payload)).ok;
    },
  };

  return {
    manifest: {
      domain: 'society/web-portal',
      title: 'Web 公開ポータル同期',
      version: '3.2.0',
      summary: 'sakana.takos.jp へルール・議案差分・裁判記録・マイ方針・白書・監査ログを同期します。',
      capabilities: ['db.polity.read', 'web.sync'],
    },
    api,
    onReconcile(ctx: LawExecutionContext) {
      bridgeRef = (ctx.host.cloudflare as CloudflarePhysicsBridge | null | undefined) ?? null;
    },
  };
}
