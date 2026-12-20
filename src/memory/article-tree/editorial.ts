import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { ArticleSourceScope } from './recall-index.js';
import type { ArticleTree } from './store.js';
import { ARTICLE_OVERVIEW_FORMAT, articleBranchTitle, readArticleOverview, writeArticleOverview } from './root-overview.js';
import { editArticleWindow } from './editor.js';
import { ArticleEditConflict } from './draft-stage.js';
import { migrateArticleBranchLeads, readArticleLead, writeArticleLead } from './branch-lead.js';
import { isDatedArticleLabel } from './organization-plan.js';
import { stablePersonPage } from './organization-store.js';

const signature = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
type ArticleRevision = { path: string; updatedAt: number; lastParagraph: number; hasLead: number; bodyCount: number; bodyUpdated: number; leadUpdated: number };
type PassageRevision = { path: string; paragraph: number; updated: number };
type EvidenceLink = PassageRevision & { target: string; isLead: number };

function wikiEvidenceLinks(db: Database.Database) {
  const links = db.prepare<[], EvidenceLink>(`SELECT part.path, part.id AS paragraph, part.updated_at AS updated,
    link.to_path AS target, part.lead_order IS NOT NULL AS isLead
    FROM article_links link JOIN article_paragraphs part ON part.id=link.paragraph_id
    WHERE part.path <> link.to_path ORDER BY part.path,part.id,link.to_path`).all();
  const outgoing = new Map<string, Set<string>>();
  const incoming = new Map<string, PassageRevision[]>();
  for (const { path, paragraph, updated, target, isLead } of links) {
    if (!outgoing.has(path)) outgoing.set(path, new Set());
    outgoing.get(path)!.add(target);
    // Introductions may refer to ordinary evidence. They are never evidence inputs for other introductions.
    if (isLead) continue;
    if (!incoming.has(target)) incoming.set(target, []);
    incoming.get(target)!.push({ path, paragraph, updated });
  }
  return { incoming, outgoing };
}


function retainDistinctProfileSections<T extends { text: string; sources: readonly { id: string }[] }>(
  existing: readonly T[], proposed: readonly T[]): T[] {
  const normalized = (text: string) => text.normalize('NFC').toLocaleLowerCase().replace(/\s+/gu, ' ').trim();
  const proposedIds = proposed.map(section => new Set(section.sources.map(source => source.id)));
  const kept = [...proposed];
  for (const section of existing) {
    const ids = new Set(section.sources.map(source => source.id));
    const overlaps = proposedIds.some(other => [...ids].some(id => other.has(id)));
    const duplicate = kept.some(other => normalized(other.text) === normalized(section.text));
    if (!overlaps && !duplicate) kept.push(section);
  }
  return kept;
}

function articleBodyRevision(article?: Pick<ArticleRevision, 'bodyCount' | 'bodyUpdated' | 'lastParagraph'>) {
  return article?.bodyCount ? [article.bodyCount, article.bodyUpdated, article.lastParagraph] : [];
}

export async function editWikiNavigation(db: Database.Database, tree: ArticleTree,
  canRead: ArticleSourceScope, input: Omit<Parameters<typeof editArticleWindow>[0], 'windowId' | 'conversations' | 'tree' | 'editorial'> & {
    getSource: NonNullable<Parameters<typeof editArticleWindow>[0]['editorial']>['getSource']; assertScope(): void;
    bottomUp?: boolean; force?: boolean; detailPaths?: readonly string[]; profileBatchSize?: number;
  }): Promise<{ root: number; pages: number } | null> {
  input.assertScope();
  const bottomUp = input.bottomUp === true;
  const profileBatchSize = input.profileBatchSize;
  if (profileBatchSize !== undefined && (!Number.isSafeInteger(profileBatchSize) || profileBatchSize < 1)) {
    throw new RangeError('profileBatchSize must be a positive safe integer');
  }
  const profileRepair = profileBatchSize !== undefined;
  const detailPaths = input.detailPaths && new Set(input.detailPaths);
  migrateArticleBranchLeads(db, tree, canRead, input.getSource);
  // Decide what to revisit from committed revisions. The editor opens and verifies the selected articles on demand.
  const articles = db.prepare<[], ArticleRevision>(`SELECT page.path,
    max(page.updated_at,max(part.updated_at)) AS updatedAt,
    max(CASE WHEN part.lead_order IS NULL THEN part.id ELSE 0 END) AS lastParagraph,
    max(part.lead_order IS NOT NULL) AS hasLead,
    sum(part.lead_order IS NULL) AS bodyCount, max(CASE WHEN part.lead_order IS NULL THEN part.updated_at ELSE 0 END) AS bodyUpdated,
    max(CASE WHEN part.lead_order IS NOT NULL THEN part.updated_at ELSE 0 END) AS leadUpdated
    FROM article_pages page JOIN article_paragraphs part ON part.path=page.path GROUP BY page.path ORDER BY page.path`).all();
  if (!articles.length) return null;
  const byPath = new Map(articles.map(article => [article.path, article]));
  db.exec(`CREATE TABLE IF NOT EXISTS article_editorial_review (
    path TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, reviewed_at INTEGER NOT NULL
  )`);
  const current = readArticleOverview(db, canRead);
  const hasFormat = db.prepare<[], { name: string }>('PRAGMA table_info(article_root_overview)').all()
    .some(column => column.name === 'format');
  const overview = hasFormat ? db.prepare<[], { updated_at: number; format: number }>(
    'SELECT updated_at,format FROM article_root_overview WHERE id=1').get() : undefined;
  const invalidOverview = overview?.format !== ARTICLE_OVERVIEW_FORMAT || !current.sections.length ||
    (bottomUp && (!current.lead || Boolean(current.sections[0]?.heading))) ||
    current.sections.some(section => /\[[^\]\n]+\]\(/u.test(section.text));
  const groups = new Map<string, Map<string, ArticleRevision>>();
  for (const article of bottomUp ? [] : articles) {
    let child = article.path;
    const visited = new Set<string>([child]);
    const legacy = article.path.split('/');
    for (let parent = legacy.slice(0, -1).join('/'); parent && !visited.has(parent);
      parent = legacy.slice(0, -1).join('/')) {
      visited.add(parent);
      const group = groups.get(parent) ?? new Map<string, ArticleRevision>();
      const previous = group.get(child);
      if (!previous || article.bodyUpdated > previous.bodyUpdated) group.set(child, article);
      groups.set(parent, group);
      child = parent;
      legacy.pop();
    }
  }
  const reviewed = new Map(db.prepare<[], { path: string; fingerprint: string; reviewed_at: number }>(
    'SELECT path,fingerprint,reviewed_at FROM article_editorial_review').all().map(row => [row.path, row]));
  const reviewedKey = (path: string) => profileRepair ? 'profile-repair:' + path : path;
  const { incoming, outgoing } = wikiEvidenceLinks(db);
  const references = new Map([...incoming].map(([path, rows]) => [path, new Set(rows.map(row => row.path)).size]));
  const outgoingPaths = (path: string) => [...(outgoing.get(path) ?? [])].filter(key => byPath.get(key)?.bodyCount);
  const topicFingerprint = (path: string, related: Iterable<string> = outgoingPaths(path)) => {
    const body = articleBodyRevision(byPath.get(path));
    const citing = incoming.get(path) ?? [];
    const sources = [...new Set([...related, ...citing.map(row => row.path)])].sort()
      .flatMap(key => byPath.get(key)?.bodyCount ? [[key, articleBodyRevision(byPath.get(key))]] : []);
    return sources.length ? 'article-evidence:' + signature([body, citing, sources]) : 'article-detail:' + signature(body);
  };
  // This is an evidence-rich reading list, not a fixed quota for each branch.
  // The editor decides which subjects matter to the article after opening originals.
  const score = (article: ArticleRevision) =>
    Math.min(references.get(article.path) ?? 0, 8) * 6 +
    Math.min(article.bodyCount + Number(Boolean(article.hasLead)), 8) * 3 +
    Math.min(groups.get(article.path)?.size ?? 0, 8) * 2;
  const compareSubjects = (a: ArticleRevision, b: ArticleRevision) =>
    bottomUp ? score(b) - score(a) || b.bodyUpdated - a.bodyUpdated || a.path.localeCompare(b.path) :
      Number(isDatedArticleLabel(a.path.split('/').at(-1)!)) -
        Number(isDatedArticleLabel(b.path.split('/').at(-1)!)) ||
      (references.get(b.path) ?? 0) - (references.get(a.path) ?? 0) ||
      (groups.get(b.path)?.size ?? 0) - (groups.get(a.path)?.size ?? 0) ||
      b.bodyCount - a.bodyCount || a.path.localeCompare(b.path);
  const discovered = [...groups]
    .map(([path, group]) => {
      const children = [...group.values()];
      const page = byPath.get(path);
      const fingerprint = 'parent-wiki:' + signature([page?.bodyCount, page?.bodyUpdated,
        [...group].map(([child, representative]) => [child, representative.path, representative.bodyCount,
          representative.bodyUpdated, representative.leadUpdated, representative.lastParagraph])]);
      const prior = reviewed.get(path);
      return { path, children, fingerprint, prior, reviewedAt: prior?.reviewed_at ?? 0, hasLead: Boolean(page?.hasLead) };
    }).filter(branch => branch.fingerprint !== branch.prior?.fingerprint)
    .sort((a, b) => Number(a.path.includes('/')) - Number(b.path.includes('/')) ||
      Number(a.hasLead) - Number(b.hasLead) || a.reviewedAt - b.reviewedAt || b.children.length - a.children.length);
  const checked = new Map<string, ReturnType<ArticleTree['readHeader']>>();
  const readHeader = (path: string) => {
    if (!checked.has(path)) checked.set(path, tree.readHeader(path));
    return checked.get(path);
  };
  const samplePaths = (items: readonly ArticleRevision[], limit: number, includeRecent = true) => {
    const substantial = [...items].sort(compareSubjects);
    const recent = (includeRecent ? items.filter(article => bottomUp || article.bodyCount > 1) : [])
      .sort((a, b) => (bottomUp ? b.bodyUpdated - a.bodyUpdated : b.updatedAt - a.updatedAt) ||
        b.lastParagraph - a.lastParagraph);
    const paths = new Set<string>();
    for (const { path } of [...substantial.slice(0, Math.ceil(limit * (bottomUp ? 0.7 : 0.75))),
      ...recent.slice(0, limit), ...substantial]) {
      const header = readHeader(path);
      if (header) paths.add(header.path);
      if (paths.size >= limit) break;
    }
    return [...paths];
  };
  const rootReview = reviewed.get('');
  const requireOverview = invalidOverview || Boolean(rootReview && !rootReview.fingerprint.startsWith('root-wiki:'));
  const checkRoot = input.force === true || requireOverview ||
    Date.now() - Math.max(overview?.updated_at ?? 0, rootReview?.reviewed_at ?? 0) >= 30 * 60_000;
  const linkedRootPaths = bottomUp ? [...new Set(current.sections.flatMap(section =>
    [...(section.paths ?? []), ...(section.links ?? []).map(link => link.path)]))]
    .flatMap(path => {
      const header = readHeader(path);
      return header ? [header.path] : [];
    }) : [];
  const rootSamples = profileRepair ? [] : bottomUp ? [...new Set([...linkedRootPaths, ...samplePaths(articles, 24, false)])]
    : !checkRoot ? [] : [...groups].filter(([path]) => !path.includes('/'))
      .map(([path, items]) => [...(readHeader(path) ? [path] : []), ...samplePaths([...items.values()], 8)])
      .reduce<string[]>((paths, branch, i, branches) => {
        for (const [position, path] of branch.entries()) paths[position * branches.length + i] = path;
        return paths;
      }, []).filter(Boolean).slice(0, 36);
  const rootFingerprint = (bottomUp ? 'root-wiki:links:' : 'root-wiki:') + signature(rootSamples.map(path => {
    const article = byPath.get(path);
    return bottomUp ? [path, articleBodyRevision(article), article?.leadUpdated] : article;
  }));
  const updateRoot = !profileRepair && !detailPaths && (requireOverview || (checkRoot && rootReview?.fingerprint !== rootFingerprint));
  const branches: { path: string; fingerprint: string; samples: string[]; subject?: boolean; title?: string; passages?: { path: string; paragraph: number }[] }[] = [];
  for (const { path, fingerprint, children } of detailPaths || profileRepair ? [] : discovered) {
    if (/^people\/\d+$/u.test(path)) continue; // Profiles are composed with their contributions across the wiki.
    if (tree.resolvePath(path) !== path) continue;
    const samples = samplePaths(children, 8);
    if (!samples.length) continue;
    branches.push({ path, fingerprint, samples });
    if (branches.length === 3) break;
  }
  // The same person can be the subject of passages on several project or culture pages.
  // Collect those passages before composing a profile, including for a person who has no page yet.
  type Mention = { userId: string; path: string; paragraph: number; updated: number; authorName: string };
  const mentions = db.prepare<[], Mention>(`SELECT s.user_id AS userId,p.path,p.id AS paragraph,p.updated_at AS updated,
    (SELECT author_name FROM article_sources WHERE paragraph_id=p.id AND author_id=s.user_id ORDER BY created_at DESC LIMIT 1) AS authorName,
    (SELECT min(created_at) FROM article_sources WHERE paragraph_id=p.id) AS firstSourceAt
    FROM article_subjects s JOIN article_paragraphs p ON p.id=s.paragraph_id
    WHERE p.lead_order IS NULL ORDER BY s.user_id,firstSourceAt,p.id`).all();
  const byPerson = new Map<string, Mention[]>();
  for (const row of mentions) {
    const set = byPerson.get(row.userId) ?? [];
    set.push(row);
    byPerson.set(row.userId, set);
  }
  const personName = db.prepare<[number, string], { id: string }>(`SELECT message_id AS id FROM article_sources
    WHERE paragraph_id=? AND author_id=? ORDER BY created_at DESC`);
  const subjectCandidates: { path: string; rows: readonly PassageRevision[]; fingerprint: string; weight: number;
    profile?: boolean }[] = [...byPerson].map(([id, rows]) => {
      const path = 'people/' + id;
      const names = [...new Set(rows.map(row => row.authorName?.trim()).filter((name): name is string => Boolean(name)))];
      const fingerprint = 'profile-detail:3:' + signature([names, rows]);
      return { path, rows, fingerprint, weight: rows.length + Math.min(new Set(rows.map(row => row.path)).size, 8) * 8, profile: true };
    });
  // Use the same editorial pass for multi-paragraph leaves. Only changes to ordinary prose
  // schedule another review. Writing the introduction must not make itself due again.
  for (const page of articles) {
    const person = /^people\/\d+$/u.test(page.path);
    if (person && byPerson.has(page.path.slice('people/'.length))) continue;
    const citedBy = incoming.get(page.path) ?? [];
    const tracked = bottomUp && (outgoingPaths(page.path).length > 0 ||
      reviewed.get(page.path)?.fingerprint.startsWith('article-evidence:'));
    if (profileRepair || (detailPaths ? !detailPaths.has(page.path) :
      person || groups.has(page.path) || (page.bodyCount < 2 && !citedBy.length && !tracked))) continue;
    subjectCandidates.push({ path: page.path, rows: bottomUp ? citedBy : [],
      fingerprint: bottomUp ? topicFingerprint(page.path) : 'article-detail:' + signature(articleBodyRevision(page)),
      weight: page.bodyCount + citedBy.length });
  }
  const due = subjectCandidates.filter(({ path, fingerprint, profile }) => profileRepair ? profile === true &&
    Boolean(byPerson.get(path.slice('people/'.length))?.some(row => row.authorName?.trim())) &&
    reviewed.get(reviewedKey(path))?.fingerprint !== fingerprint :
    detailPaths ? detailPaths.has(path) : reviewed.get(path)?.fingerprint !== fingerprint && !branches.some(branch => branch.path === path)).sort((a, b) =>
      (reviewed.get(reviewedKey(a.path))?.reviewed_at ?? 0) - (reviewed.get(reviewedKey(b.path))?.reviewed_at ?? 0) ||
      (profileRepair ? Number(Boolean(byPath.get(a.path))) - Number(Boolean(byPath.get(b.path))) : 0) || b.weight - a.weight);
  const queue = profileRepair ? due.slice(0, profileBatchSize) : detailPaths ? due : [...new Set([
    ...due.filter(candidate => candidate.path.startsWith('people/')).slice(0, 2),
    ...due.filter(candidate => !candidate.path.startsWith('people/')).slice(0, 1),
    ...due
  ])];
  const latestBody = db.prepare<[string], { paragraph: number }>(`SELECT id AS paragraph FROM article_paragraphs
    WHERE path=? AND lead_order IS NULL ORDER BY updated_at DESC,id DESC LIMIT 1`);
  let selected = 0;
  for (const { path, rows, fingerprint, profile } of queue) {
    const isPerson = stablePersonPage(path);
    const related = new Set(rows.map(row => row.path));
    if (bottomUp && !isPerson) for (const key of outgoingPaths(path)) related.add(key);
    const samples = samplePaths([...Array.from(related, key => byPath.get(key)!), ...(groups.get(path)?.values() ?? [])],
      profileRepair && profile ? 24 : 8);
    const sampledRows = rows.filter(row => samples.includes(row.path));
    let title = readHeader(path)?.title;
    if (!title && samples.length) {
      for (const row of rows) {
        if (!samples.includes(row.path)) continue;
        const name = personName.all(row.paragraph, path.slice('people/'.length)).map(source => input.getSource(source.id)?.authorName).find(Boolean);
        if (name) { title = name; break; }
      }
    }
    if (!title || (rows.length && !samples.length)) {
      if (profileRepair && profile) db.prepare(`INSERT INTO article_editorial_review(path,fingerprint,reviewed_at) VALUES (?,?,?)
        ON CONFLICT(path) DO UPDATE SET fingerprint=excluded.fingerprint,reviewed_at=excluded.reviewed_at`)
        .run(reviewedKey(path), fingerprint, Date.now());
      continue;
    }
    const byDate = [sampledRows[0], sampledRows[Math.floor(sampledRows.length / 2)], sampledRows.at(-1)].filter(row => row !== undefined);
    const byArticle = samples.flatMap(sample => {
      const matching = sampledRows.filter(row => row.path === sample);
      return [matching[0], matching.at(-1)].filter(row => row !== undefined);
    });
    const followUps = bottomUp && !isPerson ? samples.flatMap(path => {
      const row = latestBody.get(path);
      return row ? [{ path, paragraph: row.paragraph }] : [];
    }) : [];
    const profilePassages = profileRepair && profile ? sampledRows : [];
    const passages = [...new Map([...profilePassages, ...followUps, ...byDate, ...byArticle].map(({ path, paragraph }) =>
      [paragraph, { path, paragraph }])).values()];
    branches.push({ path, title, fingerprint, samples, subject: true, passages });
    if (++selected === (profileRepair ? profileBatchSize : detailPaths?.size ?? 3)) break;
  }
  if (detailPaths && selected !== detailPaths.size) throw new Error('A selected detail article is outside the readable Wiki');
  if (profileRepair && selected === 0) return null;
  const targets = branches.map(({ path, samples, subject, title, passages }) => ({ path, subject, passages,
    title: title ?? articleBranchTitle(path, readHeader(path)?.title ?? path.split('/').at(-1)!), samples,
    needsLead: !byPath.get(path)?.hasLead }));
  if (updateRoot) targets.unshift({ path: '', subject: undefined, passages: undefined,
    title: 'サーバーの記憶', needsLead: false, samples: rootSamples });
  if (!targets.length) return null;

  const candidates = !bottomUp || detailPaths ? [] : [...new Set([
    ...branches.flatMap(branch => [branch.path, ...branch.samples]),
    ...(updateRoot ? rootSamples : [])
  ])].flatMap(path => {
    const header = byPath.get(path)?.bodyCount && readHeader(path);
    return header ? [{ path, title: header.title, summary: header.summary.slice(0, 160) }] : [];
  });

  const overviews = new Map(branches.map(({ path }) => [path, readArticleLead(db, path, canRead)]));
  if (updateRoot) overviews.set('', current);
  const windowId = 'editorial:' + signature([...(updateRoot && bottomUp ? ['root-edition-v1'] : []), targets, candidates,
    branches.map(branch => branch.fingerprint),
    branches.map(branch => byPath.get(branch.path)),
    [...overviews].map(([path, value]) => [path, value.revision]),
    updateRoot ? [current.revision, overview?.updated_at, overview?.format, rootFingerprint, rootReview?.reviewed_at] : null]);
  const editor = await editArticleWindow({ ...input, windowId, conversations: [], tree,
    editorial: { targets, candidates, allowSynthesis: bottomUp && !detailPaths && !profileRepair, inlineLinks: bottomUp || Boolean(detailPaths),
      overviews: new Map([...overviews].map(([path, value]) => [path, value.sections])),
      requireOverview: requireOverview && !detailPaths, getSource: input.getSource } });
  return db.transaction(() => {
    input.assertScope();
    for (const [path, prior] of overviews) {
      const revision = path ? readArticleLead(db, path, canRead).revision : readArticleOverview(db, canRead).revision;
      if (revision !== prior.revision) throw new Error('The article changed during editing');
    }
    editor.assertCurrent();
    const changes = editor.prepareOverviews();
    const concepts = editor.prepareConcepts();
    // The source archive is checked by the editor. Check committed Wiki bodies as well, so a draft
    // based on an old body cannot replace a newer introduction. A no-op still acknowledges only its old input.
    const body = db.prepare<[string], Pick<ArticleRevision, 'bodyCount' | 'bodyUpdated' | 'lastParagraph'>>(`
      SELECT count(*) AS bodyCount, max(updated_at) AS bodyUpdated, max(id) AS lastParagraph
      FROM article_paragraphs WHERE path=? AND lead_order IS NULL`);
    const inspected = new Set(targets.filter(target => changes.has(target.path))
      .flatMap(target => [target.path, ...target.samples]));
    for (const path of concepts.keys()) for (const section of changes.get(path) ?? []) {
      for (const link of section.links ?? []) inspected.add(link.path);
    }
    for (const path of inspected) if (path && signature(articleBodyRevision(byPath.get(path))) !==
      signature(articleBodyRevision(body.get(path)))) throw new ArticleEditConflict(path);
    for (const [path, title] of concepts) {
      if (tree.hasPage(path)) throw new Error('A concept with that identity was created during editing');
      writeArticleLead(tree, path, title, changes.get(path)!, canRead, input.getSource);
    }
    for (const { path, title } of targets) {
      const sections = changes.get(path);
      if (!sections) continue;
      if (path) {
        const finalSections = profileRepair && stablePersonPage(path)
          ? retainDistinctProfileSections(overviews.get(path)?.sections ?? [], sections) : sections;
        writeArticleLead(tree, path, title, finalSections, canRead, input.getSource);
      } else writeArticleOverview(db, sections);
    }
    const root = changes.get('');
    const record = db.prepare(`INSERT INTO article_editorial_review(path,fingerprint,reviewed_at) VALUES (?,?,?)
      ON CONFLICT(path) DO UPDATE SET fingerprint=excluded.fingerprint,reviewed_at=excluded.reviewed_at`);
    if (updateRoot) record.run('', rootFingerprint, Date.now());
    const writtenLinks = db.prepare<[string], { target: string }>(`SELECT DISTINCT link.to_path AS target
      FROM article_links link JOIN article_paragraphs part ON part.id=link.paragraph_id
      WHERE link.from_path=? AND link.to_path<>link.from_path`);
    // Accept our own link changes with the evidence snapshot seen at scheduling time. A concurrent body edit
    // still changes the next fingerprint. A save to derived prose cannot enqueue its own sources.
    const reviewedTopic = (path: string) => topicFingerprint(path, writtenLinks.all(path).map(row => row.target));
    for (const { path, fingerprint, subject } of branches) {
      const hasLead = changes.has(path) || Boolean(overviews.get(path)?.sections.length);
      record.run(reviewedKey(path), bottomUp && changes.has(path) && !stablePersonPage(path) ? reviewedTopic(path) :
        hasLead || subject ? fingerprint : '', Date.now());
    }
    for (const path of concepts.keys()) record.run(path, reviewedTopic(path), Date.now());
    return { root: root?.length ?? 0, pages: changes.size - Number(Boolean(root)) };
  }).immediate();
}
