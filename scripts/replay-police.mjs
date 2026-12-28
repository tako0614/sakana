// Run with node --import tsx. Output is aggregate only. --coverage uses a
// deterministic model stub. --review-sample sends masked samples to the configured AI.
// No Discord client, production law DB, message callbacks, Web portal, or live clock.
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { PoliceRuleEngine } from '../laws/police/rules.ts';
import { scanRealtimeRiskSignals } from '../laws/police/signals.ts';
import { resolvePrimaryGuildId } from '../config.ts';

const { REPLAY_ARCHIVE, REPLAY_CHANNELS, REPLAY_UNTIL } = process.env;
const guild = resolvePrimaryGuildId();
assert.ok(guild, 'Set DISCORD_GUILD_ID to the replay server');
const reportRole = process.env.POLITY_REPORT_ROLE_ID?.trim();
const ids = JSON.parse(REPLAY_CHANNELS || '[]');
assert.ok(ids.length && ids.every(id => /^\d{17,20}$/.test(id)));
const end = Number(REPLAY_UNTIL);
assert.ok(Number.isSafeInteger(end) && end > 0);
const since = end - 30 * 86400000;
process.env.POLITY_POLICE_DRY_RUN = '1';
for (const key of ['ARCHIVE_DB_PATH','POLITY_DB_PATH','DATABASE_PATH']) process.env[key] = ':memory:';
assert.ok(!process.env.DISCORD_TOKEN && !process.env.GOVERNANCE_LAW_API_TOKEN);
const archive = new Database(REPLAY_ARCHIVE, { readonly: true, fileMustExist: true });
archive.pragma('query_only = ON');
const query = archive.prepare(`SELECT m.message_id AS id,m.channel_id AS channelId,m.author_id AS authorId,
  m.content,m.reply_to AS reply,m.created_at AS createdAtMs FROM messages m JOIN channels c ON m.channel_id=c.channel_id
  WHERE m.guild_id=? AND c.guild_id=m.guild_id AND c.is_private=0 AND c.is_thread=0
  AND m.channel_id IN (SELECT value FROM json_each(?)) AND m.deleted=0 AND m.is_bot=0
  AND m.created_at >= ? AND m.created_at < ? AND m.content != '' AND (m.edited_at IS NULL OR m.edited_at < ?)
  ORDER BY m.created_at DESC, m.message_id DESC LIMIT 100000`);
const engine = new PoliceRuleEngine();
const counts = { messages:0, reports:0, detected:{}, signals:{}, repeated:0, detention:0 };
const candidates = [], history = new Map(), users = new Map();
const byId = new Map(), conversations = new Map();
const inc = (obj,k) => { obj[k]=(obj[k]??0)+1; };
const mask = text => text.replace(/https?:\/\/\S+/gi,'[URL]').replace(/[\w.+-]+@[\w.-]+|[A-Za-z0-9_./+=-]{24,}|[+\d][\d -]{6,}\d/g,'[redacted]');
const rows = query.all(guild,JSON.stringify(ids),since,end,end).reverse();
archive.close();
for (const m of rows) {
  counts.messages++;
  const hit = engine.evaluate({ ...m, guildId:guild, messageId:m.id, nowMs:m.createdAtMs });
  const sig = scanRealtimeRiskSignals(m);
  const report = /^(@通報|通報:)/.test(m.content.trim()) || Boolean(reportRole && m.content.includes('<@&'+reportRole+'>'));
  if (hit) {
    inc(counts.detected,hit.ruleId);
    if (hit.suppressCase) counts.repeated++;
    if (hit.arrestRecommended) counts.detention++;
  } else if (report) counts.reports++;
  else if (sig) inc(counts.signals,sig.signalKind);
  if (!users.has(m.authorId)) users.set(m.authorId,'u'+users.size);
  const item = { authorId:users.get(m.authorId),id:'m'+counts.messages,channelId:'public',createdAtMs:m.createdAtMs,
    content:['credential-leak','pii-doxxing'].includes(sig?.signalKind)?'[redacted]':mask(m.content) };
  const channel = conversations.get(m.channelId) ?? [];
  const parent = byId.get(m.reply);
  if (parent?.channel === channel) item.replyToMessageId = parent.item.id;
  byId.set(m.id, {channel,item});
  channel.push(item);
  conversations.set(m.channelId, channel);
  const recent = history.get(m.channelId) ?? [];
  recent.push(item);
  if (recent.length>24) recent.shift();
  history.set(m.channelId,recent);
  const key = hit?.ruleId ?? sig?.signalKind;
  if (key && !report && !hit?.suppressCase && item.content!=='[redacted]' && candidates.length < 20) {
    candidates.push([key,{item,hit,sig,recent:[...recent]}]);
  }
  if (report && recent.length>=6 && !m.content.includes('<@') && item.content!=='[redacted]' && !m.reply &&
      candidates.filter(([k])=>k==='report').length<3) {
    candidates.push(['report',{item,recent:[...recent]}]);
  }
}
console.log(JSON.stringify({from:rows[0]?.createdAtMs,to:rows.at(-1)?.createdAtMs,channels:history.size,users:users.size,...counts}));
if (process.argv.includes('--coverage')) {
  const { createArchiveLaw } = await import('../laws/society/archive/index.ts');
  const { runPolicePatrol } = await import('../laws/police/patrol.ts');
  const { INITIAL_CONSTITUTION } = await import('../constitution/charter.ts');
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE channels(channel_id TEXT PRIMARY KEY, is_private INTEGER);
      CREATE TABLE messages(message_id TEXT PRIMARY KEY, guild_id TEXT, channel_id TEXT,
        author_id TEXT, created_at INTEGER, content TEXT, reply_to TEXT, is_bot INTEGER, deleted INTEGER);
      CREATE INDEX times ON messages(guild_id,created_at,message_id);`);
    const ins=db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?,0,0)');
    const ch=db.prepare('INSERT OR IGNORE INTO channels VALUES(?,0)');
    db.transaction(()=>{for (const m of rows) {
      ch.run(m.channelId);
      ins.run(m.id,guild,m.channelId,m.authorId,m.createdAtMs,m.content,m.reply);
    }})();
    const archiveLaw=createArchiveLaw();
    await archiveLaw.onReconcile({host:{storage:{getArchiveDb:()=>db}}});
    const seen=new Set(), kv=new Map();
    let now=since, runs=0, presented=0;
    const ctx={now:()=>now,log(){},services:{get:key=>key==='society/archive'?archiveLaw.api:null},
      host:{discord:null,canonicalAi:async request=>{
        const body=request.messages[1].content;
        for(const hit of body.matchAll(/^\[msgId=(\d+) ch=/gm)){seen.add(hit[1]);presented++}
        return {text:'',finishReason:'tool_calls',toolCalls:[{id:'completed',type:'function',
          function:{name:'finish_patrol',arguments:JSON.stringify({summary:'fixture'})}}]};
      }}};
    const storage={getLawKv:(_,key)=>kv.get(key),setLawKv:(_,key,value)=>kv.set(key,value)};
    const tick=INITIAL_CONSTITUTION.patrolIntervalMs;
    for(now=since+tick;now<=end;now+=tick) if((await runPolicePatrol(ctx,storage,guild)).ran)runs++;
    const eligible=rows.filter(m=>m.content.trim().length>=4);
    const cursor=kv.get('patrol_position:'+guild);
    const unseen=eligible.filter(m=>!seen.has(m.id));
    const skipped=unseen.filter(m=>cursor && (m.createdAtMs<cursor.at || (m.createdAtMs===cursor.at && m.id<=cursor.id)));
    console.log(JSON.stringify({runs,eligible:eligible.length,presented,unique:seen.size,skipped:skipped.length,waiting:unseen.length-skipped.length}));
    assert.equal(skipped.length,0);
  } finally {db.close()}
}
if (process.argv.includes('--review-sample')) {
  const { PhysicsAiClient } = await import('../host/physics/ai.ts');
  const { JapanLawPhysicsClient } = await import('../host/physics/japan-law.ts');
  const { PolityStorage } = await import('../host/physics/storage.ts');
  const { triageRealtimeSignal } = await import('../laws/police/triage.ts');
  const { runPolicePatrol } = await import('../laws/police/patrol.ts');
  const { investigateChannelReport, filePoliceCase, runDueDefaultTrials, TRIAL_DEFENSE_WINDOW_MS } = await import('../laws/police/cases.ts');
  const window = [...history.values()].sort((a,b)=>b.at(-1).createdAtMs-a.at(-1).createdAtMs)[0];
  if (window) candidates.push(['patrol',{item:window.at(-1),recent:window}]);
  for (const [kind,{item,hit,sig,recent}] of candidates) {
    if (process.argv.includes('--procedures-only') && !['report','patrol'].includes(kind) && !hit) continue;
    let now=item.createdAtMs, calls=0, errors=0, warnings=0;
    const storage=new PolityStorage({polityDbPath:':memory:',databaseDbPath:':memory:',archiveDbPath:':memory:'});
    try {
      const ai=new PhysicsAiClient({storage});
      const channel = [...conversations.values()].find(messages=>messages.includes(item));
      const archiveView = {
        getRecentPublicMessages:(_,o)=>channel.filter(m=>m.createdAtMs<=now && m.createdAtMs>=(o.sinceMs??0)).slice(-o.limit),
        getPublicMessagesAround:(_,id,o)=>{
          const i=channel.findIndex(m=>m.id===id && m.createdAtMs<=now);
          if(i<0)return [];
          const page=channel.slice(Math.max(0,i-o.before),i+1+o.after).filter(m=>m.createdAtMs<=now);
          const parent=channel.find(m=>m.id===channel[i].replyToMessageId);
          if(o.includeReplyParent && parent && !page.includes(parent))page.unshift(parent);
          return page;
        },
        searchPublicMessages:(_,q,limit)=>channel.filter(m=>m.createdAtMs<=now && q && m.content.includes(q)).slice(-limit),
      };
      const ctx={ now:()=>now, log:level=>{if(['warn','error'].includes(level))warnings++},
        services:{get:name=>name==='society/archive'?archiveView:null},
        host:{discord:null,cloudflare:null,watchdog:null,repoDir:process.cwd(),japanLaw:new JapanLawPhysicsClient(),
          canonicalAi:async req=>{try{assert.ok(++calls<=16);return await ai.complete({...req,strictCanonical:true})}
            catch(e){errors++;throw e}}}};
      const fileCase=input=>filePoliceCase(ctx,storage,input);
      const base={guildId:'offline',messageId:item.id,channelId:item.channelId};
      let decision='detector',arrested=false;
      if(kind==='patrol') {
        const patrol=await runPolicePatrol(ctx,storage,'offline',{});
        decision=patrol.ran ? 'scanned:'+patrol.scannedMessages+',filed:'+patrol.casesFiled : 'skip:'+patrol.skippedReason;
      } else if(kind==='report') {
        const assessment=await investigateChannelReport(ctx,storage,{guildId:'offline',channelId:item.channelId,reporterUserId:item.authorId,
          reportMessageText:item.content,candidates:recent.slice(0,-1).map(m=>({...m,messageId:m.id,authorName:m.authorId,isReporter:m.authorId===item.authorId}))});
        decision=assessment.ok ? 'findings:'+assessment.findings.length : 'failed';
      } else if(hit) {
        await fileCase({...base,targetUserId:item.authorId,ruleId:hit.ruleId,severity:hit.severity,
          evidenceSummary:mask(hit.evidenceSummary),initialStatus:'awaiting_defense',defenseDeadlineMs:now+TRIAL_DEFENSE_WINDOW_MS});
      } else {
        const result=await triageRealtimeSignal(ctx,storage,{...base,authorId:item.authorId,content:item.content,signal:sig,
          api:{fileCase,applySanction:async()=>{arrested=true;return {status:'expired'}}}});
        decision=result.decision;
      }
      now+=TRIAL_DEFENSE_WINDOW_MS+1;
      const trials=await runDueDefaultTrials(ctx,storage);
      const verdict=storage.polityDb.prepare('SELECT status FROM law_cases LIMIT 1').get()?.status;
      assert.equal(storage.polityDb.prepare("SELECT COUNT(*) n FROM law_sanctions WHERE status='active'").get().n,0);
      console.log(JSON.stringify({kind,decision,arrested,trials,verdict,calls,errors,warnings}));
      if(errors || decision==='failed') process.exitCode=1;
    } finally {storage.close()}
  }
}
