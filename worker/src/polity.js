import { readCookie, verifySession } from './wiki/auth.ts';

function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function htmlPage(title, body, guildId) {
  const base = guildId ? `/${esc(guildId)}/polity` : '/polity';
  const nav = guildId
    ? `<nav class="nav">
        <a href="${base}">憲法・概要</a>
        <a href="${base}/proposals">改正パッチ (Git diff)</a>
        <a href="${base}/context">自分のコンテキスト枠 C(u)</a>
        <a href="${base}/chronicle">全ログ歴史・白書</a>
        <a href="${base}/audit">監査ハッシュ連鎖</a>
        <a href="/?guild=${esc(guildId)}">法令集</a>
      </nav>`
    : '';
  return new Response(
    `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${esc(title)} - Sakana Polity OS</title>
    <style>
      body{font-family:system-ui,-apple-system,sans-serif;max-width:980px;margin:0 auto;padding:20px;background:#0f1117;color:#e6edf3;line-height:1.6}
      a{color:#58a6ff;text-decoration:none}a:hover{text-decoration:underline}
      .nav{display:flex;gap:14px;flex-wrap:wrap;padding:10px 0 18px;border-bottom:1px solid #30363d;margin-bottom:20px}
      .card{background:#161b22;border:1px solid #30363d;border-radius:8px;padding:16px;margin-bottom:14px}
      .badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:12px;background:#21262d;border:1px solid #30363d;margin-right:6px}
      .tier-constitutional{border-color:#f85149;color:#ff7b72}
      .tier-restricted{border-color:#d29922;color:#e3b341}
      .tier-ordinary{border-color:#3fb950;color:#56d364}
      pre.diff{background:#0d1117;border:1px solid #30363d;border-radius:6px;padding:12px;overflow-x:auto;font-size:12.5px;line-height:1.45}
      .diff-add{color:#56d364}.diff-del{color:#ff7b72}.diff-hunk{color:#79c0ff}
      textarea{width:100%;min-height:220px;background:#0d1117;color:#e6edf3;border:1px solid #30363d;border-radius:6px;padding:10px;font-family:inherit;font-size:14px;box-sizing:border-box}
      button{background:#238636;color:#fff;border:0;border-radius:6px;padding:8px 14px;cursor:pointer;font-size:14px;margin-right:8px}
      button.danger{background:#da3633}button.secondary{background:#30363d}
      .muted{color:#8b949e;font-size:13px}
      code{background:#21262d;padding:2px 5px;border-radius:4px;font-size:12.5px}
    </style></head><body>${nav}${body}</body></html>`,
    { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } },
  );
}

function renderDiffHtml(diffText) {
  const lines = String(diffText || '(差分なし)').split('\n');
  return lines
    .map((line) => {
      if (line.startsWith('+') && !line.startsWith('+++')) return `<span class="diff-add">${esc(line)}</span>`;
      if (line.startsWith('-') && !line.startsWith('---')) return `<span class="diff-del">${esc(line)}</span>`;
      if (line.startsWith('@@') || line.startsWith('diff --git')) return `<span class="diff-hunk">${esc(line)}</span>`;
      return esc(line);
    })
    .join('\n');
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

async function signWebAction(payload, signingKey) {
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

async function getAuthenticatedSession(request, env, guildId) {
  const secret = env.SESSION_SECRET || env.MEMORY_SESSION_SECRET || env.POLITY_SIGNING_KEY;
  if (!secret || !guildId) return null;
  const cookie = readCookie(request, `sk_session_${guildId}`);
  if (!cookie) return null;
  return verifySession(cookie, secret, Date.now());
}

export async function handlePolityRequest(request, env, url, { guildId, polityPath, isAuthorized }) {
  const path = polityPath || url.pathname;
  // --- Host Sync APIs (/api/polity/*) ---
  if (path.startsWith('/api/polity/')) {
    if (!isAuthorized) return json({ error: 'unauthorized' }, 401);

    if (request.method === 'PUT' && url.pathname === '/api/polity/proposal') {
      const body = await request.json();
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
      `).bind(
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
      ).run();
      return json({ ok: true });
    }

    if (request.method === 'PUT' && url.pathname === '/api/polity/chronicle') {
      const body = await request.json();
      await env.LAWS.prepare(`
        INSERT INTO polity_chronicles (guild_id, doc_key, kind, title, content_md, version, updated_at_ms)
        VALUES (?1,?2,?3,?4,?5,?6,?7)
        ON CONFLICT(guild_id, doc_key) DO UPDATE SET
          kind=excluded.kind, title=excluded.title, content_md=excluded.content_md,
          version=excluded.version, updated_at_ms=excluded.updated_at_ms
      `).bind(
        String(body.guildId),
        String(body.docKey),
        String(body.kind ?? 'chronicle'),
        String(body.title ?? ''),
        String(body.contentMd ?? ''),
        Number(body.version ?? 1),
        Number(body.updatedAtMs ?? Date.now()),
      ).run();
      return json({ ok: true });
    }

    if (request.method === 'PUT' && url.pathname === '/api/polity/audit') {
      const body = await request.json();
      await env.LAWS.prepare(`
        INSERT OR IGNORE INTO polity_audit_chain (
          seq, guild_id, created_at_ms, event_type, old_commit, new_commit, payload_json, prev_hash, entry_hash
        ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)
      `).bind(
        Number(body.seq),
        body.guildId ? String(body.guildId) : null,
        Number(body.createdAtMs ?? Date.now()),
        String(body.eventType),
        body.oldCommit ? String(body.oldCommit) : null,
        body.newCommit ? String(body.newCommit) : null,
        JSON.stringify(body.payload ?? {}),
        String(body.prevHash),
        String(body.entryHash),
      ).run();
      return json({ ok: true });
    }

    if (request.method === 'PUT' && url.pathname === '/api/polity/context') {
      const body = await request.json();
      await env.LAWS.prepare(`
        INSERT INTO polity_citizen_contexts (guild_id, user_id, human_text, auto_draft, max_chars, updated_at_ms)
        VALUES (?1,?2,?3,?4,?5,?6)
        ON CONFLICT(guild_id, user_id) DO UPDATE SET
          human_text=excluded.human_text, auto_draft=excluded.auto_draft,
          max_chars=excluded.max_chars, updated_at_ms=excluded.updated_at_ms
      `).bind(
        String(body.guildId),
        String(body.userId),
        String(body.humanText ?? ''),
        String(body.autoDraft ?? ''),
        Number(body.maxChars ?? 2000),
        Number(body.updatedAtMs ?? Date.now()),
      ).run();
      return json({ ok: true });
    }

    if (request.method === 'PUT' && url.pathname === '/api/polity/meta') {
      const body = await request.json();
      await env.LAWS.prepare(`
        INSERT INTO polity_meta (guild_id, meta_key, value_json, updated_at_ms)
        VALUES (?1,?2,?3,?4)
        ON CONFLICT(guild_id, meta_key) DO UPDATE SET
          value_json=excluded.value_json, updated_at_ms=excluded.updated_at_ms
      `).bind(
        String(body.guildId),
        String(body.key),
        JSON.stringify(body.value ?? {}),
        Number(body.updatedAtMs ?? Date.now()),
      ).run();
      return json({ ok: true });
    }

    if (request.method === 'GET' && url.pathname === '/api/polity/actions') {
      const targetGuild = url.searchParams.get('guildId') || guildId;
      const since = Number(url.searchParams.get('since') || 0);
      const { results } = await env.LAWS.prepare(
        `SELECT * FROM polity_signed_web_actions WHERE guild_id = ?1 AND timestamp_ms > ?2 ORDER BY timestamp_ms ASC LIMIT 200`,
      ).bind(targetGuild, since).all();
      return json({
        actions: (results ?? []).map((r) => ({
          actionId: r.action_id,
          kind: r.kind,
          guildId: r.guild_id,
          actorUserId: r.actor_user_id,
          actorRoleIds: JSON.parse(r.actor_role_ids_json || '[]'),
          targetId: r.target_id,
          source: r.source,
          timestampMs: Number(r.timestamp_ms),
          data: JSON.parse(r.data_json || '{}'),
          signature: r.signature,
        })),
      });
    }

    return json({ error: 'unknown polity api endpoint' }, 404);
  }

  // --- Public & Authenticated Human UI (/polity* or /<guildId>/polity*) ---
  if (!path.startsWith('/polity')) return null;
  if (!guildId) return htmlPage('Guild Required', '<p>guild パラメータを指定してください。</p>', '');
  const basePath = `/${guildId}/polity`;

  if (request.method === 'GET' && path === '/polity') {
    const [{ results: proposals }, { results: docs }, charterRow, lawsRow] = await Promise.all([
      env.LAWS.prepare(`SELECT proposal_id, tier, status, title, created_at_ms FROM polity_proposals WHERE guild_id=?1 ORDER BY created_at_ms DESC LIMIT 10`).bind(guildId).all(),
      env.LAWS.prepare(`SELECT doc_key, title, version, updated_at_ms FROM polity_chronicles WHERE guild_id=?1 ORDER BY updated_at_ms DESC LIMIT 5`).bind(guildId).all(),
      env.LAWS.prepare(`SELECT value_json FROM polity_meta WHERE guild_id=?1 AND meta_key='charter'`).bind(guildId).first().catch(() => null),
      env.LAWS.prepare(`SELECT value_json FROM polity_meta WHERE guild_id=?1 AND meta_key='laws'`).bind(guildId).first().catch(() => null),
    ]);
    const charterData = charterRow?.value_json ? JSON.parse(charterRow.value_json) : null;
    const lawsData = lawsRow?.value_json ? JSON.parse(lawsRow.value_json) : null;
    const propHtml = (proposals ?? []).length
      ? proposals.map((p) => `<div class="card"><span class="badge tier-${esc(p.tier)}">${esc(p.tier)}</span><span class="badge">${esc(p.status)}</span> <a href="${basePath}/proposal/${encodeURIComponent(p.proposal_id)}"><strong>${esc(p.title)}</strong></a></div>`).join('')
      : '<p class="muted">まだ改正パッチはありません。</p>';
    const docHtml = (docs ?? []).length
      ? docs.map((d) => `<li><a href="${basePath}/chronicle#${esc(d.doc_key)}">${esc(d.title)}</a> <span class="muted">(v${esc(d.version)})</span></li>`).join('')
      : '<li class="muted">歴史文書はまだありません。</li>';
    const lawsHtml = Array.isArray(lawsData?.modules) && lawsData.modules.length
      ? lawsData.modules.map((m) => `<li><code>${esc(m.domain)}</code> (${esc(m.category)}) — ${esc(m.title)} <span class="muted">v${esc(m.version)}</span></li>`).join('')
      : '<li class="muted">起動同期待ち</li>';
    return htmlPage(
      'Polity OS 概要',
      `<h1>Sakana Polity OS</h1>
      <p class="muted">法 ＝ 決定論的コード × 正本AIの重み W。方向性は全市民の1人1枠コンテキスト <code>C(u)</code>、ブレーキは Observer 多数決（無投票可決）で運用されます。</p>
      ${charterData?.markdown ? `<div class="card"><h2>現行憲法 (${esc(charterData.version ?? '')})</h2><pre class="diff" style="white-space:pre-wrap">${esc(charterData.markdown)}</pre></div>` : ''}
      <h2>有効な法モジュール群</h2><div class="card"><ul>${lawsHtml}</ul></div>
      <h2>最新の改正パッチ (Git diff)</h2>${propHtml}
      <h2>全ログ歴史・白書</h2><ul>${docHtml}</ul>`,
      guildId,
    );
  }

  if (request.method === 'GET' && path === '/polity/proposals') {
    const { results } = await env.LAWS.prepare(
      `SELECT * FROM polity_proposals WHERE guild_id=?1 ORDER BY created_at_ms DESC LIMIT 50`,
    ).bind(guildId).all();
    const cards = (results ?? []).map((p) => {
      const files = JSON.parse(p.changed_files_json || '[]');
      const tally = JSON.parse(p.tally_json || '{}');
      return `<div class="card">
        <div><span class="badge tier-${esc(p.tier)}">${esc(p.tier)}</span><span class="badge">${esc(p.status)}</span>
        <span class="muted">賛成 ${esc(tally.approve ?? 0)} / 反対 ${esc(tally.reject ?? 0)}</span></div>
        <h3><a href="${basePath}/proposal/${encodeURIComponent(p.proposal_id)}">${esc(p.title)}</a></h3>
        <p>${esc(p.summary)}</p>
        <p class="muted">変更ファイル (${files.length}): ${files.slice(0, 6).map((f) => `<code>${esc(f)}</code>`).join(' ')}</p>
      </div>`;
    }).join('');
    return htmlPage('改正パッチ一覧', `<h1>改正パッチ一覧 (Git diff)</h1>${cards || '<p class="muted">該当なし</p>'}`, guildId);
  }

  const propMatch = path.match(/^\/polity\/proposal\/([^/]+)$/);
  if (propMatch && request.method === 'GET') {
    const proposalId = decodeURIComponent(propMatch[1]);
    const p = await env.LAWS.prepare(
      `SELECT * FROM polity_proposals WHERE guild_id=?1 AND proposal_id=?2`,
    ).bind(guildId, proposalId).first();
    if (!p) return htmlPage('見つかりません', '<p>そのパッチは存在しません。</p>', guildId);
    const tally = JSON.parse(p.tally_json || '{}');
    const social = JSON.parse(p.social_score_json || '{}');
    const session = await getAuthenticatedSession(request, env, guildId);
    const loginHref = `/auth/login?guild=${encodeURIComponent(guildId)}&next=${encodeURIComponent(`${basePath}/proposal/${encodeURIComponent(proposalId)}`)}`;
    const voteForm = session
      ? `<form method="POST" action="${basePath}/proposal/${encodeURIComponent(proposalId)}/vote" class="card">
          <strong>Observer 投票（ログイン中: ${esc(session.name)}）</strong>
          <p class="muted">単純多数決（反対 &gt; 賛成 で不成立／事後ロールバック。誰も投票しなければ可決）</p>
          <button name="choice" value="approve">賛成 / 維持</button>
          <button name="choice" value="reject" class="danger">反対 / 拒否</button>
          <button name="choice" value="rollback" class="danger">事後ロールバック要求</button>
        </form>`
      : `<div class="card muted">Observer 投票・ロールバックは Discord 上のボタン、または <a href="${loginHref}">Discord OAuth ログイン</a> 後にここからも実行できます。</div>`;

    return htmlPage(
      p.title,
      `<h1>${esc(p.title)}</h1>
      <div><span class="badge tier-${esc(p.tier)}">${esc(p.tier)}</span><span class="badge">${esc(p.status)}</span>
      <span class="badge">テスト: ${p.test_passed ? 'PASS' : 'FAIL'}</span>
      <span class="badge">審査: ${p.court_approved ? '承認' : '未承認/却下'}</span></div>
      <p>${esc(p.summary)}</p>
      <div class="card"><strong>Observer 集計</strong>: 賛成 ${esc(tally.approve ?? 0)} / 反対 ${esc(tally.reject ?? 0)}<br>
      <strong>コンテキスト民主主義評価</strong>: <code>${esc(JSON.stringify(social))}</code><br>
      <strong>審査メモ</strong>: ${esc(p.court_notes)}</div>
      ${voteForm}
      <h2>実際のコード差分 (Git diff)</h2>
      <pre class="diff">${renderDiffHtml(p.diff_text)}</pre>`,
      guildId,
    );
  }

  const voteMatch = path.match(/^\/polity\/proposal\/([^/]+)\/vote$/);
  if (voteMatch && request.method === 'POST') {
    const proposalId = decodeURIComponent(voteMatch[1]);
    const session = await getAuthenticatedSession(request, env, guildId);
    if (!session) return json({ error: 'Discord OAuth login required' }, 401);
    const signingKey = env.POLITY_SIGNING_KEY;
    if (!signingKey) return json({ error: 'POLITY_SIGNING_KEY not configured on worker' }, 503);
    const form = await request.formData();
    const choice = String(form.get('choice') ?? '');
    const kind =
      choice === 'approve'
        ? 'observer_vote_approve'
        : choice === 'rollback'
          ? 'observer_rollback'
          : choice === 'reject'
            ? 'observer_vote_reject'
            : null;
    if (!kind) return json({ error: 'invalid choice' }, 400);

    const obsMeta = await env.LAWS.prepare(`SELECT value_json FROM polity_meta WHERE guild_id=?1 AND meta_key='observers'`).bind(guildId).first().catch(() => null);
    const syncedObs = obsMeta?.value_json ? JSON.parse(obsMeta.value_json) : null;
    const syncedUserIds = Array.isArray(syncedObs?.userIds) ? syncedObs.userIds.map(String) : [];
    const envObserverIds = String(env.POLITY_OBSERVER_USER_IDS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const observerIds = new Set([...syncedUserIds, ...envObserverIds]);
    const observerRoleId = String(syncedObs?.roleId || env.POLITY_OBSERVER_ROLE_ID || '');
    const actorRoleIds = observerIds.has(session.uid) && observerRoleId ? [observerRoleId] : [];
    const signed = await signWebAction(
      {
        actionId: `web:${crypto.randomUUID()}`,
        kind,
        guildId,
        actorUserId: session.uid,
        actorRoleIds,
        targetId: proposalId,
        source: 'web_oauth',
        timestampMs: Date.now(),
        data: { via: 'web_portal' },
      },
      signingKey,
    );
    await env.LAWS.prepare(`
      INSERT INTO polity_signed_web_actions (
        action_id, kind, guild_id, actor_user_id, actor_role_ids_json, target_id, source, timestamp_ms, data_json, signature
      ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)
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
    ).run();
    return Response.redirect(`${url.origin}${basePath}/proposal/${encodeURIComponent(proposalId)}`, 303);
  }

  if (path === '/polity/context' && request.method === 'GET') {
    const session = await getAuthenticatedSession(request, env, guildId);
    if (!session) {
      const loginHref = `/auth/login?guild=${encodeURIComponent(guildId)}&next=${encodeURIComponent(`${basePath}/context`)}`;
      return htmlPage(
        '自分のコンテキスト枠 C(u)',
        `<h1>自分のコンテキスト枠 C(u)</h1>
        <p>すべての市民は全員同じ容量上限（2000文字）のコンテキスト枠を持ち、いつでも自分で編集・削除できます。</p>
        <p><a href="${loginHref}">Discord でログインして編集する</a>（Discord の <code>/mycontext</code> コマンドからも編集できます）</p>`,
        guildId,
      );
    }
    const row = await env.LAWS.prepare(
      `SELECT human_text, auto_draft, max_chars, updated_at_ms FROM polity_citizen_contexts WHERE guild_id=?1 AND user_id=?2`,
    ).bind(guildId, session.uid).first();
    const humanText = row?.human_text ?? '';
    const autoDraft = row?.auto_draft ?? '';
    const maxChars = Number(row?.max_chars ?? 2000);
    return htmlPage(
      '自分のコンテキスト枠 C(u)',
      `<h1>自分のコンテキスト枠 C(u)</h1>
      <p class="muted">ログイン中: ${esc(session.name)} ／ 容量上限: ${maxChars} 文字（現在 ${humanText.length} 文字）。あなたの編集・削除が常に絶対優先されます。</p>
      <form method="POST" action="${basePath}/context" class="card">
        <label><strong>このコミュニティに望む方向性・守りたい価値・嫌なこと</strong></label><br><br>
        <textarea name="text" maxlength="${maxChars}" placeholder="例：技術雑談の活気を保ちつつ、初参加の人にも優しい雰囲気にしたい。過剰な自動削除は嫌。">${esc(humanText)}</textarea>
        <div style="margin-top:12px">
          <button type="submit" name="action" value="save">保存する</button>
          <button type="submit" name="action" value="delete" class="danger">枠を空にする（削除）</button>
        </div>
      </form>
      ${autoDraft ? `<div class="card"><strong>任意の自動抽出メモ（おまけ参考）</strong><pre class="diff">${esc(autoDraft)}</pre></div>` : ''}`,
      guildId,
    );
  }

  if (path === '/polity/context' && request.method === 'POST') {
    const session = await getAuthenticatedSession(request, env, guildId);
    if (!session) return json({ error: 'login required' }, 401);
    const form = await request.formData();
    const action = String(form.get('action') ?? 'save');
    const text = action === 'delete' ? '' : String(form.get('text') ?? '').slice(0, 2000);
    const now = Date.now();
    await env.LAWS.prepare(`
      INSERT INTO polity_citizen_contexts (guild_id, user_id, human_text, auto_draft, max_chars, updated_at_ms)
      VALUES (?1,?2,?3,'',2000,?4)
      ON CONFLICT(guild_id, user_id) DO UPDATE SET human_text=excluded.human_text, updated_at_ms=excluded.updated_at_ms
    `).bind(guildId, session.uid, text, now).run();

    if (env.POLITY_SIGNING_KEY) {
      const signed = await signWebAction(
        {
          actionId: `web:ctx:${crypto.randomUUID()}`,
          kind: action === 'delete' ? 'citizen_context_delete' : 'citizen_context_edit',
          guildId,
          actorUserId: session.uid,
          actorRoleIds: [],
          targetId: session.uid,
          source: 'web_oauth',
          timestampMs: now,
          data: { text },
        },
        env.POLITY_SIGNING_KEY,
      );
      await env.LAWS.prepare(`
        INSERT INTO polity_signed_web_actions (
          action_id, kind, guild_id, actor_user_id, actor_role_ids_json, target_id, source, timestamp_ms, data_json, signature
        ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)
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
      ).run();
    }
    return Response.redirect(`${url.origin}${basePath}/context`, 303);
  }

  if (path === '/polity/chronicle' && request.method === 'GET') {
    const { results } = await env.LAWS.prepare(
      `SELECT * FROM polity_chronicles WHERE guild_id=?1 ORDER BY updated_at_ms DESC LIMIT 30`,
    ).bind(guildId).all();
    const body = (results ?? []).length
      ? results.map((d) => `<div class="card" id="${esc(d.doc_key)}"><span class="badge">${esc(d.kind)}</span><span class="muted">v${esc(d.version)}</span><h2>${esc(d.title)}</h2><pre class="diff" style="white-space:pre-wrap">${esc(d.content_md)}</pre></div>`).join('')
      : '<p class="muted">歴史文書はまだ生成されていません。</p>';
    return htmlPage('全ログ歴史・白書', `<h1>全ログ歴史・白書</h1>${body}`, guildId);
  }

  if (path === '/polity/audit' && request.method === 'GET') {
    const { results } = await env.LAWS.prepare(
      `SELECT * FROM polity_audit_chain WHERE guild_id=?1 OR guild_id IS NULL ORDER BY seq DESC LIMIT 100`,
    ).bind(guildId).all();
    const rows = (results ?? []).map((b) => `<div class="card">
      <strong>#${esc(b.seq)} ${esc(b.event_type)}</strong> <span class="muted">${new Date(Number(b.created_at_ms)).toISOString()}</span><br>
      <span class="muted">commit:</span> <code>${esc(b.old_commit ?? '-')} → ${esc(b.new_commit ?? '-')}</code><br>
      <span class="muted">hash:</span> <code>${esc(b.entry_hash)}</code><br>
      <span class="muted">prev:</span> <code>${esc(b.prev_hash)}</code>
    </div>`).join('');
    return htmlPage('公開監査ハッシュ連鎖', `<h1>公開監査ハッシュ連鎖 (SHA-256)</h1>${rows || '<p class="muted">記録なし</p>'}`, guildId);
  }

  return htmlPage('見つかりません', '<p>ページが見つかりません。</p>', guildId);
}
