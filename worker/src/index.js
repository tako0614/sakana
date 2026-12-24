import { handleWiki } from './wiki/router.ts';
import { handlePolityNativeRequest } from './polity/router.ts';

const WIKI_OR_AUTH_PATH =
  /^\/(?:v1\/memory\/|auth\/(?:link|login|callback)$|(?:wiki|e|t|s|random)(?:\/|$)|\d{5,25}\/(?:wiki|e|t|s|random|auth\/logout)(?:\/|$))/;

/**
 * Sakana Cloudflare Worker Entrypoint.
 * - Memory Wiki & Discord OAuth (`/auth/*`, `/<guildId>/wiki/*`, `/v1/memory/*`): handled by `handleWiki`.
 * - Architecture-Native Sakana Polity OS Console (`/`, `/<guildId>`, `/<guildId>/rules`, `/<guildId>/code*`,
 *   `/<guildId>/proposals`, `/<guildId>/context`, `/<guildId>/chronicle`, `/<guildId>/audit`, `/api/polity/*`, `/assets/*`):
 *   handled by `handlePolityNativeRequest`.
 * - Legacy v3.5 natural-language "法令集" UI (`render.js` / `portal.js`) has been completely retired.
 */
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // Allow Polity OS login links (`/auth/login?g=<id>&next=/<id>...`) even when Memory Wiki is `off`.
    if (url.pathname === '/auth/login') {
      const g = url.searchParams.get('g') ?? '';
      const next = url.searchParams.get('next') ?? '';
      const isPolityNext =
        /^\d{5,25}$/.test(g) &&
        (next === `/${g}` || /^\/\d{5,25}\/(?:changes|context|chronicle|code|blob|audit|records)(?:\/|$|\?)/.test(next));
      if (isPolityNext) {
        return new Response(null, {
          status: 302,
          headers: {
            location: `/${g}/login?next=${encodeURIComponent(next)}`,
            'cache-control': 'no-store',
          },
        });
      }
    }
    if (WIKI_OR_AUTH_PATH.test(url.pathname)) {
      const wiki = await handleWiki(request, env);
      if (wiki) return wiki;
    }
    return handlePolityNativeRequest(request, env, url);
  },
};
