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
  ManageableProviderId,
  ProviderCliSetupInfo,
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
  CLI_SETUP: '/api/cli-setup',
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
  /** 是否自動帶入本機保存的同聊天室三層對話記憶（預設 true） */
  includeHistory?: boolean;
}

export interface StartTurnResponse {
  turn: Turn;
}

/** 雙 AI 會議室參與者設定 */
export interface MeetingParticipantInput {
  provider: ProviderId;
  modelId?: string | null;
}

/** 啟動雙 AI 唯讀釐清會議請求（POST /api/threads/:id/meeting） */
export interface StartMeetingRequest {
  /** 本場會議欲釐清的核心議題或需求 */
  topic: string;
  /** 討論輪數（1～3 輪，每輪雙人各發言 1 次；預設 2 輪共 4 次發言） */
  rounds?: number;
  /** 先發言者（預設 agy） */
  speakerA?: MeetingParticipantInput;
  /** 後發言者（預設 codex） */
  speakerB?: MeetingParticipantInput;
  /** 是否帶入同聊天室既有本機記憶脈絡（預設 true） */
  includeHistory?: boolean;
  /** 是否嚴格禁止會議中輸出程式碼片段（預設 true） */
  noCode?: boolean;
}

export interface StartMeetingResponse {
  meetingId: string;
  threadId: string;
  topic: string;
  rounds: number;
  totalSteps: number;
  noCode: boolean;
  speakerA: MeetingParticipantInput;
  speakerB: MeetingParticipantInput;
}

/** 會議回合儲存於 Turn.prompt 的結構化標記資訊（無須異動 SQLite 結構即可辨識） */
export interface MeetingTurnMeta {
  meetingId: string;
  round: number;
  totalRounds: number;
  step: number;
  totalSteps: number;
  stage: string;
  speakerRole: 'A' | 'B';
  noCode: boolean;
  topic: string;
}

const MEETING_TURN_PATTERN =
  /^\[\[MEETING_TURN:id=([^|\]]+)\|round=(\d+)\/(\d+)\|step=(\d+)\/(\d+)\|stage=([^|\]]+)\|role=([AB])\|nocode=([01])\]\]\s*([\s\S]*)$/;

export function formatMeetingTurnPrompt(meta: MeetingTurnMeta): string {
  const safeStage = meta.stage.replace(/[|\]]/g, ' ').trim();
  const safeId = meta.meetingId.replace(/[|\]]/g, '').trim();
  return `[[MEETING_TURN:id=${safeId}|round=${meta.round}/${meta.totalRounds}|step=${meta.step}/${meta.totalSteps}|stage=${safeStage}|role=${meta.speakerRole}|nocode=${meta.noCode ? '1' : '0'}]] ${meta.topic.trim()}`;
}

export function parseMeetingTurnPrompt(prompt: string): MeetingTurnMeta | null {
  const match = MEETING_TURN_PATTERN.exec(prompt);
  if (!match) {
    return null;
  }
  return {
    meetingId: match[1]!,
    round: Number(match[2]),
    totalRounds: Number(match[3]),
    step: Number(match[4]),
    totalSteps: Number(match[5]),
    stage: match[6]!.trim(),
    speakerRole: match[7] as 'A' | 'B',
    noCode: match[8] === '1',
    topic: match[9]!.trim(),
  };
}

/** 會議最後一席解析出的白話結論、待辦事項與可直接發包的執行交辦單 */
export interface MeetingConclusionBundle {
  /** 給人看的白話結論 */
  plainConclusion: string;
  /** 給人看的「接下來要做什麼」白話清單 */
  nextActions: string;
  /** 可直接預填進輸入框或複製發包給可控制電腦 Agent 的具體執行指令 */
  executionBrief: string;
}

function extractMarkdownSection(text: string, headingPattern: RegExp): string | null {
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  let startIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (/^#{1,4}\s+/.test(line) && headingPattern.test(line)) {
      startIdx = i + 1;
      break;
    }
    if (/^(?:\*\*|【)/.test(line) && headingPattern.test(line) && line.length <= 42) {
      startIdx = i + 1;
      break;
    }
  }
  if (startIdx < 0) {
    return null;
  }
  const collected: string[] = [];
  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (/^#{1,4}\s+/.test(trimmed) || /^【[^】]{2,24}】\s*$/.test(trimmed)) {
      break;
    }
    collected.push(line);
  }
  const result = collected.join('\n').trim();
  return result.length > 0 ? result : null;
}

/**
 * 從雙 AI 會議最後一席正文抽出「白話結論」、「接下來要做什麼」與「可直接交辦給執行助手的指令」。
 * 若模型未完全依照標題命名，仍會自動整理成可直接預填／複製的標準發包指令，確保不中斷工作流。
 */
export function extractMeetingConclusionAndBrief(
  assistantText: string,
  topic: string,
): MeetingConclusionBundle {
  const cleaned = assistantText.replace(/\r\n/g, '\n').trim();
  const plainConclusion =
    extractMarkdownSection(cleaned, /(白話結論|最終共識|會議結論|一句話結論)/) ??
    cleaned.split(/\n{2,}/)[0]?.trim() ??
    `已完成針對「${topic.trim()}」的雙 AI 釐清討論。`;

  const nextActions =
    extractMarkdownSection(cleaned, /(接下來要做什麼|建議執行順序|行動清單|具體步驟)/) ??
    extractMarkdownSection(cleaned, /(明確待確認|待確認事項)/) ??
    '請依下方交辦指令逐步落實，動手修改檔案前先讓我確認。';

  const explicitBrief = extractMarkdownSection(
    cleaned,
    /(交辦給執行助手的指令|執行交辦單|可執行交辦|發包指令|行動指令)/,
  );

  const executionBrief = explicitBrief
    ? explicitBrief
    : [
        `請依據我們剛才雙 AI 會議針對「${topic.trim()}」達成的共識開始實際執行：`,
        '',
        '【白話目標與結論】',
        plainConclusion,
        '',
        '【請依序處理的項目】',
        nextActions,
        '',
        '【執行規範】',
        '1. 請先讀取相關檔案確認現況，以最小必要修改逐步落實，不要順手重構無關模組。',
        '2. 任何寫檔或執行指令前請依序讓我核准，完成後補上必要測試與實測驗證並用白話回報結果。',
      ].join('\n');

  return {
    plainConclusion,
    nextActions,
    executionBrief,
  };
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

/** AI 助手本機 CLI 掃描、路徑綁定、官方安裝與 Windows 使用者級 PATH 管理 API */
export interface GetCliSetupResponse {
  checkedAt: string;
  userPathSupported: boolean;
  providers: ProviderCliSetupInfo[];
}

export interface BindCliExecutableRequest {
  executablePath: string;
}

export interface CliPathAddRequest {
  directory?: string;
}

export interface InstallCliRequest {
  addToPath?: boolean;
}

export interface UninstallCliRequest {
  removeManagedPath?: boolean;
}

export interface CliSetupMutationResponse {
  provider: ManageableProviderId;
  setup: ProviderCliSetupInfo;
  providers: ProviderHealthStatus[];
  setupProviders: ProviderCliSetupInfo[];
  message: string;
  output?: string;
  durationMs?: number;
}
