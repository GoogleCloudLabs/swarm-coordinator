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

// AGENT_UNIT: Directory tree builder with reviewed-state folder rollups and aggregate Diff Stats calculation.
import type { FileEntry } from '../contracts/review_bundle';

export type FolderCompletionState = 'all' | 'partial' | 'none';

export interface FileTreeDirNode {
  kind: 'dir';
  path: string;
  name: string;
  children: FileTreeNode[];
  fileCount: number;
  reviewedCount: number;
  completion: FolderCompletionState;
  additions: number;
  deletions: number;
}

export interface FileTreeFileNode {
  kind: 'file';
  path: string;
  name: string;
  file: FileEntry;
  reviewed: boolean;
}

export type FileTreeNode = FileTreeDirNode | FileTreeFileNode;

export interface DiffStats {
  files: number;
  additions: number;
  deletions: number;
  lines: number;
}

interface MutableDir {
  path: string;
  name: string;
  dirs: Map<string, MutableDir>;
  files: FileTreeFileNode[];
}

export function folderCompletionState(reviewedCount: number, fileCount: number): FolderCompletionState {
  if (fileCount > 0 && reviewedCount >= fileCount) return 'all';
  if (reviewedCount > 0) return 'partial';
  return 'none';
}

export function computeDiffStats(files: FileEntry[]): DiffStats {
  let additions = 0;
  let deletions = 0;
  for (const f of files) {
    additions += f.additions;
    deletions += f.deletions;
  }
  return { files: files.length, additions, deletions, lines: additions + deletions };
}

function finalizeDir(dir: MutableDir): FileTreeDirNode {
  const childDirs = [...dir.dirs.values()]
    .map(finalizeDir)
    .sort((a, b) => a.name.localeCompare(b.name));
  const childFiles = [...dir.files].sort((a, b) => a.name.localeCompare(b.name));
  const children: FileTreeNode[] = [...childDirs, ...childFiles];

  if (children.length === 1 && children[0].kind === 'dir') {
    const only = children[0];
    return { ...only, name: `${dir.name}/${only.name}` };
  }

  let fileCount = childFiles.length;
  let reviewedCount = childFiles.filter((f) => f.reviewed).length;
  let additions = childFiles.reduce((s, f) => s + f.file.additions, 0);
  let deletions = childFiles.reduce((s, f) => s + f.file.deletions, 0);
  for (const sub of childDirs) {
    fileCount += sub.fileCount;
    reviewedCount += sub.reviewedCount;
    additions += sub.additions;
    deletions += sub.deletions;
  }

  return {
    kind: 'dir',
    path: dir.path,
    name: dir.name,
    children,
    fileCount,
    reviewedCount,
    completion: folderCompletionState(reviewedCount, fileCount),
    additions,
    deletions,
  };
}

export function buildFileTree(files: FileEntry[], reviewedFiles: Record<string, boolean>): FileTreeNode[] {
  const root: MutableDir = { path: '', name: '', dirs: new Map(), files: [] };

  for (const file of files) {
    const parts = file.path.split('/').filter(Boolean);
    if (parts.length === 0) continue;
    let cur = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i];
      const nextPath = cur.path ? `${cur.path}/${seg}` : seg;
      let next = cur.dirs.get(seg);
      if (!next) {
        next = { path: nextPath, name: seg, dirs: new Map(), files: [] };
        cur.dirs.set(seg, next);
      }
      cur = next;
    }
    cur.files.push({
      kind: 'file',
      path: file.path,
      name: parts[parts.length - 1],
      file,
      reviewed: Boolean(reviewedFiles[file.path]),
    });
  }

  const topDirs = [...root.dirs.values()].map(finalizeDir).sort((a, b) => a.name.localeCompare(b.name));
  const topFiles = [...root.files].sort((a, b) => a.name.localeCompare(b.name));
  return [...topDirs, ...topFiles];
}
