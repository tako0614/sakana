import 'dotenv/config';
import { REST, Routes, type APIMessage, type APIChannel, type APIThreadChannel, type APIUser } from 'discord.js';
import { pathToFileURL } from 'node:url';
import { POLITY_CONFIG, resolvePrimaryGuildId, resolveRecordChannelId, resolveVoteChannelId, resolveCourtChannelId, resolveParliamentChannelId } from '../config.js';

type Component = Record<string, any>;
const DETAIL_PREFIX = 'polity:bills:open:';

/** Recognize only a direct, guild-qualified proposal page on the configured law site. */
export function proposalIdFromLegacyUrl(rawUrl: string, guildId: string, publicUrl: string): string | null {
  try {
    const url = new URL(rawUrl);
    const base = new URL(publicUrl);
    if (url.origin !== base.origin || url.search || url.hash || url.username || url.password) return null;
    const basePath = base.pathname.replace(/\/$/, '');
    if (basePath && !url.pathname.startsWith(`${basePath}/`)) return null;
    const suffix = basePath ? url.pathname.slice(basePath.length) : url.pathname;
    const parts = suffix.split('/').filter(Boolean).map(decodeURIComponent);
    if (parts.length !== 3 || parts[0] !== guildId || !['parliament', 'proposal'].includes(parts[1] ?? '')) return null;
    const id = parts[2] ?? '';
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) return null;
    return id;
  } catch {
    return null;
  }
}

/** Return a cloned component tree and count links that can be safely made native. */
export function migrateComponents(components: readonly Component[], guildId: string, publicUrl: string) {
  let changed = 0;
  const next = components.map((row) => {
    const copy = { ...row };
    if (!Array.isArray(row.components)) return copy;
    copy.components = row.components.map((component: Component) => {
      if (component.type !== 2 || component.disabled) return { ...component };
      const native = (id: string, label: string) => {
        const { url, ...rest } = component;
        changed++;
        return { ...rest, style: 2, custom_id: id, label };
      };
      if (/^gov:contest_list(:|$)/.test(component.custom_id ?? '')) return native(`polity:court:mycases:${guildId}`, '自分の案件');
      // Retired handlers cannot accept votes. Leave their historical counts visible.
      if (/^(gov3:ballot:|polity:exec:)/.test(component.custom_id ?? '')) {
        changed++;
        return { ...component, disabled: true };
      }
      if (component.style !== 5 || typeof component.url !== 'string') return { ...component };
      const proposalId = proposalIdFromLegacyUrl(component.url, guildId, publicUrl);
      if (proposalId) return native(DETAIL_PREFIX + proposalId, '議案の詳細');
      const base = publicUrl.replace(/\/$/, '') + '/' + guildId;
      if (component.url === base + '/context') return native(`polity:participation:${guildId}`, '自動投票');
      if (component.url === base + '/parliament') return native('polity:bills:browse:0', '議案を見る');
      if (component.url === base + '/court' || (component.url.startsWith(base + '/court#case-') && /^#case-[\w-]+$/.test(component.url.slice((base + '/court').length))))
        return native(`polity:court:mycases:${guildId}`, '自分の案件');
      if (component.url === publicUrl + '/?guild=' + guildId && component.label === '法令集')
        return native(`polity:rules:details:${guildId}`, '判断基準と対象外');
      if (component.url.startsWith('https://discord.com/channels/' + guildId + '/') && ['議会スレッドを見る','法案・審議'].includes(component.label)) {
        changed++;
        return { ...component, label: '話し合いを見る' };
      }
      return { ...component };
    });
    return copy;
  });
  return { components: next, changed };
}

function configuredPublicUrl(): string {
  return (process.env.GOVERNANCE_LAW_PUBLIC_URL ?? process.env.GOVERNANCE_LAW_SITE_URL ?? POLITY_CONFIG.web.publicUrl ?? '').trim().replace(/\/$/, '');
}

async function migrate() {
  const apply = process.argv.includes('--apply');
  const token = process.env.DISCORD_TOKEN?.trim();
  const guildId = resolvePrimaryGuildId();
  const publicUrl = configuredPublicUrl();
  const channelIds = [...new Set([resolveVoteChannelId(), resolveRecordChannelId()].filter((v): v is string => Boolean(v)))];
  if (!token || !guildId || !publicUrl || channelIds.length === 0) {
    throw new Error('DISCORD_TOKEN, primary guild, public law URL, and configured vote/record channel IDs are required.');
  }
  const rest = new REST({ version: '10' }).setToken(token);
  const me = await rest.get(Routes.user()) as APIUser;
  if (me.id !== process.env.DISCORD_CLIENT_ID?.trim()) throw new Error('Unexpected bot');
  const forums = [resolveCourtChannelId(), resolveParliamentChannelId()].filter((v): v is string => Boolean(v));
  const active = await rest.get(Routes.guildActiveThreads(guildId)) as { threads: APIThreadChannel[]; has_more?: boolean };
  for (const t of active.threads) if (forums.includes(t.parent_id ?? '')) channelIds.push(t.id);
  const archived = new Set<string>();
  for (const forum of forums) {
    const query = new URLSearchParams({ limit: '100' });
    while (true) {
      const page = await rest.get(Routes.channelThreads(forum, 'public'), { query }) as { threads: APIThreadChannel[]; has_more?: boolean };
      for (const t of page.threads) if (t.parent_id === forum) {
        archived.add(t.id);
        channelIds.push(t.id);
      }
      const before = page.threads.at(-1)?.thread_metadata?.archive_timestamp;
      if (!page.has_more || !before || before === query.get('before')) break;
      query.set('before',before);
    }
  }
  let scanned = 0, edits = 0, controls = 0;
  for (const channelId of new Set(channelIds)) {
    const channel = await rest.get(Routes.channel(channelId)) as APIChannel;
    if (!('guild_id' in channel) || channel.guild_id !== guildId) throw new Error('Unexpected guild');
    const query = new URLSearchParams({ limit: '100' });
    while (true) {
      const page = await rest.get(Routes.channelMessages(channelId), { query }) as APIMessage[];
      for (const m of page) {
        scanned++;
        if (m.author.id !== me.id || !m.components?.length) continue;
        const result = migrateComponents(m.components, guildId, publicUrl);
        if (!result.changed) continue;
        const buttons = result.components.flatMap(r=>r.components??[]);
        const ids = buttons.map(b=>b.custom_id).filter(Boolean);
        if (new Set(ids).size !== ids.length) throw new Error('Duplicate button on ' + m.id);
        console.log(apply?'APPLY':'DRY',channelId,m.id,result.changed,archived.has(channelId)?'archived':'');
        edits++;
        controls+=result.changed;
        if (!apply) continue;
        const url = Routes.channelMessage(channelId,m.id);
        const live = await rest.get(url) as APIMessage;
        if (JSON.stringify(live.components) !== JSON.stringify(m.components)) throw new Error('Card changed concurrently');
        const updated = await rest.patch(url,{body:{components:result.components,allowed_mentions:{parse:[]}}}) as APIMessage;
        if (!updated.components || migrateComponents(updated.components,guildId,publicUrl).changed || updated.content !== m.content)
          throw new Error('Card verification failed: ' + m.id);
      }
      if (page.length < 100) break;
      query.set('before',page.at(-1)!.id);
    }
  }
  console.log({apply, scanned, edits, controls});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  migrate().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
