import { stripCommentsPreservingStrings } from './closure.js';

export const MAX_CHANGE_CHARS = 12_000;

// Python and SQL use different line comments. Preserve comment characters
// inside string literals and reject ambiguous multi-line constructs.
function scriptLine(line: string, sql: boolean): string | null {
  let quote = '', out = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote) {
      out += c;
      if (c === quote) {
        if (sql && line[i + 1] === quote) out += line[++i]!;
        else quote = '';
      } else if (!sql && c === '\\' && i + 1 < line.length) out += line[++i]!;
      continue;
    }
    if (sql ? line.startsWith('--', i) : c === '#') break;
    if (sql && line.startsWith('/*', i)) {
      const end = line.indexOf('*/', i + 2);
      if (end < 0) return null;
      i = end + 1;
      out += ' ';
      continue;
    }
    if (c === "'" || c === '"' || (sql && c === '`')) quote = c;
    if (sql && c === '[') quote = ']';
    out += c;
  }
  return quote ? null : out.trimEnd();
}

// Leave strings such as URLs intact. Never silently hide code following a
// block comment, or score only the prefix of an ambiguous multi-line edit.
function materialLine(line: string, path: string) {
  if (path.endsWith('.py') || path.endsWith('.sql')) return scriptLine(line, path.endsWith('.sql'));
  if (!path || /\.(?:[cm]?[jt]sx?|css)$/i.test(path)) {
    const sentinel = '\n__SAKANA_END_OF_LINE__';
    const clean = stripCommentsPreservingStrings(line + sentinel);
    if (!clean.endsWith(sentinel)) return null;
    line = clean.slice(0, -sentinel.length);
  }
  if (!path || /\.(?:md|html|svg)$/i.test(path)) {
    line = line.replace(/<!--[\s\S]*?-->/g, ' ');
    if (line.includes('<!--') || line.includes('-->')) return null;
  }
  return line.trimEnd();
}

/** An independent reading of the complete bounded change. Raw Git bytes are
 * bound separately to the receipt, including comments and presentation. */
export function ballotChange(diffText: string): string | null {
  if (typeof diffText !== 'string' ||
    /^(?:\.\.\. \(truncated \d+ chars\)|\[全\d+ファイル変更。以下は各ファイルの先頭差分サンプル|…残り\d+文字は未確認|Binary files |GIT binary patch|rename (?:from|to) |copy (?:from|to) |(?:old|new) mode |Submodule )/mi.test(diffText)) return null;
  const lines: string[] = [];
  let file = '', emittedPath = '';
  let insideHunk = false, changed = false, size = 0;
  for (const raw of diffText.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      const header = /^diff --git a\/(.+?) b\/(.+)$/.exec(raw);
      if (!header || header[1] !== header[2]) return null;
      file = header[2]!; insideHunk = false;
      continue;
    }
    if (raw.startsWith('@@')) { insideHunk = true; continue; }
    const context = insideHunk && raw.startsWith(' ');
    if (!context && (!/^[+-]/.test(raw) || (!insideHunk && /^(?:---|\+\+\+) /.test(raw)))) continue;
    const line = materialLine(raw.slice(1), file);
    if (line === null) return null;
    if (!line.trim()) continue;
    if (file !== emittedPath) {
      emittedPath = file;
      lines.push(file);
      size += file.length + 1;
    }
    size += line.length + 2;
    if (size > MAX_CHANGE_CHARS) return null;
    lines.push(raw[0] + line);
    if (!context) changed = true;
  }
  return changed ? lines.join('\n') : null;
}
