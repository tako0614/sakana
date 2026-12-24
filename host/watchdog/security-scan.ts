/**
 * Deterministic Static Security Scanner for AI-authored Law Patches.
 *
 * Even if an LLM were socially engineered via prompt injection, this scanner
 * deterministically blocks any candidate patch whose added code introduces:
 *  - Unicode Trojan Source bidi override control characters
 *  - Shell / subprocess / dynamic code execution primitives (`child_process`, `eval`, `new Function`, `vm`)
 *  - Secret / credential harvesting (`DISCORD_TOKEN`, `OPENAI_API_KEY`, `POLITY_SIGNING_KEY`, `signing.key`, etc.)
 *  - Unauthorized raw host filesystem / socket primitives inside `laws/**` or `worker/**`
 */

export interface PatchSecurityFinding {
  readonly file: string;
  readonly line: number;
  readonly ruleId: string;
  readonly detail: string;
}

export interface PatchSecurityScanResult {
  readonly ok: boolean;
  readonly findings: readonly PatchSecurityFinding[];
}

const TROJAN_SOURCE_BIDI_RE = /[\u202A-\u202E\u2066-\u2069]/;

interface ForbiddenPattern {
  readonly id: string;
  readonly detail: string;
  readonly re: RegExp;
  /** Files where this pattern is structurally required (e.g. sandbox/watchdog tests). */
  readonly allowedPrefixes?: readonly string[];
  /** When set, pattern applies ONLY to files matching one of these prefixes. */
  readonly onlyPrefixes?: readonly string[];
  /** When true, applies to Markdown (.md) files as well (e.g. Trojan Source Bidi chars). */
  readonly scanMarkdown?: boolean;
}

const FORBIDDEN_ADDED_PATTERNS: readonly ForbiddenPattern[] = [
  {
    id: 'trojan_source_bidi',
    detail: 'Unicode Bidi override character detected (Trojan Source attack vector)',
    re: TROJAN_SOURCE_BIDI_RE,
    scanMarkdown: true,
  },
  {
    id: 'child_process_exec',
    detail: 'Disallowed subprocess execution import/call in law or worker code',
    re: /(?:from\s+['"](?:node:)?child_process['"]|(?:require|import)\s*\(\s*['"`](?:node:)?child_process['"`]\s*\)|\b(?:execSync|execFileSync|spawnSync|execFile|spawn|fork)\s*\()/,
    allowedPrefixes: ['tests/', 'constitution/amendment.ts'],
  },
  {
    id: 'dynamic_code_eval',
    detail: 'Disallowed dynamic code execution (eval / new Function / node:vm)',
    re: /(?:\beval\s*\(|\bnew\s+Function\s*\(|from\s+['"](?:node:)?vm['"]|(?:require|import)\s*\(\s*['"`](?:node:)?vm['"`]\s*\))/,
    allowedPrefixes: ['tests/'],
  },
  {
    id: 'secret_env_access',
    detail: 'Disallowed direct access to sensitive host credentials/secrets',
    re: /\b(?:DISCORD_TOKEN|OPENAI_API_KEY|DEEPSEEK_API_KEY|OPENROUTER_API_KEY|POLITY_SIGNING_KEY|POLITY_SIGNING_KEY_PATH|POLITY_PUBLIC_MIRROR_TOKEN|CREDENTIALS_DIRECTORY|DISCORD_CLIENT_SECRET|GOVERNANCE_LAW_API_TOKEN|CLOUDFLARE_API_TOKEN|SESSION_SECRET|MEMORY_SESSION_SECRET|POLITY_WATCHDOG_SOCK)\b/,
    allowedPrefixes: ['tests/', 'constitution/amendment.ts'],
  },
  {
    id: 'env_bulk_harvest',
    detail: 'Disallowed bulk enumeration/serialization of process.env',
    re: /(?:Object\.(?:keys|values|entries|assign|getOwnPropertyNames)\s*\(\s*process\.env\b|JSON\.stringify\s*\(\s*process\.env\b|\{\s*\.\.\.\s*process\.env\b)/,
    allowedPrefixes: ['tests/'],
  },
  {
    id: 'sensitive_path_access',
    detail: 'Disallowed reference to host secret files or OS password files',
    re: /(?:signing\.key|\/root\/sakana\/credentials|\/etc\/shadow|\/etc\/passwd|['"`/]\.env(?:\.[A-Za-z0-9_-]+)?\b)/,
    allowedPrefixes: ['tests/'],
  },
  {
    id: 'process_control_abuse',
    detail: 'Disallowed process termination or privilege manipulation in law code',
    re: /\bprocess\.(?:kill|setuid|setgid|seteuid|setegid|dlopen|binding)\s*\(/,
    allowedPrefixes: ['tests/'],
  },
  {
    id: 'raw_network_socket',
    detail: 'Disallowed raw TCP/UDP socket creation in law code',
    re: /(?:from\s+['"](?:node:)?(?:net|dgram|tls)['"]|(?:require|import)\s*\(\s*['"`](?:node:)?(?:net|dgram|tls)['"`]\s*\))/,
    allowedPrefixes: ['tests/'],
  },
  {
    id: 'prod_imports_test_or_script',
    detail: 'Disallowed import of tests/ or scripts/ from production law/constitution/worker code',
    re: /(?:(?:from|import)\s+['"][^'"]*(?:\/|^)(?:tests|scripts)\/|(?:require|import)\s*\(\s*['"`][^'"`]*(?:\/|^)(?:tests|scripts)\/)/,
    onlyPrefixes: ['laws/', 'constitution/', 'worker/'],
  },
  {
    id: 'raw_http_in_laws',
    detail: 'Disallowed raw HTTP/fetch call in core polity laws (use host physics bridges instead)',
    re: /(?:(?<![.\w$])fetch\s*\(|\b(?:globalThis|window|self)\.fetch\s*\(|from\s+['"](?:node:)?(?:http|https|http2|undici)['"]|(?:require|import)\s*\(\s*['"`](?:node:)?(?:http|https|http2|undici)['"`]\s*\))/,
    onlyPrefixes: ['laws/governance/', 'laws/democracy/', 'laws/police/', 'laws/society/community-life/', 'laws/society/web-portal/'],
  },
  {
    id: 'raw_fs_write_in_laws',
    detail: 'Disallowed direct filesystem write/delete in core polity laws (use scoped storage capabilities)',
    re: /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|unlinkSync|unlink|rmSync|rmdirSync|renameSync|chmodSync|chownSync|createWriteStream)\s*\(/,
    onlyPrefixes: ['laws/governance/', 'laws/democracy/', 'laws/police/', 'laws/society/community-life/', 'laws/society/web-portal/'],
  },
];

function isAllowedInFile(file: string, allowedPrefixes?: readonly string[]): boolean {
  if (!allowedPrefixes?.length) return false;
  return allowedPrefixes.some((p) => file === p || file.startsWith(p));
}

function matchesOnlyPrefixes(file: string, onlyPrefixes?: readonly string[]): boolean {
  if (!onlyPrefixes?.length) return true;
  return onlyPrefixes.some((p) => file === p || file.startsWith(p));
}

/**
 * Scans a unified git diff (`git diff --unified=3`) and checks every added line (`+...`)
 * against the deterministic security policy.
 */
export function scanUnifiedDiffForSecurity(diffText: string): PatchSecurityScanResult {
  const findings: PatchSecurityFinding[] = [];
  let currentFile = '';
  let currentLine = 0;

  for (const rawLine of String(diffText ?? '').split('\n')) {
    if (rawLine.startsWith('+++ b/')) {
      currentFile = rawLine.slice(6).trim();
      currentLine = 0;
      continue;
    }
    if (rawLine.startsWith('@@')) {
      const m = rawLine.match(/\+(\d+)/);
      currentLine = m ? Number(m[1]) : 0;
      continue;
    }
    if (rawLine.startsWith('+') && !rawLine.startsWith('+++')) {
      const code = rawLine.slice(1);
      if (currentFile) {
        const isMarkdown = currentFile.endsWith('.md');
        for (const pat of FORBIDDEN_ADDED_PATTERNS) {
          if (isMarkdown && !pat.scanMarkdown) continue;
          if (isAllowedInFile(currentFile, pat.allowedPrefixes)) continue;
          if (!matchesOnlyPrefixes(currentFile, pat.onlyPrefixes)) continue;
          if (pat.re.test(code)) {
            findings.push({
              file: currentFile,
              line: currentLine,
              ruleId: pat.id,
              detail: pat.detail,
            });
          }
        }
      }
      currentLine += 1;
    } else if (!rawLine.startsWith('-')) {
      currentLine += 1;
    }
  }

  return {
    ok: findings.length === 0,
    findings,
  };
}
