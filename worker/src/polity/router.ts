import { POLITY_CLIENT_JS } from './client.ts';
import { renderPageShell, type ActiveTab, type KernelStripMeta } from './layout.ts';
import {
  getAuthenticatedSession,
  htmlResponse,
  isHostApiAuthorized,
  isSameOriginPost,
  jsonResponse,
  normalizeAllowedCodePath,
  redirectResponse,
  resolveDefaultGuildId,
  signWebAction,
  type PolityEnv,
} from './security.ts';
import { POLITY_CSS } from './styles.ts';
import {
  renderAuditView,
  renderChronicleView,
  renderCodeExplorerView,
  renderContextConsoleView,
  renderDashboardView,
  renderProposalDetailView,
  renderProposalsListView,
  renderRulesView,
  type AuditRow,
  type CharterMeta,
  type ChronicleRow,
  type CitizenEvalRow,
  type CodeFileRow,
  type LawModuleMeta,
  type ProposalRow,
  type TelemetryMeta,
} from './views.ts';

async function loadMeta<T>(env: PolityEnv, guildId: string, key: string): Promise<T | null> {
  const row = await env.LAWS.prepare(`SELECT value_json FROM polity_meta WHERE guild_id = ?1 AND meta_key = ?2`)
    .bind(guildId, key)
    .first<{ value_json: string }>();
  if (!row?.value_json) return null;
  try {
    return JSON.parse(row.value_json) as T;
  } catch {
    return null;
  }
}

async function buildKernelMeta(
  env: PolityEnv,
  guildId: string,
): Promise<{
  readonly kernel: KernelStripMeta;
  readonly charter: CharterMeta | null;
  readonly modules: LawModuleMeta[];
  readonly telemetry: TelemetryMeta | null;
}> {
  const [charter, lawsMeta, telemetry] = await Promise.all([
    loadMeta<CharterMeta>(env, guildId, 'charter'),
    loadMeta<{ activeCommit?: string; modules?: LawModuleMeta[] }>(env, guildId, 'laws'),
    loadMeta<TelemetryMeta>(env, guildId, 'telemetry'),
  ]);
  const modules = lawsMeta?.modules ?? [];
  const trippedCount = modules.filter((m) => m.health === 'tripped').length;
  const kernel: KernelStripMeta = {
    activeCommit: charter?.activeCommit ?? lawsMeta?.activeCommit ?? telemetry?.activeCommit ?? 'genesis',
    constitutionVersion: charter?.version ?? '1.0.0-genesis',
    canonicalModel: charter?.canonicalLawModel
      ? `${charter.canonicalLawModel.provider}/${charter.canonicalLawModel.model}`
      : 'openai/gpt-6-luna',
    healthyCount: Math.max(0, modules.length - trippedCount),
    totalModules: modules.length,
    trippedCount,
  };
  return { kernel, charter, modules, telemetry };
}

async function handleHostSyncApi(request: Request, env: PolityEnv, url: URL): Promise<Response> {
  if (!isHostApiAuthorized(request, env)) {
    return jsonResponse({ error: 'unauthorized' }, 401);
  }

  if (request.method === 'PUT' && url.pathname === '/api/polity/proposal') {
    const body = (await request.json()) as Record<string, unknown>;
    await env.LAWS.prepare(`
      INSERT INTO polity_proposals (
        guild_id, proposal_id, tier, status, title, summary, base_commit, candidate_commit,
        diff_text, changed_files_json, test_passed, test_summary, court_approved, court_notes,
        social_score_json, tally_json, created_at_ms, updated_at_ms
      ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18)
      ON CONFLICT(guild_id, proposal_id) DO UPDATE SET
        tier=excluded.tier, status=excluded.status, title=excluded.title, summary=excluded.summary,
        candidate_commit=excluded.candidate_commit, diff_text=excluded.diff_text,
        changed_files_json=excluded.changed_files_json, test_passed=excluded.test_passed,
        test_summary=excluded.test_summary, court_approved=excluded.court_approved,
        court_notes=excluded.court_notes, social_score_json=excluded.social_score_json,
        tally_json=excluded.tally_json, updated_at_ms=excluded.updated_at_ms
    `)
      .bind(
        String(body.guildId),
        String(body.proposalId),
        String(body.tier ?? 'ordinary'),
        String(body.status ?? 'proposed'),
        String(body.title ?? ''),
        String(body.summary ?? ''),
        String(body.baseCommit ?? ''),
        body.candidateCommit ? String(body.candidateCommit) : null,
        String(body.diffText ?? ''),
        JSON.stringify(body.changedFiles ?? []),
        body.testPassed ? 1 : 0,
        String(body.testSummary ?? ''),
        body.courtApproved ? 1 : 0,
        String(body.courtNotes ?? ''),
        JSON.stringify(body.socialScore ?? {}),
        JSON.stringify(body.tally ?? {}),
        Number(body.createdAtMs ?? Date.now()),
        Date.now(),
      )
      .run();
    return jsonResponse({ ok: true });
  }

  if (request.method === 'PUT' && url.pathname === '/api/polity/proposal-evals') {
    const body = (await request.json()) as {
      guildId?: string;
      proposalId?: string;
      entries?: Array<{ userId: string; score: number; reason: string; overriddenByHuman?: boolean }>;
    };
    const guildId = String(body.guildId ?? '');
    const proposalId = String(body.proposalId ?? '');
    const entries = Array.isArray(body.entries) ? body.entries : [];
    const now = Date.now();
    if (guildId && proposalId && entries.length > 0) {
      const stmts = entries.slice(0, 500).map((e) =>
        env.LAWS.prepare(`
          INSERT INTO polity_proposal_citizen_evals (guild_id, proposal_id, user_id, score, reason, overridden_by_human, updated_at_ms)
          VALUES (?1,?2,?3,?4,?5,?6,?7)
          ON CONFLICT(guild_id, proposal_id, user_id) DO UPDATE SET
            score=excluded.score, reason=excluded.reason,
            overridden_by_human=excluded.overridden_by_human, updated_at_ms=excluded.updated_at_ms
        `).bind(guildId, proposalId, String(e.userId), Number(e.score ?? 0), String(e.reason ?? '').slice(0, 300), e.overriddenByHuman ? 1 : 0, now),
      );
      await env.LAWS.batch(stmts);
    }
    return jsonResponse({ ok: true, synced: entries.length });
  }

  if (request.method === 'PUT' && url.pathname === '/api/polity/code-snapshot') {
    const body = (await request.json()) as {
      guildId?: string;
      commitSha?: string;
      files?: Array<{ path: string; tier: string; sha256: string; sizeBytes: number; content: string }>;
      updatedAtMs?: number;
    };
    const guildId = String(body.guildId ?? '');
    const commitSha = String(body.commitSha ?? 'genesis');
    const updatedAtMs = Number(body.updatedAtMs ?? Date.now());
    const files = Array.isArray(body.files) ? body.files : [];
    // Strictly enforce 2B allowlist on ingestion as well (reject host/** or src/** even if sent!)
    const allowed = files
      .map((f) => ({ ...f, normalized: normalizeAllowedCodePath(f.path) }))
      .filter((f): f is typeof f & { normalized: string } => Boolean(f.normalized));

    await env.LAWS.prepare(`DELETE FROM polity_code_files WHERE guild_id = ?1`).bind(guildId).run();
    const chunkSize = 25;
    for (let i = 0; i < allowed.length; i += chunkSize) {
      const chunk = allowed.slice(i, i + chunkSize);
      await env.LAWS.batch(
        chunk.map((f) =>
          env.LAWS.prepare(`
            INSERT INTO polity_code_files (guild_id, path, commit_sha, tier, sha256, size_bytes, content, updated_at_ms)
            VALUES (?1,?2,?3,?4,?5,?6,?7,?8)
          `).bind(guildId, f.normalized, commitSha, String(f.tier ?? 'ordinary'), String(f.sha256 ?? ''), Number(f.sizeBytes ?? 0), String(f.content ?? ''), updatedAtMs),
        ),
      );
    }
    return jsonResponse({ ok: true, syncedFiles: allowed.length });
  }

  if (request.method === 'PUT' && url.pathname === '/api/polity/chronicle') {
    const body = (await request.json()) as Record<string, unknown>;
    await env.LAWS.prepare(`
      INSERT INTO polity_chronicles (guild_id, doc_key, kind, title, content_md, version, updated_at_ms)
      VALUES (?1,?2,?3,?4,?5,?6,?7)
      ON CONFLICT(guild_id, doc_key) DO UPDATE SET
        kind=excluded.kind, title=excluded.title, content_md=excluded.content_md,
        version=excluded.version, updated_at_ms=excluded.updated_at_ms
    `)
      .bind(
        String(body.guildId),
        String(body.docKey),
        String(body.kind ?? 'chronicle'),
        String(body.title ?? ''),
        String(body.contentMd ?? ''),
        Number(body.version ?? 1),
        Number(body.updatedAtMs ?? Date.now()),
      )
      .run();
    return jsonResponse({ ok: true });
  }

  if (request.method === 'PUT' && url.pathname === '/api/polity/audit') {
    const body = (await request.json()) as Record<string, unknown>;
    await env.LAWS.prepare(`
      INSERT OR IGNORE INTO polity_audit_chain (
        seq, guild_id, created_at_ms, event_type, old_commit, new_commit, payload_json, prev_hash, entry_hash
      ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)
    `)
      .bind(
        Number(body.seq),
        body.guildId ? String(body.guildId) : null,
        Number(body.createdAtMs ?? Date.now()),
        String(body.eventType),
        body.oldCommit ? String(body.oldCommit) : null,
        body.newCommit ? String(body.newCommit) : null,
        JSON.stringify(body.payload ?? {}),
        String(body.prevHash),
        String(body.entryHash),
      )
      .run();
    return jsonResponse({ ok: true });
  }

  if (request.method === 'PUT' && url.pathname === '/api/polity/context') {
    const body = (await request.json()) as Record<string, unknown>;
    await env.LAWS.prepare(`
      INSERT INTO polity_citizen_contexts (guild_id, user_id, human_text, auto_draft, max_chars, updated_at_ms)
      VALUES (?1,?2,?3,?4,?5,?6)
      ON CONFLICT(guild_id, user_id) DO UPDATE SET
        human_text=excluded.human_text, auto_draft=excluded.auto_draft,
        max_chars=excluded.max_chars, updated_at_ms=excluded.updated_at_ms
    `)
      .bind(
        String(body.guildId),
        String(body.userId),
        String(body.humanText ?? ''),
        String(body.autoDraft ?? ''),
        Number(body.maxChars ?? 2000),
        Number(body.updatedAtMs ?? Date.now()),
      )
      .run();
    return jsonResponse({ ok: true });
  }

  if (request.method === 'PUT' && url.pathname === '/api/polity/meta') {
    const body = (await request.json()) as Record<string, unknown>;
    await env.LAWS.prepare(`
      INSERT INTO polity_meta (guild_id, meta_key, value_json, updated_at_ms)
      VALUES (?1,?2,?3,?4)
      ON CONFLICT(guild_id, meta_key) DO UPDATE SET
        value_json=excluded.value_json, updated_at_ms=excluded.updated_at_ms
    `)
      .bind(String(body.guildId), String(body.key), JSON.stringify(body.value ?? {}), Number(body.updatedAtMs ?? Date.now()))
      .run();
    return jsonResponse({ ok: true });
  }

  if (request.method === 'GET' && url.pathname === '/api/polity/actions') {
    const targetGuild = url.searchParams.get('guildId') || resolveDefaultGuildId(env);
    const since = Number(url.searchParams.get('since') || 0);
    const { results } = await env.LAWS.prepare(
      `SELECT * FROM polity_signed_web_actions WHERE guild_id = ?1 AND timestamp_ms > ?2 ORDER BY timestamp_ms ASC LIMIT 200`,
    )
      .bind(targetGuild, since)
      .all<Record<string, unknown>>();
    return jsonResponse({
      actions: (results ?? []).map((r) => ({
        actionId: r.action_id,
        kind: r.kind,
        guildId: r.guild_id,
        actorUserId: r.actor_user_id,
        actorRoleIds: JSON.parse(String(r.actor_role_ids_json || '[]')),
        targetId: r.target_id,
        source: r.source,
        timestampMs: Number(r.timestamp_ms),
        data: JSON.parse(String(r.data_json || '{}')),
        signature: r.signature,
      })),
    });
  }

  return jsonResponse({ error: 'unknown polity api endpoint' }, 404);
}

export async function handlePolityNativeRequest(request: Request, env: PolityEnv, url: URL): Promise<Response> {
  // 1. Static CSP-strict assets & minimal monochrome favicon
  if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/favicon.ico') {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#111315"/><text x="16" y="22" text-anchor="middle" fill="#ffffff" font-family="system-ui,sans-serif" font-size="18" font-weight="700">S</text></svg>`;
    return new Response(svg, {
      headers: { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff' },
    });
  }
  if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/assets/polity.css') {
    return new Response(POLITY_CSS, {
      headers: { 'content-type': 'text/css; charset=utf-8', 'cache-control': 'public, max-age=300', 'x-content-type-options': 'nosniff' },
    });
  }
  if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/assets/polity.js') {
    return new Response(POLITY_CLIENT_JS, {
      headers: { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'public, max-age=300', 'x-content-type-options': 'nosniff' },
    });
  }

  // 2. Host Sync APIs (/api/polity/*)
  if (url.pathname.startsWith('/api/polity/')) {
    return handleHostSyncApi(request, env, url);
  }

  // 3. Root `/` -> native default guild console (replacing old v3.5 法令集 completely!)
  const defaultGuildId = resolveDefaultGuildId(env);
  if ((request.method === 'GET' || request.method === 'HEAD') && (url.pathname === '/' || url.pathname === '/polity')) {
    const qGuild = url.searchParams.get('guild');
    const target = qGuild && /^\d{16,22}$/.test(qGuild) ? qGuild : defaultGuildId;
    return redirectResponse(`/${target}`, 302);
  }

  // Backward-compatible redirects from `/<guildId>/polity/*` -> `/<guildId>/*`
  const oldPolityScoped = url.pathname.match(/^\/(\d{16,22})\/polity(\/.*)?$/);
  if (oldPolityScoped && request.method === 'GET') {
    const gid = oldPolityScoped[1]!;
    const tail = oldPolityScoped[2] || '';
    return redirectResponse(`/${gid}${tail}${url.search}`, 302);
  }

  // 4. Guild-scoped Native Console routes: `/<guildId>` or `/<guildId>/<subPath>`
  const match = url.pathname.match(/^\/(\d{16,22})(\/.*)?$/);
  if (!match) {
    return jsonResponse({ error: 'not found' }, 404);
  }
  const guildId = match[1]!;
  const subPath = (match[2] || '/').replace(/\/+$/, '') || '/';

  // 4a. Public JSON Search API (`/<guildId>/api/search?q=...`)
  if (request.method === 'GET' && subPath === '/api/search') {
    const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
    if (!q) return jsonResponse({ hits: [] });
    const hits: Array<{ kind: string; title: string; snippet: string; url: string }> = [];
    const { charter, modules } = await buildKernelMeta(env, guildId);

    for (const a of charter?.articles ?? []) {
      if (`第${a.article}条 ${a.title} ${a.text}`.toLowerCase().includes(q)) {
        hits.push({
          kind: '憲法',
          title: `憲法 第${a.article}条（${a.title}）`,
          snippet: a.text.slice(0, 140),
          url: `/${guildId}/code/constitution/charter.ts`,
        });
      }
    }
    for (const m of modules) {
      const r = m.ruleSpec;
      if (r && `${r.ruleCode} ${r.title} ${r.summary} ${r.prohibitedBehaviors.join(' ')} ${r.protectedBoundaries.join(' ')}`.toLowerCase().includes(q)) {
        hits.push({
          kind: 'サーバールール',
          title: `${r.ruleCode} ${r.title}`,
          snippet: r.summary,
          url: `/${guildId}/rules#${r.ruleCode}`,
        });
      } else if (`${m.domain} ${m.title} ${m.statuteSummary}`.toLowerCase().includes(q)) {
        hits.push({
          kind: '法モジュール',
          title: `${m.title} (${m.domain})`,
          snippet: m.statuteSummary,
          url: `/${guildId}/code/laws/${m.domain}/index.ts`,
        });
      }
    }
    const { results: codeHits } = await env.LAWS.prepare(
      `SELECT path, tier FROM polity_code_files WHERE guild_id = ?1 AND (LOWER(path) LIKE ?2 OR LOWER(content) LIKE ?2) LIMIT 8`,
    )
      .bind(guildId, `%${q}%`)
      .all<{ path: string; tier: string }>();
    for (const cf of codeHits ?? []) {
      hits.push({
        kind: 'コード',
        title: cf.path,
        snippet: `保護区分: ${cf.tier}`,
        url: `/${guildId}/code/${cf.path}`,
      });
    }
    const { results: propHits } = await env.LAWS.prepare(
      `SELECT proposal_id, title, summary, status FROM polity_proposals WHERE guild_id = ?1 AND (LOWER(title) LIKE ?2 OR LOWER(summary) LIKE ?2) ORDER BY created_at_ms DESC LIMIT 6`,
    )
      .bind(guildId, `%${q}%`)
      .all<{ proposal_id: string; title: string; summary: string; status: string }>();
    for (const pr of propHits ?? []) {
      hits.push({
        kind: `PR (${pr.status})`,
        title: pr.title,
        snippet: pr.summary.slice(0, 140),
        url: `/${guildId}/proposal/${encodeURIComponent(pr.proposal_id)}`,
      });
    }
    const { results: chronHits } = await env.LAWS.prepare(
      `SELECT doc_key, kind, title, content_md FROM polity_chronicles WHERE guild_id = ?1 AND (LOWER(title) LIKE ?2 OR LOWER(content_md) LIKE ?2) ORDER BY updated_at_ms DESC LIMIT 5`,
    )
      .bind(guildId, `%${q}%`)
      .all<{ doc_key: string; kind: string; title: string; content_md: string }>();
    for (const ch of chronHits ?? []) {
      hits.push({
        kind: `歴史 (${ch.kind})`,
        title: ch.title,
        snippet: ch.content_md.replace(/\s+/g, ' ').slice(0, 140),
        url: `/${guildId}/chronicle`,
      });
    }
    return jsonResponse({ hits: hits.slice(0, 20) });
  }

  // 4b. Public Audit Chain JSON API for Browser Web Crypto SHA-256 verification
  if (request.method === 'GET' && subPath === '/api/audit-chain') {
    const { results } = await env.LAWS.prepare(
      `SELECT seq, guild_id, created_at_ms, event_type, old_commit, new_commit, payload_json, prev_hash, entry_hash
       FROM polity_audit_chain ORDER BY seq ASC LIMIT 500`,
    ).all<AuditRow>();
    return jsonResponse({
      blocks: (results ?? []).map((b) => ({
        seq: Number(b.seq),
        guildId: b.guild_id,
        createdAtMs: Number(b.created_at_ms),
        eventType: b.event_type,
        oldCommit: b.old_commit,
        newCommit: b.new_commit,
        payload: JSON.parse(b.payload_json || '{}'),
        prevHash: b.prev_hash,
        entryHash: b.entry_hash,
      })),
    });
  }

  const session = await getAuthenticatedSession(request, env, guildId);

  // 4c. Authenticated Human POST Actions (strict CSRF Same-Origin + Discord OAuth + HMAC-SHA256)
  if (request.method === 'POST' && subPath === '/context') {
    if (!isSameOriginPost(request, url)) return jsonResponse({ error: 'invalid origin (CSRF check failed)' }, 403);
    if (!session) return redirectResponse(`/auth/login?g=${encodeURIComponent(guildId)}&next=${encodeURIComponent(`/${guildId}/context`)}`);
    const signingKey = env.POLITY_SIGNING_KEY;
    if (!signingKey) return jsonResponse({ error: 'POLITY_SIGNING_KEY not configured' }, 503);

    const form = await request.formData();
    const action = String(form.get('action') ?? 'save');
    const text = String(form.get('humanText') ?? '').trim().slice(0, 2000);
    const now = Date.now();
    const isDelete = action === 'delete' || text.length === 0;

    const signed = await signWebAction(
      {
        actionId: `web-ctx-${now}-${crypto.randomUUID().slice(0, 8)}`,
        kind: isDelete ? 'citizen_context_delete' : 'citizen_context_edit',
        guildId,
        actorUserId: session.uid,
        actorRoleIds: [],
        targetId: session.uid,
        source: 'web_oauth',
        timestampMs: now,
        data: isDelete ? {} : { text },
      },
      signingKey,
    );

    await env.LAWS.batch([
      env.LAWS.prepare(`
        INSERT INTO polity_signed_web_actions (action_id, kind, guild_id, actor_user_id, actor_role_ids_json, target_id, source, timestamp_ms, data_json, signature)
        VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)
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
      ),
      env.LAWS.prepare(`
        INSERT INTO polity_citizen_contexts (guild_id, user_id, human_text, auto_draft, max_chars, updated_at_ms)
        VALUES (?1,?2,?3,'',2000,?4)
        ON CONFLICT(guild_id, user_id) DO UPDATE SET
          human_text=excluded.human_text,
          auto_draft=CASE WHEN excluded.human_text='' THEN '' ELSE polity_citizen_contexts.auto_draft END,
          updated_at_ms=excluded.updated_at_ms
      `).bind(guildId, session.uid, isDelete ? '' : text, now),
    ]);
    return redirectResponse(`/${guildId}/context?saved=1`, 303);
  }

  const voteMatch = subPath.match(/^\/proposal\/([^/]+)\/vote$/);
  if (request.method === 'POST' && voteMatch) {
    if (!isSameOriginPost(request, url)) return jsonResponse({ error: 'invalid origin (CSRF check failed)' }, 403);
    const proposalId = decodeURIComponent(voteMatch[1]!);
    if (!session) return redirectResponse(`/auth/login?g=${encodeURIComponent(guildId)}&next=${encodeURIComponent(`/${guildId}/proposal/${proposalId}`)}`);
    const signingKey = env.POLITY_SIGNING_KEY;
    if (!signingKey) return jsonResponse({ error: 'POLITY_SIGNING_KEY not configured' }, 503);

    const obsMeta = await loadMeta<{ roleId?: string; userIds?: string[] }>(env, guildId, 'observers');
    const isObserver = Boolean(obsMeta?.userIds?.includes(session.uid));
    if (!isObserver) return jsonResponse({ error: 'Observer ロール保持者のみ投票できます。' }, 403);

    const form = await request.formData();
    const choice = String(form.get('choice') ?? '');
    if (!['approve', 'reject', 'rollback'].includes(choice)) return jsonResponse({ error: 'invalid choice' }, 400);
    const kind = choice === 'approve' ? 'observer_vote_approve' : choice === 'rollback' ? 'observer_rollback' : 'observer_vote_reject';
    const now = Date.now();

    const signed = await signWebAction(
      {
        actionId: `web-vote-${now}-${crypto.randomUUID().slice(0, 8)}`,
        kind,
        guildId,
        actorUserId: session.uid,
        actorRoleIds: obsMeta?.roleId ? [obsMeta.roleId] : [],
        targetId: proposalId,
        source: 'web_oauth',
        timestampMs: now,
        data: { choice },
      },
      signingKey,
    );
    await env.LAWS.prepare(`
      INSERT INTO polity_signed_web_actions (action_id, kind, guild_id, actor_user_id, actor_role_ids_json, target_id, source, timestamp_ms, data_json, signature)
      VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)
    `)
      .bind(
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
      )
      .run();
    return redirectResponse(`/${guildId}/proposal/${encodeURIComponent(proposalId)}`, 303);
  }

  const overrideMatch = subPath.match(/^\/proposal\/([^/]+)\/override$/);
  if (request.method === 'POST' && overrideMatch) {
    if (!isSameOriginPost(request, url)) return jsonResponse({ error: 'invalid origin (CSRF check failed)' }, 403);
    const proposalId = decodeURIComponent(overrideMatch[1]!);
    if (!session) return redirectResponse(`/auth/login?g=${encodeURIComponent(guildId)}&next=${encodeURIComponent(`/${guildId}/proposal/${proposalId}`)}`);
    const signingKey = env.POLITY_SIGNING_KEY;
    if (!signingKey) return jsonResponse({ error: 'POLITY_SIGNING_KEY not configured' }, 503);

    const form = await request.formData();
    const rawScore = Number(form.get('score') ?? 0);
    const score = Math.max(-2, Math.min(2, Math.round(Number.isFinite(rawScore) ? rawScore : 0)));
    const reason = String(form.get('reason') ?? '').trim().slice(0, 300);
    const now = Date.now();

    const signed = await signWebAction(
      {
        actionId: `web-ovr-${now}-${crypto.randomUUID().slice(0, 8)}`,
        kind: 'citizen_proposal_override',
        guildId,
        actorUserId: session.uid,
        actorRoleIds: [],
        targetId: proposalId,
        source: 'web_oauth',
        timestampMs: now,
        data: { score, reason },
      },
      signingKey,
    );
    await env.LAWS.batch([
      env.LAWS.prepare(`
        INSERT INTO polity_signed_web_actions (action_id, kind, guild_id, actor_user_id, actor_role_ids_json, target_id, source, timestamp_ms, data_json, signature)
        VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)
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
      ),
      env.LAWS.prepare(`
        INSERT INTO polity_proposal_citizen_evals (guild_id, proposal_id, user_id, score, reason, overridden_by_human, updated_at_ms)
        VALUES (?1,?2,?3,?4,?5,1,?6)
        ON CONFLICT(guild_id, proposal_id, user_id) DO UPDATE SET
          score=excluded.score, reason=excluded.reason, overridden_by_human=1, updated_at_ms=excluded.updated_at_ms
      `).bind(guildId, proposalId, session.uid, score, reason || '本人による直接評価上書き', now),
    ]);
    return redirectResponse(`/${guildId}/proposal/${encodeURIComponent(proposalId)}`, 303);
  }

  // 5. Render Native HTML Views
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return jsonResponse({ error: 'method not allowed' }, 405);
  }

  const { kernel, charter, modules, telemetry } = await buildKernelMeta(env, guildId);
  const page = (title: string, activeTab: ActiveTab, bodyHtml: string, status = 200) =>
    htmlResponse(
      renderPageShell({
        guildId,
        title,
        activeTab,
        bodyHtml,
        kernel,
        session,
        returnTo: url.pathname + url.search,
      }),
      status,
    );

  // Dashboard Overview (`/<guildId>`)
  if (subPath === '/') {
    const [propRes, codeCntRow, auditCntRow] = await Promise.all([
      env.LAWS.prepare(`SELECT * FROM polity_proposals WHERE guild_id = ?1 ORDER BY created_at_ms DESC LIMIT 6`)
        .bind(guildId)
        .all<ProposalRow>(),
      env.LAWS.prepare(`SELECT COUNT(*) AS c FROM polity_code_files WHERE guild_id = ?1`).bind(guildId).first<{ c: number }>(),
      env.LAWS.prepare(`SELECT COUNT(*) AS c FROM polity_audit_chain`).first<{ c: number }>(),
    ]);
    return page(
      '概要',
      'overview',
      renderDashboardView({
        guildId,
        charter,
        modules,
        telemetry,
        recentProposals: propRes.results ?? [],
        codeFileCount: Number(codeCntRow?.c ?? 0),
        auditCount: Number(auditCntRow?.c ?? 0),
      }),
    );
  }

  // Server Rules (`/<guildId>/rules`)
  if (subPath === '/rules') {
    return page('サーバールール', 'rules', renderRulesView({ guildId, modules, telemetry }));
  }

  // 2B Code Explorer (`/<guildId>/code` or `/<guildId>/code/<path>`)
  if (subPath === '/code' || subPath.startsWith('/code/')) {
    const requestedRaw = subPath.startsWith('/code/') ? decodeURIComponent(subPath.slice(6)) : '';
    if (requestedRaw) {
      const normalized = normalizeAllowedCodePath(requestedRaw);
      if (!normalized) {
        return page(
          '閲覧制限',
          'code',
          `<div class="narrow"><div class="page-head"><h1>閲覧できません</h1><p class="page-lead">公開対象は <code>constitution/**</code> および <code>laws/**</code> のみです。物理層（<code>host/**</code>）や非公開ファイルは閲覧できません。</p></div><a class="btn btn-secondary" href="/${guildId}/code">コード一覧へ戻る</a></div>`,
          403,
        );
      }
    }

    const { results: allFiles } = await env.LAWS.prepare(
      `SELECT path, commit_sha, tier, sha256, size_bytes, content, updated_at_ms
       FROM polity_code_files WHERE guild_id = ?1 ORDER BY path ASC`,
    )
      .bind(guildId)
      .all<CodeFileRow>();
    const files = allFiles ?? [];
    const targetPath = requestedRaw ? normalizeAllowedCodePath(requestedRaw) : 'constitution/charter.ts';
    const selectedFile = files.find((f) => f.path === targetPath) ?? (requestedRaw ? null : files[0] ?? null);
    if (requestedRaw && !selectedFile) {
      return page('見つかりません', 'code', `<div class="narrow"><div class="page-head"><h1>404</h1><p class="page-lead">該当のファイルは現在のスナップショットに存在しません。</p></div><a class="btn btn-secondary" href="/${guildId}/code">コード一覧へ戻る</a></div>`, 404);
    }

    let moduleMeta: LawModuleMeta | null = null;
    let pairedLawMd: string | null = null;
    let dependents: string[] = [];
    if (selectedFile?.path.startsWith('laws/')) {
      const parts = selectedFile.path.split('/');
      const domain = parts.length >= 3 ? `${parts[1]}/${parts[2]}` : '';
      moduleMeta = modules.find((m) => m.domain === domain) ?? null;
      const mdFile = files.find((f) => f.path === `laws/${domain}/LAW.md`);
      pairedLawMd = mdFile?.content ?? moduleMeta?.lawMd ?? null;
      dependents = modules.filter((m) => (m.dependsOn ?? []).includes(domain)).map((m) => m.domain);
    }

    return page(
      selectedFile ? selectedFile.path : '憲法・法コード',
      'code',
      renderCodeExplorerView({ guildId, files, selectedFile, pairedLawMd, moduleMeta, dependents }),
    );
  }

  // Proposals List (`/<guildId>/proposals`)
  if (subPath === '/proposals') {
    const { results } = await env.LAWS.prepare(
      `SELECT * FROM polity_proposals WHERE guild_id = ?1 ORDER BY created_at_ms DESC LIMIT 50`,
    )
      .bind(guildId)
      .all<ProposalRow>();
    return page('改正', 'proposals', renderProposalsListView({ guildId, proposals: results ?? [] }));
  }

  // Proposal Detail (`/<guildId>/proposal/<id>`)
  const propDetail = subPath.match(/^\/proposal\/([^/]+)$/);
  if (propDetail) {
    const proposalId = decodeURIComponent(propDetail[1]!);
    const proposal = await env.LAWS.prepare(`SELECT * FROM polity_proposals WHERE guild_id = ?1 AND proposal_id = ?2`)
      .bind(guildId, proposalId)
      .first<ProposalRow>();
    if (!proposal) {
      return page('見つかりません', 'proposals', '<div class="narrow"><div class="page-head"><h1>404</h1><p class="page-lead">指定された改正案は存在しません。</p></div></div>', 404);
    }
    const [obsMeta, myEval] = await Promise.all([
      loadMeta<{ roleId?: string; userIds?: string[] }>(env, guildId, 'observers'),
      session
        ? env.LAWS.prepare(
            `SELECT proposal_id, score, reason, overridden_by_human, updated_at_ms
             FROM polity_proposal_citizen_evals WHERE guild_id = ?1 AND proposal_id = ?2 AND user_id = ?3`,
          )
            .bind(guildId, proposalId, session.uid)
            .first<CitizenEvalRow>()
        : Promise.resolve(null),
    ]);
    const isObserver = Boolean(session && obsMeta?.userIds?.includes(session.uid));
    return page(
      proposal.title,
      'proposals',
      renderProposalDetailView({ guildId, proposal, session, isObserver, myEval, returnTo: url.pathname }),
    );
  }

  // Context Democracy Console (`/<guildId>/context`)
  if (subPath === '/context') {
    const [ctxRow, myEvalsRes] = session
      ? await Promise.all([
          env.LAWS.prepare(`SELECT human_text, auto_draft, max_chars, updated_at_ms FROM polity_citizen_contexts WHERE guild_id = ?1 AND user_id = ?2`)
            .bind(guildId, session.uid)
            .first<{ human_text: string; auto_draft: string; max_chars: number; updated_at_ms: number }>(),
          env.LAWS.prepare(`
            SELECT e.proposal_id, e.score, e.reason, e.overridden_by_human, e.updated_at_ms, p.title AS proposal_title
            FROM polity_proposal_citizen_evals e
            LEFT JOIN polity_proposals p ON p.guild_id = e.guild_id AND p.proposal_id = e.proposal_id
            WHERE e.guild_id = ?1 AND e.user_id = ?2
            ORDER BY e.updated_at_ms DESC LIMIT 20
          `)
            .bind(guildId, session.uid)
            .all<CitizenEvalRow>(),
        ])
      : [null, { results: [] }];
    return page(
      'コンテキスト',
      'context',
      renderContextConsoleView({
        guildId,
        session,
        row: ctxRow,
        myEvals: myEvalsRes.results ?? [],
        telemetry,
        saved: url.searchParams.get('saved') === '1',
        returnTo: url.pathname,
      }),
    );
  }

  // Chronicle Observatory (`/<guildId>/chronicle`)
  if (subPath === '/chronicle') {
    const { results } = await env.LAWS.prepare(
      `SELECT doc_key, kind, title, content_md, version, updated_at_ms
       FROM polity_chronicles WHERE guild_id = ?1 ORDER BY updated_at_ms DESC LIMIT 40`,
    )
      .bind(guildId)
      .all<ChronicleRow>();
    return page('歴史', 'chronicle', renderChronicleView({ guildId, docs: results ?? [] }));
  }

  // Cryptographic Audit Chain (`/<guildId>/audit`)
  if (subPath === '/audit') {
    const { results } = await env.LAWS.prepare(
      `SELECT seq, guild_id, created_at_ms, event_type, old_commit, new_commit, payload_json, prev_hash, entry_hash
       FROM polity_audit_chain ORDER BY seq DESC LIMIT 100`,
    ).all<AuditRow>();
    return page('監査', 'audit', renderAuditView({ guildId, blocks: results ?? [] }));
  }

  return page('見つかりません', 'overview', '<div class="narrow"><div class="page-head"><h1>404</h1><p class="page-lead">指定されたページは存在しません。</p></div></div>', 404);
}
