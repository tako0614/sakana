import type { LawExecutionContext, LawModule } from '../../../constitution/types.js';
import type { CloudflarePhysicsBridge } from '../../../host/physics/cloudflare.js';
import type { WebPortalSyncApi } from './api.js';

export function createWebPortalLaw(): LawModule<WebPortalSyncApi> {
  let bridgeRef: CloudflarePhysicsBridge | null = null;

  const basePublicUrl = (): string | null => {
    const raw = (process.env.GOVERNANCE_LAW_PUBLIC_URL ?? process.env.GOVERNANCE_LAW_SITE_URL ?? bridgeRef?.baseUrl ?? '')
      .trim()
      .replace(/\/$/, '');
    return raw || null;
  };

  const api: WebPortalSyncApi = {
    isConfigured: () => Boolean(bridgeRef?.isConfigured()),
    proposalUrl: (guildId, proposalId) => {
      const base = basePublicUrl();
      return base ? `${base}/${encodeURIComponent(guildId)}/proposal/${encodeURIComponent(proposalId)}` : null;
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
      const suffix = relPath ? `/${relPath.replace(/^\/+/, '')}` : '';
      return `${base}/${encodeURIComponent(guildId)}/code${suffix}`;
    },
    async syncProposal(payload) {
      if (!bridgeRef?.isConfigured()) return false;
      return (await bridgeRef.pushJson('/api/polity/proposal', payload)).ok;
    },
    async syncProposalCitizenEvals(payload) {
      if (!bridgeRef?.isConfigured()) return false;
      return (await bridgeRef.pushJson('/api/polity/proposal-evals', payload)).ok;
    },
    async syncChronicle(payload) {
      if (!bridgeRef?.isConfigured()) return false;
      return (await bridgeRef.pushJson('/api/polity/chronicle', payload)).ok;
    },
    async syncAuditBlock(payload) {
      if (!bridgeRef?.isConfigured()) return false;
      return (await bridgeRef.pushJson('/api/polity/audit', payload)).ok;
    },
    async syncCitizenContext(payload) {
      if (!bridgeRef?.isConfigured()) return false;
      return (await bridgeRef.pushJson('/api/polity/context', payload)).ok;
    },
  };

  return {
    manifest: {
      domain: 'society/web-portal',
      category: 'society',
      title: '公開Webポータル法',
      version: '2.0.0',
      statuteSummary: 'sakana.takos.jp ネイティブ国家コンソールへの2B法コード・サーバールール・改正PR・C(u)・歴史白書・監査ハッシュ連鎖の同期を提供。',
      capabilities: ['db.polity.read', 'web.sync'],
    },
    api,
    onReconcile(ctx: LawExecutionContext) {
      bridgeRef = (ctx.host.cloudflare as CloudflarePhysicsBridge | null | undefined) ?? null;
    },
  };
}
