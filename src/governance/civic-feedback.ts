import { ChannelType, PermissionFlagsBits as P, type Guild } from 'discord.js';
import { db } from '../db.js';
import { getCivicRestartAt } from './civic-sources.js';
import { getCivicIssue, issueDecision, type CivicIssue } from './civic-store.js';
import { archivedFeedbackContent, civicPublicText, decisionLabel } from './civic-display.js';
import type { CivicPolicy, GovernanceGuild, Proposal } from './types.js';

// Different subjects can start together. Keep amendments to the same statute in order.
export async function parallelIssues<T>(rows: Proposal[], work: (p:Proposal)=>Promise<T>):Promise<T[]> {
  const groups = new Map<string,number[]>();
  const results:T[] = [];
  for (const [i,p] of rows.entries()) {
    const issue = getCivicIssue(p.id);
    const target = issue ? issueDecision(issue).targetLawId : null;
    const key = target ? 'law:'+target : 'proposal:'+p.id;
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key)!.push(i);
  }
  const todo = [...groups.values()];
  await Promise.all(Array.from({length:Math.min(5,todo.length)}, async()=>{
    for (let group; (group=todo.shift());)
      for (const i of group) results[i]=await work(rows[i]!);
  }));
  return results;
}

const running = new Set<string>();
// A feedback topic never reopens a decision or creates a bill. Only new replies
// can supply new material for later sessions, under the normal consultation limit.
export async function syncFeedback(guild:Guild, gov:GovernanceGuild, policy:CivicPolicy, now:number) {
  if (running.has(guild.id) || gov.guild_id !== guild.id || gov.status !== 'active') return;
  const restart = getCivicRestartAt(guild.id) ?? 0;
  const rows=db.prepare<[string,number,number,number],CivicIssue>(`SELECT * FROM governance_civic_issues
    WHERE guild_id=? AND proposal_id IS NULL AND conclusion IN ('maintain','guidance')
      AND ((thread_id IS NULL AND created_at>?) OR (thread_id IS NOT NULL AND (opinion_until<=? OR created_at<?) AND notice_at IS NULL))
    ORDER BY id LIMIT 25`).all(guild.id,Math.max(now-86400000,restart-1),now,restart);
  if (!rows.length) return;
  running.add(guild.id);
  try {
    const forum = await guild.channels.fetch(gov.parliament_forum_id,{force:true,cache:false});
    const me=await guild.members.fetchMe({force:true,cache:false});
    if (forum?.type!==ChannelType.GuildForum ||
        ![P.ViewChannel,P.ReadMessageHistory,P.SendMessagesInThreads].every(flag=>forum.permissionsFor(guild.roles.everyone)?.has(flag)) ||
        ![P.ViewChannel,P.ReadMessageHistory].every(flag=>forum.permissionsFor(me)?.has(flag))) return;
    const active=await forum.threads.fetchActive();
    const past=await forum.threads.fetchArchived({type:'public',limit:100});
    const topics=[...active.threads.values(),...past.threads.values()];
    for (const row of rows) {
      try {
        const item=issueDecision(row);
        const marker='[議論 #'+row.id+']';
        const matches=(text:string)=>text.startsWith(marker+'\n') || text.startsWith('[意見交換 #'+row.id+']\n');
        if (row.thread_id) {
          const topic=await guild.channels.fetch(row.thread_id,{force:true,cache:false}).catch((e:unknown)=>{
            if ((e as {code?:number})?.code===10003) return null;
            throw e;
          });
          if (topic) {
            if (!topic.isThread() || topic.parentId!==forum.id) continue;
            const starter=await topic.fetchStarterMessage({force:true,cache:false});
            if (starter?.author.id!==me.id || !matches(starter.content)) continue;
            if (row.created_at < restart) {
              const content=archivedFeedbackContent(row);
              if (starter.content!==content) {
                if (topic.archived) await topic.setArchived(false);
                await starter.edit({content,allowedMentions:{parse:[]}});
              }
            }
            if (!topic.locked) await topic.setLocked(true);
            if (!topic.archived) await topic.setArchived(true);
          }
          db.prepare('UPDATE governance_civic_issues SET notice_at=? WHERE id=? AND thread_id=?').run(now,row.id,row.thread_id);
          continue;
        }
        const name='議論'+row.id+'・'+civicPublicText(item.title,75);
        let topic;
        for(const candidate of topics) {
          if(candidate.parentId!==forum.id || !['意見交換','議論'].some(label=>candidate.name.startsWith(label+row.id+'・'))) continue;
          const starter=await candidate.fetchStarterMessage({force:true,cache:false});
          if(starter?.author.id===me.id && matches(starter.content)) {topic=candidate;break;}
        }
        const until=Math.ceil(Math.max(now,Date.now())/1000)*1000+policy.discussionHours*3600000;
        if(!topic){
          if(past.hasMore && [...past.threads.values()].every(t=>(t.archiveTimestamp??now)>=row.created_at)) continue;
          const content=[marker,'**次回以降の国会で再検討**　今回は採決に進みません。新しい情報があれば、このまま返信してください。',civicPublicText(item.summary,420),
            '**今回の判断　'+decisionLabel[item.decision]+'**\n'+civicPublicText(item.reason,300),
            '**別の対応案**\n'+civicPublicText(item.alternatives,260),
            '今のルールで困る点や、見落としている例があれば教えてください。',
            '<t:'+until/1000+':F> までの意見は次回以降の国会で参考にします。投票ではありません。'].join('\n\n');
          topic=await forum.threads.create({name,autoArchiveDuration:10080,message:{content,allowedMentions:{parse:[]}}});
        }
        const starter=await topic.fetchStarterMessage({force:true,cache:false});
        if(topic.parentId!==forum.id || starter?.author.id!==me.id || !matches(starter.content)) continue;
        const deadline=Number(/\n<t:(\d+):F> までの意見/u.exec(starter.content)?.[1])*1000;
        if(!Number.isSafeInteger(deadline)||deadline<=row.created_at || deadline>until) continue;
        db.prepare('UPDATE governance_civic_issues SET thread_id=?,opinion_until=? WHERE id=? AND thread_id IS NULL')
          .run(topic.id,deadline,row.id);
      } catch(error) { console.error('議会の意見交換を再試行します',row.id,error); }
    }
  } finally {running.delete(guild.id);}
}
