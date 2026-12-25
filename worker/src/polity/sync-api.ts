import {
  isHostApiAuthorized,
  jsonResponse,
  normalizeAllowedCodePath,
  resolveDefaultGuildId,
  safeJsonParse,
  type PolityEnv,
} from './security.ts';

/**
 * Authenticated Host <-> Cloudflare Worker Sync API (`worker/src/polity/sync-api.ts`).
 * Keeps `router.ts` focused cleanly on public Web UI & Discord OAuth human POST endpoints.
 */

export async function handleHostSyncApi(request: Request, env: PolityEnv, url: URL): Promise<Response> {
  if (!isHostApiAuthorized(request, env)) {
    return jsonResponse({ error: 'unauthorized' }, 401);
  }
  try {
    return await handleHostSyncApiInner(request, env, url);
  } catch (err) {
    if (err instanceof SyntaxError) return jsonResponse({ error: 'invalid json payload' }, 400);
    return jsonResponse({ error: err instanceof Error ? err.message : 'internal error' }, 500);
  }
}

async function handleHostSyncApiInner(request: Request, env: PolityEnv, url: URL): Promise<Response> {
  if (request.method === 'PUT' && url.pathname === '/api/polity/proposal') {
    const body = (await request.json()) as Record<string, unknown>;
    const hasSocialScore =
      body.socialScore && typeof body.socialScore === 'object' && Object.keys(body.socialScore as Record<string, unknown>).length > 0;
    const hasTally = body.tally && typeof body.tally === 'object' && Object.keys(body.tally as Record<string, unknown>).length > 0;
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
        court_notes=excluded.court_notes,
        social_score_json=CASE WHEN ?19 = 1 THEN excluded.social_score_json ELSE polity_proposals.social_score_json END,
        tally_json=CASE WHEN ?20 = 1 THEN excluded.tally_json ELSE polity_proposals.tally_json END,
        updated_at_ms=excluded.updated_at_ms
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
        hasSocialScore ? 1 : 0,
        hasTally ? 1 : 0,
      )
      .run();
    return jsonResponse({ ok: true });
  }

  if (request.method === 'PUT' && url.pathname === '/api/polity/proposal-evals') {
    const body = (await request.json()) as {
      guildId?: string;
      proposalId?: string;
      entries?: Array<{
        userId: string;
        relevant?: boolean;
        approvalPct?: number | null;
        score?: number;
        reason: string;
        updatedAtMs?: number;
      }>;
    };
    const guildId = String(body.guildId ?? '');
    const proposalId = String(body.proposalId ?? '');
    const entries = Array.isArray(body.entries) ? body.entries : [];
    const now = Date.now();
    if (guildId && proposalId && entries.length > 0) {
      for (let i = 0; i < entries.length; i += 50) {
        const chunk = entries.slice(i, i + 50);
        await env.LAWS.batch(
          chunk.map((e) => {
            const entryTs = Number.isFinite(Number(e.updatedAtMs)) && Number(e.updatedAtMs) > 0 ? Number(e.updatedAtMs) : now;
            let storedPct = -1;
            if (e.relevant === false || e.approvalPct === null) {
              storedPct = -1;
            } else if (typeof e.approvalPct === 'number' && Number.isFinite(e.approvalPct)) {
              storedPct = Math.round(Math.max(0, Math.min(100, e.approvalPct)) * 10) / 10;
            } else if (typeof e.score === 'number' && Number.isFinite(e.score)) {
              storedPct = e.score < 0 ? -1 : Math.round(Math.max(0, Math.min(100, e.score)) * 10) / 10;
            }
            return env.LAWS.prepare(`
              INSERT INTO polity_proposal_citizen_evals (guild_id, proposal_id, user_id, score, reason, overridden_by_human, updated_at_ms)
              VALUES (?1,?2,?3,?4,?5,0,?6)
              ON CONFLICT(guild_id, proposal_id, user_id) DO UPDATE SET
                score=excluded.score, reason=excluded.reason,
                overridden_by_human=0, updated_at_ms=excluded.updated_at_ms
              WHERE excluded.updated_at_ms >= polity_proposal_citizen_evals.updated_at_ms
            `).bind(guildId, proposalId, String(e.userId), storedPct, String(e.reason ?? '').slice(0, 300), entryTs);
          }),
        );
      }
    }
    return jsonResponse({ ok: true, synced: entries.length });
  }

  if (request.method === 'PUT' && url.pathname === '/api/polity/code-snapshot') {
    const body = (await request.json()) as {
      guildId?: string;
      commitSha?: string;
      files?: Array<{ path: string; tier: string; sha256: string; sizeBytes: number; content: string }>;
      updatedAtMs?: number;
      finalize?: boolean;
    };
    const guildId = String(body.guildId ?? '');
    const commitSha = String(body.commitSha ?? 'genesis');
    const hasExplicitSyncTs = Number.isFinite(Number(body.updatedAtMs)) && Number(body.updatedAtMs) > 0;
    const syncTs = hasExplicitSyncTs ? Number(body.updatedAtMs) : Date.now();
    const shouldFinalize = body.finalize !== false;
    const files = Array.isArray(body.files) ? body.files : [];
    const allowed = files
      .map((f) => ({ ...f, normalized: normalizeAllowedCodePath(f.path) }))
      .filter((f): f is typeof f & { normalized: string } => Boolean(f.normalized));

    for (let i = 0; i < allowed.length; i += 25) {
      const chunk = allowed.slice(i, i + 25);
      await env.LAWS.batch(
        chunk.map((f) =>
          env.LAWS.prepare(`
            INSERT INTO polity_code_files (guild_id, path, commit_sha, tier, sha256, size_bytes, content, updated_at_ms)
            VALUES (?1,?2,?3,?4,?5,?6,?7,?8)
            ON CONFLICT(guild_id, path) DO UPDATE SET
              commit_sha=excluded.commit_sha, tier=excluded.tier, sha256=excluded.sha256,
              size_bytes=excluded.size_bytes, content=excluded.content, updated_at_ms=excluded.updated_at_ms
          `).bind(guildId, f.normalized, commitSha, String(f.tier ?? 'ordinary'), String(f.sha256 ?? ''), Number(f.sizeBytes ?? 0), String(f.content ?? ''), syncTs),
        ),
      );
    }
    // Prune stale files when finalizing a batch, including when the final chunk had 0 allowed files
    // (as long as an explicit multi-chunk finalize timestamp was supplied so empty requests cannot wipe D1).
    if (shouldFinalize && (allowed.length > 0 || (body.finalize === true && hasExplicitSyncTs))) {
      await env.LAWS.prepare(`DELETE FROM polity_code_files WHERE guild_id = ?1 AND updated_at_ms < ?2`).bind(guildId, syncTs).run();
    }
    return jsonResponse({ ok: true, syncedFiles: allowed.length, finalized: shouldFinalize });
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

  if (request.method === 'PUT' && url.pathname === '/api/polity/audit-batch') {
    const body = (await request.json()) as { blocks?: Array<Record<string, unknown>> };
    const blocks = Array.isArray(body.blocks) ? body.blocks.slice(0, 100) : [];
    if (blocks.length > 0) {
      await env.LAWS.batch(
        blocks.map((b) =>
          env.LAWS.prepare(`
            INSERT OR IGNORE INTO polity_audit_chain (
              seq, guild_id, created_at_ms, event_type, old_commit, new_commit, payload_json, prev_hash, entry_hash
            ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)
          `).bind(
            Number(b.seq),
            b.guildId ? String(b.guildId) : null,
            Number(b.createdAtMs ?? Date.now()),
            String(b.eventType),
            b.oldCommit ? String(b.oldCommit) : null,
            b.newCommit ? String(b.newCommit) : null,
            JSON.stringify(b.payload ?? {}),
            String(b.prevHash),
            String(b.entryHash),
          ),
        ),
      );
    }
    return jsonResponse({ ok: true, synced: blocks.length });
  }

  if (request.method === 'PUT' && url.pathname === '/api/polity/context') {
    const body = (await request.json()) as Record<string, unknown>;
    const humanText = String(body.humanText ?? '');
    const autoDraft = String(body.autoDraft ?? '');
    const effectiveText =
      typeof body.effectiveText === 'string'
        ? body.effectiveText
        : humanText.trim().length > 0
          ? humanText
          : autoDraft;
    const autoUpdateEnabled = body.autoUpdateEnabled === false || body.autoUpdateEnabled === 0 ? 0 : 1;
    await env.LAWS.prepare(`
      INSERT INTO polity_citizen_contexts (guild_id, user_id, human_text, auto_draft, effective_text, auto_update_enabled, max_chars, updated_at_ms)
      VALUES (?1,?2,?3,?4,?5,?6,?7,?8)
      ON CONFLICT(guild_id, user_id) DO UPDATE SET
        human_text=excluded.human_text, auto_draft=excluded.auto_draft,
        effective_text=excluded.effective_text, auto_update_enabled=excluded.auto_update_enabled,
        max_chars=excluded.max_chars, updated_at_ms=excluded.updated_at_ms
      WHERE excluded.updated_at_ms >= polity_citizen_contexts.updated_at_ms
    `)
      .bind(
        String(body.guildId),
        String(body.userId),
        humanText,
        autoDraft,
        effectiveText,
        autoUpdateEnabled,
        Number(body.maxChars ?? 2000),
        Number(body.updatedAtMs ?? Date.now()),
      )
      .run();
    return jsonResponse({ ok: true });
  }

  if (request.method === 'PUT' && url.pathname === '/api/polity/police-case') {
    const body = (await request.json()) as Record<string, unknown>;
    const guildId = String(body.guildId ?? '');
    const caseId = String(body.caseId ?? '');
    if (!guildId || !caseId) return jsonResponse({ error: 'missing guildId or caseId' }, 400);
    await env.LAWS.prepare(`
      INSERT INTO polity_police_cases (
        guild_id, case_id, rule_id, target_user_id, status, severity,
        evidence_summary, defense_text, verdict_reason,
        active_sanction_summary, active_sanction_expires_at_ms, created_at_ms, updated_at_ms
      ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)
      ON CONFLICT(guild_id, case_id) DO UPDATE SET
        rule_id=excluded.rule_id,
        status=excluded.status,
        severity=excluded.severity,
        evidence_summary=excluded.evidence_summary,
        defense_text=COALESCE(excluded.defense_text, polity_police_cases.defense_text),
        verdict_reason=excluded.verdict_reason,
        active_sanction_summary=excluded.active_sanction_summary,
        active_sanction_expires_at_ms=excluded.active_sanction_expires_at_ms,
        updated_at_ms=excluded.updated_at_ms
      WHERE excluded.updated_at_ms >= polity_police_cases.updated_at_ms
    `)
      .bind(
        guildId,
        caseId,
        String(body.ruleId ?? ''),
        String(body.targetUserId ?? ''),
        String(body.status ?? 'sanctioned'),
        String(body.severity ?? 'medium'),
        String(body.evidenceSummary ?? '').slice(0, 1000),
        body.defenseText != null ? String(body.defenseText).slice(0, 2000) : null,
        String(body.verdictReason ?? '').slice(0, 500),
        String(body.activeSanctionSummary ?? '').slice(0, 300),
        typeof body.activeSanctionExpiresAtMs === 'number' && Number.isFinite(body.activeSanctionExpiresAtMs)
          ? Number(body.activeSanctionExpiresAtMs)
          : null,
        Number(body.createdAtMs ?? Date.now()),
        Number(body.updatedAtMs ?? Date.now()),
      )
      .run();
    return jsonResponse({ ok: true });
  }

  if (request.method === 'PUT' && url.pathname === '/api/polity/executive-run') {
    const body = (await request.json()) as Record<string, unknown>;
    await env.LAWS.prepare(`
      INSERT INTO polity_executive_runs (
        guild_id, run_id, trigger_id, trigger_reason, status, summary,
        actions_json, initiated_proposal_id, veto_tally_json, started_at_ms, finished_at_ms
      ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)
      ON CONFLICT(guild_id, run_id) DO UPDATE SET
        status=excluded.status, summary=excluded.summary, actions_json=excluded.actions_json,
        initiated_proposal_id=excluded.initiated_proposal_id, veto_tally_json=excluded.veto_tally_json,
        finished_at_ms=excluded.finished_at_ms
    `)
      .bind(
        String(body.guildId),
        String(body.runId),
        String(body.triggerId ?? ''),
        String(body.triggerReason ?? ''),
        String(body.status ?? 'completed'),
        String(body.summary ?? ''),
        JSON.stringify(body.actions ?? []),
        body.initiatedProposalId ? String(body.initiatedProposalId) : null,
        JSON.stringify(body.vetoTally ?? { approve: 0, reject: 0 }),
        Number(body.startedAtMs ?? Date.now()),
        body.finishedAtMs ? Number(body.finishedAtMs) : null,
      )
      .run();
    return jsonResponse({ ok: true });
  }

  if (request.method === 'PUT' && url.pathname === '/api/polity/meta') {
    const body = (await request.json()) as Record<string, unknown>;
    const guildId = String(body.guildId);
    const key = String(body.key);
    await env.LAWS.prepare(`
      INSERT INTO polity_meta (guild_id, meta_key, value_json, updated_at_ms)
      VALUES (?1,?2,?3,?4)
      ON CONFLICT(guild_id, meta_key) DO UPDATE SET
        value_json=excluded.value_json, updated_at_ms=excluded.updated_at_ms
    `)
      .bind(guildId, key, JSON.stringify(body.value ?? {}), Number(body.updatedAtMs ?? Date.now()))
      .run();
    // Opportunistically prune Web action queue rows older than 30 days so D1 never grows unboundedly.
    if (key === 'charter' && guildId) {
      await env.LAWS.prepare(`DELETE FROM polity_signed_web_actions WHERE guild_id = ?1 AND timestamp_ms < ?2`)
        .bind(guildId, Date.now() - 30 * 24 * 60 * 60_000)
        .run()
        .catch(() => {});
    }
    return jsonResponse({ ok: true });
  }

  if (request.method === 'GET' && url.pathname === '/api/polity/actions') {
    const targetGuild = url.searchParams.get('guildId') || resolveDefaultGuildId(env);
    const since = Number(url.searchParams.get('since') || 0);
    const { results } = await env.LAWS.prepare(
      `SELECT * FROM polity_signed_web_actions WHERE guild_id = ?1 AND timestamp_ms > ?2 ORDER BY timestamp_ms ASC, action_id ASC LIMIT 200`,
    )
      .bind(targetGuild, since)
      .all<Record<string, unknown>>();
    return jsonResponse({
      actions: (results ?? []).map((r) => ({
        actionId: r.action_id,
        kind: r.kind,
        guildId: r.guild_id,
        actorUserId: r.actor_user_id,
        actorRoleIds: safeJsonParse<string[]>(String(r.actor_role_ids_json || '[]'), []),
        targetId: r.target_id,
        source: r.source,
        timestampMs: Number(r.timestamp_ms),
        data: safeJsonParse<Record<string, unknown>>(String(r.data_json || '{}'), {}),
        signature: r.signature,
      })),
    });
  }

  return jsonResponse({ error: 'unknown polity api endpoint' }, 404);
}
