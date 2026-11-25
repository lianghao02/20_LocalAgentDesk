import type {
  ApprovalDecision,
  ApprovalMode,
  ApprovalRequest,
  ApprovalScope,
  ApprovalStatus,
} from './approval.js';
import type {
  AuditLogEntry,
  AuditQueryFilter,
  HandoffPayload,
  ProjectWhitelistEntry,
} from './audit.js';
import type {
  CheckpointInfo,
  FileDiffSummary,
  InlineDiffResult,
  RepoGitStatus,
  WorktreeInfo,
} from './git.js';
import type {
  Attachment,
  DynamicModelInfo,
  ProviderHealthStatus,
  ProviderId,
  Thread,
  ThreadStatus,
  Turn,
} from './providers.js';

/** HTTP REST API 統一路由前綴與常數 */
export const API_ROUTES = {
  INFO: '/api/info',
  DOCTOR: '/api/doctor',
  MODELS: '/api/models',
  PROJECTS: '/api/projects',
  THREADS: '/api/threads',
  APPROVALS: '/api/approvals',
  GIT: '/api/git',
  AUDIT: '/api/audit',
  HANDOFF: '/api/handoff',
  WS: '/ws',
} as const;

/** 標準 HTTP 錯誤回應格式 */
export interface ApiErrorResponse {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

/** 伺服器基本狀態（GET /api/info） */
export interface ServerInfoResponse {
  version: string;
  host: '127.0.0.1';
  port: number;
  startedAt: string;
  telemetryEnabled: false;
  defaultApprovalMode: ApprovalMode;
}

/** Doctor 診斷回應（GET /api/doctor） */
export interface DoctorResponse {
  checkedAt: string;
  providers: ProviderHealthStatus[];
}

/** 專案白名單 API */
export interface ListProjectsResponse {
  projects: ProjectWhitelistEntry[];
}

export interface AddProjectRequest {
  rootPath: string;
  name?: string;
  notes?: string;
}

export interface AddProjectResponse {
  project: ProjectWhitelistEntry;
  gitStatus: RepoGitStatus;
}

export interface RemoveProjectResponse {
  removedProjectId: string;
}

/** 動態模型探詢 API（GET /api/models） */
export interface ListModelsQuery {
  provider: ProviderId;
  refresh?: boolean;
}

export interface ListModelsResponse {
  provider: ProviderId;
  models: DynamicModelInfo[];
  fetchedAt: string;
  fromCache: boolean;
  warning?: string;
}

/** Thread 管理 API */
export interface ListThreadsQuery {
  projectId?: string;
  status?: ThreadStatus;
}

export interface ListThreadsResponse {
  threads: Thread[];
}

export interface CreateThreadRequest {
  projectId: string;
  title?: string;
  provider: ProviderId;
  modelId?: string | null;
  approvalMode?: ApprovalMode;
  useWorktree?: boolean;
  baseBranch?: string;
}

export interface CreateThreadResponse {
  thread: Thread;
  worktree: WorktreeInfo | null;
}

export interface GetThreadDetailResponse {
  thread: Thread;
  turns: Turn[];
  pendingApprovals: ApprovalRequest[];
  checkpoints: CheckpointInfo[];
}

export interface UpdateThreadProviderRequest {
  provider: ProviderId;
  modelId?: string | null;
  injectHandoff?: boolean;
}

export interface UpdateThreadProviderResponse {
  thread: Thread;
  handoff?: HandoffPayload;
}

export interface UpdateThreadApprovalModeRequest {
  approvalMode: ApprovalMode;
}

export interface UpdateThreadApprovalModeResponse {
  thread: Thread;
}

/** Turn 執行與中斷 API */
export interface StartTurnRequest {
  prompt: string;
  attachments?: Attachment[];
  modelId?: string | null;
}

export interface StartTurnResponse {
  turn: Turn;
}

export interface AbortTurnResponse {
  threadId: string;
  turnId: string | null;
  aborted: boolean;
  killedPids: number[];
}

/** 核准閘門 API */
export interface ListApprovalsQuery {
  threadId?: string;
  status?: ApprovalStatus;
}

export interface ListApprovalsResponse {
  approvals: ApprovalRequest[];
}

export interface ResolveApprovalRequest {
  decision: 'approve' | 'reject';
  scope?: ApprovalScope;
  reason?: string;
}

export interface ResolveApprovalResponse {
  request: ApprovalRequest;
  decision: ApprovalDecision;
}

/** Git 狀態、Worktree、Checkpoint、Diff 與還原 API */
export interface GetProjectGitStatusResponse {
  status: RepoGitStatus;
}

export interface ListWorktreesResponse {
  worktrees: WorktreeInfo[];
}

export interface CreateWorktreeRequest {
  projectId: string;
  threadId?: string;
  branchName?: string;
  baseBranch?: string;
}

export interface CreateWorktreeResponse {
  worktree: WorktreeInfo;
}

export interface RemoveWorktreeRequest {
  force?: boolean;
}

export interface RemoveWorktreeResponse {
  removedWorktreeId: string;
  cleanedOrphans?: string[];
}

export interface CleanupOrphanWorktreesResponse {
  projectId: string;
  cleanedPaths: string[];
}

export interface ListCheckpointsResponse {
  checkpoints: CheckpointInfo[];
}

export interface GetDiffSummaryResponse {
  files: FileDiffSummary[];
  baseRef: string;
  targetPath: string;
}

export interface GetInlineDiffQuery {
  filePath: string;
  baseRef?: string;
  targetRef?: string;
}

export interface GetInlineDiffResponse {
  diff: InlineDiffResult;
}

export interface RestoreFileRequest {
  filePath: string;
  checkpointId?: string;
}

export interface RestoreFileResponse {
  filePath: string;
  restoredFrom: string;
}

export interface RestoreCheckpointRequest {
  checkpointId: string;
}

export interface RestoreCheckpointResponse {
  checkpoint: CheckpointInfo;
  restoredFilesCount: number;
}

/** Audit Log 查詢 API */
export type QueryAuditLogsRequest = AuditQueryFilter;

export interface QueryAuditLogsResponse {
  entries: AuditLogEntry[];
  total: number;
  limit: number;
  offset: number;
}

/** Handoff 交接與匯出 API */
export interface CreateHandoffRequest {
  threadId: string;
  toProvider: ProviderId;
  writeToFile?: boolean;
}

export interface CreateHandoffResponse {
  handoff: HandoffPayload;
  writtenPath?: string;
}
