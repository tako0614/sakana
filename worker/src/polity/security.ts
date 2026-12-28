import { allowedGuildIds, readCookie, resolveSessionSecret, verifySession, type AuthEnv, type Session } from './auth.ts';

export type { AuthEnv, Session };

export interface PolityEnv extends AuthEnv {
  readonly LAWS: D1Database;
  readonly GOVERNANCE_LAW_API_TOKEN?: string;
  readonly MEMORY_ACCESS?: string;
}

export const STRICT_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy':
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: https:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'cache-control': 'no-store',
};

export function esc(value: unknown): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export async function loadPolityMeta<T>(env: PolityEnv, guildId: string, key: string): Promise<T | null> {
  const row = await env.LAWS.prepare(`SELECT value_json FROM polity_meta WHERE guild_id = ?1 AND meta_key = ?2`)
    .bind(guildId, key)
    .first<{ value_json: string }>();
  if (!row?.value_json) return null;
  return safeJsonParse<T | null>(row.value_json, null);
}

export function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    },
  });
}

export function htmlResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      ...STRICT_SECURITY_HEADERS,
    },
  });
}

export function redirectResponse(location: string, status = 303): Response {
  return new Response(null, {
    status,
    headers: {
      location,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
}

/** Constant-time token comparison. */
export function secretEquals(left: string, right: string): boolean {
  const a = new TextEncoder().encode(String(left ?? ''));
  const b = new TextEncoder().encode(String(right ?? ''));
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

export function isHostApiAuthorized(request: Request, env: PolityEnv): boolean {
  const header = request.headers.get('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  return Boolean(env.GOVERNANCE_LAW_API_TOKEN) && secretEquals(token, env.GOVERNANCE_LAW_API_TOKEN ?? '');
}

/** Strict public code scope allowlist: ONLY `constitution/**`, `laws/**`, and `worker/src/polity/**`. NEVER `host/**` or config/secrets. */
export function normalizeAllowedCodePath(raw: string): string | null {
  const cleaned = String(raw ?? '').trim().replace(/^\/+/, '').replace(/\\/g, '/');
  if (!cleaned || cleaned.includes('\0') || cleaned.includes('..') || cleaned.includes('//')) return null;
  if (
    !cleaned.startsWith('constitution/') &&
    !cleaned.startsWith('laws/') &&
    !cleaned.startsWith('worker/src/polity/')
  ) {
    return null;
  }
  if (!/^[a-zA-Z0-9._/-]+\.(?:tsx?|js|mjs|md)$/.test(cleaned)) return null;
  return cleaned;
}

/** Resolves a relative repo path (e.g. `./charter.ts` or `../laws/police/rules.ts`) safely within the public code scope. */
export function resolveRelativePublicCodePath(baseDir: string, href: string): string | null {
  const raw = String(href ?? '').trim();
  if (!raw || raw.includes('\0') || /^https?:\/\//i.test(raw) || raw.startsWith('/') || raw.startsWith('#')) return null;
  const cleanHref = raw.split('#')[0]?.split('?')[0] ?? '';
  if (!cleanHref) return null;
  const baseSegs = baseDir ? baseDir.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean) : [];
  const stack = [...baseSegs];
  for (const seg of cleanHref.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return normalizeAllowedCodePath(stack.join('/'));
}

/** Same-origin CSRF verification for state-changing human POST forms. */
export function isSameOriginPost(request: Request, url: URL): boolean {
  const origin = request.headers.get('origin');
  if (origin) return origin === url.origin;
  const referer = request.headers.get('referer');
  if (referer) {
    try {
      return new URL(referer).origin === url.origin;
    } catch {
      return false;
    }
  }
  return false;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(',')}}`;
}

export interface WebActionInput {
  readonly actionId: string;
  readonly kind: string;
  readonly guildId: string;
  readonly actorUserId: string;
  readonly actorRoleIds: readonly string[];
  readonly targetId: string;
  readonly source: 'web_oauth';
  readonly timestampMs: number;
  readonly data: Record<string, unknown>;
}

export type SignedWebAction = WebActionInput & { readonly signature: string };

export async function signWebAction(payload: WebActionInput, signingKey: string): Promise<SignedWebAction> {
  const preimage = canonicalJson({
    actionId: payload.actionId,
    kind: payload.kind,
    guildId: payload.guildId,
    actorUserId: payload.actorUserId,
    actorRoleIds: [...payload.actorRoleIds].sort(),
    targetId: payload.targetId,
    source: payload.source,
    timestampMs: payload.timestampMs,
    data: payload.data,
  });
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(signingKey), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(preimage));
  const signature = [...new Uint8Array(sigBuf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return { ...payload, signature };
}

export function insertSignedWebActionStmt(
  env: PolityEnv,
  signed: SignedWebAction,
  expectedCase?: { status: string; updated_at_ms: number },
): D1PreparedStatement {
  // Recheck the exact case snapshot inside the D1 batch. A concurrent submit or
  // verdict must not enqueue another action for a case that has moved on.
  const guard = expectedCase ? `WHERE EXISTS (
    SELECT 1 FROM polity_police_cases WHERE guild_id = ?3 AND target_user_id = ?4 AND case_id = ?6
      AND status = ?11 AND updated_at_ms = ?12 AND (defense_text IS NULL OR TRIM(defense_text) = '')
  )` : '';
  return env.LAWS.prepare(`
    INSERT INTO polity_signed_web_actions (action_id, kind, guild_id, actor_user_id, actor_role_ids_json, target_id, source, timestamp_ms, data_json, signature)
    SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10 ${guard}
  `).bind(
    signed.actionId,
    signed.kind,
    signed.guildId,
    signed.actorUserId,
    JSON.stringify(signed.actorRoleIds),
    signed.targetId,
    signed.source,
    signed.timestampMs,
    JSON.stringify(signed.data),
    signed.signature,
    ...(expectedCase ? [expectedCase.status, expectedCase.updated_at_ms] : []),
  );
}

export async function getAuthenticatedSession(request: Request, env: PolityEnv, guildId: string): Promise<Session | null> {
  const secret = resolveSessionSecret(env);
  if (!secret || !guildId) return null;
  const cookie = readCookie(request, `sk_session_${guildId}`);
  if (!cookie) return null;
  const session = await verifySession(cookie, secret, Date.now());
  return session?.g === guildId ? session : null;
}

export function resolveDefaultGuildId(env: PolityEnv): string {
  return allowedGuildIds(env)[0] ?? '';
}

export function safePolityNext(next: string | null | undefined, guildId: string): string {
  const value = String(next ?? '');
  const inside = value === `/${guildId}` || value.startsWith(`/${guildId}/`);
  return inside && /^\/(?![/\\])[^\u0000-\u001f\\]*$/.test(value) && value.length <= 300 ? value : `/${guildId}`;
}

export function clearSessionCookie(url: URL, guildId: string): string {
  return `sk_session_${guildId}=; Max-Age=0; Path=/${guildId}; HttpOnly; SameSite=Lax${url.protocol === 'https:' ? '; Secure' : ''}`;
}

export interface MarkdownHeading {
  readonly id: string;
  readonly level: 2 | 3;
  readonly text: string;
}

export interface MarkdownRenderOptions {
  readonly guildId?: string;
  readonly baseDir?: string;
}

/**
 * XSS-safe Markdown subset renderer that extracts h2/h3 headings for sticky TOC navigation.
 * Supports headings (h1-h4), ordered/unordered lists, horizontal rules, blockquotes, fenced code,
 * inline code, bold, italic, `https://`, single-slash `/`, and safe relative repo `.ts`/`.md` links.
 */
export function renderSafeMarkdownWithToc(
  md: string,
  options: MarkdownRenderOptions = {},
): {
  readonly html: string;
  readonly headings: readonly MarkdownHeading[];
} {
  const lines = String(md ?? '').replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  const headings: MarkdownHeading[] = [];
  let inCode = false;
  let listTag: 'ul' | 'ol' | null = null;
  let headingSeq = 0;

  const formatInline = (text: string): string => {
    const codeSpans: string[] = [];
    let s = esc(String(text ?? '').replaceAll('\u0000', ''));
    s = s.replace(/`([^`]+)`/g, (_m, code) => {
      const idx = codeSpans.push(`<code>${code}</code>`) - 1;
      return `\u0000CODE${idx}\u0000`;
    });
    s = s.replace(/\[([^\]]+)\]\(([^)\s"<>]+)\)/g, (full, label: string, rawHref: string) => {
      if (/^(?:https:\/\/|\/(?!\/))/.test(rawHref)) {
        return `<a href="${rawHref}" rel="noopener noreferrer">${label}</a>`;
      }
      if (options.guildId) {
        const resolved = resolveRelativePublicCodePath(options.baseDir ?? '', rawHref);
        if (resolved) {
          return `<a href="/${esc(options.guildId)}/blob/${esc(resolved)}">${label}</a>`;
        }
      }
      return full;
    });
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
    s = s.replace(/\u0000CODE(\d+)\u0000/g, (_m, i) => codeSpans[Number(i)] ?? '');
    return s;
  };

  const closeList = () => {
    if (listTag) {
      out.push(`</${listTag}>`);
      listTag = null;
    }
  };

  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      closeList();
      if (!inCode) {
        inCode = true;
        out.push('<pre class="md-code"><code>');
      } else {
        inCode = false;
        out.push('</code></pre>');
      }
      continue;
    }
    if (inCode) {
      out.push(`${esc(line)}\n`);
      continue;
    }
    if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
      closeList();
      out.push('<hr>');
    } else if (/^####\s+/.test(line)) {
      closeList();
      out.push(`<h5>${formatInline(line.replace(/^####\s+/, ''))}</h5>`);
    } else if (/^###\s+/.test(line)) {
      closeList();
      out.push(`<h4>${formatInline(line.replace(/^###\s+/, ''))}</h4>`);
    } else if (/^##\s+/.test(line)) {
      closeList();
      const rawText = line.replace(/^##\s+/, '').trim();
      headingSeq += 1;
      const id = `sec-${headingSeq}`;
      headings.push({ id, level: 3, text: rawText.replace(/\*\*/g, '').replace(/`/g, '') });
      out.push(`<h3 id="${id}">${formatInline(rawText)}</h3>`);
    } else if (/^#\s+/.test(line)) {
      closeList();
      const rawText = line.replace(/^#\s+/, '').trim();
      headingSeq += 1;
      const id = `sec-${headingSeq}`;
      headings.push({ id, level: 2, text: rawText.replace(/\*\*/g, '').replace(/`/g, '') });
      out.push(`<h2 id="${id}">${formatInline(rawText)}</h2>`);
    } else if (/^>\s?/.test(line)) {
      closeList();
      out.push(`<blockquote>${formatInline(line.replace(/^>\s?/, ''))}</blockquote>`);
    } else if (/^\s*[-*]\s+/.test(line)) {
      if (listTag !== 'ul') {
        closeList();
        out.push('<ul>');
        listTag = 'ul';
      }
      out.push(`<li>${formatInline(line.replace(/^\s*[-*]\s+/, ''))}</li>`);
    } else if (/^\s*\d+\.\s+/.test(line)) {
      if (listTag !== 'ol') {
        closeList();
        out.push('<ol>');
        listTag = 'ol';
      }
      out.push(`<li>${formatInline(line.replace(/^\s*\d+\.\s+/, ''))}</li>`);
    } else if (!line.trim()) {
      closeList();
    } else {
      closeList();
      out.push(`<p>${formatInline(line)}</p>`);
    }
  }
  closeList();
  if (inCode) out.push('</code></pre>');
  return { html: out.join('\n'), headings };
}

export function renderSafeMarkdown(md: string, options: MarkdownRenderOptions = {}): string {
  return renderSafeMarkdownWithToc(md, options).html;
}

export function formatJst(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return '—';
  const d = new Date(ms + 9 * 60 * 60 * 1000);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  return `${yyyy}/${mm}/${dd} ${hh}:${mi}`;
}
