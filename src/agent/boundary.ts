// Vexちゃんエージェントから Polity OS（憲法・法モジュール・公開法コード[2B限定]・改正・歴史・監査）を読む読取専用境界。
//  - `host/**`, `src/**`, `.env`, 秘密鍵は閲覧不可（2Bポリシー: `constitution/**` と `laws/**` のみ）
//  - 個別の違反事件の当事者ID・非公開DM弁明・他人の未公開 C(u) 原文は返さない

import Database from 'better-sqlite3';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { classifyAmendmentTier } from '../../constitution/amendment.js';
import { CHARTER_ARTICLES, INITIAL_CONSTITUTION, renderCharterMarkdown } from '../../constitution/charter.js';
import type { LawModuleManifest } from '../../constitution/types.js';
import { sanitizeUntrustedText, stripInvisibleAndBidi } from '../../host/physics/prompt-guard.js';

export interface GovernanceReservation {
  readonly ok: boolean;
  readonly governed: boolean;
  readonly scope?: 'sanction' | 'user' | 'guild';
  readonly retryAt?: number;
  readonly used?: number;
  readonly limit?: number;
}

export interface LivePolityInspector {
  readonly repoDir: string;
  readonly activeCommit: string;
  listManifests(): readonly LawModuleManifest[];
  getHealthStatus(): { readonly loadedDomains: readonly string[]; readonly trippedDomains: readonly string[] };
}

let liveInspector: LivePolityInspector | null = null;

export function registerLivePolityInspector(inspector: LivePolityInspector | null): void {
  liveInspector = inspector;
}

export const historyProperties = {
  kind: { type: 'string', description: 'chronicle | epochs | dossiers | sunset | audit' },
  id: { type: 'string', description: '対象のID・ドメイン名・改正ID' },
  path: { type: 'string', description: '閲覧するコードパス（constitution/** または laws/** のみ許可）' },
  query: { type: 'string', description: '憲法・法・改正・歴史を横断検索する語句' },
} as const;

export class GovernanceHistoryReader {
  readonly guildId: string;
  private checkpointState: unknown[] = [];

  constructor(guildId: string, _scope?: unknown) {
    this.guildId = guildId;
  }

  checkpoint(): unknown[] {
    return [...this.checkpointState];
  }

  restore(data: unknown): void {
    this.checkpointState = Array.isArray(data) ? [...data] : [];
  }

  assertCurrent(): void {
    // Polity OS records are append-only/snapshot-safe.
  }
}

function getPublicSiteOrigin(): string {
  return (process.env.GOVERNANCE_LAW_PUBLIC_URL ?? process.env.GOVERNANCE_LAW_SITE_URL ?? 'https://sakana.takos.jp')
    .trim()
    .replace(/\/$/, '');
}

function guildUrl(guildId: string, subPath = ''): string {
  const origin = getPublicSiteOrigin();
  const suffix = subPath ? (subPath.startsWith('/') ? subPath : `/${subPath}`) : '';
  return `${origin}/${encodeURIComponent(guildId)}${suffix}`;
}

function getRepoDir(): string {
  return liveInspector?.repoDir ?? (process.env.POLITY_REPO_DIR?.trim() || process.cwd());
}

/** Strictly validates 2B code-read scope: ONLY `constitution/**` and `laws/**` are ever readable. */
export function resolveAllowedPublicLawPath(
  repoDir: string,
  requestedPath: string,
): { readonly ok: boolean; readonly relPath?: string; readonly absPath?: string; readonly error?: string } {
  const raw = String(requestedPath ?? '').trim().replace(/^\/+/, '').replace(/\\/g, '/');
  if (!raw || raw.includes('\0') || isAbsolute(raw)) {
    return { ok: false, error: '無効なパスです。constitution/** または laws/** を指定してください。' };
  }
  const abs = resolve(repoDir, raw);
  const rel = relative(repoDir, abs).replace(/\\/g, '/');
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    return { ok: false, error: 'リポジトリ外へのアクセスは禁止されています。' };
  }
  if (!rel.startsWith('constitution/') && !rel.startsWith('laws/')) {
    return {
      ok: false,
      error: `公開法コード閲覧範囲外です（2Bポリシー: constitution/** と laws/** のみ閲覧可能、host/** や内部実装は非公開）: ${rel}`,
    };
  }
  if (!/\.(ts|js|mjs|md)$/.test(rel)) {
    return { ok: false, error: '閲覧可能なファイル形式は .ts / .js / .mjs / .md のみです。' };
  }
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    return { ok: false, error: `ファイルが見つかりません: ${rel}` };
  }
  return { ok: true, relPath: rel, absPath: abs };
}

export function listAllowedPublicLawFiles(repoDir: string): string[] {
  const out: string[] = [];
  for (const root of ['constitution', 'laws']) {
    const start = join(repoDir, root);
    if (!existsSync(start)) continue;
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        if (entry === 'node_modules' || entry === '.git') continue;
        const full = join(dir, entry);
        const st = statSync(full);
        if (st.isDirectory()) walk(full);
        else if (/\.(ts|js|mjs|md)$/.test(entry)) {
          out.push(relative(repoDir, full).replace(/\\/g, '/'));
        }
      }
    };
    walk(start);
  }
  return out.sort();
}

function openPolityReadonly(): Database.Database | null {
  const path = process.env.POLITY_DB_PATH ?? 'polity.sqlite';
  if (!existsSync(path)) return null;
  try {
    return new Database(path, { readonly: true, timeout: 5_000 });
  } catch {
    return null;
  }
}

function getLiveManifests(): readonly LawModuleManifest[] {
  return liveInspector?.listManifests() ?? [];
}

function safeClean(text: unknown, maxChars = 600): string {
  return sanitizeUntrustedText(stripInvisibleAndBidi(String(text ?? '')).cleaned, maxChars);
}

export function queryPolityGovernanceInfo(guildId: string, args: Record<string, unknown>): string {
  const action = String(args.action ?? 'status');
  const repoDir = getRepoDir();
  const manifests = getLiveManifests();
  const ruleModules = manifests.filter((m) => m.category === 'rule');
  const offset = typeof args.offset === 'number' && Number.isFinite(args.offset) && args.offset > 0 ? Math.floor(args.offset) : 0;

  if (action === 'constitution') {
    return JSON.stringify(
      {
        version: INITIAL_CONSTITUTION.version,
        activeCommit: liveInspector?.activeCommit ?? null,
        canonicalLawModel: INITIAL_CONSTITUTION.canonicalLawModel,
        maxCitizenContextChars: INITIAL_CONSTITUTION.maxCitizenContextChars,
        articles: CHARTER_ARTICLES,
        markdown: renderCharterMarkdown(),
        webUrl: guildUrl(guildId, '/code/constitution/charter.ts'),
      },
      null,
      2,
    );
  }

  if (action === 'rules' || action === 'rule') {
    if (ruleModules.length === 0) {
      return JSON.stringify(
        {
          ruleCount: 0,
          note: '現在、行為規範（サーバールール）はまだ制定されていません。建国時はゼロから始まり、市民のコンテキスト枠 C(u) とログから本当に必要なルールだけを議会AIが Tier 2（24時間Observer事前拒否窓）の手続きでコードとして制定します。',
          webUrl: guildUrl(guildId),
        },
        null,
        2,
      );
    }
    return JSON.stringify(
      {
        ruleCount: ruleModules.length,
        rules: ruleModules.map((m) => ({
          domain: m.domain,
          title: m.title,
          version: m.version,
          summary: m.statuteSummary,
          codeUrl: guildUrl(guildId, `/code/laws/${m.domain}/index.ts`),
        })),
        webUrl: guildUrl(guildId),
      },
      null,
      2,
    );
  }

  if (action === 'code') {
    const reqPath = String(args.path ?? args.id ?? '').trim();
    if (!reqPath) {
      const files = listAllowedPublicLawFiles(repoDir);
      return JSON.stringify(
        {
          scope: '2B（constitution/** と laws/** のみ公開）',
          fileCount: files.length,
          files,
          webUrl: guildUrl(guildId, '/code'),
        },
        null,
        2,
      );
    }
    const resolved = resolveAllowedPublicLawPath(repoDir, reqPath);
    if (!resolved.ok || !resolved.absPath || !resolved.relPath) {
      return JSON.stringify({ error: resolved.error ?? 'access denied' });
    }
    const fullText = readFileSync(resolved.absPath, 'utf8');
    const slice = fullText.slice(offset, offset + 4500);
    return JSON.stringify(
      {
        path: resolved.relPath,
        tier: classifyAmendmentTier([resolved.relPath], INITIAL_CONSTITUTION),
        totalChars: fullText.length,
        offset,
        hasMore: offset + slice.length < fullText.length,
        content: slice,
        webUrl: guildUrl(guildId, `/code/${resolved.relPath}`),
      },
      null,
      2,
    );
  }

  const db = openPolityReadonly();
  try {
    if (action === 'status' || action === 'institutions' || action === 'procedures') {
      const proposalCount = db
        ? Number((db.prepare(`SELECT COUNT(*) AS c FROM proposals WHERE guild_id = ?`).get(guildId) as { c?: number } | undefined)?.c ?? 0)
        : 0;
      const docCount = db
        ? Number((db.prepare(`SELECT COUNT(*) AS c FROM chronicle_docs WHERE guild_id = ?`).get(guildId) as { c?: number } | undefined)?.c ?? 0)
        : 0;
      return JSON.stringify(
        {
          system: 'Sakana Polity OS',
          activeCommit: liveInspector?.activeCommit ?? null,
          constitutionVersion: INITIAL_CONSTITUTION.version,
          canonicalLawModel: INITIAL_CONSTITUTION.canonicalLawModel,
          maxCitizenContextChars: INITIAL_CONSTITUTION.maxCitizenContextChars,
          activeModulesCount: manifests.length,
          activeRulesCount: ruleModules.length,
          proposalCount,
          chronicleDocCount: docCount,
          urls: {
            laws: guildUrl(guildId),
            changes: guildUrl(guildId, '/changes'),
            context: guildUrl(guildId, '/context'),
            code: guildUrl(guildId, '/code'),
          },
        },
        null,
        2,
      );
    }

    if (action === 'laws' || action === 'law') {
      const domainQuery = String(args.id ?? args.title ?? '').trim().toLowerCase();
      if (action === 'law' && domainQuery) {
        const m = manifests.find(
          (item) => item.domain.toLowerCase() === domainQuery || item.title.toLowerCase().includes(domainQuery),
        );
        if (!m) {
          return JSON.stringify({
            error: `法モジュールが見つかりません: ${domainQuery}`,
            domains: manifests.map((item) => item.domain),
          });
        }
        const lawMdPath = resolveAllowedPublicLawPath(repoDir, `laws/${m.domain}/LAW.md`);
        const lawMd = lawMdPath.ok && lawMdPath.absPath ? readFileSync(lawMdPath.absPath, 'utf8').slice(0, 2500) : null;
        return JSON.stringify(
          {
            ...m,
            tier: classifyAmendmentTier([`laws/${m.domain}/index.ts`], INITIAL_CONSTITUTION),
            lawMd,
            codeUrl: guildUrl(guildId, `/code/laws/${m.domain}/index.ts`),
          },
          null,
          2,
        );
      }
      return JSON.stringify(
        {
          constitutionVersion: INITIAL_CONSTITUTION.version,
          activeCommit: liveInspector?.activeCommit ?? null,
          modules: manifests.map((m) => ({
            domain: m.domain,
            category: m.category,
            title: m.title,
            version: m.version,
            tier: classifyAmendmentTier([`laws/${m.domain}/index.ts`], INITIAL_CONSTITUTION),
            statuteSummary: m.statuteSummary,
            codeUrl: guildUrl(guildId, `/code/laws/${m.domain}/index.ts`),
          })),
          webUrl: guildUrl(guildId),
        },
        null,
        2,
      );
    }

    if (action === 'search') {
      const q = String(args.query ?? args.title ?? '').trim().toLowerCase();
      if (!q) return JSON.stringify({ error: 'query を指定してください。' });
      const hits: Array<{ kind: string; id: string; title: string; snippet: string; webUrl: string }> = [];

      for (const a of CHARTER_ARTICLES) {
        if (`第${a.article}条 ${a.title} ${a.text}`.toLowerCase().includes(q)) {
          hits.push({
            kind: '憲法',
            id: `article-${a.article}`,
            title: `憲法 第${a.article}条（${a.title}）`,
            snippet: a.text.slice(0, 220),
            webUrl: guildUrl(guildId, '/code/constitution/charter.ts'),
          });
        }
      }
      for (const m of manifests) {
        if (`${m.domain} ${m.title} ${m.statuteSummary}`.toLowerCase().includes(q)) {
          hits.push({
            kind: '法',
            id: m.domain,
            title: `${m.title} (${m.domain})`,
            snippet: m.statuteSummary,
            webUrl: guildUrl(guildId, `/code/laws/${m.domain}/index.ts`),
          });
        }
      }
      if (db) {
        const props = db
          .prepare(`SELECT proposal_id, status, title, summary FROM proposals WHERE guild_id = ? ORDER BY created_at_ms DESC LIMIT 40`)
          .all(guildId) as Array<Record<string, unknown>>;
        for (const p of props) {
          if (`${p.title} ${p.summary}`.toLowerCase().includes(q)) {
            hits.push({
              kind: '改正',
              id: String(p.proposal_id),
              title: safeClean(p.title, 120),
              snippet: safeClean(p.summary, 220),
              webUrl: guildUrl(guildId, `/changes/${encodeURIComponent(String(p.proposal_id))}`),
            });
          }
        }
        const docs = db
          .prepare(`SELECT doc_key, kind, title, content_md FROM chronicle_docs WHERE guild_id = ? ORDER BY updated_at_ms DESC LIMIT 30`)
          .all(guildId) as Array<Record<string, unknown>>;
        for (const d of docs) {
          if (`${d.title} ${d.content_md}`.toLowerCase().includes(q)) {
            hits.push({
              kind: '歴史',
              id: String(d.doc_key),
              title: safeClean(d.title, 120),
              snippet: safeClean(d.content_md, 220),
              webUrl: guildUrl(guildId, '/changes#chronicle'),
            });
          }
        }
      }
      return JSON.stringify({ query: q, hitCount: hits.length, hits: hits.slice(0, 15) }, null, 2);
    }

    if (!db) {
      return JSON.stringify({ info: 'Polity DB is not initialized yet.', constitutionVersion: INITIAL_CONSTITUTION.version });
    }

    if (action === 'proposals' || action === 'proposal') {
      const id = typeof args.id === 'string' ? args.id.trim() : '';
      if (id) {
        const row = db
          .prepare(
            `SELECT proposal_id, tier, status, title, summary, base_commit, candidate_commit, diff_text, changed_files_json, test_passed, court_approved, court_notes, created_at_ms
             FROM proposals WHERE guild_id = ? AND proposal_id = ?`,
          )
          .get(guildId, id) as Record<string, unknown> | undefined;
        if (!row) return JSON.stringify({ error: 'proposal not found' });
        return JSON.stringify(
          {
            proposalId: row.proposal_id,
            tier: row.tier,
            status: row.status,
            title: safeClean(row.title, 140),
            summary: safeClean(row.summary, 600),
            changedFiles: JSON.parse(String(row.changed_files_json || '[]')),
            testPassed: Number(row.test_passed) === 1,
            courtApproved: Number(row.court_approved) === 1,
            courtNotes: safeClean(row.court_notes, 400),
            diffPreview: safeClean(row.diff_text, 2200),
            webUrl: guildUrl(guildId, `/changes/${encodeURIComponent(id)}`),
          },
          null,
          2,
        );
      }
      const rows = db
        .prepare(`SELECT proposal_id, tier, status, title, summary, created_at_ms FROM proposals WHERE guild_id = ? ORDER BY created_at_ms DESC LIMIT 20`)
        .all(guildId) as Array<Record<string, unknown>>;
      return JSON.stringify(
        {
          proposals: rows.map((r) => ({
            proposalId: r.proposal_id,
            tier: r.tier,
            status: r.status,
            title: safeClean(r.title, 120),
            summary: safeClean(r.summary, 200),
            createdAtMs: r.created_at_ms,
            webUrl: guildUrl(guildId, `/changes/${encodeURIComponent(String(r.proposal_id))}`),
          })),
          webUrl: guildUrl(guildId, '/changes'),
        },
        null,
        2,
      );
    }

    if (action === 'cases' || action === 'case') {
      const stats = db
        .prepare(`SELECT rule_id, status, COUNT(*) AS cnt FROM law_cases WHERE guild_id = ? GROUP BY rule_id, status ORDER BY cnt DESC`)
        .all(guildId);
      return JSON.stringify(
        {
          privacyNotice: '憲法第6条により、個別の違反事件の当事者ID・非公開DM弁明内容は一般公開・照会できません。匿名件数のみ返します。',
          anonymizedStats: stats,
        },
        null,
        2,
      );
    }

    if (action === 'chronicle' || action === 'history' || action === 'audit') {
      const kind = action === 'audit' ? 'audit' : String(args.kind ?? 'chronicle');
      if (kind === 'audit') {
        const rows = db
          .prepare(`SELECT seq, event_type, old_commit, new_commit, entry_hash, created_at_ms FROM audit_chain ORDER BY seq DESC LIMIT 25`)
          .all();
        return JSON.stringify({ auditChain: rows, webUrl: guildUrl(guildId, '/changes#audit') }, null, 2);
      }
      const docs = db
        .prepare(`SELECT doc_key, kind, title, version, content_md, updated_at_ms FROM chronicle_docs WHERE guild_id = ? ORDER BY updated_at_ms DESC LIMIT 6`)
        .all(guildId) as Array<Record<string, unknown>>;
      return JSON.stringify(
        {
          chronicles: docs.map((d) => ({
            docKey: d.doc_key,
            kind: d.kind,
            title: safeClean(d.title, 120),
            version: d.version,
            contentMd: safeClean(d.content_md, 1600),
            updatedAtMs: d.updated_at_ms,
          })),
          webUrl: guildUrl(guildId, '/changes#chronicle'),
        },
        null,
        2,
      );
    }

    return JSON.stringify({ info: `Unsupported read action: ${action}` });
  } finally {
    db?.close();
  }
}

export const governance = {
  getGovernanceGuild: (guildId: string) => ({ guildId, system: 'polity-os' as const }),
  reserveGovernanceAgentAttempt: (_member: unknown, _messageId: string): GovernanceReservation => ({
    ok: true,
    governed: false,
  }),
};
