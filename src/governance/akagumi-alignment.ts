/** Member requests for daily review. Never edit a promulgated statute in place. */
import { AKAGUMI_GUILD_ID } from './akagumi-laws.js';
import { getCivicPolicy } from './civic-policy.js';
import { governanceActionAllowed } from './restrictions.js';
import { createProposal, getActiveConstitution, getGovernanceGuild, governanceDatabase, listLaws, writeAudit } from './db.js';

export const alignmentRequests = [
  {
    code: 'AK-SAFETY', sourceIds: ['1260199282879893504'],
    title: 'No OD & drug の禁止対象を本人の薬物乱用・過量摂取に戻す',
    summary: 'ルールのNo OD & drugは、勧誘だけでなく本人による意図的な過量摂取（OD）や薬物乱用の判明を対象とする。第21号の現行規定は本人の行為を対象から外し、処分も定義していない。管理者の依頼はBANを用いず、重大事案に終身刑ロールを適用すること。公示・施行後の本人の行為と時期を本人の公開投稿などの具体的な証拠で確認し、風聞、冗談、過去の体験談、適正な服薬、救助要請や相談だけでは認定しない。通報から速やかに審査し、弁明と独立した三審すべてで有責と必要性が全員一致した場合だけ、恩赦まで期限なしとする。現行の登録範囲は雑談に限る。勧誘・助長の禁止と相談の保護は維持する。'
  },
  {
    code: 'AK-PUBLICATION', sourceIds: ['1255366203585593384','1255366967615819829','1255487653068017764','1279055907942039584','1530010202097848473'],
    title: 'サーバー外のコード被害の相談と自作物の共有を明記する',
    summary: '現行のルールに従い、コード盗用・無断使用はサーバー外の被害も現行M1の指定ロールに相談できることを明記する。自作の記事・プログラムの共有、通常のメンション、友人の招待は自由。宣伝は現行M2のリンク共有チャンネル内のみで自由。自作物の共有を一律に宣伝と扱わない。新たな罰則は求めない。'
  },
  {
    code: 'AK-SHARING', sourceIds: ['1255365833614426132'],
    title: '技術情報の共有とサーバーを拠点にした攻撃の実行を区別する',
    summary: '現行ルールは攻撃や脆弱性の知見・方法の共有を認め、ここを拠点に実際の攻撃を主導することを禁じる。現行法の呼びかけ・調整だけでは実行を主導した場合が抜ける。技術解説や正当な研究、被害相談を保護し、本人が主導したことを具体的証拠で認定する。原文には刑の指定がないので加重しない。'
  }
];

export const submitAlignmentRequest = governanceDatabase.transaction((guildId:string, authorId:string, request:typeof alignmentRequests[number])=>{
  const constitution=getActiveConstitution(guildId);
  const policy=getCivicPolicy(constitution);
  if(guildId!==AKAGUMI_GUILD_ID || !authorId || !constitution?.rules || constitution.rules.recovery || !policy ||
    getGovernanceGuild(guildId)?.status!=='active'||!governanceActionAllowed(guildId,authorId,'petition')) throw Error('受付条件不成立');
  const law=listLaws(guildId,{activeOnly:true,limit:10000}).find(l=>l.code===request.code);
  if(!law?.published_at)throw Error('対象法が未公示');
  if (!alignmentRequests.includes(request)) throw Error('未知の依頼');
  const source='member_rule_alignment:'+law.id;
  const old=governanceDatabase.prepare<[string,string],{id:number}>('SELECT id FROM governance_proposals WHERE guild_id=? AND source=?').get(guildId,source);
  if(old)return old.id;
  const now=Date.now();
  const used = governanceDatabase.prepare<[string,string,number,string,string,number],{n:number}>(`
    SELECT (SELECT COUNT(*) FROM governance_civic_forum_intakes
      WHERE guild_id=? AND author_id=? AND accepted=1 AND created_at>?) +
      (SELECT COUNT(*) FROM governance_proposals WHERE guild_id=? AND proposer_id=?
       AND source LIKE 'member_rule_alignment:%' AND created_at>?) AS n`)
    .get(guildId,authorId,now-86400000,guildId,authorId,now-86400000);
  if (!used || used.n >= policy.proposalsPerDay) throw Error('相談の上限');
  const p=createProposal({guildId,source,kind:'law',title:request.title,summary:'既存ルールと法律第'+law.id+'号の整合について。'+request.summary,
    constitutionId:constitution.id,status:constitution.rules.workflows.law.initial,proposerId:authorId,
    targetType:'law',targetId:law.id,targetHash:law.content_hash,relationType:'amend_law'});
  if(p.workflow_handler!=='parliament_agenda')throw Error('相談の上限または審議手続を確認してください');
  writeAudit({guildId,actorType:'member',actorId:authorId,action:'rules.alignment_requested',targetType:'proposal',targetId:p.id,
    detail:{lawId:law.id,lawHash:law.content_hash,channelId:'1255365538130034750',messageIds:request.sourceIds}});
  return p.id;
});
