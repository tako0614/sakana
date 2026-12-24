import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import Database from 'better-sqlite3';
import type { ArticleWindow } from '../laws/society/memory-wiki/lib/article-tree/types.js';
import { ArticleEditConflict, publishArticleDraft } from '../laws/society/memory-wiki/lib/article-tree/draft-stage.js';
import { isTruncatedArticleOutput, requestArticleEdit } from '../laws/society/memory-wiki/lib/article-tree/editor-output.js';
import { waitForArticleBuildResume } from '../laws/society/memory-wiki/lib/article-tree/control.js';
import { hasArticleDate, isDatedArticleLabel, planArticleCategories, planArticleIntroductions, planArticleOperations,
  type ArticleCategory, type OrganizationRequest } from '../laws/society/memory-wiki/lib/article-tree/organization-plan.js';
import { stablePersonPage } from '../laws/society/memory-wiki/lib/article-tree/organization-store.js';
import { applyArticleCategoryChanges } from '../laws/society/memory-wiki/lib/article-tree/categories.js';
import { nextV3Window } from '../laws/society/memory-wiki/lib/v3/windows.js';

const { values } = parseArgs({ options: {
  guild: { type: 'string' }, archive: { type: 'string' }, 'paused-v3': { type: 'string' },
  'visibility-from': { type: 'string' }, db: { type: 'string' }, 'max-cost': { type: 'string' },
  'reasoning-effort': { type: 'string', default: 'low' },
  'draft-workers': { type: 'string', default: '1' },
  'initial-draft-slots': { type: 'string' },
  'service-tier': { type: 'string', default: 'default' },
  limit: { type: 'string' }, plan: { type: 'boolean' }, main: { type: 'boolean' }, until: { type: 'string' },
  'review-links': { type: 'boolean' }, 'next-cycle': { type: 'boolean' }, organize: { type: 'boolean' },
  'check-organization': { type: 'boolean' }, 'repair-existing': { type: 'boolean' }, 'bottom-up': { type: 'boolean' }, help: { type: 'boolean' }
} });
const help = 'memory-article-tree.ts --guild ID --archive ARCHIVE [--paused-v3 WINDOW_SAMPLE] --visibility-from POLICY [--plan | --db CANDIDATE --max-cost USD] [--draft-workers COUNT] [--service-tier default|flex] [--bottom-up] [--limit WINDOWS | --review-links | --main --until ISO_DATE [--next-cycle] [--organize | --check-organization]]';
const retryableWriter = (error: unknown): boolean =>
  error instanceof Error && (error.cause instanceof Error && error.cause.name === 'ArticleSourceChanged' ||
    ('code' in error && typeof error.code === 'string' && /^SQLITE_(?:BUSY|LOCKED)(?:_|$)/u.test(error.code)) ||
    ('retryable' in error ? error.retryable === true :
      /^OpenAI (?:transport failed|response was invalid|HTTP (?:408|429|5\d\d))$/.test(error.message)));

function transportCode(error: unknown): string | undefined {
  const cause = error instanceof Error ? error.cause : undefined;
  if (!(cause instanceof Error)) return undefined;
  if (cause.name === 'TimeoutError') return cause.name;
  const socket = cause.cause;
  if (!socket || typeof socket !== 'object' || !('code' in socket)) return undefined;
  return typeof socket.code === 'string' && /^[A-Z_0-9]{1,32}$/u.test(socket.code) ? socket.code : undefined;
}

const ORGANIZATION_BATCH = 24;
// Leave headroom before the long-context pricing boundary.
const EDITOR_COMPACT_TOKENS = 240_000;

function canonical(path: string): string {
  const absolute = resolve(path);
  return existsSync(absolute) ? realpathSync(absolute) : resolve(realpathSync(dirname(absolute)), basename(absolute));
}

function distinct(paths: string[]): void {
  if (new Set(paths).size !== paths.length) throw new Error('Archive, policy, paused candidate and trial files must be separate');
  const inodes = paths.filter(existsSync).map(path => {
    const info = statSync(path, { bigint: true });
    if (!info.isFile()) throw new Error('Expected a SQLite file');
    return `${info.dev}:${info.ino}`;
  });
  if (new Set(inodes).size !== inodes.length) throw new Error('SQLite paths must not share a file');
}

function pinTrial(db: Database.Database, identity: string): void {
  const known = db.prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all();
  if (known.length && !known.some(row => row.name === 'article_trial_identity')) {
    throw new Error('Destination is not an article tree trial database');
  }
  db.exec('CREATE TABLE IF NOT EXISTS article_trial_identity (id INTEGER PRIMARY KEY CHECK(id=1), fingerprint TEXT NOT NULL)');
  db.prepare('INSERT OR IGNORE INTO article_trial_identity (id,fingerprint) VALUES (1,?)').run(identity);
  if (db.prepare<[], { fingerprint: string }>('SELECT fingerprint FROM article_trial_identity WHERE id=1').get()?.fingerprint !== identity) {
    throw new Error('The trial input snapshots differ from its original inputs');
  }
}

async function main(): Promise<void> {
  if (values.help) { console.log(help); return; }
  const { guild } = values;
  const effort = values['reasoning-effort'];
  const draftWorkers = Number(values['draft-workers']);
  const initialDraftSlots = Number(values['initial-draft-slots'] ?? draftWorkers);
  const serviceTier = values['service-tier'];
  const bottomUp = values['bottom-up'] === true;
  if (serviceTier !== 'default' && serviceTier !== 'flex') throw new Error('Invalid OpenAI service tier');
  if (!Number.isSafeInteger(draftWorkers) || draftWorkers < 1) throw new Error('Invalid draft worker count');
  if (!Number.isSafeInteger(initialDraftSlots) || initialDraftSlots < 1 || initialDraftSlots > draftWorkers)
    throw new Error('Invalid initial provider slot count');
  if (effort !== 'low' && effort !== 'medium' && effort !== 'high') throw new Error('Invalid reasoning effort');
  if (!guild || !/^\d+$/.test(guild) || !values.archive || (!values.main && !values['paused-v3']) || !values['visibility-from']) throw new Error(help);
  if ((values['next-cycle'] || values.organize || values['check-organization']) && !values.main) throw new Error(help);
  if (values.organize && values['check-organization']) throw new Error(help);
  if (values['repair-existing'] && !values.organize) throw new Error('--repair-existing requires --main and --organize');
  if (bottomUp && (values['check-organization'] || values['repair-existing']))
    throw new Error('--bottom-up uses article composition in place of the taxonomy repair modes');
  const archivePath = canonical(values.archive);
  const pausedPath = values['paused-v3'] ? canonical(values['paused-v3']) : null;
  const policyPath = canonical(values['visibility-from']);
  const trialPath = values.db && canonical(values.db);
  const ledgerPath = trialPath && `${trialPath}.ledger.sqlite`;
  const journalPath = trialPath && `${trialPath}.agents.sqlite`;
  if ((ledgerPath && canonical(ledgerPath) !== ledgerPath) || (journalPath && canonical(journalPath) !== journalPath)) {
    throw new Error('Trial sidecars must be regular files beside the candidate');
  }
  distinct([archivePath, ...(pausedPath ? [pausedPath] : []), policyPath, ...(trialPath && ledgerPath && journalPath ? [trialPath, ledgerPath, journalPath] : [])]);
  const archive = new Database(archivePath, { readonly: true, fileMustExist: true });
  const paused = pausedPath ? new Database(pausedPath, { readonly: true, fileMustExist: true }) : null;
  const policy = new Database(policyPath, { readonly: true, fileMustExist: true });
  try {
    const jobs = () => paused?.prepare<[string], ArticleWindow>(`SELECT job_id AS id,channel_id AS channelId,
      from_id AS fromId,to_id AS toId,from_ms AS fromMs,to_ms AS toMs FROM v3_jobs WHERE guild_id=? ORDER BY rowid`).all(guild) ?? [];
    const windows = values['next-cycle'] ? [] : jobs();
    const allowed = () => policy.prepare<[string], { channel_id: string }>(
      'SELECT channel_id FROM public_channels WHERE guild_id=? ORDER BY channel_id').all(guild).map(row => row.channel_id);
    const channelIds = allowed();
    const scope = new Set(channelIds);
    if ((!values.main && !windows.length) || !channelIds.length || windows.some(window => !scope.has(window.channelId))) {
      throw new Error('No windows or channels found in the frozen scope');
    }
    const limit = Number(values.limit ?? windows.length);
    if (!Number.isSafeInteger(limit) || limit < (values.main ? 0 : 1) || limit > windows.length) {
      throw new Error('Invalid trial window limit');
    }
    const until = Date.parse(values.until ?? '');
    if (values.main && (!Number.isSafeInteger(until) || windows.some(window => window.toMs > until) || values.limit !== undefined || values.plan || values['review-links'])) {
      throw new Error('Main mode requires a fixed cutoff at or beyond all seed windows');
    }
    const count = archive.prepare<unknown[], { messages: number }>(`SELECT count(*) AS messages FROM messages WHERE guild_id=? AND channel_id=?
      AND (created_at,message_id)>=(?,?) AND (created_at,message_id)<=(?,?) AND is_bot=0 AND deleted=0`);
    const messageCount = (window: ArticleWindow): number => count.get(guild, window.channelId,
      window.fromMs, window.fromId, window.toMs, window.toId)!.messages;
    if (values.plan) {
      const messages = windows.slice(0, limit).reduce((total, window) => total + messageCount(window), 0);
      console.log(JSON.stringify({ windows: limit, messages, channels: new Set(windows.slice(0, limit).map(w => w.channelId)).size }));
      return;
    }
    const cap = Number(values['max-cost']);
    if (!trialPath || !ledgerPath || !journalPath || !Number.isFinite(cap) || cap <= 0) throw new Error(help);
    const credential = process.env.CREDENTIALS_DIRECTORY && resolve(process.env.CREDENTIALS_DIRECTORY, 'openai-api-key');
    const apiKey = (credential ? readFileSync(credential, 'utf8') : process.env.OPENAI_API_KEY ?? '').trim();
    if (!apiKey) throw new Error('An OpenAI API credential is required');

    const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const snapshot = hash([channelIds, windows]);
    const trial = new Database(trialPath, { fileMustExist: Boolean((values.main && pausedPath) || values['review-links'] || values['next-cycle']) });
    try {
      if (!values['next-cycle']) pinTrial(trial, hash([archivePath, pausedPath, policyPath, guild, snapshot]));
      if (values.main) trial.pragma('journal_mode = WAL');
      process.env.ARCHIVE_DB_PATH = ledgerPath;
      process.env.AGENT_RUNTIME_PATH = journalPath;
      const [{ ArticleTree }, { editArticleWindow }, { articleArchive }, { requestOpenAIResponses }, { configureModelBudget, modelBudgetStatus },
        { editWikiNavigation }, { OpenAIArticleSlots }, { ArticleSourceRevisionQueue }] = await Promise.all([
        import('../laws/society/memory-wiki/lib/article-tree/store.js'), import('../laws/society/memory-wiki/lib/article-tree/editor.js'), import('../laws/society/memory-wiki/lib/article-tree/archive.js'),
        import('../laws/society/shared/ai/openai-responses.js'), import('../laws/society/shared/ai/cost.js'), import('../laws/society/memory-wiki/lib/article-tree/editorial.js'),
        import('../laws/society/memory-wiki/lib/article-tree/openai-slots.js'), import('../laws/society/memory-wiki/lib/article-tree/revision-repair.js')
      ]);
      const slots = new OpenAIArticleSlots(draftWorkers, (limit, retryAt) =>
        console.log(JSON.stringify({ openAIThrottle: { limit, retryAt } })), initialDraftSlots);
      const nextSettlement = () => {
        let resolve = () => {};
        const promise = new Promise<void>(done => { resolve = done; });
        return { promise, resolve };
      };
      let inFlightReservations = 0;
      let reservationSettled = nextSettlement();
      const requestModel = async (options: Omit<Parameters<typeof requestOpenAIResponses>[0], 'apiKey' | 'serviceTier' | 'timeoutMs'>,
        order?: number) => {
        for (;;) {
          const settled = reservationSettled;
          try {
            return await slots.run(async () => {
              let admitted = false;
              try {
                return await requestOpenAIResponses({ ...options, apiKey, serviceTier, pauseOnBudgetLimit: false,
                  timeoutMs: serviceTier === 'flex' ? 15 * 60_000 : 120_000,
                  beforeSend: async () => {
                    admitted = true;
                    inFlightReservations++;
                    await options.beforeSend?.();
                  }
                });
              } finally {
                if (admitted) {
                  inFlightReservations--;
                  reservationSettled.resolve();
                  reservationSettled = nextSettlement();
                }
              }
            }, order);
          } catch (error) {
            if ((error as { code?: string } | null)?.code !== 'MODEL_BUDGET_EXHAUSTED') throw error;
            // Calls already sent will release their holds when usage arrives. A failed
            // admission waits outside the slot, so it cannot starve those calls.
            if (settled !== reservationSettled) continue;
            if (!inFlightReservations) throw error;
            await settled.promise;
          }
        }
      };
      const budgetId = configureModelBudget({ id: `article-tree-trial:${guild}`, guildId: guild, limitUsd: cap }).id;
      let readEvidence: ConstructorParameters<typeof ArticleTree>[1];
      const tree = new ArticleTree(trial, source => readEvidence?.(source) ?? false);
      const assertScope = () => {
        if (hash([allowed(), values['next-cycle'] ? [] : jobs()]) !== snapshot) {
          throw new Error('The paused windows or channel snapshot changed during the trial');
        }
      };
      if (values.main) {
        trial.exec(`CREATE TABLE IF NOT EXISTS article_progress (
          id TEXT PRIMARY KEY REFERENCES article_windows(id),channel_id TEXT NOT NULL,
          from_id TEXT NOT NULL,to_id TEXT NOT NULL,from_ms INTEGER NOT NULL,to_ms INTEGER NOT NULL,messages INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_article_progress_channel ON article_progress(channel_id,to_ms,to_id);
        CREATE TABLE IF NOT EXISTS article_main_cutoff (id INTEGER PRIMARY KEY CHECK(id=1), cutoff_ms INTEGER NOT NULL);`);
        if (values['next-cycle']) {
          trial.transaction(() => {
            if (!trial.prepare('SELECT 1 FROM article_trial_identity WHERE id=1').get()) throw new Error('Next cycle needs an existing ArticleTree build');
            trial.exec(`CREATE TABLE IF NOT EXISTS article_build_cycles (
              cutoff_ms INTEGER PRIMARY KEY, fingerprint TEXT NOT NULL
            )`);
            const initial = trial.prepare<[], { cutoff_ms: number }>('SELECT cutoff_ms FROM article_main_cutoff WHERE id=1').get();
            const last = trial.prepare<[], { cutoff_ms: number }>('SELECT cutoff_ms FROM article_build_cycles ORDER BY cutoff_ms DESC LIMIT 1').get();
            if (!initial || until <= initial.cutoff_ms || (last && until < last.cutoff_ms)) throw new Error('Invalid next cycle cutoff');
            const identity = hash([archivePath, pausedPath, policyPath, guild, snapshot]);
            trial.prepare('INSERT OR IGNORE INTO article_build_cycles VALUES (?,?)').run(until, identity);
            const pinned = trial.prepare<[number], { fingerprint: string }>('SELECT fingerprint FROM article_build_cycles WHERE cutoff_ms=?').get(until);
            if (pinned?.fingerprint !== identity) throw new Error('The next cycle channel scope changed');
          }).immediate();
        } else {
          trial.prepare('INSERT OR IGNORE INTO article_main_cutoff VALUES (1,?)').run(until);
          const stored = trial.prepare<[], { cutoff_ms: number }>('SELECT cutoff_ms FROM article_main_cutoff WHERE id=1').get();
          if (stored?.cutoff_ms !== until) throw new Error('The persisted article rebuild cutoff does not match --until');
        }
      }
      const pendingWindows = windows.slice(0, limit);
      const readCursor = values.main ? trial.prepare<[string], { last_id: string; last_ms: number }>(
        'SELECT to_id AS last_id,to_ms AS last_ms FROM article_progress WHERE channel_id=? ORDER BY to_ms DESC,to_id DESC LIMIT 1') : null;
      const recordWindow = values.main ? trial.prepare(`INSERT OR IGNORE INTO article_progress(id,channel_id,from_id,to_id,from_ms,to_ms,messages)
        VALUES(?,?,?,?,?,?,?)`) : null;
      const savePosition = (window: ArticleWindow, messages: number) =>
        recordWindow?.run(window.id, window.channelId, window.fromId, window.toId, window.fromMs, window.toMs, messages);
      if (values.main) {
        trial.transaction(() => {
          let gap = false;
          for (const window of windows) {
            if (!tree.hasWindow(window.id)) { gap = true; continue; }
            if (gap) throw new Error('The seed article windows are not an ordered prefix');
            savePosition(window, messageCount(window));
          }
          const tracked = trial.prepare<[], { count: number }>('SELECT count(*) AS count FROM article_progress').get()!.count;
          // Source repairs publish corrections without advancing a channel cursor.
          const published = trial.prepare<[], { count: number }>(
            "SELECT count(*) AS count FROM article_windows WHERE id NOT LIKE 'source-repair:%'").get()!.count;
          if (tracked !== published) throw new Error('Article progress does not account for every published window');
        })();
      }
      const review = async (): Promise<void> => {
        const { reviewArticleLinks } = await import('../laws/society/memory-wiki/lib/article-tree/review.js');
        const result = await reviewArticleLinks({ db: trial, tree, assertScope,
          send: (messages, beforeSend) => requestModel({ messages, beforeSend,
            jsonOnly: true, reasoning: { effort: 'low' }, maxOutputTokens: 2048,
            guildId: guild, role: 'memory-article-link-review', budgetId }) });
        console.log(JSON.stringify({ linkReview: result, spentUsd: modelBudgetStatus(budgetId).spentUsd }));
      };
      let categories: ArticleCategory[] = [];
      const organizationEnabled = !bottomUp && (values.organize || values['check-organization']);
      const repairPublished = bottomUp && values.main;
      const compositionCutoff = values.main ? until : pendingWindows.reduce((latest, window) => Math.max(latest, window.toMs), 0);
      const cycleArchive = () => articleArchive(archive, guild, channelIds, {
        id: '', channelId: channelIds[0]!, fromId: '', fromMs: compositionCutoff + 1, toId: '9'.repeat(20), toMs: compositionCutoff
      });
      const boundary = () => values.main
        ? waitForArticleBuildResume(trialPath, phase => console.log(JSON.stringify({ phase })))
        : Promise.resolve();
      const editorModel = 'openai-api:gpt-6-luna:' + effort;
      const requestEditor = (request: Parameters<Parameters<typeof editArticleWindow>[0]['request']>[0], order?: number) =>
        requestArticleEdit(request.messages, (messages, maxOutputTokens) =>
        requestModel({ messages, tools: request.tools, parallelToolCalls: false,
          compactThreshold: EDITOR_COMPACT_TOKENS, maxOutputTokens, reasoning: { effort },
          guildId: guild, runId: request.runId, role: 'memory-article-editor', budgetId,
          beforeSend: async () => { assertScope(); await request.beforeSend(); }, consumeRequest: request.consumeRequest }, order));
      const updateCategories = (wiki: typeof tree): boolean => {
        assertScope();
        const next = applyArticleCategoryChanges(trialPath, trial, wiki, categories);
        if (JSON.stringify(next) === JSON.stringify(categories)) return false;
        trial.prepare(`INSERT INTO article_organization_taxonomy(id,body) VALUES (1,?)
          ON CONFLICT(id) DO UPDATE SET body=excluded.body`).run(JSON.stringify(next));
        categories = next;
        return true;
      };
      const editNavigation = async (force = false, profileBatchSize?: number) => {
        const original = cycleArchive();
        const wiki = new ArticleTree(trial, original.canReadSource);
        if (!bottomUp) updateCategories(wiki);
        const result = await editWikiNavigation(trial, wiki, original.canReadSource, {
          guildId: guild, searchSources: original.searchSources, readSources: original.readSources,
          getSource: original.getSource, assertEvidence: original.assertEvidence, assertScope,
          request: requestEditor, budgetId, modelIdentity: editorModel, bottomUp, force, profileBatchSize
        });
        if (result) console.log(JSON.stringify(profileBatchSize ? { profileRepair: result } : { editorial: result }));
        return result;
      };
      const organize = async (datedOnly = false, sweep = false): Promise<number> => {
        const previous = readEvidence;
        // Organization covers all committed articles, including sources later
        // than an individual editing window. The scope is still frozen by the cycle.
        const original = cycleArchive();
        readEvidence = original.canReadSource;
        try {
          let articles = tree.organization.snapshot();
          const applied = trial.prepare<[string, string]>(`SELECT 1 FROM article_organization_seen WHERE path=? AND revision=?`);
          const request = async (messages: Parameters<OrganizationRequest>[0], maxOutputTokens = 2200) => {
            const response = await requestModel({ messages, beforeSend: assertScope, jsonOnly: true,
              reasoning: { effort: 'low' }, maxOutputTokens, guildId: guild, role: 'memory-article-organization', budgetId });
            const text = response.choices[0]?.message.content;
            if (typeof text !== 'string') throw new Error('Missing organization response');
            return text;
          };
          if (!categories.length && !datedOnly) {
            if (!articles.length) return 0;
            categories = await planArticleCategories(articles, request);
            trial.prepare('INSERT INTO article_organization_taxonomy VALUES (1,?)').run(JSON.stringify(categories));
          }
          if (!bottomUp && updateCategories(tree)) articles = tree.organization.snapshot();
          const rootOf = (path: string) => path.split('/')[0]!;
          const availableCategories = bottomUp ? [] : categories.length ? categories : [...new Set(articles.map(({ page }) => rootOf(page.path)))]
            .filter(path => /^[a-z][a-z0-9-]{1,31}$/u.test(path)).map(path => ({ path, description: '' }));
          const roots = new Set(availableCategories.map(category => category.path));
          const dated = (page: { title: string; path: string }) => bottomUp ? hasArticleDate(page.title) :
            isDatedArticleLabel(page.title) || isDatedArticleLabel(page.path.split('/').at(-1)!);
          const existingLeads = sweep ? new Set(trial.prepare<[], string>(
            'SELECT DISTINCT path FROM article_paragraphs WHERE lead_order IS NOT NULL').pluck().all()) : new Set<string>();
          const needsOpening = (page: typeof articles[number]['page']) => sweep && page.paragraphs.length === 1 &&
            !existingLeads.has(page.path) && isDatedArticleLabel(page.paragraphs[0]!.text.trimStart());
          const direct = new Map<string, number>();
          for (const { page } of articles) {
            if (page.path.split('/').length !== 2) continue;
            const root = rootOf(page.path);
            direct.set(root, (direct.get(root) ?? 0) + 1);
          }
          const priority = (path: string) => (roots.has(rootOf(path)) ? 0 : 1_000) +
            (path.split('/').length === 2 ? (direct.get(rootOf(path)) ?? 0) : 0);
          const revisionKey = (revision: string) => (bottomUp ? 'article-flat-title:' : 'article-subject-repair:') + revision;
          const unresolved = articles.filter(({ page, revision, hasChildren }) =>
            !hasChildren && !stablePersonPage(page.path) && (!datedOnly || dated(page) || needsOpening(page)) &&
            !applied.get(page.path, revisionKey(revision)))
            .sort((a, b) => Number(dated(b.page)) - Number(dated(a.page)) ||
              priority(b.page.path) - priority(a.page.path) || a.page.path.localeCompare(b.page.path));
          const seen = trial.prepare(`INSERT INTO article_organization_seen VALUES (?,?)
            ON CONFLICT(path) DO UPDATE SET revision=excluded.revision`);
          const selected = sweep ? unresolved : unresolved.slice(0, ORGANIZATION_BATCH);
          const totals = { selected: selected.length, reviewed: 0, renamed: 0, leads: 0, moves: 0, merges: 0, deferred: 0 };
          const batches = (items: typeof selected, size: number) =>
            Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
          const archiveBatches = sweep ? [
            ...batches(selected.filter(({ page }) => dated(page)), 12).map(batch => ({ batch, introductions: false })),
            ...batches(selected.filter(({ page }) => !dated(page)), 16).map(batch => ({ batch, introductions: true }))
          ] : batches(selected, ORGANIZATION_BATCH).map(batch => ({ batch, introductions: false }));
          const writeOpening = (path: string, title: string, opening: string | undefined, page: typeof articles[number]['page']) => {
            const paragraph = page.paragraphs[0];
            if (!opening || !paragraph) return false;
            const sources = new Map(paragraph.sourceIds.flatMap(id => {
              const source = original.getSource(id);
              return source ? [[id, source] as const] : [];
            }));
            if (sources.size !== paragraph.sourceIds.length) return false;
            tree.replaceArticleLead(path, title, [{
              text: opening, sourceIds: paragraph.sourceIds, subjectIds: paragraph.subjectIds
            }], sources);
            return true;
          };
          if (sweep) console.log(JSON.stringify({ existingArticleRepair: { ...totals, complete: false } }));
          const outcomes = await Promise.allSettled(archiveBatches.map(async ({ batch, introductions }) => {
            const plan = () => introductions ? planArticleIntroductions(batch, messages => request(messages, 4096)) :
              planArticleOperations(articles, batch, availableCategories, request, bottomUp ? 'flat' : datedOnly);
            let operations;
            try {
              operations = await plan();
            } catch (error) {
              if (!sweep || !retryableWriter(error)) throw error;
              await delay(1000);
              operations = await plan();
            }
            const operationsBySource = new Map(operations.map(operation => [operation.from, operation]));
            const counts = trial.transaction(() => {
              assertScope();
              const applied = { reviewed: batch.length, renamed: 0, leads: 0, moves: 0, merges: 0, deferred: 0 };
              for (const { page, revision } of batch) {
                const operation = operationsBySource.get(page.path);
                if (!operation) seen.run(page.path, revisionKey(revision));
                else if (operation.kind === 'introduce') {
                  if (tree.organization.inspect(page.path)?.revision === revision &&
                      writeOpening(page.path, page.title, operation.opening, page)) {
                    seen.run(page.path, revisionKey(revision));
                    applied.leads++;
                  } else applied.deferred++;
                }
                else if (tree.organization.apply(operation)) {
                  seen.run(page.path, revisionKey(revision));
                  if (operation.kind === 'merge') applied.merges++;
                  else if (operation.title) {
                    applied.renamed++;
                    if (writeOpening(operation.to, operation.title, operation.opening, page)) applied.leads++;
                  }
                  else applied.moves++;
                } else {
                  applied.deferred++;
                  // A merge can be rejected by the article API's visibility or identity
                  // rules. Retry changed evidence, and let unchanged decisions age out of the queue.
                  if (bottomUp && tree.organization.inspect(page.path)?.revision === revision) {
                    seen.run(page.path, revisionKey(revision));
                  }
                }
              }
              return applied;
            }).immediate();
            for (const key of Object.keys(counts) as (keyof typeof counts)[]) totals[key] += counts[key];
            if (sweep) console.log(JSON.stringify({ existingArticleRepair: { ...totals, complete: false } }));
          }));
          const failures = outcomes.filter(outcome => outcome.status === 'rejected');
          totals.deferred += selected.length - totals.reviewed;
          if (sweep) console.log(JSON.stringify({ existingArticleRepair: { ...totals, complete: !failures.length } }));
          else if (selected.length) console.log(JSON.stringify(bottomUp ? { titleRepair: totals } : { organization: totals }));
          if (failures.length) throw failures[0]!.reason;
          return totals.reviewed;
        } finally { readEvidence = previous; }
      };
      if (repairPublished) {
        trial.exec(`CREATE TABLE IF NOT EXISTS article_organization_seen (path TEXT PRIMARY KEY, revision TEXT NOT NULL)`);
      }
      if (organizationEnabled) {
        trial.exec(`CREATE TABLE IF NOT EXISTS article_organization_taxonomy (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL)`);
        trial.exec(`CREATE TABLE IF NOT EXISTS article_organization_seen (path TEXT PRIMARY KEY, revision TEXT NOT NULL)`);
        const saved = trial.prepare<[], { body: string }>('SELECT body FROM article_organization_taxonomy WHERE id=1').get();
        if (saved) categories = JSON.parse(saved.body) as ArticleCategory[];
      }
      if (values['check-organization']) {
        await organize();
        await editNavigation();
        return;
      }
      if (values['review-links']) {
        if (pendingWindows.some(window => !tree.hasWindow(window.id))) throw new Error('Finish the selected trial windows before reviewing links');
        if (values.main) readEvidence = cycleArchive().canReadSource;
        else {
          const latest = pendingWindows.reduce((last, window) => window.toMs > last.toMs ||
            (window.toMs === last.toMs && window.toId > last.toId) ? window : last);
          readEvidence = articleArchive(archive, guild, channelIds, latest).canReadSource;
        }
        await review();
        return;
      }
      function* orderedWindows(): Generator<ArticleWindow> {
        type Cursor = { last_ms: number; last_id: string };
        const scheduled = new Map<string, Cursor>();
        const schedule = (window: ArticleWindow) => {
          scheduled.set(window.channelId, { last_ms: window.toMs, last_id: window.toId });
          return window;
        };
        for (const window of pendingWindows) {
          if (!tree.hasWindow(window.id)) yield schedule(window);
        }
        if (!readCursor) return;
        for (;;) {
          const selection = nextV3Window(archive, { guildId: guild!, channelIds, untilMs: until,
            cursorFor: id => scheduled.get(id) ?? readCursor.get(id) ?? null });
          if (!selection) return;
          yield schedule({ id: selection.jobId, ...selection.window });
        }
      }

      const library = values.main ? cycleArchive() : null;
      const revisions = values.main && bottomUp ? new ArticleSourceRevisionQueue(archive, trial, guild, channelIds) : null;
      const currentArchive = revisions ? library : null;
      async function repairSourceBatch(throughId?: number): Promise<boolean> {
        if (!revisions || !currentArchive) return false;
        const batch = revisions.next(12, throughId);
        if (!batch || batch.throughId <= batch.fromId) return false;
        const changed = batch.events.filter(event => event.current && event.affected.length);
        const repairPaths = new Map(changed.map(event => [event.messageId, [...new Set(event.affected.map(part => part.path))]]));
        const conversations = [...new Map(changed.map(event => [
          event.messageId, { id: event.messageId, sources: [event.current!] }
        ])).values()];
        const scoped = new ArticleTree(trial, currentArchive.canReadSource, new Set([...repairPaths.values()].flat()));
        const revision = hash(batch.events.map(event => [event.messageId, event.current, event.affected]));
        const windowId = 'source-repair:' + batch.fromId + ':' + batch.throughId + ':' + revision.slice(0, 16);
        const editor = conversations.length ? await editArticleWindow({
          guildId: guild!, windowId, conversations, tree: scoped, repairPaths,
          getSource: currentArchive.getSource, searchSources: currentArchive.searchSources, readSources: currentArchive.readSources,
          assertEvidence: currentArchive.assertEvidence, budgetId, modelIdentity: editorModel, bottomUp, request: requestEditor
        }) : null;
        trial.transaction(() => {
          assertScope();
          const draft = editor?.preparePublication();
          revisions.prune(batch);
          if (editor && draft) scoped.publish(windowId, draft, editor.observed, conversations, { scopedPages: true });
          revisions.ack(batch);
        }).immediate();
        if (batch.events.length) console.log(JSON.stringify({ sourceRepair: { cursor: batch.throughId, sources: batch.events.length,
          pages: editor?.draft.pages.length ?? 0 } }));
        return true;
      }
      async function repairSources(throughId?: number): Promise<boolean> {
        for (let attempt = 0;; attempt++) {
          try {
            return await repairSourceBatch(throughId);
          } catch (error) {
            if (!retryableWriter(error) || attempt === 2) throw error;
            await delay(5_000 * (attempt + 1));
          }
        }
      }

      async function draftWindow(window: ArticleWindow, order: number, redraftCompleted = false) {
        assertScope();
        const original = articleArchive(archive, guild!, channelIds, window);
        if (!original.messages) throw new Error('A selected window contains no eligible messages');
        // A rebuild edits a shared wiki against the frozen cycle. The cursor still covers just this window.
        const evidence = library ?? original;
        const scoped = new ArticleTree(trial, evidence.canReadSource);
        const edit = () => editArticleWindow({
          guildId: guild!, windowId: window.id, conversations: original.conversations, tree: scoped,
          getSource: evidence.getSource, searchSources: evidence.searchSources, readSources: evidence.readSources, assertEvidence: evidence.assertEvidence,
          budgetId, modelIdentity: editorModel, categories, bottomUp, appendRebase: draftWorkers > 1, redraftCompleted,
          request: request => requestEditor(request, order)
        });
        for (let attempt = 0;; attempt++) {
          try {
            return { editor: await edit(), original, scoped };
          } catch (error) {
            if (error instanceof ArticleEditConflict || attempt >= 3 || !retryableWriter(error)) throw error;
            console.error(JSON.stringify({ draftRetry: attempt + 1,
              cause: error instanceof Error ? error.message : 'writer_retry', transportCode: transportCode(error) }));
            await delay(10_000 * (attempt + 1));
          }
        }
      }

      function publishWindow(window: ArticleWindow, result: Awaited<ReturnType<typeof draftWindow>>) {
        const { editor, original, scoped } = result;
        return trial.transaction(() => {
          assertScope();
          const draft = editor.preparePublication();
          const receipt = scoped.publish(window.id, draft, editor.observed, original.conversations, { scopedPages: true });
          savePosition(window, original.messages);
          return receipt;
        }).immediate();
      }

      const iterator = orderedWindows();
      let index = 0;
      if (values['repair-existing']) {
        await boundary();
        try { await organize(true, true); }
        catch (error) {
          if ((error as { code?: string } | null)?.code === 'MODEL_BUDGET_EXHAUSTED') throw error;
          console.error(JSON.stringify({ organization: 'deferred', failure: error instanceof Error ? error.name : 'unknown' }));
        }
      }
      async function maintainPublishedWiki(): Promise<boolean> {
        if (!repairPublished) return false;
        await boundary();
        let reviewed = false;
        for (const repair of [() => organize(true), () => editNavigation(false, 8)]) {
          try {
            reviewed = Boolean(await repair()) || reviewed;
          } catch (error) {
            if ((error as { code?: string } | null)?.code === 'MODEL_BUDGET_EXHAUSTED') {
              console.log(JSON.stringify({ wikiRepair: 'waiting_for_budget' }));
              return false;
            }
            console.error(JSON.stringify({ wikiRepair: 'deferred', failure: error instanceof Error ? error.name : 'unknown' }));
          }
        }
        return reviewed;
      }
      await maintainPublishedWiki();
      async function maintainWiki() {
        if (organizationEnabled) {
          try { await organize(true); }
          catch (error) {
            if ((error as { code?: string } | null)?.code === 'MODEL_BUDGET_EXHAUSTED') throw error;
            console.error(JSON.stringify({ organization: 'deferred', failure: error instanceof Error ? error.name : 'unknown' }));
          }
        }
        if (organizationEnabled || (bottomUp && values.main)) {
          await boundary();
          try { await editNavigation(); }
          catch (error) {
            if ((error as { code?: string } | null)?.code === 'MODEL_BUDGET_EXHAUSTED') throw error;
            console.error(JSON.stringify({ editorial: 'deferred', failure: error instanceof Error ? error.name : 'unknown' }));
          }
        }
      }
      for (;;) {
        await boundary();
        await repairSources();
        const batch: ArticleWindow[] = [];
        while (batch.length < draftWorkers) {
          const next = iterator.next();
          if (next.done) break;
          batch.push(next.value);
        }
        if (!batch.length) break;
        const started = Date.now();
        console.log(JSON.stringify({ draftBatchSize: batch.length }));
        // Start all drafts together, then publish each ready prefix in cursor order.
        // An unrelated slow window later in the batch must not hold up earlier commits.
        const drafts = batch.map((window, order) => draftWindow(window, order).then(
          value => ({ ok: true as const, value }), error => ({ ok: false as const, error })
        ));
        let conflicts = 0;
        let messages = 0;
        try {
          for (const [position, draft] of drafts.entries()) {
            const window = batch[position]!;
            const { draft: saved, receipt } = await publishArticleDraft(async () => {
              const result = await draft;
              if (!result.ok) throw result.error;
              return result.value;
            }, () => draftWindow(window, position, true), prepared => publishWindow(window, prepared), () => {
              conflicts++;
              console.log(JSON.stringify({ draftRetry: conflicts, cause: 'Concurrent article edit' }));
            });
            messages += saved.original.messages;
            console.log(JSON.stringify({ window: ++index, total: values.main ? null : limit, messages: saved.original.messages,
              ...receipt, spentUsd: modelBudgetStatus(budgetId).spentUsd }));
          }
        } finally {
          // Let already queued drafts settle before closing the shared databases.
          await Promise.all(drafts);
          console.log(JSON.stringify({ draftBatchSize: 0 }));
        }
        console.log(JSON.stringify({ batch: { windows: batch.length, messages, conflicts, elapsedMs: Date.now() - started } }));
        await maintainWiki();
        await maintainPublishedWiki();
      }
      if (!index && organizationEnabled) await maintainWiki();
      const repairCutoff = revisions?.latestId();
      while (repairCutoff !== undefined && await repairSources(repairCutoff)) await boundary();
      if (bottomUp) await editNavigation(true);
      while (await maintainPublishedWiki()) { /* Drain the existing Wiki using the same committed cursor. */ }
      if (values.main) await boundary();
    } finally { trial.close(); }
  } finally {
    policy.close();
    paused?.close();
    archive.close();
  }
}

await main().catch(error => {
  const failure = error as { code?: string; remainingUsd?: number } | null;
  if (failure?.code === 'MODEL_BUDGET_EXHAUSTED') {
    console.log(JSON.stringify({ stopped: 'budget', remainingUsd: failure.remainingUsd }));
    process.exitCode = 2;
  } else {
    const message = error instanceof Error ? error.message : 'Article tree build failed';
    const retryable = retryableWriter(error) || isTruncatedArticleOutput(error);
    console.error(values.main && !retryable ? 'Article tree editing stopped after validation or input failure' : message);
    process.exitCode = retryable && values.main ? 75 : 1;
  }
});
