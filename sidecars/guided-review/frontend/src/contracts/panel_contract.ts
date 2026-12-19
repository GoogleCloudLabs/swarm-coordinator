// AGENT_UNIT: Auto-discovered panel module contract and shared live review state props for Issue #8 panels.
import type { ComponentType } from 'react';
import type { CommentSide, ReviewBundle, ReviewComment } from './review_bundle';

export interface StagedComment extends ReviewComment {
  id: string;
}

export interface SelectedLine {
  path: string;
  line: number;
  side?: CommentSide;
  text?: string;
}

export interface PanelMeta {
  id: string;
  slot: 'bar' | 'drawer' | 'section';
  order: number;
}

export interface ReviewPanelProps {
  bundle: ReviewBundle;
  provider: 'local' | 'github';
  repo: string;
  refName: string;
  mode: 'local' | 'hosted';
  authenticated: boolean;
  activeFile: string | null;
  selectedLine: SelectedLine | null;
  stagedComments: StagedComment[];
  onStageComment: (c: ReviewComment) => void;
  onRemoveComment: (id: string) => void;
  onUpdateComment: (id: string, body: string) => void;
  onClearComments: () => void;
  onJumpToFile: (path: string, line?: number, side?: CommentSide) => void;
  onClearSelectedLine: () => void;
}

export interface PanelModule {
  panelMeta: PanelMeta;
  default: ComponentType<ReviewPanelProps>;
}
