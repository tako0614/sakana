// A partially visible page needs an address that does not reveal its saved title or path.
export const excerptPrefix = '~excerpt/';
export const excerptTitle = '原文を確認できる段落';
export function excerptId(path: string): number | undefined {
  const match = /^~excerpt\/([1-9]\d*)$/u.exec(path);
  if (!match) return undefined;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) ? id : undefined;
}
