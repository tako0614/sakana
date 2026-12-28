/**
 * The repository is the unit of law. Draft access, enactment tier and public
 * disclosure are distinct decisions. A working directory also contains data
 * and operational files which are never part of an amendment.
 */
export const FOUNDATION_ROOTS = ['host/', 'engines/'] as const;
export const PROPOSAL_ROOTS = [
  'constitution/', 'laws/', ...FOUNDATION_ROOTS, 'worker/src/', 'worker/migrations/', 'worker/test/', 'tests/', 'scripts/',
] as const;
export const PROPOSAL_FILES = [
  'README.md', 'worker/README.md', 'package.json', 'package-lock.json', 'tsconfig.json', 'worker/tsconfig.json', 'worker/package.json', 'worker/package-lock.json', 'requirements.txt',
] as const;
export const EXCLUDED_PATHS = [
  'config.ts', '.git/', '.env', 'credentials/', 'worker/wrangler.jsonc', 'worker/.dev.vars',
] as const;

export function isFoundationSource(path: string): boolean {
  return FOUNDATION_ROOTS.some(root => path.startsWith(root));
}

function validSegments(path: string): boolean {
  if (!path || /[\\\u0000-\u001f\u007f]/.test(path) || path !== path.trim()) return false;
  return path.split('/').every(part =>
    part && !part.startsWith('.') && part === part.trim() &&
    !/^(?:node_modules|dist|credentials|secrets|data|__pycache__)$/i.test(part) &&
    !/^(?:secrets?|credentials?|passwords?)\./i.test(part) &&
    !/^tokens?\.(?:json|sql|md)$/i.test(part) &&
    !/\.(?:key|pem|p12|pfx|sqlite|sqlite3|db)(?:\.|$)/i.test(part));
}

export function isProposalDirectory(path: string): boolean {
  if (!validSegments(path)) return false;
  return PROPOSAL_ROOTS.some(root => root.startsWith(path + '/') || (path + '/').startsWith(root));
}

export function isProposalPath(path: string): boolean {
  if (!validSegments(path) || EXCLUDED_PATHS.some(prefix => path.startsWith(prefix))) return false;
  if (PROPOSAL_FILES.some(file => file === path)) return true;
  if (!PROPOSAL_ROOTS.some(root => path.startsWith(root))) return false;
  if (isFoundationSource(path)) return /\.(?:tsx?|m?js|py|md|sql)$/.test(path);
  return /\.(?:tsx?|jsx?|mjs|py|md|sql|json|css|html|svg)$/.test(path);
}
