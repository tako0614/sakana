import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { LawExecutionContext } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { ArchiveLawApi } from '../society/archive/api.js';
import { formatCaseStatusJa, formatRuleNameJa } from './polity-utils.js';

/**
 * Shared Read-Only Investigation Helpers (`laws/shared/investigate-tools.ts`).
 * Strictly scoped to public repository code (`constitution/**`, `laws/**`, `worker/src/polity/**`, `tests/**`)
 * and public Discord archive records so Court, Police, Chronicle, and Parliament agents can verify facts
 * autonomously without touching `host/**`, secrets, or private channels.
 */

const READABLE_CODE_PREFIXES = ['constitution/', 'laws/', 'worker/src/polity/', 'tests/'] as const;
const FORBIDDEN_CODE_PREFIXES = [
  'config.ts',
  'host/',
  '.git/',
  '.env',
  'worker/wrangler.jsonc',
  'worker/.dev.vars',
  'credentials/',
] as const;

export function isReadablePublicRepoPath(rel: string): boolean {
  const clean = String(rel ?? '').trim().replace(/^\/+/, '').replace(/\\/g, '/');
  if (!clean || clean.includes('..') || clean.includes('\0') || isAbsolute(clean)) return false;
  if (clean.endsWith('.key') || FORBIDDEN_CODE_PREFIXES.some((p) => clean === p || clean.startsWith(p))) return false;
  return READABLE_CODE_PREFIXES.some((p) => clean.startsWith(p));
}

export function safeListPublicRepoFiles(repoDir: string, dirRel = '.', maxFiles = 120): string[] {
  if (!repoDir || !existsSync(repoDir)) return [];
  const cleanDir = String(dirRel || '.').trim().replace(/^\/+/, '').replace(/\\/g, '/').replace(/\/+$/, '');
  const roots = cleanDir === '.' || cleanDir === '' ? ['constitution', 'laws', 'worker/src/polity', 'tests'] : [cleanDir];
  const realRepo = realpathSync(repoDir);
  const out: string[] = [];

  for (const r of roots) {
    if (FORBIDDEN_CODE_PREFIXES.some((p) => r === p.replace(/\/$/, '') || r.startsWith(p))) continue;
    const start = resolve(repoDir, r);
    const relStart = relative(repoDir, start).replace(/\\/g, '/');
    if (relStart.startsWith('..') || !existsSync(start)) continue;
    if (lstatSync(start).isSymbolicLink()) continue;

    const walk = (dir: string) => {
      if (out.length >= maxFiles) return;
      for (const entry of readdirSync(dir)) {
        if (entry === '.git' || entry === 'node_modules' || entry === 'dist') continue;
        const full = join(dir, entry);
        const st = lstatSync(full);
        if (st.isSymbolicLink()) continue;
        const rel = relative(repoDir, full).replace(/\\/g, '/');
        if (FORBIDDEN_CODE_PREFIXES.some((p) => rel === p || rel.startsWith(p))) continue;
        if (st.isDirectory()) {
          walk(full);
        } else if (st.isFile() && isReadablePublicRepoPath(rel) && /\.(?:tsx?|js|mjs|md|json|sql)$/.test(rel)) {
          const realRel = relative(realRepo, realpathSync(full)).replace(/\\/g, '/');
          if (isReadablePublicRepoPath(realRel)) {
            out.push(rel);
            if (out.length >= maxFiles) return;
          }
        }
      }
    };

    if (statSync(start).isDirectory()) walk(start);
    else if (isReadablePublicRepoPath(relStart)) out.push(relStart);
  }

  return [...new Set(out)].sort();
}

export function safeReadPublicRepoFile(
  repoDir: string,
  requestedPath: string,
  startLine = 1,
  endLine = 260,
): { readonly ok: boolean; readonly path?: string; readonly totalLines?: number; readonly nextLine?: number; readonly content?: string; readonly error?: string } {
  if (!repoDir || !existsSync(repoDir)) return { ok: false, error: 'リポジトリが利用できません。' };
  const raw = String(requestedPath ?? '').trim().replace(/^\/+/, '').replace(/\\/g, '/');
  if (!raw || raw.includes('\0') || isAbsolute(raw)) return { ok: false, error: '無効なパスです。' };
  const abs = resolve(repoDir, raw);
  const rel = relative(repoDir, abs).replace(/\\/g, '/');
  if (!rel || rel.startsWith('..') || isAbsolute(rel) || !isReadablePublicRepoPath(rel)) {
    return { ok: false, error: `閲覧対象外パスです（constitution/**, laws/**, worker/src/polity/**, tests/** のみ可）: ${rel}` };
  }
  if (!/\.(?:tsx?|js|mjs|md|json|sql)$/.test(rel)) return { ok: false, error: 'テキストファイルのみ閲覧できます。' };
  if (!existsSync(abs)) return { ok: false, error: `ファイルが見つかりません: ${rel}` };
  const lst = lstatSync(abs);
  if (lst.isSymbolicLink() || !lst.isFile()) return { ok: false, error: `通常ファイルのみ閲覧できます: ${rel}` };
  const realRel = relative(realpathSync(repoDir), realpathSync(abs)).replace(/\\/g, '/');
  if (!isReadablePublicRepoPath(realRel)) return { ok: false, error: `シンボリックリンク先が対象外です: ${rel}` };

  const lines = readFileSync(abs, 'utf8').split('\n');
  const start = Math.max(1, Math.floor(startLine));
  const end = Math.min(lines.length, Math.max(start, Math.min(start + 299, Math.floor(endLine))));
  const numbered = lines
    .slice(start - 1, end)
    .map((line, i) => `${start + i}: ${line}`)
    .join('\n');
  return { ok: true, path: rel, totalLines: lines.length, content: numbered, ...(end < lines.length ? { nextLine: end + 1 } : {}) };
}

export function safeSearchPublicRepoCode(
  repoDir: string,
  query: string,
  dirRel = '.',
  maxHits = 30,
): { readonly ok: boolean; readonly hits: Array<{ readonly path: string; readonly line: number; readonly text: string }> } {
  const needle = String(query ?? '').trim().toLowerCase();
  if (!needle) return { ok: true, hits: [] };
  const files = safeListPublicRepoFiles(repoDir, dirRel, 200);
  const hits: Array<{ path: string; line: number; text: string }> = [];
  for (const rel of files) {
    if (hits.length >= maxHits) break;
    try {
      const lines = readFileSync(join(repoDir, rel), 'utf8').split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i]!.toLowerCase().includes(needle)) {
          hits.push({ path: rel, line: i + 1, text: lines[i]!.trim().slice(0, 180) });
          if (hits.length >= maxHits) break;
        }
      }
    } catch {
      // Skip unreadable file
    }
  }
  return { ok: true, hits };
}

/**
 * Reads surrounding public messages around a target messageId (or recent channel messages)
 * strictly through `ArchiveLawApi` (which enforces public-channel visibility).
 */
export function readPublicMessageContext(
  ctx: LawExecutionContext,
  guildId: string,
  options: { readonly channelId?: string | null; readonly messageId?: string | null; readonly windowMinutes?: number; readonly limit?: number; readonly fullText?: boolean },
): Array<{ readonly id: string; readonly channelId: string; readonly authorId: string; readonly createdAt: string; readonly content: string; readonly replyToMessageId?: string | null }> {
  const archive = ctx.services.get<ArchiveLawApi>('society/archive');
  if (!archive) return [];

  const limit = Math.max(1, Math.min(40, options.limit ?? 20));
  const targetId = options.messageId ? String(options.messageId).trim() : '';
  const targetCh = options.channelId ? String(options.channelId).trim() : '';
  if (targetId) {
    // Anchored retrieval must prove the requested message is present. Never replace an
    // unavailable/deleted/private anchor with unrelated recent channel traffic.
    if (!archive.getPublicMessagesAround) return [];
    // Reserve one slot for the same-channel reply parent returned by the archive API.
    const neighborSlots = Math.max(0, limit - 2);
    const before = Math.floor(neighborSlots / 2);
    const after = neighborSlots - before;
    const anchored = archive.getPublicMessagesAround(guildId, targetId, {
      before,
      after,
      includeReplyParent: true,
      excludeBots: false,
    });
    if (!anchored.some(m => m.id === targetId && (!targetCh || m.channelId === targetCh))) return [];
    return anchored.map((m) => ({
      id: m.id,
      channelId: m.channelId,
      authorId: m.authorId,
      createdAt: new Date(m.createdAtMs).toISOString().slice(0, 19),
      content: options.fullText ? m.content : m.content.replace(/\s+/g, ' ').slice(0, 320),
      replyToMessageId: m.replyToMessageId ?? null,
    }));
  }

  const recent = archive.getRecentPublicMessages(guildId, {
    sinceMs: Math.max(0, ctx.now() - Math.max(1, options.windowMinutes ?? 24 * 60) * 60_000),
    limit: 300,
    excludeBots: false,
  });

  let filtered = recent;
  if (targetCh) {
    filtered = recent.filter((m) => m.channelId === targetCh).slice(-limit);
  } else {
    filtered = recent.slice(-limit);
  }

  return filtered.map((m) => ({
    id: m.id,
    channelId: m.channelId,
    authorId: m.authorId,
    createdAt: new Date(m.createdAtMs).toISOString().slice(0, 19),
    content: options.fullText ? m.content : m.content.replace(/\s+/g, ' ').slice(0, 320),
    replyToMessageId: m.replyToMessageId ?? null,
  }));
}

export function readUserCaseHistory(
  storage: PolityStorage,
  guildId: string,
  userId: string,
  limit = 10,
  beforeMs?: number,
): {
  readonly priorSanctionedLast30d: number;
  readonly cases: Array<{
    readonly caseId: string;
    readonly rule: string;
    readonly status: string;
    readonly severity: string;
    readonly createdAt: string;
    readonly evidenceSummary: string;
  }>;
} {
  const now = beforeMs ?? Date.now();
  const rows = storage.polityDb
    .prepare(
      `SELECT case_id, rule_id, status, severity, evidence_summary, created_at_ms, updated_at_ms
       FROM law_cases WHERE guild_id = ? AND target_user_id = ? AND updated_at_ms < ?
       ORDER BY created_at_ms DESC LIMIT ?`,
    )
    .all(guildId, userId, beforeMs ?? Number.MAX_SAFE_INTEGER, Math.max(1, Math.min(20, limit))) as Array<Record<string, unknown>>;

  // The history excerpt is paged. The count must be independent of the requested excerpt size.
  const prior30d = (storage.polityDb.prepare(
    'SELECT COUNT(*) AS n FROM law_cases WHERE guild_id = ? AND target_user_id = ? ' +
    "AND status = 'sanctioned' AND updated_at_ms >= ? AND updated_at_ms < ?",
  ).get(guildId, userId, now - 30 * 24 * 60 * 60_000, now) as { n: number } | undefined)?.n ?? 0;

  return {
    priorSanctionedLast30d: prior30d,
    cases: rows.map((r) => ({
      caseId: String(r.case_id),
      rule: formatRuleNameJa(String(r.rule_id)),
      status: formatCaseStatusJa(String(r.status)),
      severity: String(r.severity),
      createdAt: new Date(Number(r.created_at_ms ?? 0)).toISOString().slice(0, 19),
      evidenceSummary: String(r.evidence_summary ?? '').slice(0, 200),
    })),
  };
}
