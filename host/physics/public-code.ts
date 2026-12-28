import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { LawModuleManifest } from '../../constitution/types.js';

/**
 * Unified 2B Public Code Boundary, Read-Only Git Inspector & Live Polity Registry (`host/physics/public-code.ts`).
 *
 * Single source of truth shared by `host/boot.ts`, `host/sync.ts`, `laws/governance`, and `laws/society/vex-bot`:
 *  - Publicly readable scope is strictly `constitution/**`, `laws/**`, and `worker/src/polity/**`.
 *  - `host/**`, `.env`, symlinks escaping scope, and secrets are NEVER exposed (neither files nor Git diffs).
 */

export const PUBLIC_CODE_PREFIXES = ['constitution/', 'laws/', 'worker/src/polity/'] as const;
const PUBLIC_GIT_PATHSPECS = ['constitution', 'laws', 'worker/src/polity'] as const;
const SAFE_PUBLIC_FILENAME_RE = /^[a-zA-Z0-9._/-]+\.(?:tsx?|js|mjs|md)$/;
const SAFE_GIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

export interface LivePolityInspector {
  readonly repoDir: string;
  readonly gitRepoDir?: string;
  readonly activeCommit: string;
  listManifests(): readonly LawModuleManifest[];
  getHealthStatus(): { readonly loadedDomains: readonly string[]; readonly trippedDomains: readonly string[] };
}

let liveInspector: LivePolityInspector | null = null;

export function registerLivePolityInspector(inspector: LivePolityInspector | null): void {
  liveInspector = inspector;
}

export function getLivePolityInspector(): LivePolityInspector | null {
  return liveInspector;
}

/** Strictly validates public code-read scope: ONLY `constitution/**`, `laws/**`, and `worker/src/polity/**`. NEVER `host/**`, symlinks, or secrets. */
export function resolveAllowedPublicLawPath(
  repoDir: string,
  requestedPath: string,
): { readonly ok: boolean; readonly relPath?: string; readonly absPath?: string; readonly error?: string } {
  const raw = String(requestedPath ?? '').trim().replace(/^\/+/, '').replace(/\\/g, '/');
  if (!raw || raw.includes('\0') || isAbsolute(raw)) {
    return { ok: false, error: '無効なパスです。constitution/**, laws/**, または worker/src/polity/** を指定してください。' };
  }
  const abs = resolve(repoDir, raw);
  const rel = relative(repoDir, abs).replace(/\\/g, '/');
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    return { ok: false, error: 'リポジトリ外へのアクセスは禁止されています。' };
  }
  if (!PUBLIC_CODE_PREFIXES.some((p) => rel.startsWith(p))) {
    return {
      ok: false,
      error: `公開コード閲覧範囲外です（2Bポリシー: constitution/**, laws/**, worker/src/polity/** のみ公開、host/** や秘密設定は非公開）: ${rel}`,
    };
  }
  if (!SAFE_PUBLIC_FILENAME_RE.test(rel)) {
    return { ok: false, error: '閲覧可能なファイル形式は英数字パスの .ts / .tsx / .js / .mjs / .md のみです。' };
  }
  if (!existsSync(abs)) {
    return { ok: false, error: `ファイルが見つかりません: ${rel}` };
  }
  const lst = lstatSync(abs);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    return { ok: false, error: `通常ファイルのみ閲覧できます: ${rel}` };
  }
  const realRepo = realpathSync(repoDir);
  const realAbs = realpathSync(abs);
  const realRel = relative(realRepo, realAbs).replace(/\\/g, '/');
  if (!PUBLIC_CODE_PREFIXES.some((p) => realRel.startsWith(p))) {
    return { ok: false, error: `公開コード範囲外へのシンボリックリンクは閲覧禁止です: ${rel}` };
  }
  return { ok: true, relPath: rel, absPath: abs };
}

export function listAllowedPublicLawFiles(repoDir: string): string[] {
  const out: string[] = [];
  for (const root of ['constitution', 'laws', 'worker/src/polity']) {
    const start = join(repoDir, root);
    if (!existsSync(start)) continue;
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir)) {
        if (entry === 'node_modules' || entry === '.git' || entry === '__pycache__') continue;
        const full = join(dir, entry);
        const st = lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) walk(full);
        else if (st.isFile()) {
          const rel = relative(repoDir, full).replace(/\\/g, '/');
          if (SAFE_PUBLIC_FILENAME_RE.test(rel)) {
            out.push(rel);
          }
        }
      }
    };
    walk(start);
  }
  return out.sort();
}

export interface PublicGitHeadInfo {
  readonly branch: string;
  readonly commit: string;
  readonly shortCommit: string;
  readonly tag: string | null;
  readonly commitCount: number;
}

export interface PublicGitCommitEntry {
  readonly sha: string;
  readonly parentSha: string | null;
  readonly tagName: string | null;
  readonly subject: string;
  readonly body: string;
  readonly authorName: string;
  readonly committedAtMs: number;
  readonly files: readonly string[];
  readonly additions: number;
  readonly deletions: number;
  readonly diffText?: string;
}

export function computeUnifiedDiffStat(diffText: string): { readonly additions: number; readonly deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of String(diffText || '').split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) additions += 1;
    else if (line.startsWith('-') && !line.startsWith('---')) deletions += 1;
  }
  return { additions, deletions };
}

function runPublicGit(repoDir: string, args: readonly string[]): string {
  const resolvedDir = resolve(repoDir);
  return execFileSync('git', ['-c', `safe.directory=${resolvedDir}`, ...args], {
    cwd: resolvedDir,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function isAllowedPublicPathString(p: string): boolean {
  const clean = String(p ?? '').trim().replace(/^\/+/, '').replace(/\\/g, '/');
  return PUBLIC_CODE_PREFIXES.some((prefix) => clean.startsWith(prefix)) && SAFE_PUBLIC_FILENAME_RE.test(clean);
}

/** Reads safe read-only Git HEAD metadata (branch, commit SHA, exact SemVer tag, public commit count). */
function activeRevision(): string {
  const sha = process.env.POLITY_ACTIVE_COMMIT?.trim();
  return sha && /^[0-9a-f]{40}$/i.test(sha) ? sha : 'HEAD';
}

export function readPublicGitHeadInfo(repoDir: string): PublicGitHeadInfo {
  const revision = activeRevision();
  let commit = revision === 'HEAD' ? 'genesis' : revision;
  let branch = 'polity-active';
  let tag: string | null = process.env.POLITY_ACTIVE_VERSION?.trim() || null;
  let commitCount = 0;
  try {
    const rev = runPublicGit(repoDir, ['rev-parse', revision]).trim();
    if (rev) commit = rev;
  } catch {
    // non-git or worktree fallback
  }
  try {
    const b = runPublicGit(repoDir, ['rev-parse', '--abbrev-ref', revision]).trim();
    if (revision === 'HEAD' && b && b !== 'HEAD') branch = b;
  } catch {
    // detached HEAD
  }
  if (!tag) {
    try {
      const t = runPublicGit(repoDir, ['describe', '--tags', '--exact-match', '--match', 'v*.*.*', revision]).trim();
      if (t) tag = t;
    } catch {
      // untagged HEAD
    }
  }
  try {
    const cnt = runPublicGit(repoDir, ['rev-list', '--count', revision, '--', ...PUBLIC_GIT_PATHSPECS]).trim();
    commitCount = Number.parseInt(cnt, 10) || 0;
  } catch {
    commitCount = 0;
  }
  return {
    branch,
    commit,
    shortCommit: commit.slice(0, 7),
    tag,
    commitCount,
  };
}

/**
 * Lists recent Git commits touching public law/code paths ONLY (`constitution/`, `laws/`, `worker/src/polity/`).
 * Optionally scoped to a specific allowed public file or folder path and/or including path-scoped unified diffs.
 */
export function listPublicGitCommits(
  repoDir: string,
  options: { readonly limit?: number; readonly path?: string; readonly includeDiff?: boolean; readonly maxDiffChars?: number } = {},
): PublicGitCommitEntry[] {
  const limit = Math.max(1, Math.min(60, Math.floor(options.limit ?? 30)));
  const maxDiffChars = Math.max(1000, Math.min(40_000, options.maxDiffChars ?? 18_000));

  let pathspecs: string[] = [...PUBLIC_GIT_PATHSPECS];
  if (options.path?.trim()) {
    const clean = options.path.trim().replace(/^\/+|\/+$/g, '').replace(/\\/g, '/');
    if (
      clean === 'constitution' ||
      clean === 'laws' ||
      clean === 'worker/src/polity' ||
      PUBLIC_CODE_PREFIXES.some((p) => clean.startsWith(p))
    ) {
      if (!clean.includes('..') && !clean.includes('\0')) {
        pathspecs = [clean];
      }
    } else {
      return [];
    }
  }

  const FIELD_SEP = '\x1f';
  const REC_SEP = '\x1e';
  let raw = '';
  try {
    raw = runPublicGit(repoDir, [
      'log',
      '-n',
      String(limit),
      `--format=${REC_SEP}%H${FIELD_SEP}%P${FIELD_SEP}%D${FIELD_SEP}%an${FIELD_SEP}%ct${FIELD_SEP}%s${FIELD_SEP}%b`,
      '--numstat',
      activeRevision(),
      '--',
      ...pathspecs,
    ]);
  } catch {
    return [];
  }

  const entries: PublicGitCommitEntry[] = [];
  for (const chunk of raw.split(REC_SEP)) {
    const trimmed = chunk.trim();
    if (!trimmed) continue;
    const fields = trimmed.split(FIELD_SEP);
    if (fields.length < 7) continue;
    const sha = (fields[0] ?? '').trim();
    if (!SAFE_GIT_SHA_RE.test(sha)) continue;
    const parentSha = (fields[1] ?? '').trim().split(/\s+/)[0] || null;
    const decor = (fields[2] ?? '').trim();
    const tagMatch = decor.match(/tag:\s*(v[0-9]+\.[0-9]+\.[0-9]+[^\s,]*)/);
    const tagName = tagMatch ? tagMatch[1]! : null;
    const authorName = (fields[3] ?? '').trim().slice(0, 80);
    const committedAtMs = (Number.parseInt((fields[4] ?? '').trim(), 10) || 0) * 1000;
    const subject = (fields[5] ?? '').trim().slice(0, 200);
    const bodyAndNumstat = fields.slice(6).join(FIELD_SEP);

    const lines = bodyAndNumstat.split('\n');
    const bodyLines: string[] = [];
    const files: string[] = [];
    let additions = 0;
    let deletions = 0;
    for (const line of lines) {
      const numstat = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
      if (numstat) {
        const filePath = numstat[3]!.trim();
        if (isAllowedPublicPathString(filePath)) {
          files.push(filePath);
          if (numstat[1] !== '-') additions += Number.parseInt(numstat[1]!, 10) || 0;
          if (numstat[2] !== '-') deletions += Number.parseInt(numstat[2]!, 10) || 0;
        }
      } else {
        bodyLines.push(line);
      }
    }
    const body = bodyLines.join('\n').trim().slice(0, 1200);
    const diffText = options.includeDiff ? readPublicGitCommitDiff(repoDir, sha, maxDiffChars) : undefined;
    entries.push({
      sha,
      parentSha,
      tagName,
      subject,
      body,
      authorName,
      committedAtMs,
      files,
      additions,
      deletions,
      ...(diffText !== undefined ? { diffText } : {}),
    });
  }
  return entries;
}

/**
 * Reads a strictly path-scoped unified diff for a single commit SHA (public law/code paths ONLY).
 * `host/**`, `.env`, and secrets are physically excluded by git pathspec.
 */
export function readPublicGitCommitDiff(repoDir: string, sha: string, maxChars = 18_000): string {
  const cleanSha = String(sha ?? '').trim();
  if (!SAFE_GIT_SHA_RE.test(cleanSha)) return '';
  try {
    const out = runPublicGit(repoDir, [
      'show',
      '--format=',
      '--unified=3',
      cleanSha,
      '--',
      ...PUBLIC_GIT_PATHSPECS,
    ]);
    if (out.length <= maxChars) return out;
    return `${out.slice(0, maxChars)}\n... (diff truncated at ${maxChars} chars)`;
  } catch {
    return '';
  }
}
