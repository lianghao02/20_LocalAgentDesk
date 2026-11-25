/** 專案目錄的 Git 狀態摘要（支援非 Git 資料夾降級與 Dirty Tree 提醒） */
export interface RepoGitStatus {
  rootPath: string;
  isGitRepo: boolean;
  branch: string | null;
  headCommit: string | null;
  isDirty: boolean;
  stagedCount: number;
  modifiedCount: number;
  untrackedCount: number;
  conflictCount: number;
  /** 如 Dirty Tree 警告或非 Git 資料夾降級模式說明 */
  warningMessage?: string;
}

/** Git Worktree 隔離工作樹資訊 */
export interface WorktreeInfo {
  id: string;
  projectId: string;
  threadId: string | null;
  path: string;
  branch: string;
  baseCommit: string;
  isMain: boolean;
  isDirty: boolean;
  /** 是否為無對應活躍 Thread 的孤兒 Worktree */
  isOrphan: boolean;
  diskUsageBytes?: number;
  createdAt: string;
}

/** 每回合結束建立的隱藏 Git refs Checkpoint 快照 */
export interface CheckpointInfo {
  id: string;
  threadId: string;
  turnId: string;
  turnNumber: number;
  /** 隱藏 ref 名稱（例如 refs/local-agent-desk/checkpoints/<threadId>/turn-<n>） */
  refName: string;
  commitHash: string;
  parentHash: string | null;
  worktreePath: string;
  changedFilesCount: number;
  summary: string;
  createdAt: string;
}

/** 檔案變更類型 */
export type FileChangeStatus =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'untracked'
  | 'conflicted';

/** 單檔 Diff 變更摘要 */
export interface FileDiffSummary {
  filePath: string;
  oldPath?: string;
  status: FileChangeStatus;
  additions: number;
  deletions: number;
  isBinary: boolean;
}

/** Inline Diff 單行資料類型 */
export type DiffLineType = 'context' | 'addition' | 'deletion' | 'header';

/** Inline Diff 單行結構 */
export interface DiffLine {
  type: DiffLineType;
  oldLineNumber: number | null;
  newLineNumber: number | null;
  content: string;
}

/** Inline Diff Hunk 區塊 */
export interface DiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  header: string;
  lines: DiffLine[];
}

/** 單檔完整 Inline Diff 結果 */
export interface InlineDiffResult {
  filePath: string;
  oldPath?: string;
  status: FileChangeStatus;
  isBinary: boolean;
  additions: number;
  deletions: number;
  unifiedDiff: string;
  hunks: DiffHunk[];
  truncated?: boolean;
}
