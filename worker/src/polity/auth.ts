/**
 * Self-Contained Discord OAuth2 & HMAC-SHA256 Session Auth (`worker/src/polity/auth.ts`).
 *
 * Verifies server membership via Discord OAuth2 (`identify guilds`), immediately revokes
 * the short-lived Discord access token, and issues a guild-scoped HttpOnly HMAC cookie.
 */

export interface Session {
  readonly g: string;
  readonly uid: string;
  readonly name: string;
  readonly avatar: string | null;
  readonly exp: number;
}

export interface AuthEnv {
  readonly SESSION_SECRET?: string;
  readonly MEMORY_SESSION_SECRET?: string;
  readonly POLITY_SIGNING_KEY?: string;
  readonly DEFAULT_GUILD_ID?: string;
  readonly POLITY_ALLOWED_GUILD_IDS?: string;
  readonly POLITY_SITE_ORIGIN?: string;
  /** Legacy fallbacks preserved for existing deployments. */
  readonly MEMORY_GUILD_IDS?: string;
  readonly MEMORY_GUILD_ID?: string;
  readonly MEMORY_SITE_ORIGIN?: string;
  readonly DISCORD_CLIENT_ID?: string;
  readonly DISCORD_CLIENT_SECRET?: string;
}

export interface AuthDeps {
  readonly fetch: typeof fetch;
  now(): number;
  random(bytes: number): Uint8Array;
}

export const defaultAuthDeps: AuthDeps = {
  fetch: (input, init) => fetch(input, init),
  now: () => Date.now(),
  random: (bytes) => crypto.getRandomValues(new Uint8Array(bytes)),
};

const STATE_COOKIE = 'sk_state';
const SESSION_SECONDS = 7 * 24 * 3600;
const DISCORD_API = 'https://discord.com/api/v10';
const encoder = new TextEncoder();

export const sessionCookieName = (guildId: string): string => `sk_session_${guildId}`;

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): Uint8Array | null {
  try {
    const binary = atob(text.replaceAll('-', '+').replaceAll('_', '/'));
    return Uint8Array.from(binary, (character) => character.charCodeAt(0));
  } catch {
    return null;
  }
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

export function resolveSessionSecret(env: AuthEnv): string {
  return (env.SESSION_SECRET || env.MEMORY_SESSION_SECRET || env.POLITY_SIGNING_KEY || '').trim();
}

export function allowedGuildIds(env: AuthEnv): string[] {
  const raw = [env.DEFAULT_GUILD_ID, env.POLITY_ALLOWED_GUILD_IDS, env.MEMORY_GUILD_IDS, env.MEMORY_GUILD_ID]
    .filter(Boolean)
    .join(',');
  const ids = raw
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter((s) => /^\d{16,22}$/.test(s));
  return [...new Set(ids)];
}

export async function signSession(session: Session, secret: string): Promise<string> {
  const payload = toBase64Url(encoder.encode(JSON.stringify(session)));
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(secret), encoder.encode(payload)));
  return `${payload}.${toBase64Url(signature)}`;
}

function isSession(value: unknown): value is Session {
  if (typeof value !== 'object' || value === null) return false;
  const { g, uid, name, avatar, exp } = value as Record<string, unknown>;
  return (
    typeof g === 'string' &&
    typeof uid === 'string' &&
    typeof name === 'string' &&
    (avatar === null || typeof avatar === 'string') &&
    typeof exp === 'number'
  );
}

/** Constant-time HMAC verification via Web Crypto subtle.verify. */
export async function verifySession(token: string, secret: string, now = Date.now()): Promise<Session | null> {
  const [payload, signature] = token.split('.');
  if (!payload || !signature) return null;
  const signatureBytes = fromBase64Url(signature);
  if (!signatureBytes) return null;
  const ok = await crypto.subtle.verify('HMAC', await hmacKey(secret), signatureBytes, encoder.encode(payload));
  if (!ok) return null;
  const bytes = fromBase64Url(payload);
  if (!bytes) return null;
  try {
    const session: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return isSession(session) && session.exp * 1000 > now ? session : null;
  } catch {
    return null;
  }
}

export function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

function setCookie(url: URL, name: string, value: string, options: { maxAge: number; path: string }): string {
  return `${name}=${value}; Max-Age=${options.maxAge}; Path=${options.path}; HttpOnly; SameSite=Lax${url.protocol === 'https:' ? '; Secure' : ''}`;
}

export function authConfigured(env: AuthEnv): boolean {
  return Boolean(env.DISCORD_CLIENT_ID && env.DISCORD_CLIENT_SECRET && resolveSessionSecret(env));
}

export function siteOrigin(env: AuthEnv, url: URL): string {
  return (env.POLITY_SITE_ORIGIN ?? env.MEMORY_SITE_ORIGIN ?? '').replace(/\/+$/, '') || url.origin;
}

export function safePolityNextPath(next: string | null | undefined, guildId: string): string {
  const value = String(next ?? '');
  const inside = value === `/${guildId}` || value.startsWith(`/${guildId}/`);
  return inside && /^\/(?![/\\])[^\u0000-\u001f\\]*$/.test(value) && value.length <= 300 ? value : `/${guildId}`;
}

function asciiLocation(path: string): string {
  return path.replace(/[^\u0021-\u007e]/gu, (ch) => encodeURIComponent(ch));
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return '';
  }
}

export function loginRedirect(request: Request, env: AuthEnv, guildId: string, deps: AuthDeps = defaultAuthDeps): Response {
  const url = new URL(request.url);
  const state = toBase64Url(deps.random(16));
  const next = safePolityNextPath(url.searchParams.get('next'), guildId);
  const authorize = new URL('https://discord.com/oauth2/authorize');
  authorize.search = new URLSearchParams({
    client_id: env.DISCORD_CLIENT_ID ?? '',
    redirect_uri: `${siteOrigin(env, url)}/auth/callback`,
    response_type: 'code',
    scope: 'identify guilds',
    state,
    prompt: 'none',
  }).toString();
  return new Response(null, {
    status: 302,
    headers: {
      location: authorize.toString(),
      'set-cookie': setCookie(url, STATE_COOKIE, `${state}:${guildId}:${encodeURIComponent(next)}`, { maxAge: 600, path: '/auth' }),
      'cache-control': 'no-store',
    },
  });
}

export type CallbackResult =
  | { readonly ok: true; readonly response: Response }
  | { readonly ok: false; readonly reason: string; readonly status: number };

function stringField(value: unknown, key: string): string | null {
  const field = typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined;
  return typeof field === 'string' ? field : null;
}

async function discordJson(deps: AuthDeps, path: string, init: RequestInit): Promise<unknown> {
  const response = await deps.fetch(`${DISCORD_API}${path}`, { ...init, signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(`Discord ${path} returned ${response.status}`);
  return response.json();
}

export async function finishLogin(
  request: Request,
  env: AuthEnv,
  deps: AuthDeps = defaultAuthDeps,
  ctx?: { waitUntil?(promise: Promise<unknown>): void },
): Promise<CallbackResult> {
  const url = new URL(request.url);
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  const saved = readCookie(request, STATE_COOKIE);
  const [savedState = '', savedGuild = '', savedNext = ''] = (saved ?? '').split(':');

  if (url.searchParams.get('error')) return { ok: false, reason: 'ログインがキャンセルされました。', status: 400 };
  if (!code || !state || !saved || state !== savedState || !/^\d{16,22}$/.test(savedGuild)) {
    return { ok: false, reason: 'ログインの確認に失敗しました（期限切れか、別タブで開始された可能性があります）。もう一度お試しください。', status: 400 };
  }
  const secret = resolveSessionSecret(env);
  const allowed = allowedGuildIds(env);
  if (!authConfigured(env) || (allowed.length > 0 && !allowed.includes(savedGuild))) {
    return { ok: false, reason: 'ログインの設定が済んでいません。', status: 503 };
  }

  let accessToken: string | null;
  try {
    const token = await discordJson(deps, '/oauth2/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: env.DISCORD_CLIENT_ID ?? '',
        client_secret: env.DISCORD_CLIENT_SECRET ?? '',
        grant_type: 'authorization_code',
        code,
        redirect_uri: `${siteOrigin(env, url)}/auth/callback`,
      }),
    });
    accessToken = stringField(token, 'access_token');
  } catch {
    return { ok: false, reason: 'Discord との通信に失敗しました。少し待ってからもう一度お試しください。', status: 502 };
  }
  if (!accessToken) return { ok: false, reason: 'Discord から正しい応答が返りませんでした。', status: 502 };

  const headers = { authorization: `Bearer ${accessToken}` };
  let user: unknown;
  let guilds: unknown;
  try {
    [user, guilds] = await Promise.all([
      discordJson(deps, '/users/@me', { headers }),
      discordJson(deps, '/users/@me/guilds', { headers }),
    ]);
  } catch {
    return { ok: false, reason: 'Discord からユーザー情報を取得できませんでした。', status: 502 };
  } finally {
    const revokePromise = deps
      .fetch(`${DISCORD_API}/oauth2/token/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: env.DISCORD_CLIENT_ID ?? '',
          client_secret: env.DISCORD_CLIENT_SECRET ?? '',
          token: accessToken,
        }),
        signal: AbortSignal.timeout(5000),
      })
      .catch(() => undefined);
    if (typeof ctx?.waitUntil === 'function') {
      ctx.waitUntil(revokePromise);
    } else {
      void revokePromise;
    }
  }

  const uid = stringField(user, 'id');
  if (!uid || !Array.isArray(guilds)) return { ok: false, reason: 'Discord から正しい応答が返りませんでした。', status: 502 };
  if (!guilds.some((entry) => stringField(entry, 'id') === savedGuild)) {
    return { ok: false, reason: 'このサーバーのメンバーではないようです。サーバーに参加してからもう一度お試しください。', status: 403 };
  }

  const session: Session = {
    g: savedGuild,
    uid,
    name: (stringField(user, 'global_name') ?? stringField(user, 'username') ?? uid).slice(0, 40),
    avatar: stringField(user, 'avatar'),
    exp: Math.floor(deps.now() / 1000) + SESSION_SECONDS,
  };
  const token = await signSession(session, secret);
  const headersOut = new Headers({
    location: asciiLocation(safePolityNextPath(decodeURIComponentSafe(savedNext), savedGuild)),
    'cache-control': 'no-store',
  });
  headersOut.append('set-cookie', setCookie(url, sessionCookieName(savedGuild), token, { maxAge: SESSION_SECONDS, path: `/${savedGuild}` }));
  headersOut.append('set-cookie', setCookie(url, STATE_COOKIE, '', { maxAge: 0, path: '/auth' }));
  return { ok: true, response: new Response(null, { status: 302, headers: headersOut }) };
}
