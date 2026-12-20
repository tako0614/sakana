import { v3Config } from './ai.js';
import { ensureDefaultCharter, sanitizePublicDocText } from './documents.js';
import { store } from './schema.js';
import {
  canonicalJson,
  sha256,
  type BillRecord,
  type CaseRecord,
  type CharterRecord,
  type ConstitutionRecord,
  type DossierRecord,
  type PrecedentRecord,
  type StatuteRecord,
} from './types.js';

const STATE_LABELS: Record<string, string> = {
  active: '現行規約',
  superseded: '旧版',
  repealed: '廃止',
  unconstitutional: '無効',
};

export function lawSiteConfigured(): boolean {
  return Boolean(v3Config.lawSiteUrl && v3Config.lawSiteToken);
}

export function lawSiteLink(guildId: unknown, lawId?: number): string | null {
  if (!v3Config.lawSitePublicUrl) return null;
  const path = lawId === undefined ? '/' : `/law/${lawId}`;
  return `${v3Config.lawSitePublicUrl}${path}?guild=${encodeURIComponent(String(guildId))}`;
}

export function billSiteLink(guildId: unknown, billId?: number): string | null {
  if (!v3Config.lawSitePublicUrl) return null;
  const path = billId === undefined ? '/bills' : `/bill/${billId}`;
  return `${v3Config.lawSitePublicUrl}${path}?guild=${encodeURIComponent(String(guildId))}`;
}

export function caseSiteLink(guildId: unknown, caseId?: number): string | null {
  if (!v3Config.lawSitePublicUrl) return null;
  const path = caseId === undefined ? '/cases' : `/case/${caseId}`;
  return `${v3Config.lawSitePublicUrl}${path}?guild=${encodeURIComponent(String(guildId))}`;
}

export function whitepaperSiteLink(guildId: unknown): string | null {
  if (!v3Config.lawSitePublicUrl) return null;
  return `${v3Config.lawSitePublicUrl}/whitepaper?guild=${encodeURIComponent(String(guildId))}`;
}

export function dossiersSiteLink(guildId: unknown): string | null {
  if (!v3Config.lawSitePublicUrl) return null;
  return `${v3Config.lawSitePublicUrl}/dossiers?guild=${encodeURIComponent(String(guildId))}`;
}

export function precedentsSiteLink(guildId: unknown): string | null {
  if (!v3Config.lawSitePublicUrl) return null;
  return `${v3Config.lawSitePublicUrl}/precedents?guild=${encodeURIComponent(String(guildId))}`;
}

export interface LawSiteInstrumentPayload {
  guildId: string;
  type: 'constitution' | 'law';
  instrumentId: string;
  rootId: string;
  code: string;
  title: string;
  version: number;
  status: string;
  publicationStatus: string;
  text: string;
  provisions: unknown;
  contentHash: string;
  effectiveAt: number;
  endedAt: number | null;
}

function constitutionPayload(c: ConstitutionRecord): LawSiteInstrumentPayload {
  return {
    guildId: c.guild_id,
    type: 'constitution',
    instrumentId: String(c.id),
    rootId: 'constitution',
    code: `CONSTITUTION-V${c.version}`,
    title: `憲法 v${c.version}`,
    version: c.version,
    status: c.status,
    publicationStatus: c.status === 'active' ? '現行憲法' : '旧憲法',
    text: c.content,
    provisions: null,
    contentHash: c.content_hash,
    effectiveAt: c.enacted_at,
    endedAt: null,
  };
}

function statutePayload(s: StatuteRecord): LawSiteInstrumentPayload {
  return {
    guildId: s.guild_id,
    type: 'law',
    instrumentId: String(s.id),
    rootId: String(s.root_id || s.id),
    code: s.code,
    title: s.title,
    version: s.version,
    status: s.status,
    publicationStatus: STATE_LABELS[s.status] ?? s.status,
    text: s.text,
    provisions: s.spec,
    contentHash: s.content_hash,
    effectiveAt: s.effective_at,
    endedAt: s.ended_at,
  };
}

function billPayload(b: BillRecord) {
  const approvals = b.votes.filter((v) => v.choice === 'approve').length;
  const vetoes = b.votes.filter((v) => v.choice === 'veto').length;
  const core = {
    guildId: b.guild_id,
    billId: b.id,
    kind: b.kind,
    targetStatuteId: b.target_statute_id,
    title: sanitizePublicDocText(b.title, 120),
    summary: sanitizePublicDocText(b.summary, 600),
    rationale: sanitizePublicDocText(b.rationale, 1200),
    status: b.status,
    revision: b.revision,
    spec: b.spec,
    renderedText: b.rendered_text,
    reviews: b.review_feedback,
    threadId: b.thread_id,
    ballotMessageId: b.ballot_message_id,
    deliberationEndsAt: b.deliberation_ends_at,
    ballotEndsAt: b.ballot_ends_at,
    rosterCount: b.roster.length,
    approvals,
    vetoes,
    enactedStatuteId: b.enacted_statute_id,
    createdAt: b.created_at,
    updatedAt: b.updated_at,
  };
  return { ...core, contentHash: sha256(canonicalJson(core)) };
}

function casePayload(c: CaseRecord) {
  const statute = c.statute_id ? store.getStatute(c.statute_id) : null;
  // Privacy guard: NEVER expose DM or private-thread IDs on the public Web portal!
  const publicThreadId =
    c.kind === 'constitutional' && c.thread_id && /^\d{16,22}$/.test(c.thread_id) ? c.thread_id : null;
  const anonymizedVerdicts = c.verdicts.map((v) => ({
    seat: v.seat,
    lens: v.lens,
    stage: v.stage,
    verdict: v.verdict,
    sanction: v.sanction,
    reasons: v.reasons.map((r) => sanitizePublicDocText(r, 240)),
  }));
  const core = {
    guildId: c.guild_id,
    caseId: c.id,
    kind: c.kind,
    status: c.status,
    statuteId: c.statute_id,
    statuteTitle: statute?.title ?? null,
    summary: sanitizePublicDocText(c.summary, 500),
    chosenSanction: c.chosen_sanction,
    verdicts: anonymizedVerdicts,
    threadId: publicThreadId,
    stageEndsAt: c.stage_ends_at,
    finalizedAt: c.finalized_at,
    createdAt: c.created_at,
    updatedAt: c.updated_at,
  };
  return { ...core, contentHash: sha256(canonicalJson(core)) };
}

function charterPayload(ch: CharterRecord) {
  return {
    guildId: ch.guild_id,
    version: ch.version,
    title: sanitizePublicDocText(ch.title, 120),
    body: sanitizePublicDocText(ch.body, 4000),
    contentHash: ch.content_hash,
    updatedAt: ch.updated_at,
  };
}

function dossierPayload(d: DossierRecord) {
  return {
    guildId: d.guild_id,
    topicKey: d.topic_key,
    title: sanitizePublicDocText(d.title, 120),
    status: d.status,
    background: sanitizePublicDocText(d.background, 500),
    proPoints: d.pro_points.map((p) => sanitizePublicDocText(p, 180)),
    conPoints: d.con_points.map((p) => sanitizePublicDocText(p, 180)),
    history: d.history.map((h) => ({ at: h.at, note: sanitizePublicDocText(h.note, 200) })),
    assessment: sanitizePublicDocText(d.assessment, 350),
    observationCount: d.observation_count,
    contentHash: d.content_hash,
    createdAt: d.created_at,
    updatedAt: d.updated_at,
  };
}

function precedentPayload(p: PrecedentRecord) {
  return {
    guildId: p.guild_id,
    precedentId: p.id,
    statuteId: p.statute_id,
    caseId: p.case_id,
    title: sanitizePublicDocText(p.title, 120),
    outcome: sanitizePublicDocText(p.outcome, 80),
    violationPattern: sanitizePublicDocText(p.violation_pattern, 300),
    protectedBoundary: sanitizePublicDocText(p.protected_boundary, 300),
    takeaway: sanitizePublicDocText(p.takeaway, 320),
    contentHash: p.content_hash,
    createdAt: p.created_at,
  };
}

async function postJson(path: string, payload: unknown): Promise<void> {
  const res = await fetch(`${v3Config.lawSiteUrl}${path}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${v3Config.lawSiteToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`LawSite ${path} HTTP ${res.status}: ${body.slice(0, 240)}`);
  }
}

export async function deleteRemoteDocument(
  guildId: string,
  kind: 'dossiers' | 'precedents' | 'cases',
  idOrKey: string,
): Promise<boolean> {
  if (!lawSiteConfigured()) return false;
  const res = await fetch(
    `${v3Config.lawSiteUrl}/v1/${kind}/${encodeURIComponent(idOrKey)}?guild=${encodeURIComponent(guildId)}`,
    {
      method: 'DELETE',
      headers: { authorization: `Bearer ${v3Config.lawSiteToken}` },
      signal: AbortSignal.timeout(15_000),
    },
  );
  return res.ok;
}

/** Idempotently push unsynced/changed constitutions, statutes, bills, cases, charter, dossiers, and precedents to sakana.takos.jp. */
export async function syncLawSiteForGuild(guildId: string): Promise<{ synced: number; skipped: boolean }> {
  if (!lawSiteConfigured()) return { synced: 0, skipped: true };
  let synced = 0;

  for (const c of store.listConstitutions(guildId)) {
    const payload = constitutionPayload(c);
    const existing = store.getLawSiteSync(guildId, 'constitution', payload.instrumentId);
    if (existing && existing.content_hash === payload.contentHash && existing.publication_status === payload.publicationStatus) {
      continue;
    }
    await postJson('/v1/instruments', payload);
    store.markLawSiteSync(guildId, 'constitution', payload.instrumentId, payload.contentHash, payload.publicationStatus);
    synced++;
  }

  for (const s of store.listStatutes(guildId, false)) {
    const payload = statutePayload(s);
    const existing = store.getLawSiteSync(guildId, 'law', payload.instrumentId);
    if (existing && existing.content_hash === payload.contentHash && existing.publication_status === payload.publicationStatus) {
      continue;
    }
    await postJson('/v1/instruments', payload);
    store.markLawSiteSync(guildId, 'law', payload.instrumentId, payload.contentHash, payload.publicationStatus);
    synced++;
  }

  // Sync bills that have reached public visibility (deliberating / ballot / enacted / vetoed / rejected-with-spec)
  for (const b of store.listBills(guildId, { limit: 50 })) {
    if ((b.status === 'drafting' || b.status === 'review') && !b.thread_id) continue;
    const payload = billPayload(b);
    const existing = store.getLawSiteSync(guildId, 'bill', String(b.id));
    if (existing && existing.content_hash === payload.contentHash && existing.publication_status === b.status) {
      continue;
    }
    try {
      await postJson('/v1/bills', payload);
      store.markLawSiteSync(guildId, 'bill', String(b.id), payload.contentHash, b.status);
      synced++;
    } catch (err) {
      console.error('[gov3] bill Web sync failed:', b.id, err instanceof Error ? err.message : err);
    }
  }

  // Sync ONLY finalized/acquitted/dismissed anonymized reviews or public constitutional reviews
  // (in-progress private moderation reviews are NEVER leaked to the open Web before completion)
  for (const entry of store.listCases(guildId, { limit: 50 })) {
    const isPrivateInProgress =
      entry.kind === 'criminal' && !['finalized', 'acquitted', 'dismissed'].includes(entry.status);
    if (isPrivateInProgress) continue;
    const payload = casePayload(entry);
    const existing = store.getLawSiteSync(guildId, 'case', String(entry.id));
    if (existing && existing.content_hash === payload.contentHash && existing.publication_status === entry.status) {
      continue;
    }
    try {
      await postJson('/v1/cases', payload);
      store.markLawSiteSync(guildId, 'case', String(entry.id), payload.contentHash, entry.status);
      synced++;
    } catch (err) {
      console.error('[gov3] case Web sync failed:', entry.id, err instanceof Error ? err.message : err);
    }
  }

  // Sync Living Charter (運用方針・白書)
  {
    const charter = ensureDefaultCharter(guildId);
    const payload = charterPayload(charter);
    const existing = store.getLawSiteSync(guildId, 'charter', 'active');
    if (!existing || existing.content_hash !== payload.contentHash) {
      try {
        await postJson('/v1/charter', payload);
        store.markLawSiteSync(guildId, 'charter', 'active', payload.contentHash, `v${charter.version}`);
        synced++;
      } catch (err) {
        console.error('[gov3] charter Web sync failed:', err instanceof Error ? err.message : err);
      }
    }
  }

  // Sync Structured Topic Dossiers (論点台帳)
  for (const d of store.listDossiers(guildId, { limit: 40 })) {
    const payload = dossierPayload(d);
    const existing = store.getLawSiteSync(guildId, 'dossier', d.topic_key);
    if (existing && existing.content_hash === payload.contentHash && existing.publication_status === d.status) {
      continue;
    }
    try {
      await postJson('/v1/dossiers', payload);
      store.markLawSiteSync(guildId, 'dossier', d.topic_key, payload.contentHash, d.status);
      synced++;
    } catch (err) {
      console.error('[gov3] dossier Web sync failed:', d.topic_key, err instanceof Error ? err.message : err);
    }
  }

  // Sync Anonymized Precedents (適用基準集)
  for (const p of store.listPrecedents(guildId, { limit: 40 })) {
    const payload = precedentPayload(p);
    const existing = store.getLawSiteSync(guildId, 'precedent', String(p.id));
    if (existing && existing.content_hash === payload.contentHash) {
      continue;
    }
    try {
      await postJson('/v1/precedents', payload);
      store.markLawSiteSync(guildId, 'precedent', String(p.id), payload.contentHash, 'published');
      synced++;
    } catch (err) {
      console.error('[gov3] precedent Web sync failed:', p.id, err instanceof Error ? err.message : err);
    }
  }

  return { synced, skipped: false };
}
