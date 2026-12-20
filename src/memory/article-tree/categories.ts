import Database from 'better-sqlite3';
import { articleBuildControl } from './control.js';
import type { ArticleCategory } from './organization-plan.js';
import { articlePath, type ArticleTree } from './store.js';

export function articleCategories(candidate: string): ArticleCategory[] {
  const db = new Database(candidate, { readonly: true, fileMustExist: true, timeout: 200 });
  try {
    const rows = db.prepare<[], { path: string }>('SELECT path FROM article_pages ORDER BY path').all();
    const result = new Map(rows.map(row => [row.path.split('/')[0]!, '']));
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE name='article_organization_taxonomy'").get();
    const saved = exists ? db.prepare<[], { body: string }>('SELECT body FROM article_organization_taxonomy WHERE id=1').get() : undefined;
    if (saved) for (const item of JSON.parse(saved.body) as ArticleCategory[]) result.set(item.path, item.description);
    for (const [name, change] of Object.entries(articleBuildControl(candidate).categories ?? {})) {
      if (change.action === 'add') result.set(name, change.description);
    }
    return [...result].map(([path, description]) => ({ path, description }));
  } finally { db.close(); }
}

/** Adopt administrator taxonomy edits in the same writer that publishes articles. */
export function applyArticleCategoryChanges(candidate: string, db: Database.Database, tree: ArticleTree,
  current: readonly ArticleCategory[]): ArticleCategory[] {
  const desired = Object.entries(articleBuildControl(candidate).categories ?? {});
  if (!desired.length) return [...current];
  db.exec('CREATE TABLE IF NOT EXISTS article_category_receipts (id TEXT PRIMARY KEY)');
  const done = db.prepare<[string]>('SELECT 1 FROM article_category_receipts WHERE id=?');
  const waiting = desired.filter(([, action]) => !done.get(action.id));
  if (!waiting.length) return [...current];
  const next = new Map(current.map(item => [item.path, item.description]));
  for (const [name, change] of waiting) {
    if (change.action === 'add') next.set(name, change.description);
    else {
      next.delete(name);
      if (!next.has('others')) next.set('others', '分類を見直している記事');
    }
    const from = change.action === 'remove' ? name : change.from;
    const target = change.action === 'remove' ? 'others/' + name : name;
    if (from && from !== target && !target.startsWith(from + '/')) {
      const snapshot = () => tree.organization.snapshot().filter(({ page }) => page.path === from || page.path.startsWith(from + '/'));
      const selected = snapshot().sort((a, b) => b.page.path.length - a.page.path.length);
      for (const { page, revision } of selected) {
        const path = articlePath(target + page.path.slice(from.length), 'category target');
        if (tree.hasPage(path)) continue;
        tree.organization.apply({ kind: 'move', from: page.path, to: path, fromRevision: revision });
      }
      // Recheck on the following boundary if an affected article changed, or
      // keep discontinuities visible if a destination already exists.
      if (snapshot().length) continue;
    }
    db.prepare('INSERT OR IGNORE INTO article_category_receipts VALUES (?)').run(change.id);
  }
  return [...next].map(([path, description]) => ({ path, description }));
}
