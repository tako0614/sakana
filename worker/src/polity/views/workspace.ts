import type { KernelMeta } from '../layout.ts';
import { esc, formatJst, renderSafeMarkdown, renderSafeMarkdownWithToc, safeJsonParse } from '../security.ts';
import {
  auditEventLabel,
  docKindLabel,
  formatBytes,
  ICON_COMMIT,
  ICON_EXTERNAL,
  ICON_FILE,
  ICON_FOLDER,
  renderClickableBreadcrumbs,
  renderDiffBlocks,
  renderUnifiedTreeHtml,
  ruleNameLabel,
  statusPill,
  tierPill,
  wrapUnifiedWorkspace,
  type AuditRow,
  type ChronicleRow,
  type CodeFileRow,
  type CodeSearchHit,
  type GitCommitRow,
  type ProposalRow,
  type WorkspaceTreeData,
} from './shared.ts';

/**
 * Tab 4 Workspace Views (`worker/src/polity/views/workspace.ts`):
 * Git-Native Repository Browser (`/code`, `/tree/*`), Blob Viewer (`/blob/*`),
 * Code Search (`/search`), Git Commit History (`/commits`, `/commit/:sha`),
 * Chronicle Whitepaper (`/chronicle`), and Verifiable Audit Log (`/audit`).
 */

function summarizeAuditPayload(b: AuditRow): string {
  const p = safeJsonParse<Record<string, unknown>>(b.payload_json, {});
  const parts: string[] = [];
  if (typeof p.title === 'string' && p.title.trim()) parts.push(p.title.trim().slice(0, 60));
  if (typeof p.subject === 'string' && p.subject.trim()) parts.push(p.subject.trim().slice(0, 60));
  if (typeof p.ruleId === 'string' && p.ruleId.trim()) parts.push(ruleNameLabel(p.ruleId));
  if (typeof p.domain === 'string' && p.domain.trim()) parts.push(p.domain.trim());
  if (typeof p.tagName === 'string' && p.tagName.trim()) parts.push(`判決: ${p.tagName.trim()}`);
  if (typeof p.version === 'string' && p.version.trim()) parts.push(p.version.trim());
  if (typeof p.summary === 'string' && p.summary.trim() && parts.length === 0) parts.push(p.summary.trim().slice(0, 72));
  if (typeof p.reason === 'string' && p.reason.trim() && parts.length === 0) parts.push(p.reason.trim().slice(0, 72));
  if (b.new_commit) {
    parts.push(`${(b.old_commit || '—').slice(0, 7)} → ${b.new_commit.slice(0, 7)}`);
  }
  return parts.join(' · ') || '—';
}

interface DirEntryRow {
  readonly name: string;
  readonly fullPath: string;
  readonly isDir: boolean;
  readonly tier: string;
  readonly sizeOrCount: string;
  readonly lastCommit: GitCommitRow | null;
}

function buildDirEntries(
  files: readonly { readonly path: string; readonly tier: string; readonly size_bytes?: number }[],
  dirPath: string,
  commits: readonly GitCommitRow[],
): DirEntryRow[] {
  const prefix = dirPath ? `${dirPath}/` : '';
  const commitFilesMap = commits.map((c) => ({ commit: c, files: safeJsonParse<string[]>(c.files_json, []) }));
  const findLastCommit = (targetPath: string, isDir: boolean): GitCommitRow | null => {
    for (const item of commitFilesMap) {
      if (
        item.files.some((fp) => (isDir ? fp === targetPath || fp.startsWith(`${targetPath}/`) : fp === targetPath))
      ) {
        return item.commit;
      }
    }
    return null;
  };

  const dirCounts = new Map<string, { count: number; tier: string }>();
  const directFiles: DirEntryRow[] = [];

  const tierRank = (t: string) => (t === 'constitutional' ? 3 : t === 'restricted' ? 2 : 1);

  for (const f of files) {
    if (prefix && !f.path.startsWith(prefix)) continue;
    const rest = prefix ? f.path.slice(prefix.length) : f.path;
    const slash = rest.indexOf('/');
    if (slash === -1) {
      directFiles.push({
        name: rest,
        fullPath: f.path,
        isDir: false,
        tier: f.tier,
        sizeOrCount: formatBytes(f.size_bytes),
        lastCommit: findLastCommit(f.path, false),
      });
    } else {
      const subName = rest.slice(0, slash);
      const cur = dirCounts.get(subName);
      if (!cur) {
        dirCounts.set(subName, { count: 1, tier: f.tier });
      } else {
        cur.count += 1;
        if (tierRank(f.tier) > tierRank(cur.tier)) cur.tier = f.tier;
      }
    }
  }

  // Compact single-child empty directories (GitHub-style: `worker` -> `worker/src/polity`)
  const compactSubdir = (name: string): { displayName: string; fullPath: string } => {
    let displayName = name;
    let fullPath = prefix ? `${prefix}${name}` : name;
    while (true) {
      const p = `${fullPath}/`;
      const matching = files.filter((f) => f.path.startsWith(p));
      if (matching.length === 0) break;
      const directChildFiles = matching.some((f) => !f.path.slice(p.length).includes('/'));
      if (directChildFiles) break;
      const childDirs = new Set(matching.map((f) => f.path.slice(p.length).split('/')[0]!));
      if (childDirs.size !== 1) break;
      const only = [...childDirs][0]!;
      displayName = `${displayName}/${only}`;
      fullPath = `${fullPath}/${only}`;
    }
    return { displayName, fullPath };
  };

  const dirs: DirEntryRow[] = [...dirCounts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, info]) => {
      const compacted = compactSubdir(name);
      return {
        name: compacted.displayName,
        fullPath: compacted.fullPath,
        isDir: true,
        tier: info.tier,
        sizeOrCount: `${info.count} 件`,
        lastCommit: findLastCommit(compacted.fullPath, true),
      };
    });

  directFiles.sort((a, b) => a.name.localeCompare(b.name));
  return [...dirs, ...directFiles];
}

export function renderCodeTreeView(input: {
  readonly guildId: string;
  readonly kernel: KernelMeta;
  readonly tree: WorkspaceTreeData;
  readonly dirPath: string;
  readonly commits: readonly GitCommitRow[];
  readonly readmeMd: string | null;
  readonly readmePath: string | null;
}): string {
  const base = `/${esc(input.guildId)}`;
  const entries = buildDirEntries(input.tree.files, input.dirPath, input.commits);
  const latestCommit = input.commits[0] ?? null;
  const parentDir = input.dirPath.includes('/')
    ? input.dirPath.slice(0, input.dirPath.lastIndexOf('/'))
    : '';

  const parentRowHtml = input.dirPath
    ? `<tr>
        <td class="tree-cell-name" colspan="4">
          <a class="mono tree-entry-link" href="${parentDir ? `${base}/tree/${esc(parentDir)}` : `${base}/code`}">${ICON_FOLDER}<span>..</span></a>
        </td>
      </tr>`
    : '';

  const rowsHtml =
    entries.length > 0
      ? entries
          .map((e) => {
            const href = e.isDir ? `${base}/tree/${esc(e.fullPath)}` : `${base}/blob/${esc(e.fullPath)}`;
            const commitCell = e.lastCommit
              ? `<a class="quiet-link tree-commit-msg" href="${base}/commit/${esc(e.lastCommit.sha)}" title="${esc(e.lastCommit.subject)}">${esc(e.lastCommit.subject.slice(0, 64))}</a>`
              : '<span class="faint">—</span>';
            const timeCell = e.lastCommit ? `<span class="faint num">${formatJst(e.lastCommit.committed_at_ms)}</span>` : '<span class="faint">—</span>';
            return `<tr>
              <td class="tree-cell-name">
                <a class="mono tree-entry-link" href="${href}">${e.isDir ? ICON_FOLDER : ICON_FILE}<span>${esc(e.name)}${e.isDir ? '/' : ''}</span></a>
              </td>
              <td>${tierPill(e.tier)}</td>
              <td class="tree-cell-commit">${commitCell}</td>
              <td class="tree-cell-meta">${timeCell}<span class="faint mono num ml-xs">${esc(e.sizeOrCount)}</span></td>
            </tr>`;
          })
          .join('')
      : '<tr><td colspan="4" class="muted">稼働コードの同期待機中です。</td></tr>';

  const latestBarHtml = latestCommit
    ? `<div class="commit-strip">
        <div class="commit-strip-main">
          ${ICON_COMMIT}
          <a class="mono commit-sha-link" href="${base}/commit/${esc(latestCommit.sha)}">${esc(latestCommit.sha.slice(0, 7))}</a>
          ${latestCommit.tag_name ? `<span class="pill pill-accent mono">${esc(latestCommit.tag_name)}</span>` : ''}
          <a class="commit-strip-subject" href="${base}/commit/${esc(latestCommit.sha)}">${esc(latestCommit.subject)}</a>
        </div>
        <div class="repo-meta">
          <span class="faint num">${formatJst(latestCommit.committed_at_ms)}</span>
          <a class="quiet-link" href="${base}/commits${input.dirPath ? `?path=${encodeURIComponent(input.dirPath)}` : ''}">履歴を見る →</a>
        </div>
      </div>`
    : '';

  const readmeDir = input.readmePath && input.readmePath.includes('/') ? input.readmePath.slice(0, input.readmePath.lastIndexOf('/')) : '';
  const readmeHtml =
    input.readmeMd && input.readmePath
      ? `<section class="surface code-shell mt-md">
          <div class="code-bar">
            <div class="mono">${esc(input.readmePath)}</div>
            <a class="quiet-link" href="${base}/blob/${esc(input.readmePath)}">ファイルを開く →</a>
          </div>
          <div class="prose md-pad">${renderSafeMarkdown(input.readmeMd, { guildId: input.guildId, baseDir: readmeDir })}</div>
        </section>`
      : '';

  const mainHtml = `
    <div class="crumb-bar">
      ${renderClickableBreadcrumbs(base, input.dirPath, false)}
      <div class="repo-meta"><span class="faint num">${entries.length} 項目</span></div>
    </div>
    <div class="surface code-shell">
      ${latestBarHtml}
      <div class="table-wrap">
        <table class="data-table git-tree-table">
          <thead><tr><th>名前</th><th>改正 Tier</th><th>最新コミット</th><th>更新・規模</th></tr></thead>
          <tbody>${parentRowHtml}${rowsHtml}</tbody>
        </table>
      </div>
    </div>
    ${readmeHtml}
  `;

  return wrapUnifiedWorkspace({
    guildId: input.guildId,
    kernel: input.kernel,
    activeSubTab: 'files',
    treeHtml: renderUnifiedTreeHtml(input.guildId, input.tree, { kind: 'tree', dirPath: input.dirPath }),
    mainHtml,
  });
}

export function renderCodeBlobView(input: {
  readonly guildId: string;
  readonly kernel: KernelMeta;
  readonly tree: WorkspaceTreeData;
  readonly selectedFile: CodeFileRow | null;
  readonly pairedLawMd: string | null;
  readonly pairedLawDir?: string;
  readonly fileCommits?: readonly GitCommitRow[];
  readonly relatedProposals?: readonly Pick<ProposalRow, 'proposal_id' | 'tier' | 'status' | 'title' | 'created_at_ms'>[];
}): string {
  const base = `/${esc(input.guildId)}`;
  if (!input.selectedFile) {
    return wrapUnifiedWorkspace({
      guildId: input.guildId,
      kernel: input.kernel,
      activeSubTab: 'files',
      treeHtml: renderUnifiedTreeHtml(input.guildId, input.tree, { kind: 'blob', path: '' }),
      mainHtml: '<div class="surface surface-pad muted">稼働コードの同期待機中です。</div>',
    });
  }
  const f = input.selectedFile;
  const isMd = f.path.endsWith('.md');
  const fileDir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
  const lang = isMd ? 'md' : 'ts';
  const lines = f.content.split('\n');
  const codeRows = lines
    .map(
      (line, i) =>
        `<tr data-line="${i + 1}"><td class="ln" id="L${i + 1}"><a class="ln-link" href="#L${i + 1}" data-line-num="${i + 1}">${i + 1}</a></td><td class="lc" data-lang="${lang}">${esc(line)}</td></tr>`,
    )
    .join('');

  const hasDual = Boolean(input.pairedLawMd && !isMd);
  const dualTabsHtml = hasDual
    ? `<div class="dual-tabs" role="tablist">
        <button type="button" class="dual-tab active" data-dual="code">コード</button>
        <button type="button" class="dual-tab" data-dual="split">並列</button>
        <button type="button" class="dual-tab" data-dual="md">解説</button>
      </div>`
    : '';

  const fileCommits = input.fileCommits ?? [];
  const relatedProposals = input.relatedProposals ?? [];
  const historyPanelHtml =
    fileCommits.length > 0 || relatedProposals.length > 0
      ? `<details class="surface fold-card mt-md">
          <summary>このファイルの Git 変更履歴（${fileCommits.length}件）・関連議案（${relatedProposals.length}件）</summary>
          <div class="fold-list">
            ${fileCommits
              .map(
                (c) => `<a class="list-row" href="${base}/commit/${esc(c.sha)}">
                  <div class="prop-top">
                    <span class="commit-strip-main"><span class="mono commit-sha-link">${esc(c.sha.slice(0, 7))}</span>${c.tag_name ? `<span class="pill pill-accent mono">${esc(c.tag_name)}</span>` : ''}<span>${esc(c.subject)}</span></span>
                    <span class="faint num">${formatJst(c.committed_at_ms)}</span>
                  </div>
                </a>`,
              )
              .join('')}
            ${relatedProposals
              .map(
                (p) => `<a class="list-row" href="${base}/parliament/${esc(p.proposal_id)}">
                  <div class="prop-top">
                    <span class="prop-title">${esc(p.title)}</span>
                    <div class="repo-meta">${statusPill(p.status, p.tier)}<span class="faint num">${formatJst(p.created_at_ms)}</span></div>
                  </div>
                </a>`,
              )
              .join('')}
          </div>
        </details>`
      : '';

  const mainHtml = `
    <div class="crumb-bar">
      ${renderClickableBreadcrumbs(base, f.path, true)}
      <div class="repo-meta">${tierPill(f.tier)}<span class="faint mono num">${lines.length}行</span><span class="faint mono" title="SHA-256">${esc(f.sha256.slice(0, 10))}</span></div>
    </div>
    <div class="surface code-shell">
      <div class="code-bar">
        <div class="btn-row">
          <span class="mono">${esc(f.path)}</span>
          <a class="quiet-link" href="${base}/commits?path=${encodeURIComponent(f.path)}">履歴</a>
          <a class="quiet-link" href="${base}/raw/${esc(f.path)}" target="_blank" rel="noopener noreferrer">Raw</a>
          <button type="button" class="text-btn" id="copy-blob-btn">コピー</button>
          <button type="button" class="text-btn hidden" id="copy-line-link-btn">選択行リンクをコピー</button>
        </div>
        ${dualTabsHtml}
      </div>
      <div id="dual-pane" class="dual-pane">
        ${
          hasDual
            ? `<div id="dual-md" class="dual-md prose hidden">${renderSafeMarkdown(input.pairedLawMd!, {
                guildId: input.guildId,
                baseDir: input.pairedLawDir ?? fileDir,
              })}</div>`
            : ''
        }
        <div id="dual-code" class="code-scroll">
          ${
            isMd
              ? `<div class="prose md-pad">${renderSafeMarkdown(f.content, { guildId: input.guildId, baseDir: fileDir })}</div>`
              : `<table class="code-table" id="blob-code-table"><tbody>${codeRows}</tbody></table>`
          }
        </div>
      </div>
      <textarea id="blob-raw-source" class="hidden" readonly aria-hidden="true">${esc(f.content)}</textarea>
    </div>
    ${historyPanelHtml}
  `;

  return wrapUnifiedWorkspace({
    guildId: input.guildId,
    kernel: input.kernel,
    activeSubTab: 'files',
    treeHtml: renderUnifiedTreeHtml(input.guildId, input.tree, { kind: 'blob', path: f.path }),
    mainHtml,
  });
}

export function renderCodeSearchView(input: {
  readonly guildId: string;
  readonly kernel: KernelMeta;
  readonly tree: WorkspaceTreeData;
  readonly query: string;
  readonly hits: readonly CodeSearchHit[];
}): string {
  const base = `/${esc(input.guildId)}`;
  const bodyHtml = !input.query
    ? `<div class="surface empty-card">
        <div class="empty-title">稼働中の法律・憲法・Web コードを横断検索できます</div>
        <p class="empty-body">上の検索ボックスにキーワード（例: <code>timeout</code>, <code>CONSTITUTION</code>, <code>ballot</code>, <code>禁止</code>）を入力して検索してください。</p>
      </div>`
    : input.hits.length === 0
      ? `<div class="surface empty-card">
          <div class="empty-title">「${esc(input.query)}」に一致するコードは見つかりませんでした</div>
          <p class="empty-body">別のキーワードやファイル名の一部で試してください。</p>
        </div>`
      : `<div class="card-stack">
          ${input.hits
            .map(
              (h) => `<div class="surface surface-pad-sm">
                <div class="prop-top">
                  <a class="mono prop-title" href="${base}/blob/${esc(h.path)}">${esc(h.path)}</a>
                  ${tierPill(h.tier)}
                </div>
                ${
                  h.matches.length > 0
                    ? `<ul class="search-hit-lines mt-xs">
                        ${h.matches
                          .map(
                            (m) => `<li><a class="mono search-line-link" href="${base}/blob/${esc(h.path)}#L${m.line}"><span class="search-ln num">L${m.line}</span><span>${esc(m.text)}</span></a></li>`,
                          )
                          .join('')}
                      </ul>`
                    : '<p class="faint mt-xs">ファイル名が一致しました</p>'
                }
              </div>`,
            )
            .join('')}
        </div>`;

  const mainHtml = `
    <div class="crumb-bar">
      <div class="crumb-path"><a class="mono" href="${base}/code">sakana-evex</a><span>/</span><span class="crumb-current">検索${input.query ? `: ${esc(input.query)}` : ''}</span></div>
      <span class="faint num">${input.hits.length} ファイル一致</span>
    </div>
    ${bodyHtml}
  `;

  return wrapUnifiedWorkspace({
    guildId: input.guildId,
    kernel: input.kernel,
    activeSubTab: 'search',
    searchQuery: input.query,
    treeHtml: renderUnifiedTreeHtml(input.guildId, input.tree, { kind: 'search' }),
    mainHtml,
  });
}

export function renderGitCommitsView(input: {
  readonly guildId: string;
  readonly kernel: KernelMeta;
  readonly tree: WorkspaceTreeData;
  readonly commits: readonly GitCommitRow[];
  readonly pathFilter?: string;
}): string {
  const base = `/${esc(input.guildId)}`;
  const listHtml =
    input.commits.length > 0
      ? `<div class="surface list-surface">
          ${input.commits
            .map((c) => {
              const files = safeJsonParse<string[]>(c.files_json, []);
              return `<div class="list-row">
                <div class="prop-top">
                  <div class="commit-strip-main">
                    <a class="prop-title" href="${base}/commit/${esc(c.sha)}">${esc(c.subject)}</a>
                    ${c.tag_name ? `<span class="pill pill-accent mono">${esc(c.tag_name)}</span>` : ''}
                  </div>
                  <div class="repo-meta">
                    <a class="mono commit-sha-pill" href="${base}/commit/${esc(c.sha)}">${ICON_COMMIT}${esc(c.sha.slice(0, 7))}</a>
                  </div>
                </div>
                <div class="prop-meta">
                  <span>${esc(c.author_name || 'Sakana Polity')}</span>
                  <span class="num">${files.length} ファイル</span>
                  <span>${formatJst(c.committed_at_ms)}</span>
                  ${c.proposal_id ? `<a class="quiet-link" href="${base}/parliament/${esc(c.proposal_id)}">関連議案を見る →</a>` : ''}
                </div>
              </div>`;
            })
            .join('')}
        </div>`
      : `<div class="surface empty-card">
          <div class="empty-title">コミット履歴の同期待機中です</div>
          <p class="empty-body">ホストの初回同期が完了すると、憲法・法律・Web コードの Git コミット履歴がここに表示されます。</p>
        </div>`;

  const mainHtml = `
    <div class="crumb-bar">
      <div class="crumb-path">
        <a class="mono" href="${base}/code">sakana-evex</a><span>/</span><span class="crumb-current">コミット履歴</span>
        ${input.pathFilter ? `<span>/</span><span class="mono">${esc(input.pathFilter)}</span><a class="quiet-link ml-xs" href="${base}/commits">絞り込み解除</a>` : ''}
      </div>
      <span class="faint num">${input.commits.length} コミット</span>
    </div>
    ${listHtml}
  `;

  return wrapUnifiedWorkspace({
    guildId: input.guildId,
    kernel: input.kernel,
    activeSubTab: 'commits',
    treeHtml: renderUnifiedTreeHtml(input.guildId, input.tree, { kind: 'commits' }),
    mainHtml,
  });
}

export function renderGitCommitDetailView(input: {
  readonly guildId: string;
  readonly kernel: KernelMeta;
  readonly tree: WorkspaceTreeData;
  readonly commit: GitCommitRow;
  readonly linkedProposal: Pick<ProposalRow, 'proposal_id' | 'title' | 'status' | 'tier'> | null;
}): string {
  const base = `/${esc(input.guildId)}`;
  const c = input.commit;
  const files = safeJsonParse<string[]>(c.files_json, []);
  const repoUrl =
    input.kernel.publicRepoUrl && /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(input.kernel.publicRepoUrl)
      ? input.kernel.publicRepoUrl
      : null;

  const mainHtml = `
    <div class="crumb-bar">
      <div class="crumb-path">
        <a class="mono" href="${base}/code">sakana-evex</a><span>/</span>
        <a href="${base}/commits">コミット</a><span>/</span>
        <span class="crumb-current mono">${esc(c.sha.slice(0, 7))}</span>
      </div>
      <div class="repo-meta">
        ${c.tag_name ? `<span class="pill pill-accent mono">${esc(c.tag_name)}</span>` : ''}
        ${repoUrl ? `<a class="quiet-link" href="${esc(`${repoUrl}/commit/${c.sha}`)}" target="_blank" rel="noopener noreferrer">GitHub で見る ${ICON_EXTERNAL}</a>` : ''}
      </div>
    </div>

    <div class="surface surface-pad-sm">
      <h1 class="commit-detail-title">${esc(c.subject)}</h1>
      ${c.body ? `<pre class="md-code mt-sm">${esc(c.body)}</pre>` : ''}
      <div class="prop-meta">
        <span class="mono">commit ${esc(c.sha.slice(0, 12))}</span>
        ${c.parent_sha ? `<a class="mono quiet-link" href="${base}/commit/${esc(c.parent_sha)}">parent ${esc(c.parent_sha.slice(0, 7))}</a>` : ''}
        <span>${esc(c.author_name || 'Sakana Polity')}</span>
        <span>${formatJst(c.committed_at_ms)}</span>
        <span class="num">${files.length} ファイル変更</span>
      </div>
      ${
        input.linkedProposal
          ? `<div class="case-section">
              <a class="quiet-link" href="${base}/parliament/${esc(input.linkedProposal.proposal_id)}">
                関連する議会議案: <strong>${esc(input.linkedProposal.title)}</strong> →
              </a>
              <span class="ml-xs">${statusPill(input.linkedProposal.status, input.linkedProposal.tier)}</span>
            </div>`
          : ''
      }
    </div>

    <section class="mt-md">
      <div class="block-head"><h2>公開法コードの変更差分</h2></div>
      ${renderDiffBlocks(base, c.diff_text, { showFileIndex: true })}
    </section>
  `;

  return wrapUnifiedWorkspace({
    guildId: input.guildId,
    kernel: input.kernel,
    activeSubTab: 'commits',
    treeHtml: renderUnifiedTreeHtml(input.guildId, input.tree, { kind: 'commits' }),
    mainHtml,
  });
}

export function renderChronicleWorkspaceView(input: {
  readonly guildId: string;
  readonly kernel: KernelMeta;
  readonly tree: WorkspaceTreeData;
  readonly selectedDoc: ChronicleRow | null;
}): string {
  const base = `/${esc(input.guildId)}`;
  if (!input.selectedDoc) {
    return wrapUnifiedWorkspace({
      guildId: input.guildId,
      kernel: input.kernel,
      activeSubTab: 'chronicle',
      treeHtml: renderUnifiedTreeHtml(input.guildId, input.tree, { kind: 'chronicle', docKey: '' }),
      mainHtml: `
        <div class="surface empty-card">
          <div class="empty-title">白書は現在準備中です</div>
          <p class="empty-body">公開ログからの初回編纂が完了すると、ここに現況白書と時代史が掲載されます。</p>
        </div>`,
    });
  }

  const doc = input.selectedDoc;
  const cleanedMd = doc.content_md.replace(/^\s*#\s+([^\n]+)\n+/, (full, h1) => (String(h1).trim() === doc.title.trim() ? '' : full));
  const rendered = renderSafeMarkdownWithToc(cleanedMd, { guildId: input.guildId });

  const tocHtml =
    rendered.headings.length > 0
      ? `<div class="side-group"><div class="side-label">目次</div><ul class="toc-list">${rendered.headings
          .map((h) => `<li><a class="toc-link${h.level === 3 ? ' toc-link-sub' : ''}" href="#${esc(h.id)}">${esc(h.text)}</a></li>`)
          .join('')}</ul></div>`
      : undefined;

  const mainHtml = `
    <div class="crumb-bar">
      <div class="crumb-path"><a class="mono" href="${base}/code">sakana-evex</a><span>/</span><span>白書・歴史</span><span>/</span><span class="crumb-current">${esc(doc.title)}</span></div>
    </div>
    <article class="surface article-paper">
      <div class="article-meta"><span class="pill">${esc(docKindLabel(doc.kind))}</span><span class="faint mono">v${doc.version}</span><span class="faint">${formatJst(doc.updated_at_ms)}</span></div>
      <h1>${esc(doc.title)}</h1>
      <div class="prose">${rendered.html}</div>
    </article>
  `;

  return wrapUnifiedWorkspace({
    guildId: input.guildId,
    kernel: input.kernel,
    activeSubTab: 'chronicle',
    treeHtml: renderUnifiedTreeHtml(input.guildId, input.tree, { kind: 'chronicle', docKey: doc.doc_key }),
    mainHtml,
    tocHtml,
  });
}

export function renderAuditWorkspaceView(input: {
  readonly guildId: string;
  readonly kernel: KernelMeta;
  readonly tree: WorkspaceTreeData;
  readonly auditBlocks: readonly AuditRow[];
  readonly eventFilter?: string;
  readonly queryFilter?: string;
  readonly hasMore?: boolean;
  readonly nextBeforeSeq?: number | null;
}): string {
  const base = `/${esc(input.guildId)}`;
  const activeEvent = input.eventFilter ?? '';
  const activeQuery = input.queryFilter ?? '';

  const buildFilterHref = (ev: string) => {
    const sp = new URLSearchParams();
    if (ev) sp.set('event', ev);
    if (activeQuery) sp.set('q', activeQuery);
    const qs = sp.toString();
    return `${base}/audit${qs ? `?${qs}` : ''}`;
  };

  const categories = [
    { id: '', label: 'すべて' },
    { id: 'legislation', label: '法改正・施行' },
    { id: 'court', label: '違憲審査' },
    { id: 'cycle', label: '定期審議' },
    { id: 'police', label: '警察・再審' },
    { id: 'security', label: 'セキュリティ' },
  ];

  const rowsHtml =
    input.auditBlocks.length > 0
      ? input.auditBlocks
          .map((b) => {
            const parsedPayload = safeJsonParse<Record<string, unknown>>(b.payload_json, {});
            const prettyPayload = JSON.stringify(parsedPayload, null, 2);
            const commitLinkHtml = b.new_commit
              ? `<a class="mono quiet-link" href="${base}/commit/${esc(b.new_commit)}">commit ${esc(b.new_commit.slice(0, 7))}</a>`
              : '';
            return `<tr data-audit-seq="${b.seq}">
              <td class="mono num">#${b.seq} <span class="audit-verified-mark hidden" title="SHA-256 検証済み">✓</span></td>
              <td><span class="audit-ev">${esc(auditEventLabel(b.event_type))}</span><div class="faint mono audit-raw-type">${esc(b.event_type)}</div></td>
              <td>
                <div class="muted">${esc(summarizeAuditPayload(b))}</div>
                <details class="audit-detail-fold mt-xs">
                  <summary class="faint">詳細・ハッシュを見る</summary>
                  <div class="audit-detail-body mt-xs">
                    <div class="mono faint">prev: ${esc(b.prev_hash.slice(0, 20))}… / hash: ${esc(b.entry_hash.slice(0, 20))}… ${commitLinkHtml}</div>
                    <pre class="md-code mt-xs">${esc(prettyPayload)}</pre>
                  </div>
                </details>
              </td>
              <td class="muted num">${formatJst(b.created_at_ms)}</td>
            </tr>`;
          })
          .join('')
      : '<tr><td colspan="4" class="muted">条件に一致する監査記録はありません。</td></tr>';

  const nextParams = new URLSearchParams();
  if (activeEvent) nextParams.set('event', activeEvent);
  if (activeQuery) nextParams.set('q', activeQuery);
  if (input.nextBeforeSeq) nextParams.set('beforeSeq', String(input.nextBeforeSeq));

  const mainHtml = `
    <div class="crumb-bar">
      <div class="crumb-path"><a class="mono" href="${base}/code">sakana-evex</a><span>/</span><span class="crumb-current">監査ログ</span></div>
    </div>
    <div id="verify-banner" class="surface verify-card">
      <div>
        <div id="verify-status-text" class="verify-title">SHA-256 監査ハッシュ連鎖をブラウザで検証できます</div>
        <p class="muted mt-xs">Web Crypto API を使い、サーバーに依存せず全ブロックの整合性を再計算します。</p>
      </div>
      <button type="button" id="verify-chain-btn" class="btn btn-sm">SHA-256 を検証</button>
    </div>

    <div class="filter-bar mt-md">
      <div class="filter-pills">
        ${categories
          .map(
            (cat) =>
              `<a class="filter-pill${activeEvent === cat.id ? ' active' : ''}" href="${esc(buildFilterHref(cat.id))}">${esc(cat.label)}</a>`,
          )
          .join('')}
      </div>
      <form method="GET" action="${base}/audit" class="audit-search-form">
        ${activeEvent ? `<input type="hidden" name="event" value="${esc(activeEvent)}">` : ''}
        <input type="search" name="q" class="filter-search" value="${esc(activeQuery)}" placeholder="イベント・SHA・内容で検索…" aria-label="監査ログを検索">
      </form>
    </div>

    <div class="surface table-wrap mt-sm">
      <table class="data-table">
        <thead><tr><th>Seq</th><th>イベント</th><th>概要・詳細</th><th>日時</th></tr></thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>
    ${
      input.hasMore && input.nextBeforeSeq
        ? `<div class="mt-md"><a class="btn btn-secondary btn-sm" href="${base}/audit?${esc(nextParams.toString())}">さらに古い記録を読み込む →</a></div>`
        : ''
    }
  `;

  return wrapUnifiedWorkspace({
    guildId: input.guildId,
    kernel: input.kernel,
    activeSubTab: 'audit',
    treeHtml: renderUnifiedTreeHtml(input.guildId, input.tree, { kind: 'audit' }),
    mainHtml,
  });
}
