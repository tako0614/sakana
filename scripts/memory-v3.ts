import 'dotenv/config';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import Database from 'better-sqlite3';
import { DEFAULT_V3_WINDOW_CHARS, isV3WindowSizeFailure, nextV3Window, smallerV3Window } from '../laws/society/memory-wiki/lib/v3/windows.js';
import type { RequestModelOptions } from '../laws/society/shared/ai/provider.js';
import type { V3Evidence } from '../laws/society/memory-wiki/lib/v3/store.js';

const args = parseArgs({ allowPositionals: true, options: {
  guild: { type: 'string' }, db: { type: 'string' }, archive: { type: 'string' },
  'visibility-from': { type: 'string' }, limit: { type: 'string' }, until: { type: 'string' },
  'max-cost': { type: 'string' }, provider: { type: 'string' }, model: { type: 'string' }, 'window-chars': { type: 'string' }, help: { type: 'boolean' },
  'source-id': { type: 'string' }, 'repair-source': { type: 'string' }, action: { type: 'string' }, reason: { type: 'string' }
} });
const [command] = args.positionals;
const usage = 'memory-v3.ts <plan|rebuild|index|validate|repair> --guild ID --db CANDIDATE --archive ARCHIVE [--visibility-from MEMORY] [--limit 30] [--until ISO_DATE] [--window-chars 20000] [--provider openrouter|openai] [--model ID] [--max-cost USD] [--repair-source MESSAGE_ID] [repair: --action invalidate|restore --source-id ID --reason TEXT]';
// The legacy writer can keep publishing while V3 is evaluated. Keep their citation ID spaces apart.
const LEGACY_ID_FLOOR = 100_000_000;

function canonical(path: string): string {
  const absolute = resolve(path);
  return existsSync(absolute) ? realpathSync(absolute) : resolve(realpathSync(dirname(absolute)), basename(absolute));
}

function distinct(paths: string[]): void {
  const keys = paths.map((path) => {
    if (!existsSync(path)) return path;
    const info = statSync(path, { bigint: true });
    if (!info.isFile()) throw new Error(`SQLite path is not a file: ${path}`);
    return `${info.dev}:${info.ino}`;
  });
  if (new Set(keys).size !== paths.length) throw new Error('V3 requires distinct candidate, journal, ledger and source files');
}

function table(db: Database.Database, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function checkDestination(path: string, guildId: string, command: string): void {
  if (!existsSync(path)) {
    if (command === 'index') throw new Error('Run rebuild before indexing the candidate');
    return;
  }
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name GLOB 'v2_*' LIMIT 1").get()) {
      throw new Error('The output path contains V2 memory; give V3 a separate candidate');
    }
    const v3 = table(db, 'v3_meta');
    for (const name of ['nodes', 'episodes', 'cursors']) {
      if (table(db, name) && db.prepare(`SELECT 1 FROM ${name} p ${v3 ? 'WHERE NOT EXISTS (SELECT 1 FROM v3_meta m WHERE m.guild_id = p.guild_id)' : ''} LIMIT 1`).get()) {
        throw new Error('The output path contains legacy memory; give V3 a separate candidate');
      }
    }
    if (['index', 'repair'].includes(command) && (!v3 || !db.prepare('SELECT 1 FROM v3_meta WHERE guild_id = ?').get(guildId))) {
      throw new Error('Run rebuild before indexing the candidate');
    }
  } finally {
    db.close();
  }
}

function channelsFrom(db: Database.Database, guildId: string): string[] {
  const channels = db.prepare<[string], { channel_id: string }>(
    'SELECT channel_id FROM public_channels WHERE guild_id = ? ORDER BY channel_id'
  ).all(guildId).map((row) => row.channel_id);
  if (channels.length === 0) throw new Error('No channel snapshot for this guild in --visibility-from');
  return channels;
}

function maxId(db: Database.Database, name: 'episodes' | 'nodes'): number {
  return db.prepare<[], { id: number }>(`SELECT COALESCE(MAX(id), 0) AS id FROM ${name}`).get()?.id ?? 0;
}

function copySettings(source: Database.Database, target: Database.Database, guildId: string): void {
  target.transaction(() => {
    if (table(source, 'included_channels')) {
      const rows = source.prepare<[string], { channel_id: string; added_by: string | null; added_at: number }>(
        'SELECT channel_id, added_by, added_at FROM included_channels WHERE guild_id = ?').all(guildId);
      target.prepare('DELETE FROM included_channels WHERE guild_id = ?').run(guildId);
      const insert = target.prepare('INSERT INTO included_channels (guild_id, channel_id, added_by, added_at) VALUES (?, ?, ?, ?)');
      for (const row of rows) insert.run(guildId, row.channel_id, row.added_by, row.added_at);
    }
    if (table(source, 'site_access')) {
      const row = source.prepare<[string], { access: string; updated_at: number; updated_by: string | null }>(
        'SELECT access, updated_at, updated_by FROM site_access WHERE guild_id = ?').get(guildId);
      target.prepare('DELETE FROM site_access WHERE guild_id = ?').run(guildId);
      if (row) target.prepare('INSERT INTO site_access (guild_id, access, updated_at, updated_by) VALUES (?, ?, ?, ?)')
        .run(guildId, row.access, row.updated_at, row.updated_by);
    }
  })();
}

function cursorReader(db: Database.Database | null, guildId: string) {
  const query = db && table(db, 'cursors')
    ? db.prepare<[string, string], { last_id: string; last_ms: number }>('SELECT last_id, last_ms FROM cursors WHERE guild_id = ? AND channel_id = ?')
    : null;
  return (channelId: string) => query?.get(guildId, channelId) ?? null;
}

function currentEvidence(archive: Database.Database, guildId: string, channels: ReadonlySet<string>, evidence: ReadonlyMap<string, V3Evidence>): void {
  const rowOf = archive.prepare<[string, string], V3Evidence>(`SELECT message_id, channel_id, author_id, created_at, edited_at, content
    FROM messages WHERE guild_id = ? AND message_id = ? AND deleted = 0 AND is_bot = 0`);
  for (const [id, observed] of evidence) {
    const current = rowOf.get(guildId, id);
    if (!current || !channels.has(current.channel_id) || current.channel_id !== observed.channel_id ||
      current.author_id !== observed.author_id || current.created_at !== observed.created_at ||
      current.edited_at !== observed.edited_at || current.content !== observed.content) {
      throw new Error('Source evidence changed before publication; rerun the affected window');
    }
  }
}

async function main(): Promise<void> {
  if (args.values.help) { console.log(usage); return; }
  if (!command || !['plan', 'rebuild', 'index', 'validate', 'repair'].includes(command)) throw new Error(usage);
  const { guild, db, archive, 'visibility-from': policyPath } = args.values;
  if (!guild || !db || !archive || args.positionals.length !== 1) throw new Error(usage);
  const paths = {
    candidate: canonical(db), archive: canonical(archive), policy: canonical(policyPath ?? db),
    ledger: canonical(`${db}.ledger.sqlite`), journal: canonical(`${db}.agents.sqlite`)
  };
  const usesOwnPolicy = paths.policy === paths.candidate;
  distinct(usesOwnPolicy ? [paths.candidate, paths.archive, paths.ledger, paths.journal] : Object.values(paths));
  if (usesOwnPolicy && !existsSync(paths.candidate)) throw new Error('A new candidate needs --visibility-from');
  if (command === 'rebuild' || command === 'index' || command === 'repair') checkDestination(paths.candidate, guild, command);
  const limit = Number(args.values.limit ?? 30);
  const windowChars = Number(args.values['window-chars'] ?? DEFAULT_V3_WINDOW_CHARS);
  const untilMs = args.values.until ? Date.parse(args.values.until) : Date.now() - 2 * 3_600_000;
  if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(untilMs) || untilMs < 0) throw new Error('Invalid --limit or --until');
  if (!Number.isSafeInteger(windowChars) || windowChars < 1 || windowChars > DEFAULT_V3_WINDOW_CHARS) {
    throw new Error(`--window-chars must be an integer from 1 to ${DEFAULT_V3_WINDOW_CHARS}`);
  }
  const source = new Database(paths.archive, { readonly: true, fileMustExist: true });
  const policy = new Database(paths.policy, { readonly: true, fileMustExist: true });
  try {
    if (usesOwnPolicy && (!table(policy, 'v3_meta') || !policy.prepare('SELECT 1 FROM v3_meta WHERE guild_id = ?').get(guild))) {
      throw new Error('A new candidate needs a separate --visibility-from');
    }
    const channelIds = channelsFrom(policy, guild);
    const channelSet = new Set(channelIds);
    const scopeKey = JSON.stringify(channelIds);
    const assertScope = () => {
      if (JSON.stringify(channelsFrom(policy, guild)) !== scopeKey) throw new Error('The permitted channel snapshot changed; restart the writer');
    };
    if (command === 'plan' || command === 'validate') {
      const candidate = existsSync(paths.candidate) ? new Database(paths.candidate, { readonly: true, fileMustExist: true }) : null;
      try {
        if (command === 'validate') {
          if (!candidate) throw new Error('Candidate is missing');
          await validateCandidate(candidate, source, guild, channelSet, untilMs);
          return;
        }
        const persisted = cursorReader(candidate, guild);
        const cursors = new Map<string, { last_id: string; last_ms: number }>();
        const windows = [];
        for (let i = 0; i < limit; i++) {
          const next = nextV3Window(source, { guildId: guild, channelIds, untilMs, chars: windowChars, cursorFor: (id) => cursors.get(id) ?? persisted(id) });
          if (!next) break;
          windows.push(next);
          cursors.set(next.window.channelId, { last_id: next.window.toId, last_ms: next.window.toMs });
        }
        console.log(JSON.stringify({ windows, channels: channelIds.length }));
      } finally { candidate?.close(); }
      return;
    }

    const maxCost = Number(args.values['max-cost']);
    const provider = args.values.provider ?? (process.env.SAKANA_AI_PROVIDER === 'openai' ? 'openai' : 'openrouter');
    if (provider !== 'openrouter' && provider !== 'openai') throw new Error('--provider must be openrouter or openai');
    const openAIModel = 'gpt-6-luna';
    const model = args.values.model ?? (provider === 'openai' ? openAIModel
      : process.env.MEMORY_V3_MODEL ?? 'deepseek/deepseek-v4.1-flash-1017');
    let openAIKey = '';
    if (command === 'rebuild') {
      if (!Number.isFinite(maxCost) || maxCost <= 0) throw new Error('Rebuild requires an explicit positive --max-cost in USD');
      if (provider === 'openai') {
        if (model !== openAIModel) throw new Error('The OpenAI V3 editor supports gpt-6-luna');
        const credential = process.env.CREDENTIALS_DIRECTORY && resolve(process.env.CREDENTIALS_DIRECTORY, 'openai-api-key');
        openAIKey = (credential ? readFileSync(credential, 'utf8') : process.env.OPENAI_API_KEY ?? '').trim();
        if (!openAIKey) throw new Error('Rebuild requires the openai-api-key credential or OPENAI_API_KEY');
      } else if (!process.env.OPENROUTER_API_KEY) throw new Error('Rebuild requires OPENROUTER_API_KEY');
    }
    // Existing provider accounting and the runtime journal are writable and must stay off the original archive.
    process.env.MEMORY_DB_PATH = paths.candidate;
    process.env.ARCHIVE_DB_PATH = paths.ledger;
    process.env.AGENT_RUNTIME_PATH = paths.journal;
    const [{ initializeV3, publishV3, invalidateV3Source, restoreV3Source }, { memoryDb, savePublicChannels, getCursor }, { syncMemoryVectors }, { memoryWorker }] = await Promise.all([
      import('../laws/society/memory-wiki/lib/v3/store.js'), import('../laws/society/memory-wiki/lib/store.js'),
      import('../laws/society/memory-wiki/lib/vectors.js'), import('../laws/society/shared/embed/worker.js')
    ]);
    initializeV3(guild, usesOwnPolicy ? undefined : {
      legacyEpisodeCeiling: Math.max(LEGACY_ID_FLOOR, maxId(policy, 'episodes')),
      legacyNodeCeiling: Math.max(LEGACY_ID_FLOOR, maxId(policy, 'nodes'))
    });
    try {
      if (command === 'index') {
        console.log(JSON.stringify(await syncMemoryVectors(guild)));
        return;
      }
      if (command === 'repair') {
        const sourceId = args.values['source-id'];
        const action = args.values.action;
        if (!sourceId || !/^\d{1,24}$/.test(sourceId) || !['invalidate', 'restore'].includes(action ?? '')) throw new Error('Repair requires --action invalidate|restore and --source-id MESSAGE_ID');
        const sourceRow = source.prepare<[string, string], V3Evidence & { deleted: number; is_bot: number }>(`SELECT message_id,channel_id,author_id,created_at,edited_at,content,deleted,is_bot
          FROM messages WHERE guild_id=? AND message_id=?`).get(guild, sourceId);
        if (action === 'invalidate') {
          if (!args.values.reason?.trim()) throw new Error('Invalidation requires --reason');
          invalidateV3Source(guild, sourceId, args.values.reason);
        } else {
          if (!sourceRow || sourceRow.deleted !== 0 || sourceRow.is_bot !== 0 || !channelIds.includes(sourceRow.channel_id)) throw new Error('Restore source is missing, deleted, a bot, or outside the permitted channel snapshot');
          restoreV3Source(guild, sourceRow);
        }
        console.log(JSON.stringify({ sourceId, action, cursorChanged: false }));
        return;
      }
      if (!usesOwnPolicy) {
        copySettings(policy, memoryDb(), guild);
        savePublicChannels(guild, channelIds);
      }
      const [{ editV3Window, requestV3EditorWithRecovery }, { ensureV3CampaignBudget, modelBudgetStatus }, request] = await Promise.all([
        import('../laws/society/memory-wiki/lib/v3/editor.js'), import('../laws/society/shared/ai/cost.js'),
        provider === 'openai'
          ? import('../laws/society/shared/ai/openai-responses.js').then(({ requestOpenAIResponses }) =>
            (options: RequestModelOptions) => requestOpenAIResponses({ ...options, model: openAIModel, apiKey: openAIKey }))
          : import('../laws/society/shared/ai/provider.js').then(({ requestModel }) => requestModel)
      ]);
      const modelIdentity = provider === 'openai' ? `openai-api:${model}` : model;
      const campaignBudget = ensureV3CampaignBudget(guild, maxCost);
      const budgetId = campaignBudget.id;
      rebuild: for (let i = 0; i < limit; i++) {
        assertScope();
        const repairSource = args.values['repair-source'];
        let next: ReturnType<typeof nextV3Window>;
        if (repairSource) {
          if (i > 0) break;
          if (!/^\d{1,24}$/.test(repairSource)) throw new Error('--repair-source must be a message ID');
          const row = source.prepare<[string, string], V3Evidence & { deleted: number; is_bot: number }>(`SELECT message_id,channel_id,author_id,created_at,edited_at,content,deleted,is_bot
            FROM messages WHERE guild_id=? AND message_id=?`).get(guild, repairSource);
          if (!row || row.deleted !== 0 || row.is_bot !== 0 || !channelIds.includes(row.channel_id) || row.created_at > untilMs) throw new Error('Selected repair source is missing, deleted, a bot, or outside the permitted cutoff');
          const hash = createHash('sha256').update(JSON.stringify([row.message_id, row.channel_id, row.author_id, row.created_at, row.edited_at, row.content])).digest('hex');
          next = { window: { channelId: row.channel_id, fromId: row.message_id, toId: row.message_id, fromMs: row.created_at, toMs: row.created_at }, jobId: `repair-${hash}`, messages: 1 };
        } else {
          next = nextV3Window(source, { guildId: guild, channelIds, untilMs, chars: windowChars,
            cursorFor: (channelId) => getCursor(guild, channelId) });
        }
        if (!next) break;
        let attemptChars = windowChars;
        for (;;) {
          const balance = modelBudgetStatus(budgetId);
          if (balance.remainingUsd <= 0) {
            console.log(JSON.stringify({ stopped: 'model_budget', spentUsd: balance.spentUsd, nextWindow: next.window }));
            break rebuild;
          }
          let result;
          try { result = await editV3Window({
          archive: source, guildId: guild, window: next.window, channelIds, jobId: `${next.jobId}:${modelIdentity}`,
          budgetUsd: maxCost, budgetId, modelIdentity, deadlineAt: Date.now() + 900_000,
          ...(repairSource ? { repairSourceId: repairSource } : {}),
          request: (agentRequest) => requestV3EditorWithRecovery(agentRequest,
            ({ messages, tools, jsonOnly, maxOutputTokens, reasoning }) => request({
              model, messages, tools, guildId: agentRequest.guildId, runId: agentRequest.runId,
              // An interrupted checkout can resume its observations after the old
              // investigation deadline. Give its final draft a fresh bounded call.
              deadlineAt: agentRequest.final ? Math.max(agentRequest.deadlineAt, Date.now() + 300_000) : agentRequest.deadlineAt,
              timeoutMs: maxOutputTokens > 16_000 ? 300_000 : 120_000,
              beforeSend: async () => { assertScope(); await agentRequest.beforeSend(); },
              consumeRequest: agentRequest.consumeRequest, budgetId, role: 'memory-v3-editor',
              jsonOnly, maxOutputTokens, reasoning, temperature: 0.2, retries: 0
            }), provider === 'openai' ? { effort: 'low' } : undefined)
          }); } catch (error) {
            if ((error as { code?: string })?.code === 'MODEL_BUDGET_EXHAUSTED') {
              const stopped = modelBudgetStatus(budgetId);
              console.log(JSON.stringify({ stopped: 'model_budget', spentUsd: stopped.spentUsd, remainingUsd: stopped.remainingUsd, nextWindow: next.window }));
              break rebuild;
            }
            if (!repairSource && isV3WindowSizeFailure(error)) {
              const smaller = smallerV3Window(source, { guildId: guild, current: next, untilMs, chars: attemptChars,
                cursorFor: (channelId) => getCursor(guild, channelId) });
              if (smaller) {
                console.error(JSON.stringify({ retry: 'smaller_window', reason: (error as Error).message,
                  previousMessages: next.messages, messages: smaller.selection.messages, windowChars: smaller.chars,
                  fromId: next.window.fromId, spentUsd: modelBudgetStatus(budgetId).spentUsd }));
                next = smaller.selection;
                attemptChars = smaller.chars;
                continue;
              }
              throw new Error(`V3 window cannot be reduced after ${(error as Error).message}; first source ${next.window.fromId} is a single message`, { cause: error });
            }
            throw error;
          }
          assertScope();
          currentEvidence(source, guild, channelSet, result.evidence);
          const published = publishV3({ guildId: guild, jobId: next.jobId, window: next.window, raw: result.raw, evidence: result.evidence,
            repair: Boolean(repairSource), ...(repairSource ? { repairSourceId: repairSource } : {}) });
          console.log(JSON.stringify({ window: next.window, messages: next.messages, windowChars: attemptChars,
            repairedSource: repairSource ?? null, ...published, spentUsd: modelBudgetStatus(budgetId).spentUsd }));
          break;
        }
      }
    } finally {
      memoryWorker().shutdown();
      memoryDb().close();
    }
  } finally {
    policy.close();
    source.close();
  }
}

async function validateCandidate(candidate: Database.Database, archive: Database.Database, guildId: string,
  channelIds: ReadonlySet<string>, untilMs: number): Promise<void> {
  const [{ v3SourceInvalidationKey }, { v3ReadScope }] = await Promise.all([
    import('../laws/society/memory-wiki/lib/v3/store.js'), import('../laws/society/memory-wiki/lib/v3/scope.js')
  ]);
  if (!table(candidate, 'v3_event_sources')) throw new Error('Candidate has no V3 data');
  const count = (name: 'nodes' | 'episodes' | 'v3_claims') => candidate.prepare<[string], { count: number }>(
    `SELECT COUNT(*) AS count FROM ${name} WHERE guild_id = ?`
  ).get(guildId)?.count ?? 0;
  const invalidated = new Set((table(candidate, 'v3_invalidations')
    ? candidate.prepare<[string], { target_id: string }>(`SELECT target_id FROM v3_invalidations WHERE guild_id=? AND target_kind='source' AND active=1`).all(guildId)
    : []).map((row) => row.target_id));
  const current = archive.prepare<[string, string], V3Evidence & { deleted: number; is_bot: number }>(`SELECT message_id,channel_id,author_id,created_at,edited_at,content,deleted,is_bot
    FROM messages WHERE guild_id=? AND message_id=? AND deleted=0 AND is_bot=0`);
  let verifiedSources = 0;
  let withdrawnSources = 0;
  let staleHiddenSources = 0;
  const counted = new Set<string>();
  const inspect = (row: V3Evidence) => {
    const key = `${row.message_id}:${JSON.stringify([row.channel_id,row.author_id,row.created_at,row.edited_at,row.content])}`;
    if (counted.has(key)) return;
    counted.add(key);
    if (invalidated.has(v3SourceInvalidationKey(row))) { withdrawnSources++; return; }
    const found = current.get(guildId, row.message_id);
    if (row.created_at <= untilMs && channelIds.has(row.channel_id) && found && row.channel_id === found.channel_id
      && row.author_id === found.author_id && row.created_at === found.created_at && row.edited_at === found.edited_at && row.content === found.content) {
      verifiedSources++;
    } else staleHiddenSources++;
  };
  for (const name of ['v3_event_sources', 'v3_claim_sources']) {
    for (const row of candidate.prepare<[string], V3Evidence>(`SELECT DISTINCT message_id, channel_id, author_id, created_at, edited_at, content
      FROM ${name} WHERE guild_id = ?`).iterate(guildId)) {
      inspect(row);
    }
  }
  for (const row of candidate.prepare<[string], V3Evidence>(`SELECT DISTINCT e.message_id, e.channel_id, e.author_id, e.created_at, e.edited_at, e.content
    FROM v3_article_evidence e WHERE e.guild_id = ? AND e.revision = (
      SELECT MAX(x.revision) FROM v3_article_evidence x WHERE x.guild_id = e.guild_id AND x.path = e.path
    )`).iterate(guildId)) {
    inspect(row);
  }
  const scope = v3ReadScope(archive, guildId, [...channelIds], { untilMs, memory: candidate });
  const visiblePages = candidate.prepare<[string], { path: string }>(`SELECT path FROM nodes WHERE guild_id=? AND path<>''`).all(guildId).filter((row) => scope.allowPage(row.path)).length;
  const visibleEpisodes = candidate.prepare<[string], { id: number }>('SELECT id FROM episodes WHERE guild_id=?').all(guildId).filter((row) => scope.allowEpisode(row.id)).length;
  const visibleClaims = candidate.prepare<[string], { id: number }>('SELECT id FROM v3_claims WHERE guild_id=?').all(guildId).filter((row) => scope.allowClaim(row.id)).length;
  const missing = nextV3Window(archive, { guildId, channelIds: [...channelIds], untilMs, cursorFor: cursorReader(candidate, guildId) });
  const status = { pages: count('nodes'), visiblePages, episodes: count('episodes'), visibleEpisodes,
    claims: count('v3_claims'), visibleClaims, verifiedSources, withdrawnSources, staleHiddenSources, caughtUp: !missing };
  console.log(JSON.stringify(status));
  if (status.visibleEpisodes === 0 || verifiedSources === 0) throw new Error('Candidate does not have any currently visible, verified V3 source records');
}

await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
