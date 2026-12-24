import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { LawModuleManifest } from '../../constitution/types.js';

/**
 * Unified 2B Public Code Boundary & Live Polity Inspector Registry (`host/physics/public-code.ts`).
 *
 * Single source of truth shared by `host/boot.ts`, `laws/governance`, and `laws/society/vex-bot/agent/boundary.ts`:
 *  - Publicly readable scope is strictly `constitution/**`, `laws/**`, and `worker/src/polity/**`.
 *  - `host/**`, `.env`, symlinks escaping scope, and secrets are NEVER exposed.
 */

export const PUBLIC_CODE_PREFIXES = ['constitution/', 'laws/', 'worker/src/polity/'] as const;
const SAFE_PUBLIC_FILENAME_RE = /^[a-zA-Z0-9._/-]+\.(?:tsx?|js|mjs|md)$/;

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
