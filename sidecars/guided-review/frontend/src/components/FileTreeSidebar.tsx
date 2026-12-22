// Copyright 2026 Google LLC
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// AGENT_UNIT: Collapsible folder-tree file navigator using semantic nested disclosure lists and Diff Stats footer.
import { useEffect, useId, useMemo, useState } from 'react';
import type { FileEntry } from '../contracts/review_bundle';
import { useNarrowHeaderViewport } from '../lib/display_prefs';
import { buildFileTree, computeDiffStats, type FileTreeNode } from '../lib/file_tree';
import { DiffStatsFooter } from './DiffStatsFooter';

export interface FileTreeSidebarProps {
  files: FileEntry[];
  reviewedFiles: Record<string, boolean>;
  activeFile: string | null;
  onSelectFile: (path: string) => void;
  onToggleReviewed: (path: string, checked: boolean) => void;
}

function safeId(prefix: string, path: string): string {
  return `${prefix}-${path.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
}

export function FileTreeSidebar({
  files, reviewedFiles, activeFile, onSelectFile, onToggleReviewed,
}: FileTreeSidebarProps) {
  const uid = useId();
  const isNarrow = useNarrowHeaderViewport();
  const [treeOpen, setTreeOpen] = useState<boolean>(() => !isNarrow);
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({});
  const tree = useMemo(() => buildFileTree(files, reviewedFiles), [files, reviewedFiles]);
  const stats = useMemo(() => computeDiffStats(files), [files]);
  const reviewedTotal = useMemo(
    () => files.filter((f) => Boolean(reviewedFiles[f.path])).length,
    [files, reviewedFiles],
  );

  useEffect(() => { setTreeOpen(!isNarrow); }, [isNarrow]);

  const toggleDir = (dirPath: string) => setCollapsedDirs((prev) => ({ ...prev, [dirPath]: !prev[dirPath] }));

  const renderNodes = (nodes: FileTreeNode[], depth: number, listId?: string) => (
    <ul id={listId} className="file-tree-list" aria-label={depth === 0 ? 'Changed files' : undefined}>
      {nodes.map((node) => {
        if (node.kind === 'dir') {
          const isOpen = !collapsedDirs[node.path];
          const sublistId = safeId(`${uid}-dir`, node.path);
          const mark = node.completion === 'all' ? '✓' : node.completion === 'partial' ? '◐' : '○';
          return (
            <li key={node.path} className="file-tree-branch">
              <button
                type="button" className={`file-tree-dir-btn is-${node.completion}`}
                data-testid={`tree-dir-${node.path}`} data-folder-state={node.completion}
                aria-expanded={isOpen} aria-controls={isOpen ? sublistId : undefined}
                style={{ paddingLeft: `${8 + depth * 12}px` }} onClick={() => toggleDir(node.path)}
              >
                <span className="file-tree-chevron" aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
                <span className={`file-tree-status is-${node.completion}`} aria-hidden="true">{mark}</span>
                <span className="file-tree-name mono">{node.name}</span>
                <span className="file-tree-count muted mono">{node.reviewedCount}/{node.fileCount}</span>
              </button>
              {isOpen ? renderNodes(node.children, depth + 1, sublistId) : null}
            </li>
          );
        }

        const isActive = activeFile === node.path;
        return (
          <li
            key={node.path} data-testid={`tree-file-${node.path}`} data-reviewed={node.reviewed ? 'true' : 'false'}
            className={`file-tree-leaf${isActive ? ' is-active' : ''}${node.reviewed ? ' is-reviewed' : ''}`}
          >
            <div className="file-tree-file-row" style={{ paddingLeft: `${8 + depth * 12}px` }}>
              <button
                type="button" className={`file-tree-check${node.reviewed ? ' is-checked' : ''}`}
                aria-label={`Toggle reviewed in tree: ${node.path}`} aria-pressed={node.reviewed}
                data-testid={`tree-check-${node.path}`} onClick={() => onToggleReviewed(node.path, !node.reviewed)}
              >
                {node.reviewed ? '✓' : '○'}
              </button>
              <button
                type="button" className="file-tree-file-btn" aria-current={isActive ? 'location' : undefined}
                title={node.path} onClick={() => onSelectFile(node.path)}
              >
                <span className="file-tree-name mono">{node.name}</span>
                <span className="file-tree-delta mono">
                  <span className="delta-add">+{node.file.additions}</span>
                  <span className="delta-del">-{node.file.deletions}</span>
                </span>
              </button>
            </div>
          </li>
        );
      })}
    </ul>
  );

  const bodyId = `${uid}-body`;
  return (
    <aside className="file-tree-sidebar" aria-label="Changed files tree" data-testid="file-tree-sidebar">
      <div className="file-tree-head">
        <button
          type="button" className="file-tree-head-toggle" data-testid="file-tree-toggle"
          aria-expanded={treeOpen} aria-controls={treeOpen ? bodyId : undefined} onClick={() => setTreeOpen((v) => !v)}
        >
          <span className="file-tree-head-label">
            <span className="file-tree-chevron" aria-hidden="true">{treeOpen ? '▾' : '▸'}</span>
            <span className="file-tree-title">Files</span>
          </span>
          <span className="pill mono">{reviewedTotal}/{files.length}</span>
        </button>
      </div>
      {treeOpen ? (
        <div id={bodyId}>
          <div className="file-tree-scroll">
            {tree.length > 0 ? renderNodes(tree, 0) : <p className="muted file-tree-empty">No changed files.</p>}
          </div>
          <DiffStatsFooter stats={stats} />
        </div>
      ) : null}
    </aside>
  );
}
