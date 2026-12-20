import { db } from '../db.js';
import { getRegisteredRoleBindings } from './roles.js';
import { store } from './schema.js';
import { renderStatuteText, validateStatuteSpec } from './statute.js';
import {
  DAY,
  isRecord,
  normalizeText,
  sha256,
  SANCTION_KINDS,
  type OffenseSpec,
  type SanctionKind,
  type SanctionOption,
  type StatuteArticle,
  type StatuteSpec,
} from './types.js';

export interface MigrationReport {
  guildsMigrated: number;
  constitutionsMigrated: number;
  statutesMigrated: number;
  activityCopied: number;
  statuteIdFloor: number;
  warnings: string[];
}

function tableExists(name: string): boolean {
  return Boolean(db.prepare<[string], { name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function parseJson(raw: unknown): unknown {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function extractObserverRoleId(rulesJson: unknown, orgLawProvisionsJson: unknown): string {
  // 1. Constitution v2 compiled rules_json.parliament.civic.observerRoleId
  if (isRecord(rulesJson) && isRecord(rulesJson.parliament) && isRecord(rulesJson.parliament.civic)) {
    const id = rulesJson.parliament.civic.observerRoleId;
    if (typeof id === 'string' && /^\d{15,25}$/.test(id)) return id;
  }
  // 2. GOVERNANCE-ORGANIZATION law governance[].value.civic.observerRoleId
  if (isRecord(orgLawProvisionsJson) && Array.isArray(orgLawProvisionsJson.governance)) {
    for (const item of orgLawProvisionsJson.governance) {
      if (isRecord(item) && item.key === 'parliament' && isRecord(item.value) && isRecord(item.value.civic)) {
        const id = item.value.civic.observerRoleId;
        if (typeof id === 'string' && /^\d{15,25}$/.test(id)) return id;
      }
    }
  }
  // 3. Fallback: regex scan in GOVERNANCE-ORGANIZATION articles text for observerロール <id>
  if (isRecord(orgLawProvisionsJson) && Array.isArray(orgLawProvisionsJson.articles)) {
    for (const art of orgLawProvisionsJson.articles) {
      if (isRecord(art) && typeof art.text === 'string') {
        const m = art.text.match(/observer[^\d]{0,16}(\d{17,22})/i);
        if (m?.[1]) return m[1];
      }
    }
  }
  return '';
}

function sanitizeCode(raw: string, fallback: string): string {
  const cleaned = raw
    .toUpperCase()
    .replace(/[^A-Z0-9_-]+/g, '_')
    .replace(/^[^A-Z0-9]+/, '');
  return cleaned.length >= 3 ? cleaned.slice(0, 32) : fallback;
}

function convertSanctionKind(raw: unknown): SanctionKind | null {
  if (typeof raw !== 'string') return null;
  if ((SANCTION_KINDS as readonly string[]).includes(raw)) return raw as SanctionKind;
  if (raw === 'warning') return 'reprimand';
  if (raw === 'delete' || raw === 'delete_message') return 'delete_message';
  return null;
}

function convertLegacyLawToStatuteSpec(row: {
  id: number;
  code: string;
  title: string;
  text: string;
  provisions_json: string;
}): StatuteSpec {
  const prov = parseJson(row.provisions_json);
  const rawArticles = isRecord(prov) && Array.isArray(prov.articles) ? prov.articles : [];
  const rawOffenses = isRecord(prov) && Array.isArray(prov.offenses) ? prov.offenses : [];

  const articles: StatuteArticle[] = [];
  for (let i = 0; i < rawArticles.length && articles.length < 10; i++) {
    const rawArt = rawArticles[i];
    if (!isRecord(rawArt)) continue;
    const rawCode = typeof rawArt.code === 'string' && rawArt.code.trim() ? rawArt.code.trim() : `A${i + 1}`;
    const rawText = typeof rawArt.text === 'string' ? rawArt.text.trim() : '';
    if (!rawText) continue;

    const headingMatch = rawText.match(/^第[一二三四五六七八九十\d]+条[（(]([^）)]+)[）)]/);
    const artHeading = (headingMatch?.[1]?.trim() || `${row.title} 第${i + 1}条`).slice(0, 40);
    articles.push({
      code: rawCode.slice(0, 32),
      heading: artHeading,
      text: rawText.slice(0, 600),
    });
  }

  if (!articles.length) {
    articles.push({
      code: 'A1',
      heading: row.title.trim().slice(0, 40),
      text: (row.text.trim() || row.title.trim()).slice(0, 600),
    });
  }

  let offense: OffenseSpec | null = null;
  const firstOff = rawOffenses.find(isRecord);
  if (firstOff) {
    const civic = isRecord(firstOff.civic) ? firstOff.civic : null;
    const elements = Array.isArray(firstOff.elements)
      ? firstOff.elements.map((e) => String(e).trim()).filter(Boolean).slice(0, 8)
      : [];
    const sanctions: SanctionOption[] = [];

    // Civic v1 options
    if (civic && Array.isArray(civic.options)) {
      for (const opt of civic.options) {
        if (!isRecord(opt)) continue;
        const kind = convertSanctionKind(opt.kind);
        if (!kind) continue;
        const dur = typeof opt.durationSeconds === 'number' && opt.durationSeconds > 0 ? Math.floor(opt.durationSeconds) : null;
        sanctions.push({ kind, durationSeconds: dur });
      }
    }
    // Legacy v1 sanctions (e.g. AK-INTEGRITY warning -> reprimand + delete_message)
    if (!sanctions.length && Array.isArray(firstOff.sanctions)) {
      for (const s of firstOff.sanctions) {
        if (!isRecord(s)) continue;
        const kind = convertSanctionKind(s.type ?? s.kind);
        if (kind) sanctions.push({ kind, durationSeconds: null });
      }
      if (row.text.includes('削除') && !sanctions.some((s) => s.kind === 'delete_message')) {
        sanctions.push({ kind: 'delete_message', durationSeconds: null });
      }
    }
    if (!sanctions.length) {
      sanctions.push({ kind: 'reprimand', durationSeconds: null });
    }

    const scopeChannelIds =
      civic && Array.isArray(civic.scopeChannelIds)
        ? civic.scopeChannelIds.map((id) => String(id).trim()).filter((id) => /^\d{15,25}$/.test(id))
        : [];

    const guidance = (
      typeof civic?.guidance === 'string' && civic.guidance.trim()
        ? civic.guidance.trim()
        : '正当な議論、引用、分析、相談又は創作共有は違反としない。'
    ).slice(0, 220);

    offense = {
      code: sanitizeCode(typeof firstOff.code === 'string' ? firstOff.code : `${row.code}_1`, `OFF_${row.id}`),
      title: (typeof firstOff.title === 'string' && firstOff.title.trim() ? firstOff.title.trim() : row.title.trim()).slice(0, 60),
      elements: elements.length ? elements : [articles[0]!.text.slice(0, 200)],
      exceptions: [guidance],
      guidance,
      sanctions,
      scopeChannelIds: scopeChannelIds.length ? scopeChannelIds : undefined,
      burstTrigger: null,
    };
  }

  const summary = (row.text.replace(/\s+/g, ' ').trim() || row.title.trim()).slice(0, 280);
  return {
    version: 3,
    code: sanitizeCode(row.code, `LAW-${row.id}`),
    title: row.title.trim().slice(0, 60),
    summary,
    articles,
    offense,
  };
}

/**
 * Idempotently migrates active guilds, active constitutions, active substantive laws
 * (excluding procedural GOVERNANCE-ORGANIZATION), and last 24h activity from legacy
 * `governance_*` tables into the unified `gov3_*` schema.
 */
export function migrateLegacyToV3(options: { now?: number } = {}): MigrationReport {
  const now = options.now ?? Date.now();
  const report: MigrationReport = {
    guildsMigrated: 0,
    constitutionsMigrated: 0,
    statutesMigrated: 0,
    activityCopied: 0,
    statuteIdFloor: 1,
    warnings: [],
  };

  if (!tableExists('governance_guilds')) {
    report.warnings.push('Legacy table governance_guilds not found; nothing to migrate.');
    return report;
  }

  const legacyGuilds = db.prepare<[], Record<string, unknown>>('SELECT * FROM governance_guilds').all();
  const consultDesks = new Map<string, string>();
  if (tableExists('civic_consultation_desks')) {
    for (const row of db.prepare<[], { guild_id: string; thread_id: string }>('SELECT guild_id, thread_id FROM civic_consultation_desks').all()) {
      consultDesks.set(String(row.guild_id), String(row.thread_id));
    }
  }
  const courtDesks = new Map<string, string>();
  if (tableExists('civic_court_desks')) {
    for (const row of db.prepare<[], { guild_id: string; thread_id: string }>('SELECT guild_id, thread_id FROM civic_court_desks').all()) {
      courtDesks.set(String(row.guild_id), String(row.thread_id));
    }
  }

  let maxLawId = 0;
  if (tableExists('governance_laws')) {
    const maxRow = db.prepare<[], { m: number | null }>('SELECT MAX(id) AS m FROM governance_laws').get();
    maxLawId = Number(maxRow?.m ?? 0);
  }

  for (const g of legacyGuilds) {
    const guildId = String(g.guild_id);
    const activeConst = tableExists('governance_constitutions')
      ? db
          .prepare<[string], Record<string, unknown>>(
            "SELECT * FROM governance_constitutions WHERE guild_id=? AND status='active' ORDER BY version DESC LIMIT 1",
          )
          .get(guildId)
      : undefined;

    const orgLaw = tableExists('governance_laws')
      ? db
          .prepare<[string], Record<string, unknown>>(
            "SELECT * FROM governance_laws WHERE guild_id=? AND status='active' AND code='GOVERNANCE-ORGANIZATION' ORDER BY id DESC LIMIT 1",
          )
          .get(guildId)
      : undefined;

    const observerRoleId = extractObserverRoleId(parseJson(activeConst?.rules_json), parseJson(orgLaw?.provisions_json));
    if (!observerRoleId) {
      report.warnings.push(`Guild ${guildId}: observer_role_id could not be inferred automatically.`);
    }

    store.upsertGuild(
      {
        guild_id: guildId,
        status: g.status === 'paused' ? 'paused' : 'active',
        enforcement_mode: g.enforcement_mode === 'shadow' ? 'shadow' : 'live',
        category_id: String(g.category_id ?? ''),
        parliament_forum_id: String(g.parliament_forum_id ?? ''),
        consultation_thread_id: consultDesks.get(guildId) ?? '',
        court_forum_id: String(g.court_forum_id ?? ''),
        court_intake_thread_id: courtDesks.get(guildId) ?? '',
        records_channel_id: String(g.records_channel_id ?? ''),
        parliament_log_thread_id: String(g.parliament_thread_id ?? ''),
        enforcement_log_thread_id: String(g.enforcement_thread_id ?? ''),
        ballot_channel_id: String(g.procedure_channel_id ?? ''),
        observer_role_id: observerRoleId,
        report_role_id: String(g.judiciary_role_id ?? ''),
        ballot_hours: 12,
        defense_hours: 6,
        appeal_hours: 24,
      },
      now,
    );
    report.guildsMigrated += 1;

    // Migrate active constitution
    if (activeConst && typeof activeConst.content === 'string') {
      store.saveConstitution({
        id: Number(activeConst.id),
        guildId,
        version: Number(activeConst.version ?? 1),
        content: activeConst.content,
        enactedAt: Number(activeConst.enacted_at ?? now),
      });
      report.constitutionsMigrated += 1;
    }

    // Migrate active substantive laws (excluding procedural GOVERNANCE-ORGANIZATION)
    if (tableExists('governance_laws')) {
      const bindings = getRegisteredRoleBindings(guildId);
      const activeLaws = db
        .prepare<[string], Record<string, unknown>>(
          "SELECT * FROM governance_laws WHERE guild_id=? AND status='active' AND code != 'GOVERNANCE-ORGANIZATION' ORDER BY id ASC",
        )
        .all(guildId);

      for (const law of activeLaws) {
        const rawSpec = convertLegacyLawToStatuteSpec({
          id: Number(law.id),
          code: String(law.code ?? ''),
          title: String(law.title ?? ''),
          text: String(law.text ?? ''),
          provisions_json: String(law.provisions_json ?? '{}'),
        });
        let finalSpec = rawSpec;
        try {
          finalSpec = validateStatuteSpec(rawSpec, bindings);
        } catch (err) {
          report.warnings.push(
            `Law #${law.id} (${law.code}) validated with warning: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        // Preserve original official text when available, else render clean Japanese text
        const text = typeof law.text === 'string' && law.text.trim() ? law.text.trim() : renderStatuteText(finalSpec);
        store.enactStatute({
          id: Number(law.id),
          guildId,
          rootId: Number(law.root_law_id ?? law.id),
          version: Number(law.version ?? 1),
          spec: finalSpec,
          text,
          effectiveAt: Number(law.effective_at ?? law.enacted_at ?? now),
          enactedAt: Number(law.enacted_at ?? now),
          supersedesId: null,
        });
        report.statutesMigrated += 1;
      }
    }

    // Initialize patrol cursor at now so we don't re-triage stale historical messages
    if (!store.getCursor(guildId)) {
      store.upsertCursor(guildId, {
        last_created_at: now,
        last_message_id: '0',
        last_triaged_at: now,
        last_legislative_at: 0,
        last_audit_at: now,
        parliament_last_created_at: now,
        parliament_last_message_id: '0',
        parliament_last_triaged_at: now,
      });
    }

    // Copy last 24h activity for burst detection context
    if (tableExists('governance_activity')) {
      const since = now - DAY;
      const rows = db
        .prepare<[string, number], Record<string, unknown>>(
          'SELECT message_id, guild_id, channel_id, parent_id, user_id, content, content_hash, created_at FROM governance_activity WHERE guild_id=? AND created_at>=? ORDER BY created_at DESC LIMIT 2000',
        )
        .all(guildId, since);
      for (const r of rows) {
        const content = String(r.content ?? '');
        store.recordActivity({
          messageId: String(r.message_id),
          guildId: String(r.guild_id),
          channelId: String(r.channel_id),
          parentId: r.parent_id ? String(r.parent_id) : null,
          userId: String(r.user_id),
          content: content.slice(0, 2000),
          contentHash: String(r.content_hash ?? sha256(normalizeText(content))),
          createdAt: Number(r.created_at ?? now),
        });
        report.activityCopied += 1;
      }
    }
  }

  // Ensure new statute IDs never collide with legacy LawSite IDs
  const floor = Math.max(maxLawId + 1, 1);
  if (floor > 1) {
    store.ensureStatuteIdFloor(floor);
  }
  report.statuteIdFloor = floor;
  return report;
}
