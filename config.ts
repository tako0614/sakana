import { existsSync } from 'node:fs';
import { dirname } from 'node:path';

// New installations inherit no server, privileged user, publication target or role.
// The supervisor owns deployment settings. The same environment drives direct startup.
export const POLITY_CONFIG = {
  discord: {
    clientId: '',
    leaveUnallowedGuilds: false,
    observerRoleId: '',
    noticeChannelId: '',
    voteChannelId: '',
    parliamentChannelId: '',
    courtChannelId: '',
    recordChannelId: '',
    rulesChannelId: '',
    internalChannelId: '',
    reportRoleId: '',
    arrestSanctionRoleId: '', // 逮捕（裁判前の仮拘束ロール・必要性があるときのみ）
    muteSanctionRoleId: '', // 刑務所（有期制限ロール・有罪判決後）
    banSanctionRoleId: '', // 終身刑（無期限隔離ロール・有罪判決後）
    policeDryRun: true, // true / POLITY_POLICE_DRY_RUN=1 で実執行（ロール・削除・VC切断）のみ停止
    archiveAdminUserIds: [] as readonly string[],
  },

  ai: {
    provider: 'openai' as 'openai' | 'openrouter',
    canonicalModel: 'gpt-6-luna',
    dailyBudgetUsd: 1.5, // OpenRouter 等の外部プロバイダ向け日次上限（OpenAI は無制限・支出記録のみ継続）
    agentReasoningEffort: 'high' as 'low' | 'medium' | 'high',
  },

  web: {
    apiUrl: '',
    publicUrl: '',
  },

  mirror: {
    branch: 'main',
    publicUrl: '',
  },

  runtime: {
    user: 'polity-runtime',
    repoDir: '/root/sakana-polity/repo',
    runtimeRoot: '/root/sakana-polity',
    signingKeyPath: '/root/sakana-polity/keys/signing.key',
    watchdogSock: '/root/sakana-polity/watchdog.sock',
    polityDbPath: '/root/sakana/data/polity.sqlite',
    databaseDbPath: '/root/sakana/data/database.sqlite',
    archiveDbPath: '/root/sakana/data/archive.sqlite',
    pythonBin: '/root/sakana/.venv/bin/python',
    hfCacheDir: '/root/sakana-polity/hf-cache',
    chromePath: '/usr/bin/google-chrome',
    watchdogPollMs: 2000,
    watchdogCrashGraceMs: 15_000,
  },

  vex: {
    callMode: 'mention' as 'off' | 'mention' | 'judge',
    ambientEnabled: false,
    ambientChannels: [] as readonly string[],
    browserEnabled: false,
    browserTrustedUsers: [] as readonly string[],
    mimicV35Url: 'http://127.0.0.1:8771',
    mimicV6Url: 'http://127.0.0.1:8780',
    mimicV6Speakers: '/root/sakana/mimic-v6-luna-private/speakers.json',
    mimicV6Channels: '/root/sakana/mimic-v6-luna-private/channels.json',
  },
} as const;

/**
 * Returns the explicit `process.env[name]` value if defined (even if empty string,
 * allowing tests to explicitly clear a setting), otherwise returns `fallback`.
 */
export function envOrConfig(name: string, fallback: string): string {
  const raw = process.env[name];
  return raw !== undefined ? raw.trim() : fallback;
}

/**
 * Resolves a runtime file path safely across both production (CT102) and local dev/tests:
 * 1. Explicit env var always wins.
 * 2. Legacy paths are restricted to the original service or explicit opt-in.
 * 3. Otherwise fall back cleanly to `localFallback` so local tests never fail on missing `/root/sakana/...`.
 */
export function resolveConfigPath(envValue: string | undefined, prodPath: string, localFallback: string): string {
  const explicit = envValue?.trim();
  if (explicit) return explicit;
  if (process.env.POLITY_LEGACY_PATHS !== '1' && process.cwd() !== '/root/sakana') return localFallback;
  try {
    if (existsSync(prodPath) || existsSync(dirname(prodPath))) {
      return prodPath;
    }
  } catch {
    // Fall back on permission errors.
  }
  return localFallback;
}

export function resolveObserverRoleId(): string | null {
  if (process.env.POLITY_OBSERVER_ROLE_ID !== undefined) {
    return process.env.POLITY_OBSERVER_ROLE_ID.trim() || null;
  }
  if (process.env.GOVERNANCE_OBSERVER_ROLE_ID !== undefined) {
    return process.env.GOVERNANCE_OBSERVER_ROLE_ID.trim() || null;
  }
  return POLITY_CONFIG.discord.observerRoleId || null;
}

const discordId = /^[1-9]\d{15,19}$/;
export function resolveAllowedGuildIds(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.ALLOWED_GUILD_IDS ?? env.ALLOWED_GUILDS ??
    (env.POLITY_PRIMARY_GUILD_ID?.trim() || env.DISCORD_GUILD_ID || '');
  const ids = [...new Set(raw.split(/[\s,]+/).filter(Boolean))];
  if (ids.some(id => !discordId.test(id))) return [];
  return ids;
}

export function resolvePrimaryGuildId(env: NodeJS.ProcessEnv = process.env): string {
  const ids = resolveAllowedGuildIds(env);
  const id = env.POLITY_PRIMARY_GUILD_ID?.trim() || ids[0];
  return id && ids.includes(id) ? id : '';
}

export function requireGuildScope(env: NodeJS.ProcessEnv = process.env) {
  const primaryGuildId = resolvePrimaryGuildId(env);
  if (!primaryGuildId) throw new Error('DISCORD_GUILD_ID を指定してください。許可リストを使う場合は主サーバーを含めてください。');
  const allowedGuildIds = resolveAllowedGuildIds(env);
  const promo = env.POLITY_PROMO_CHANNEL_ID?.trim();
  if (promo && !discordId.test(promo)) throw new Error('POLITY_PROMO_CHANNEL_ID はチャンネルIDで指定してください。');
  if (!resolvePoliceDryRun(env)) {
    // A Discord role and the court channel both belong to exactly one guild.
    if (allowedGuildIds.length !== 1) throw new Error('実執行の対象は、裁判所と処分ロールがある1サーバーに限定してください。');
    const ids = ['ARREST', 'MUTE', 'BAN'].map(key => env['POLITY_' + key + '_SANCTION_ROLE_ID']?.trim());
    const court = env.POLITY_COURT_CHANNEL_ID?.trim();
    if (!court || !discordId.test(court) || ids.some(id => !id || !discordId.test(id) || id === court ||
        allowedGuildIds.includes(id) || id === env.POLITY_OBSERVER_ROLE_ID?.trim() || id === env.GOVERNANCE_OBSERVER_ROLE_ID?.trim()) ||
        new Set(ids).size !== 3) throw new Error('実執行には裁判所と、管理用とは別の3種類の処分ロールが必要です。');
  }
  return { primaryGuildId, allowedGuildIds };
}

export function leaveUnallowedGuilds(env: NodeJS.ProcessEnv = process.env) {
  return ['1','true','yes','on'].includes(env.ALLOWED_GUILDS_LEAVE?.trim().toLowerCase() ?? '');
}

export function resolveVoteChannelId(): string | null {
  if (process.env.POLITY_VOTE_CHANNEL_ID !== undefined) {
    return process.env.POLITY_VOTE_CHANNEL_ID.trim() || null;
  }
  if (process.env.POLITY_NOTICE_CHANNEL_ID !== undefined) {
    return process.env.POLITY_NOTICE_CHANNEL_ID.trim() || null;
  }
  return POLITY_CONFIG.discord.voteChannelId || null;
}

export function resolveParliamentChannelId(): string | null {
  return envOrConfig('POLITY_PARLIAMENT_CHANNEL_ID', POLITY_CONFIG.discord.parliamentChannelId) || null;
}

export function resolveCourtChannelId(): string | null {
  return envOrConfig('POLITY_COURT_CHANNEL_ID', POLITY_CONFIG.discord.courtChannelId) || null;
}

export function resolveRecordChannelId(): string | null {
  return envOrConfig('POLITY_RECORD_CHANNEL_ID', POLITY_CONFIG.discord.recordChannelId) || null;
}

export function resolveRulesChannelId(): string | null {
  return envOrConfig('POLITY_RULES_CHANNEL_ID', POLITY_CONFIG.discord.rulesChannelId) || null;
}

export function resolveInternalChannelId(): string | null {
  return envOrConfig('POLITY_INTERNAL_CHANNEL_ID', POLITY_CONFIG.discord.internalChannelId) || null;
}

export function resolveArrestSanctionRoleId(): string | null {
  return envOrConfig('POLITY_ARREST_SANCTION_ROLE_ID', POLITY_CONFIG.discord.arrestSanctionRoleId) || null;
}

export function resolveMuteSanctionRoleId(): string | null {
  return envOrConfig('POLITY_MUTE_SANCTION_ROLE_ID', POLITY_CONFIG.discord.muteSanctionRoleId) || null;
}

export function resolveBanSanctionRoleId(): string | null {
  return envOrConfig('POLITY_BAN_SANCTION_ROLE_ID', POLITY_CONFIG.discord.banSanctionRoleId) || null;
}

export function resolvePoliceDryRun(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.POLITY_POLICE_DRY_RUN?.trim().toLowerCase();
  if (raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on') return true;
  if (raw === '0' || raw === 'false' || raw === 'no' || raw === 'off') return false;
  return POLITY_CONFIG.discord.policeDryRun;
}

/**
 * Builds the non-secret child environment injected by `host/watchdog/runner.ts` so systemd
 * units stay minimal (only secrets / LoadCredential) while legacy modules reading `process.env`
 * automatically receive `POLITY_CONFIG` defaults unless explicitly overridden.
 */
export function buildChildConfigEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const defaults: Record<string, string> = {
    SAKANA_AI_PROVIDER: POLITY_CONFIG.ai.provider,
    POLITY_CANONICAL_MODEL: POLITY_CONFIG.ai.canonicalModel,
    POLITY_DAILY_AI_BUDGET_USD: String(POLITY_CONFIG.ai.dailyBudgetUsd),
    AGENT_REASONING_EFFORT: POLITY_CONFIG.ai.agentReasoningEffort,
    DISCORD_CLIENT_ID: POLITY_CONFIG.discord.clientId,
    ALLOWED_GUILDS_LEAVE: String(POLITY_CONFIG.discord.leaveUnallowedGuilds),
    POLITY_OBSERVER_ROLE_ID: POLITY_CONFIG.discord.observerRoleId,
    POLITY_NOTICE_CHANNEL_ID: POLITY_CONFIG.discord.voteChannelId,
    POLITY_VOTE_CHANNEL_ID: POLITY_CONFIG.discord.voteChannelId,
    POLITY_PARLIAMENT_CHANNEL_ID: POLITY_CONFIG.discord.parliamentChannelId,
    POLITY_COURT_CHANNEL_ID: POLITY_CONFIG.discord.courtChannelId,
    POLITY_RECORD_CHANNEL_ID: POLITY_CONFIG.discord.recordChannelId,
    POLITY_RULES_CHANNEL_ID: POLITY_CONFIG.discord.rulesChannelId,
    POLITY_INTERNAL_CHANNEL_ID: POLITY_CONFIG.discord.internalChannelId,
    POLITY_REPORT_ROLE_ID: POLITY_CONFIG.discord.reportRoleId,
    POLITY_ARREST_SANCTION_ROLE_ID: POLITY_CONFIG.discord.arrestSanctionRoleId,
    POLITY_MUTE_SANCTION_ROLE_ID: POLITY_CONFIG.discord.muteSanctionRoleId,
    POLITY_BAN_SANCTION_ROLE_ID: POLITY_CONFIG.discord.banSanctionRoleId,
    POLITY_POLICE_DRY_RUN: POLITY_CONFIG.discord.policeDryRun ? '1' : '0',
    ARCHIVE_ADMIN_USERS: POLITY_CONFIG.discord.archiveAdminUserIds.join(','),
    GOVERNANCE_LAW_API_URL: POLITY_CONFIG.web.apiUrl,
    GOVERNANCE_LAW_SITE_URL: POLITY_CONFIG.web.publicUrl,
    GOVERNANCE_LAW_PUBLIC_URL: POLITY_CONFIG.web.publicUrl,
    POLITY_PUBLIC_MIRROR_URL: POLITY_CONFIG.mirror.publicUrl,
    POLITY_DB_PATH: resolveConfigPath(baseEnv.POLITY_DB_PATH, POLITY_CONFIG.runtime.polityDbPath, 'polity.sqlite'),
    DATABASE_PATH: resolveConfigPath(baseEnv.DATABASE_PATH, POLITY_CONFIG.runtime.databaseDbPath, 'database.sqlite'),
    ARCHIVE_DB_PATH: resolveConfigPath(baseEnv.ARCHIVE_DB_PATH, POLITY_CONFIG.runtime.archiveDbPath, 'archive.sqlite'),
    SEMANTIC_PYTHON_BIN: resolveConfigPath(baseEnv.SEMANTIC_PYTHON_BIN, POLITY_CONFIG.runtime.pythonBin, 'python3'),
    EMOTION_PYTHON_BIN: resolveConfigPath(baseEnv.EMOTION_PYTHON_BIN, POLITY_CONFIG.runtime.pythonBin, 'python3'),
    EMOTION_CHROME_PATH: POLITY_CONFIG.runtime.chromePath,
    ...(existsSync(POLITY_CONFIG.runtime.hfCacheDir) || baseEnv.HF_HOME
      ? {
          HF_HOME: resolveConfigPath(baseEnv.HF_HOME, POLITY_CONFIG.runtime.hfCacheDir, ''),
          HUGGINGFACE_HUB_CACHE: resolveConfigPath(
            baseEnv.HUGGINGFACE_HUB_CACHE,
            `${POLITY_CONFIG.runtime.hfCacheDir}/hub`,
            '',
          ),
          XDG_CACHE_HOME: resolveConfigPath(baseEnv.XDG_CACHE_HOME, POLITY_CONFIG.runtime.hfCacheDir, ''),
        }
      : {}),
    VEX_CALL: POLITY_CONFIG.vex.callMode,
    VEX_AMBIENT: POLITY_CONFIG.vex.ambientEnabled ? '1' : '0',
    VEX_CHANNELS: POLITY_CONFIG.vex.ambientChannels.join(','),
    AGENT_BROWSER: String(POLITY_CONFIG.vex.browserEnabled),
    AGENT_BROWSER_TRUSTED_USERS: POLITY_CONFIG.vex.browserTrustedUsers.join(','),
    MIMIC_V35_URL: POLITY_CONFIG.vex.mimicV35Url,
    MIMIC_V6_URL: POLITY_CONFIG.vex.mimicV6Url,
    MIMIC_V6_SPEAKERS: POLITY_CONFIG.vex.mimicV6Speakers,
    MIMIC_V6_CHANNELS: POLITY_CONFIG.vex.mimicV6Channels,
  };

  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(defaults)) {
    const existing = baseEnv[k];
    out[k] = existing !== undefined ? existing.trim() : v;
  }
  const ids = resolveAllowedGuildIds(baseEnv).join(',');
  out.ALLOWED_GUILD_IDS = out.ALLOWED_GUILDS = ids;
  out.POLITY_PRIMARY_GUILD_ID = resolvePrimaryGuildId(baseEnv);
  out.POLITY_OBSERVER_ROLE_ID = (baseEnv.POLITY_OBSERVER_ROLE_ID ?? baseEnv.GOVERNANCE_OBSERVER_ROLE_ID ?? '').trim();
  out.POLITY_VOTE_CHANNEL_ID = (baseEnv.POLITY_VOTE_CHANNEL_ID ?? baseEnv.POLITY_NOTICE_CHANNEL_ID ?? '').trim();
  out.GOVERNANCE_LAW_PUBLIC_URL = (baseEnv.GOVERNANCE_LAW_PUBLIC_URL ?? baseEnv.GOVERNANCE_LAW_SITE_URL ?? '').trim();
  out.POLITY_PROMO_CHANNEL_ID = baseEnv.POLITY_PROMO_CHANNEL_ID?.trim() ?? '';
  return out;
}
