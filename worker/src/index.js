import { handlePolityNativeRequest } from './polity/router.ts';

/**
 * Sakana Polity OS Cloudflare Worker Entrypoint.
 * Single unified entry handling Discord OAuth (`/auth/*`), public Code/Changes/Context/Chronicle/Audit UI,
 * and Host Sync APIs (`/api/polity/*`).
 */
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    return handlePolityNativeRequest(request, env, url);
  },
};
