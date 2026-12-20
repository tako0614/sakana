import { ChannelType, PermissionFlagsBits as P, type Guild } from 'discord.js';
import { civicLawAtTime, getGovernanceGuild, governanceDatabase as sql, listLaws } from './db.js';
import { isRecord, type Law } from './types.js';

const studio = '1255359848644608035';
const channelId = '1255365538130034750';
const heading = '## Akagumi Studio｜かんたんルール';
const site = 'https://sakana.takos.jp';
const index = site + '/?guild=' + studio;

// Wording belongs to this exact promulgated text. Amendments use their own guidance.
const notes = [
  {hash:'0a7527559f4bb55ea3ed7627179609fe1785a0d145a4ae2c73c766736417483e', label:'共有と招待', lines:[
    '自作の記事やプログラムの紹介は自由です。',
    '友達の招待やメンションもOK。',
    'コードの盗用や無断使用も相談できます。']},
  {hash:'f2584c2febce90cc2990c727d24d95185c7988e7290a9c64b8a1569565e02769', label:'広告', lines:[
    '宣伝は <#1269637837041565769> へ。',
    '自作の紹介だけなら広告には含みません。']},
  {hash:'460314e4a9a2e92cf2db2f0d425dc4b25b246f6cbda4ac2d9da61f6b9d8e8a9d', label:'技術交流', lines:[
    '技術の解説や被害相談はOK。',
    'ここで攻撃の仲間を募ったり、指示や手配をしたりしないでください。']},
  {hash:'6eee9cd9925a83a2efc5bd9fd8a42cb022372e98b0c9c6efa4598db85ad3c1d2', label:'OD・薬物乱用', lines:[
    '故意の過量摂取（OD）や薬物乱用は禁止です。',
    '**相談や救助のお願いは違反になりません。**']},
  {hash:'36d887e84700d6f74d52aa224f9a386abba5ebefd8f167f1cb8937e88448d6f9', label:'AIへの相談・提案', lines:[
    'AIにルールや権限を無視させる指示は禁止です。',
    '問題のある指示の引用や、仕組みへの批判はOK。']},
];
const organization = '0ddb3c796f8916ec970d27c1fe4c023b67f1500e9f720463ea1ffd4caf4ef2fc';

const revisions = new Map([
  ['fb937f18874d3d8be7b87f2833d6e58c4403f281e15861edcc8748c38a954333','6eee9cd9925a83a2efc5bd9fd8a42cb022372e98b0c9c6efa4598db85ad3c1d2'],
  ['0598b7bf466a3739a20350113e6baa7b558a8d042289e2ba38776986b2ad2da3','0a7527559f4bb55ea3ed7627179609fe1785a0d145a4ae2c73c766736417483e'],
  ['08972b04f83ce6b9b559980b255d410c98d8a3179f749876f1b498af61644304','f2584c2febce90cc2990c727d24d95185c7988e7290a9c64b8a1569565e02769'],
  ['db8c7418c9b9f1368cd4d12a5d68536d087306c8f68853f41abea941af298b0a','460314e4a9a2e92cf2db2f0d425dc4b25b246f6cbda4ac2d9da61f6b9d8e8a9d'],
  ['ae7a4d7a5ab2565417817ddfaa4cd81c10afef098b8c115d9dd6af0a96061e7b','36d887e84700d6f74d52aa224f9a386abba5ebefd8f167f1cb8937e88448d6f9'],
]);

function guideVersion(law:Law) {
  return revisions.get(law.content_hash) ?? law.content_hash;
}

function plain(value: unknown) {
  return typeof value === 'string' && value.length <= 140 && !/[<>@\r\n*~_|\x60[\]\\]|https?:|discord\.|\d{17,20}/iu.test(value)
    ? value.trim() : '';
}

export function ruleGuide(laws: Law[], parliament: string, court: string) {
  const link = (law:Law, label:string) => '['+label+'](<'+site+'/law/'+law.id+'?guild='+studio+'>)';
  const sections = [heading];
  for (const note of notes) {
    const law = laws.find(l=>guideVersion(l)===note.hash);
    if (law) sections.push(['**'+link(law,note.label)+'**',...note.lines].join('\n'));
  }
  const help = [
    '### 困ったとき',
    '**違反を通報**　対象の投稿に返信して「@通報」',
    '**ルールの提案**　<#'+parliament+'>',
    '**処分への異議**　<#'+court+'>',
    '', '-# 項目名から条文を読めます。 [法令一覧](<'+index+'>)',
  ].join('\n');
  let omitted = 0;
  for (const law of [...laws].sort((a,b)=>b.id-a.id)) {
    if (law.code==='GOVERNANCE-ORGANIZATION' || law.content_hash===organization || notes.some(n=>n.hash===guideVersion(law))) continue;
    const civic = law.provisions.offenses?.[0]?.civic;
    const hint = isRecord(civic) ? plain(civic.guidance) : '';
    const title = plain(law.title) || '法律第'+law.id+'号';
    const entry = '**'+link(law,title)+'**\n'+(hint || '詳しくは条文をご覧ください。');
    if ([...sections,entry,help].join('\n\n').length > 1940) omitted++;
    else sections.push(entry);
  }
  if (omitted) sections.push('ほか'+omitted+'件は法令一覧へ。');
  return [...sections,help].join('\n\n');
}

sql.exec('CREATE TABLE IF NOT EXISTS civic_rule_guide(channel_id TEXT PRIMARY KEY, message_id TEXT NOT NULL)');
let checking = false;
let nextCheck = 0;
export async function syncRuleGuide(guild: Guild, now = Date.now()) {
  if (guild.id !== studio || checking || now < nextCheck) return;
  checking = true;
  nextCheck = now + 300_000;
  try {
    const config = getGovernanceGuild(studio);
    if (config?.status !== 'active') return;
    const channel = await guild.channels.fetch(channelId);
    const me = guild.members.me;
    if (!channel || channel.type !== ChannelType.GuildText || !me || channel.guildId !== studio ||
        !channel.permissionsFor(me)?.has([P.ViewChannel,P.ReadMessageHistory,P.SendMessages])) return;
    const saved = sql.prepare<[string],{message_id:string}>('SELECT message_id FROM civic_rule_guide WHERE channel_id=?').get(channelId);
    const own = (m: {author:{id:string};content:string;webhookId:string|null}) =>
      !m.webhookId && m.author.id === me.id && m.content.startsWith(heading+'\n');
    let current;
    if (saved) {
      try { current = await channel.messages.fetch({message:saved.message_id,force:true,cache:false}); }
      catch (error) { if (!isRecord(error) || error.code !== 10008) throw error; }
      if (current && !own(current)) throw Error('ルール案内の投稿者または見出しが一致しません。');
    }
    current ??= (await channel.messages.fetch({limit:100,cache:false})).find(own);
    const laws = listLaws(studio,{limit:-1}).filter(l=>civicLawAtTime(studio,l.id,now));
    const content = ruleGuide(laws,config.parliament_forum_id,config.court_forum_id);
    const payload = {content,allowedMentions:{parse:[]}};
    if (!current) current = await channel.send({...payload,nonce:'rules-'+channelId,enforceNonce:true});
    else if (current.content !== content) await current.edit(payload);
    if (saved?.message_id !== current.id)
      sql.prepare('INSERT OR REPLACE INTO civic_rule_guide VALUES(?,?)').run(channelId,current.id);
  } finally { checking = false; }
}
