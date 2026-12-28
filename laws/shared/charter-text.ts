import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';

/** Always quote the current charter, including its actual numbering after amendments. */
export function charterText(ids?: readonly string[]): string {
  const articles = INITIAL_CONSTITUTION.articles;
  const selected = ids ? articles.filter((article) => ids.includes(article.id)) : articles;
  // A renamed article must not silently remove a safeguard from a role's context.
  const source = ids && selected.length !== ids.length ? articles : selected;
  return source.map((a) => `憲法第${a.number}条（${a.title}）\n${a.text}`).join('\n\n');
}
