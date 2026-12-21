import { handleWiki } from './wiki/router.ts';
import { handlePolityRequest } from './polity.js';
import {
  renderConstitution,
  renderLaw,
  renderList,
  renderMessage,
  matchesQuery, displayText
} from './render.js';
import {
  renderBillDetail,
  renderBillList,
  renderCaseDetail,
  renderCaseList,
  renderDossierList,
  renderPrecedentList,
  renderWhitepaperPage,
  validateBillPayload,
  validateCasePayload,
  validateCharterPayload,
  validateDossierPayload,
  validatePrecedentPayload
} from './portal.js';
export {
  validateBillPayload,
  validateCasePayload,
  validateCharterPayload,
  validateDossierPayload,
  validatePrecedentPayload
};

function json(value, init = {}) {
  return new Response(JSON.stringify(value), {
    ...init,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...(init.headers ?? {})
    }
  });
}

// 長さが違っても早期returnしない比較。トークンの長さを漏らさない。
function secretEquals(left, right) {
  const a = new TextEncoder().encode(String(left ?? ''));
  const b = new TextEncoder().encode(String(right ?? ''));
  let diff = a.length ^ b.length;
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    diff |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return diff === 0;
}

function authorized(request, env) {
  const header = request.headers.get('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  return Boolean(env.GOVERNANCE_LAW_API_TOKEN) && secretEquals(token, env.GOVERNANCE_LAW_API_TOKEN);
}

function text(value, name, maximum) {
  const normalized = typeof value === 'string' ? value.trim() : '';
  if (!normalized || normalized.length > maximum) throw new Error(`${name} が不正です。`);
  return normalized;
}

function integer(value, name) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error(`${name} が不正です。`);
  return parsed;
}

export function validateInstrument(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('本文がJSON objectではありません。');
  const allowed = new Set([
    'guildId', 'type', 'instrumentId', 'rootId', 'code', 'title', 'version', 'status',
    'publicationStatus', 'text', 'provisions', 'contentHash', 'effectiveAt', 'endedAt'
  ]);
  const unknown = Object.keys(body).filter((key) => !allowed.has(key));
  if (unknown.length) throw new Error(`未対応の項目があります: ${unknown.join(', ')}`);
  if (!['law', 'constitution'].includes(body.type)) throw new Error('type が不正です。');
  return {
    guildId: text(body.guildId, 'guildId', 32),
    type: body.type,
    instrumentId: text(String(body.instrumentId), 'instrumentId', 64),
    // 改正で版が変わっても同じ法令として並べるための系列ID。旧botはrootIdを送らない。
    rootId: body.rootId === null || body.rootId === undefined
      ? text(String(body.instrumentId), 'instrumentId', 64)
      : text(String(body.rootId), 'rootId', 64),
    code: text(body.code, 'code', 100),
    title: text(body.title, 'title', 200),
    version: integer(body.version, 'version'),
    status: text(body.status, 'status', 40),
    publicationStatus: text(body.publicationStatus, 'publicationStatus', 40),
    text: text(body.text, 'text', 200_000),
    provisionsJson: body.provisions === null || body.provisions === undefined
      ? null
      : JSON.stringify(body.provisions),
    contentHash: text(body.contentHash, 'contentHash', 128),
    effectiveAt: integer(body.effectiveAt, 'effectiveAt'),
    endedAt: body.endedAt === null || body.endedAt === undefined ? null : integer(body.endedAt, 'endedAt')
  };
}

async function upsertInstrument(env, value) {
  await env.LAWS.prepare(`
    INSERT INTO instruments
      (guild_id, type, instrument_id, root_id, code, title, version, status, publication_status,
       text, provisions_json, content_hash, effective_at, ended_at, updated_at)
    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
    ON CONFLICT (guild_id, type, instrument_id) DO UPDATE SET
      root_id = excluded.root_id,
      code = excluded.code,
      title = excluded.title,
      version = excluded.version,
      status = excluded.status,
      publication_status = excluded.publication_status,
      text = excluded.text,
      provisions_json = excluded.provisions_json,
      content_hash = excluded.content_hash,
      effective_at = excluded.effective_at,
      ended_at = excluded.ended_at,
      updated_at = excluded.updated_at
  `).bind(
    value.guildId, value.type, value.instrumentId, value.rootId, value.code, value.title, value.version,
    value.status, value.publicationStatus, value.text, value.provisionsJson, value.contentHash,
    value.effectiveAt, value.endedAt, Date.now()
  ).run();
}

function publicRow(row) {
  return {
    type: row.type,
    id: row.instrument_id,
    rootId: row.root_id ?? row.instrument_id,
    code: row.code,
    title: row.title,
    version: row.version,
    status: row.status,
    publicationStatus: row.publication_status,
    contentHash: row.content_hash,
    effectiveAt: row.effective_at,
    endedAt: row.ended_at,
    updatedAt: row.updated_at
  };
}

async function listInstruments(env, guildId, { type = null, includeHistory = false } = {}) {
  const conditions = ['guild_id = ?1'];
  const bindings = [guildId];
  if (type) {
    conditions.push(`type = ?${bindings.length + 1}`);
    bindings.push(type);
  }
  if (!includeHistory) conditions.push("status = 'active'");
  const { results } = await env.LAWS.prepare(
    `SELECT * FROM instruments WHERE ${conditions.join(' AND ')} ORDER BY type, effective_at DESC, version DESC`
  ).bind(...bindings).all();
  return results ?? [];
}

async function versionsOf(env, guildId, row) {
  const rootId = row.root_id ?? row.instrument_id;
  const { results } = await env.LAWS.prepare(
    'SELECT * FROM instruments WHERE guild_id = ?1 AND type = ?2 AND COALESCE(root_id, instrument_id) = ?3 ORDER BY version'
  ).bind(guildId, row.type, rootId).all();
  return results ?? [];
}

async function findInstrument(env, guildId, type, instrumentId) {
  return env.LAWS.prepare(
    'SELECT * FROM instruments WHERE guild_id = ?1 AND type = ?2 AND instrument_id = ?3'
  ).bind(guildId, type, instrumentId).first();
}

async function upsertBill(env, b) {
  await env.LAWS.prepare(`
    INSERT INTO governance_bills (
      guild_id, bill_id, kind, target_statute_id, title, summary, rationale, status, revision,
      spec_json, rendered_text, reviews_json, thread_id, ballot_message_id,
      deliberation_ends_at, ballot_ends_at, roster_count, approvals, vetoes,
      enacted_statute_id, content_hash, created_at, updated_at
    ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22,?23)
    ON CONFLICT (guild_id, bill_id) DO UPDATE SET
      kind=excluded.kind, target_statute_id=excluded.target_statute_id, title=excluded.title,
      summary=excluded.summary, rationale=excluded.rationale, status=excluded.status,
      revision=excluded.revision, spec_json=excluded.spec_json, rendered_text=excluded.rendered_text,
      reviews_json=excluded.reviews_json, thread_id=excluded.thread_id,
      ballot_message_id=excluded.ballot_message_id, deliberation_ends_at=excluded.deliberation_ends_at,
      ballot_ends_at=excluded.ballot_ends_at, roster_count=excluded.roster_count,
      approvals=excluded.approvals, vetoes=excluded.vetoes, enacted_statute_id=excluded.enacted_statute_id,
      content_hash=excluded.content_hash, updated_at=excluded.updated_at
  `).bind(
    b.guildId, b.billId, b.kind, b.targetStatuteId, b.title, b.summary, b.rationale, b.status, b.revision,
    b.specJson, b.renderedText, b.reviewsJson, b.threadId, b.ballotMessageId,
    b.deliberationEndsAt, b.ballotEndsAt, b.rosterCount, b.approvals, b.vetoes,
    b.enactedStatuteId, b.contentHash, b.createdAt, b.updatedAt
  ).run();
}

async function upsertCase(env, c) {
  await env.LAWS.prepare(`
    INSERT INTO governance_cases (
      guild_id, case_id, kind, status, statute_id, statute_title, summary,
      chosen_sanction_json, verdicts_json, thread_id, stage_ends_at, finalized_at,
      content_hash, created_at, updated_at
    ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15)
    ON CONFLICT (guild_id, case_id) DO UPDATE SET
      kind=excluded.kind, status=excluded.status, statute_id=excluded.statute_id,
      statute_title=excluded.statute_title, summary=excluded.summary,
      chosen_sanction_json=excluded.chosen_sanction_json, verdicts_json=excluded.verdicts_json,
      thread_id=excluded.thread_id, stage_ends_at=excluded.stage_ends_at,
      finalized_at=excluded.finalized_at, content_hash=excluded.content_hash, updated_at=excluded.updated_at
  `).bind(
    c.guildId, c.caseId, c.kind, c.status, c.statuteId, c.statuteTitle, c.summary,
    c.chosenSanctionJson, c.verdictsJson, c.threadId, c.stageEndsAt, c.finalizedAt,
    c.contentHash, c.createdAt, c.updatedAt
  ).run();
}

async function listBills(env, guildId) {
  const { results } = await env.LAWS.prepare(
    'SELECT * FROM governance_bills WHERE guild_id = ?1 ORDER BY bill_id DESC LIMIT 100'
  ).bind(guildId).all();
  return results ?? [];
}

async function findBill(env, guildId, billId) {
  return env.LAWS.prepare(
    'SELECT * FROM governance_bills WHERE guild_id = ?1 AND bill_id = ?2'
  ).bind(guildId, billId).first();
}

async function listCases(env, guildId) {
  const { results } = await env.LAWS.prepare(
    'SELECT * FROM governance_cases WHERE guild_id = ?1 ORDER BY case_id DESC LIMIT 100'
  ).bind(guildId).all();
  return results ?? [];
}

async function findCase(env, guildId, caseId) {
  return env.LAWS.prepare(
    'SELECT * FROM governance_cases WHERE guild_id = ?1 AND case_id = ?2'
  ).bind(guildId, caseId).first();
}

async function upsertCharter(env, ch) {
  await env.LAWS.prepare(`
    INSERT INTO governance_charters (guild_id, version, title, body, content_hash, updated_at)
    VALUES (?1,?2,?3,?4,?5,?6)
    ON CONFLICT (guild_id) DO UPDATE SET
      version=excluded.version, title=excluded.title, body=excluded.body,
      content_hash=excluded.content_hash, updated_at=excluded.updated_at
  `).bind(ch.guildId, ch.version, ch.title, ch.body, ch.contentHash, ch.updatedAt).run();
}

async function getCharter(env, guildId) {
  return env.LAWS.prepare('SELECT * FROM governance_charters WHERE guild_id = ?1').bind(guildId).first();
}

async function upsertDossier(env, d) {
  await env.LAWS.prepare(`
    INSERT INTO governance_dossiers (
      guild_id, topic_key, title, status, background, pro_points_json, con_points_json,
      history_json, assessment, observation_count, content_hash, created_at, updated_at
    ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)
    ON CONFLICT (guild_id, topic_key) DO UPDATE SET
      title=excluded.title, status=excluded.status, background=excluded.background,
      pro_points_json=excluded.pro_points_json, con_points_json=excluded.con_points_json,
      history_json=excluded.history_json, assessment=excluded.assessment,
      observation_count=excluded.observation_count, content_hash=excluded.content_hash, updated_at=excluded.updated_at
  `).bind(
    d.guildId, d.topicKey, d.title, d.status, d.background, d.proPointsJson, d.conPointsJson,
    d.historyJson, d.assessment, d.observationCount, d.contentHash, d.createdAt, d.updatedAt
  ).run();
}

async function listDossiers(env, guildId) {
  const { results } = await env.LAWS.prepare(
    "SELECT * FROM governance_dossiers WHERE guild_id = ?1 ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'deferred' THEN 1 ELSE 2 END, updated_at DESC LIMIT 100"
  ).bind(guildId).all();
  return results ?? [];
}

async function upsertPrecedent(env, p) {
  await env.LAWS.prepare(`
    INSERT INTO governance_precedents (
      guild_id, precedent_id, statute_id, case_id, title, outcome,
      violation_pattern, protected_boundary, takeaway, content_hash, created_at
    ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)
    ON CONFLICT (guild_id, precedent_id) DO UPDATE SET
      statute_id=excluded.statute_id, case_id=excluded.case_id, title=excluded.title,
      outcome=excluded.outcome, violation_pattern=excluded.violation_pattern,
      protected_boundary=excluded.protected_boundary, takeaway=excluded.takeaway,
      content_hash=excluded.content_hash
  `).bind(
    p.guildId, p.precedentId, p.statuteId, p.caseId, p.title, p.outcome,
    p.violationPattern, p.protectedBoundary, p.takeaway, p.contentHash, p.createdAt
  ).run();
}

async function listPrecedents(env, guildId) {
  const { results } = await env.LAWS.prepare(
    'SELECT * FROM governance_precedents WHERE guild_id = ?1 ORDER BY created_at DESC LIMIT 100'
  ).bind(guildId).all();
  return results ?? [];
}

function html(body, status = 200) {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }
  });
}

export function validatedNames(body) {
  if (!/^\d{17,20}$/.test(body?.guildId) || typeof body.guildId !== 'string' ||
      !body.names || typeof body.names !== 'object' || Array.isArray(body.names)) return null;
  const names = {};
  for (const [id, entry] of Object.entries(body.names)) {
    if (!/^\d{17,20}$/.test(id) || !['role','channel'].includes(entry?.kind) ||
        typeof entry.name !== 'string' || !entry.name.length || entry.name.length > 256) return null;
    names[id] = {kind: entry.kind, name: entry.name};
  }
  return names;
}

async function readNames(env, guildId) {
  const row = await env.LAWS.prepare(
    'SELECT names_json FROM law_discord_names WHERE guild_id=?1 AND synced_at>?2'
  ).bind(guildId, Date.now() - 3600000).first();
  return row ? JSON.parse(row.names_json) : {};
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const scopedPolity = url.pathname.match(/^\/(\d{16,22})(\/polity(?:\/.*)?)$/);
    if (scopedPolity) {
      const polity = await handlePolityRequest(request, env, url, {
        guildId: scopedPolity[1],
        polityPath: scopedPolity[2],
        isAuthorized: authorized(request, env),
      });
      if (polity) return polity;
    }

    // 記憶 (/wiki・/e・/t・/s・/auth・/v1/memory)。該当しなければ null で、法令集の処理へ進む
    const wiki = await handleWiki(request, env);
    if (wiki) return wiki;
    const guildId = url.searchParams.get('guild') ?? env.DEFAULT_GUILD_ID ?? '';

    if (url.pathname.startsWith('/polity') || url.pathname.startsWith('/api/polity/')) {
      const polity = await handlePolityRequest(request, env, url, {
        guildId,
        polityPath: url.pathname,
        isAuthorized: authorized(request, env),
      });
      if (polity) return polity;
    }

    if (request.method === 'POST' && url.pathname === '/v1/law-names') {
      if (!authorized(request, env)) return json({error:'unauthorized'}, {status:401});
      const data = await request.json().catch(() => null);
      const names = validatedNames(data);
      if (!names) return json({error:'invalid names'}, {status:400});
      await env.LAWS.prepare(
        'INSERT OR REPLACE INTO law_discord_names(guild_id,names_json,synced_at) VALUES(?1,?2,?3)'
      ).bind(data.guildId, JSON.stringify(names), Date.now()).run();
      return json({ok:true});
    }

    if (request.method === 'POST' && url.pathname === '/v1/instruments') {
      if (!authorized(request, env)) return json({ error: 'unauthorized' }, { status: 401 });
      let value;
      try {
        value = validateInstrument(await request.json());
      } catch (error) {
        return json({ error: String(error?.message ?? error) }, { status: 400 });
      }
      await upsertInstrument(env, value);
      return json({ ok: true, guildId: value.guildId, type: value.type, instrumentId: value.instrumentId });
    }

    if (request.method === 'POST' && url.pathname === '/v1/bills') {
      if (!authorized(request, env)) return json({ error: 'unauthorized' }, { status: 401 });
      let value;
      try {
        value = validateBillPayload(await request.json());
      } catch (error) {
        return json({ error: String(error?.message ?? error) }, { status: 400 });
      }
      await upsertBill(env, value);
      return json({ ok: true, guildId: value.guildId, billId: value.billId });
    }

    if (request.method === 'POST' && url.pathname === '/v1/cases') {
      if (!authorized(request, env)) return json({ error: 'unauthorized' }, { status: 401 });
      let value;
      try {
        value = validateCasePayload(await request.json());
      } catch (error) {
        return json({ error: String(error?.message ?? error) }, { status: 400 });
      }
      await upsertCase(env, value);
      return json({ ok: true, guildId: value.guildId, caseId: value.caseId });
    }

    if (request.method === 'POST' && url.pathname === '/v1/charter') {
      if (!authorized(request, env)) return json({ error: 'unauthorized' }, { status: 401 });
      let value;
      try {
        value = validateCharterPayload(await request.json());
      } catch (error) {
        return json({ error: String(error?.message ?? error) }, { status: 400 });
      }
      await upsertCharter(env, value);
      return json({ ok: true, guildId: value.guildId, version: value.version });
    }

    if (request.method === 'POST' && url.pathname === '/v1/dossiers') {
      if (!authorized(request, env)) return json({ error: 'unauthorized' }, { status: 401 });
      let value;
      try {
        value = validateDossierPayload(await request.json());
      } catch (error) {
        return json({ error: String(error?.message ?? error) }, { status: 400 });
      }
      await upsertDossier(env, value);
      return json({ ok: true, guildId: value.guildId, topicKey: value.topicKey });
    }

    if (request.method === 'POST' && url.pathname === '/v1/precedents') {
      if (!authorized(request, env)) return json({ error: 'unauthorized' }, { status: 401 });
      let value;
      try {
        value = validatePrecedentPayload(await request.json());
      } catch (error) {
        return json({ error: String(error?.message ?? error) }, { status: 400 });
      }
      await upsertPrecedent(env, value);
      return json({ ok: true, guildId: value.guildId, precedentId: value.precedentId });
    }

    const delDossierMatch = url.pathname.match(/^\/v1\/dossiers\/([^/]+)$/);
    if (request.method === 'DELETE' && delDossierMatch) {
      if (!authorized(request, env)) return json({ error: 'unauthorized' }, { status: 401 });
      if (!guildId) return json({ error: 'guild is required' }, { status: 400 });
      await env.LAWS.prepare('DELETE FROM governance_dossiers WHERE guild_id = ?1 AND topic_key = ?2')
        .bind(guildId, decodeURIComponent(delDossierMatch[1])).run();
      return json({ ok: true });
    }

    const delPrecedentMatch = url.pathname.match(/^\/v1\/precedents\/(\d+)$/);
    if (request.method === 'DELETE' && delPrecedentMatch) {
      if (!authorized(request, env)) return json({ error: 'unauthorized' }, { status: 401 });
      if (!guildId) return json({ error: 'guild is required' }, { status: 400 });
      await env.LAWS.prepare('DELETE FROM governance_precedents WHERE guild_id = ?1 AND precedent_id = ?2')
        .bind(guildId, Number(delPrecedentMatch[1])).run();
      return json({ ok: true });
    }

    const delCaseMatch = url.pathname.match(/^\/v1\/cases\/(\d+)$/);
    if (request.method === 'DELETE' && delCaseMatch) {
      if (!authorized(request, env)) return json({ error: 'unauthorized' }, { status: 401 });
      if (!guildId) return json({ error: 'guild is required' }, { status: 400 });
      await env.LAWS.prepare('DELETE FROM governance_cases WHERE guild_id = ?1 AND case_id = ?2')
        .bind(guildId, Number(delCaseMatch[1])).run();
      return json({ ok: true });
    }

    if (request.method === 'GET' && url.pathname === '/v1/whitepaper') {
      if (!guildId) return json({ error: 'guild is required' }, { status: 400 });
      const [charter, dossiers, precedents] = await Promise.all([
        getCharter(env, guildId),
        listDossiers(env, guildId),
        listPrecedents(env, guildId),
      ]);
      return json({ guildId, charter, dossiers, precedents });
    }

    if (request.method === 'GET' && url.pathname === '/v1/bills') {
      if (!guildId) return json({ error: 'guild is required' }, { status: 400 });
      return json({ guildId, bills: await listBills(env, guildId) });
    }

    if (request.method === 'GET' && url.pathname === '/v1/cases') {
      if (!guildId) return json({ error: 'guild is required' }, { status: 400 });
      return json({ guildId, cases: await listCases(env, guildId) });
    }

    if (request.method === 'GET' && url.pathname === '/v1/laws') {
      if (!guildId) return json({ error: 'guild is required' }, { status: 400 });
      const rows = await listInstruments(env, guildId, {
        includeHistory: url.searchParams.get('history') === '1'
      });
      return json({ guildId, instruments: rows.map(publicRow) });
    }

    const lawMatch = url.pathname.match(/^\/v1\/laws\/([^/]+)$/);
    if (request.method === 'GET' && lawMatch) {
      if (!guildId) return json({ error: 'guild is required' }, { status: 400 });
      const row = await env.LAWS.prepare(
        'SELECT * FROM instruments WHERE guild_id = ?1 AND code = ?2 ORDER BY version DESC LIMIT 1'
      ).bind(guildId, decodeURIComponent(lawMatch[1])).first();
      if (!row) return json({ error: 'not found' }, { status: 404 });
      return json({
        ...publicRow(row),
        text: row.text,
        provisions: row.provisions_json ? JSON.parse(row.provisions_json) : null
      });
    }

    if (request.method === 'GET' && url.pathname === '/') {
      if (!guildId) return new Response('guild を指定してください。', { status: 400 });
      const query = url.searchParams.get('q') ?? '';
      const type = ['law', 'constitution'].includes(url.searchParams.get('type'))
        ? url.searchParams.get('type')
        : '';
      const history = url.searchParams.get('history') === '1';
      const rows = await listInstruments(env, guildId, { type: type || null, includeHistory: history });
      const names = query ? await readNames(env, guildId) : {};
      return html(renderList({
        guildId,
        rows: rows.filter((row) => matchesQuery(row, query) || matchesQuery({ ...row, text: displayText(row.text, names), provisions_json: displayText(row.provisions_json, names) }, query)),
        query,
        type,
        history
      }));
    }

    const viewMatch = url.pathname.match(/^\/(law|constitution)\/([^/]+)$/);
    if (request.method === 'GET' && viewMatch) {
      if (!guildId) return new Response('guild を指定してください。', { status: 400 });
      const [, type, rawId] = viewMatch;
      const row = await findInstrument(env, guildId, type, decodeURIComponent(rawId));
      if (!row) {
        return html(renderMessage({
          guildId, title: '見つかりません - 法令集', message: 'その法令は公開されていません。'
        }), 404);
      }
      const [versions, names] = await Promise.all([versionsOf(env, guildId, row), readNames(env, guildId)]);
      return html(type === 'constitution'
        ? renderConstitution({ guildId, row, versions, names })
        : renderLaw({ guildId, row, versions, names }));
    }

    if (request.method === 'GET' && url.pathname === '/bills') {
      if (!guildId) return new Response('guild を指定してください。', { status: 400 });
      return html(renderBillList({ guildId, bills: await listBills(env, guildId) }));
    }

    const billMatch = url.pathname.match(/^\/bill\/(\d+)$/);
    if (request.method === 'GET' && billMatch) {
      if (!guildId) return new Response('guild を指定してください。', { status: 400 });
      const bill = await findBill(env, guildId, Number(billMatch[1]));
      if (!bill) {
        return html(renderMessage({ guildId, title: '見つかりません - 統治ポータル', message: 'その議案は公開されていません。' }), 404);
      }
      const names = await readNames(env, guildId);
      return html(renderBillDetail({ guildId, bill, names }));
    }

    if (request.method === 'GET' && url.pathname === '/cases') {
      if (!guildId) return new Response('guild を指定してください。', { status: 400 });
      return html(renderCaseList({ guildId, cases: await listCases(env, guildId) }));
    }

    if (request.method === 'GET' && url.pathname === '/whitepaper') {
      if (!guildId) return new Response('guild を指定してください。', { status: 400 });
      const [charter, dossiers, precedents] = await Promise.all([
        getCharter(env, guildId),
        listDossiers(env, guildId),
        listPrecedents(env, guildId),
      ]);
      return html(renderWhitepaperPage({ guildId, charter, dossiers, precedents }));
    }

    if (request.method === 'GET' && url.pathname === '/dossiers') {
      if (!guildId) return new Response('guild を指定してください。', { status: 400 });
      return html(renderDossierList({ guildId, dossiers: await listDossiers(env, guildId) }));
    }

    if (request.method === 'GET' && url.pathname === '/precedents') {
      if (!guildId) return new Response('guild を指定してください。', { status: 400 });
      return html(renderPrecedentList({ guildId, precedents: await listPrecedents(env, guildId) }));
    }

    const caseMatch = url.pathname.match(/^\/case\/(\d+)$/);
    if (request.method === 'GET' && caseMatch) {
      if (!guildId) return new Response('guild を指定してください。', { status: 400 });
      const entry = await findCase(env, guildId, Number(caseMatch[1]));
      if (!entry) {
        return html(renderMessage({ guildId, title: '見つかりません - 統治ポータル', message: 'その審査記録は公開されていません。' }), 404);
      }
      const names = await readNames(env, guildId);
      return html(renderCaseDetail({ guildId, entry, names }));
    }

    return json({ error: 'not found' }, { status: 404 });
  }
};
