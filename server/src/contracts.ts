import type {
  AgentStreamEvent,
  ApprovalActionType,
  ApprovalDecision,
  ApprovalMode,
  ApprovalRequest,
  ApprovalStatus,
  Attachment,
  AuditLogEntry,
  AuditQueryFilter,
  CheckpointInfo,
  DangerCheckResult,
  DynamicModelInfo,
  FileDiffSummary,
  HandoffPayload,
  InlineDiffResult,
  ManageableProviderId,
  ManagedPathRecord,
  ProjectWhitelistEntry,
  ProviderCliSetupInfo,
  ProviderHealthStatus,
  ProviderId,
  ProviderTransport,
  RepoGitStatus,
  Thread,
  ThreadStatus,
  TokenUsage,
  Turn,
  WorktreeInfo,
} from '@local-agent-desk/shared';
import type { ServerConfig } from './config.js';

// ============================================================================
// 1. 安全守門員與稽核資料層（由 security-core 實作於 server/src/security/ 與 server/src/db/）
// ============================================================================

export interface SecurityEvaluationInput {
  actionType: ApprovalActionType;
  projectRoot: string;
  allowedWorktreeRoot?: string | null;
  targetPaths?: readonly string[];
  command?: string;
  approvalMode: ApprovalMode;
}

/**
 * 本機安全守門員契約（server/src/security/）
 * 負責 Session Token、Origin（防 CSWSH）、專案白名單越界檢查、敏感路徑與危險指令攔截。
 */
export interface ISecurityGuard {
  /** 取得本次啟動隨機產生的一次性 Session Token */
  getSessionToken(): string;
  /** 以常數時間比對驗證 Session Token */
  validateToken(token: string | undefined | null): boolean;
  /** 驗證 HTTP / WebSocket Origin 標頭是否屬於本機白名單位址 */
  validateOrigin(origin: string | undefined | null, boundPort: number): boolean;
  /** 檢查目標路徑是否嚴格位於授權專案目錄或其對應 Worktree 內 */
  isPathWithinProject(
    targetPath: string,
    projectRoot: string,
    allowedWorktreeRoot?: string | null,
  ): boolean;
  /** 針對單一檔案／目錄路徑執行敏感路徑與越界風險評估 */
  checkPathAccess(
    targetPath: string,
    projectRoot: string,
    action: 'read' | 'write' | 'delete',
    allowedWorktreeRoot?: string | null,
  ): DangerCheckResult;
  /** 針對 Shell / Git 指令執行破壞性與憑證存取風險評估 */
  checkCommand(
    command: string,
    projectRoot: string,
    allowedWorktreeRoot?: string | null,
  ): DangerCheckResult;
  /** 綜合評估單一工具操作（路徑＋指令＋核准模式） */
  evaluateAction(input: SecurityEvaluationInput): DangerCheckResult;
}

export interface ThreadUpdatePatch {
  title?: string;
  provider?: ProviderId;
  modelId?: string | null;
  modelFallbackWarning?: string;
  approvalMode?: ApprovalMode;
  worktreePath?: string | null;
  worktreeBranch?: string | null;
  status?: ThreadStatus;
  totalUsage?: TokenUsage;
  updatedAt?: string;
  lastTurnAt?: string | null;
}

export interface TurnUpdatePatch {
  assistantText?: string;
  thoughtText?: string;
  status?: Turn['status'];
  usage?: TokenUsage;
  checkpointRef?: string;
  errorMessage?: string;
  completedAt?: string | null;
  durationMs?: number;
}

export interface AuditQueryResult {
  entries: AuditLogEntry[];
  total: number;
}

/**
 * 本機 SQLite（node:sqlite）持久化與稽核日誌儲存契約（server/src/db/）
 */
export interface IAuditStore {
  /** 初始化資料表結構與索引（冪等） */
  init(): void;
  /** 安全關閉資料庫連線 */
  close(): void;

  // --- 專案白名單 ---
  listProjects(): ProjectWhitelistEntry[];
  getProject(id: string): ProjectWhitelistEntry | null;
  getProjectByPath(rootPath: string): ProjectWhitelistEntry | null;
  addProject(entry: ProjectWhitelistEntry): ProjectWhitelistEntry;
  removeProject(id: string): boolean;
  touchProject(id: string, openedAt: string): void;

  // --- Threads ---
  listThreads(filter?: { projectId?: string; status?: ThreadStatus }): Thread[];
  getThread(id: string): Thread | null;
  createThread(thread: Thread): Thread;
  updateThread(id: string, patch: ThreadUpdatePatch): Thread | null;
  deleteThread(id: string): boolean;

  // --- Turns ---
  listTurns(threadId: string): Turn[];
  getTurn(id: string): Turn | null;
  createTurn(turn: Turn): Turn;
  updateTurn(id: string, patch: TurnUpdatePatch): Turn | null;

  // --- Stream Events（供斷線補播與歷史軌跡重現）---
  appendStreamEvent(event: AgentStreamEvent): void;
  listStreamEvents(threadId: string, afterSeq?: number): AgentStreamEvent[];

  // --- Approvals ---
  listApprovals(filter?: { threadId?: string; status?: ApprovalStatus }): ApprovalRequest[];
  getApproval(id: string): ApprovalRequest | null;
  saveApprovalRequest(request: ApprovalRequest): void;
  resolveApprovalRequest(decision: ApprovalDecision): ApprovalRequest | null;

  // --- Checkpoints ---
  listCheckpoints(threadId: string): CheckpointInfo[];
  getCheckpoint(id: string): CheckpointInfo | null;
  saveCheckpoint(checkpoint: CheckpointInfo): void;

  // --- Audit Logs ---
  appendAuditLog(entry: AuditLogEntry): void;
  queryAuditLogs(filter: AuditQueryFilter): AuditQueryResult;
}

// ============================================================================
// 2. Provider Adapter、核准閘門與跨引擎交接（由 adapters 實作於 server/src/adapters/ 與 server/src/approval/）
// ============================================================================

export interface CreateApprovalRequestInput {
  threadId: string;
  turnId: string;
  provider: ProviderId;
  actionType: ApprovalActionType;
  title: string;
  description: string;
  command?: string;
  targetPaths: string[];
  diffPreview?: string;
  projectRoot: string;
  allowedWorktreeRoot?: string | null;
  approvalMode: ApprovalMode;
  rawRequest?: Record<string, unknown>;
}

/**
 * 統一核准狀態機契約（server/src/approval/）
 * 子程序在未獲明確核准前暫停等待；命中硬防線時直接自動阻擋（policy-guard）並寫入稽核。
 */
export interface IApprovalGate {
  /** 建立核准請求並等待人工決定（或由安全守門員立即硬攔截） */
  requestApproval(
    input: CreateApprovalRequestInput,
    signal?: AbortSignal,
  ): Promise<ApprovalDecision>;
  /** 接收前端提交的人工核准或拒絕決定，喚醒等待中的 Adapter */
  resolveApproval(decision: ApprovalDecision): ApprovalRequest;
  /** 查詢目前待決請求清單 */
  getPendingRequests(threadId?: string): ApprovalRequest[];
  /** 中斷 Thread 時取消所有等待中的核准請求 */
  cancelPendingForThread(threadId: string, reason: string): void;
  /** 訂閱核准請求建立事件 */
  onRequestCreated(listener: (request: ApprovalRequest) => void): () => void;
  /** 訂閱核准請求決議事件 */
  onRequestResolved(
    listener: (request: ApprovalRequest, decision: ApprovalDecision) => void,
  ): () => void;
}

export interface ProviderTurnContext {
  thread: Thread;
  turn: Turn;
  /** 實際執行工作目錄（主專案根目錄或隔離 Worktree 路徑） */
  cwd: string;
  /** 授權專案主根目錄（供安全守門員判定白名單邊界） */
  projectRoot: string;
  prompt: string;
  attachments: readonly Attachment[];
  modelId: string | null;
  approvalMode: ApprovalMode;
  /** 跨引擎切換時附帶的交接上下文 */
  handoffContext?: HandoffPayload | null;
  /** 本機三層對話記憶上下文（近期原文＋早期摘要＋工作區現況） */
  memoryContext?: string | null;
  /** 雙 AI 會議室強制唯讀討論旗標（為 true 時禁止一切寫檔／刪檔／Shell 執行） */
  readOnlyMeeting?: boolean;
  /** 唯讀會議模式允許安全讀取檔案的白名單根目錄清單（僅限白名單內非敏感檔） */
  readOnlyAllowedRoots?: readonly string[];
  approvalGate: IApprovalGate;
  securityGuard: ISecurityGuard;
  signal: AbortSignal;
}

export interface ProviderTurnResult {
  status: 'completed' | 'aborted' | 'failed';
  assistantText: string;
  thoughtText?: string;
  usage?: TokenUsage;
  errorMessage?: string;
  durationMs: number;
}

/**
 * 單一引擎 Adapter 契約（server/src/adapters/）
 * 每個 CLI（codex / agy / gemini / mock）各自實作隔離，避免單一 CLI 改版影響整體。
 */
export interface IProviderAdapter {
  readonly providerId: ProviderId;
  readonly transport: ProviderTransport;

  /** 執行 Doctor 健康檢查與認證探測 */
  checkHealth(signal?: AbortSignal): Promise<ProviderHealthStatus>;
  /** 執行期更新本機 CLI 可執行檔路徑（供一鍵綁定／安裝後立即生效，免重啟） */
  setExecutable?(executableName: string): void;
  /** 動態探詢該引擎目前可用模型清單（嚴禁寫死靜態清單） */
  listModels(options?: { refresh?: boolean; signal?: AbortSignal }): Promise<DynamicModelInfo[]>;
  /** 執行單回合對話並以統一事件格式即時串流回報 */
  runTurn(
    context: ProviderTurnContext,
    onEvent: (event: AgentStreamEvent) => void,
  ): Promise<ProviderTurnResult>;
  /** 中斷指定 Thread 的執行並清理完整 Windows 子程序行程樹 */
  abortThread(threadId: string): Promise<{ aborted: boolean; killedPids: number[] }>;
  /** 伺服器關閉時清理所有活躍子程序與資源 */
  dispose(): Promise<void>;
}

export interface StartProviderTurnParams {
  thread: Thread;
  turn: Turn;
  projectRoot: string;
  cwd: string;
  prompt: string;
  attachments: readonly Attachment[];
  modelId: string | null;
  handoffContext?: HandoffPayload | null;
  memoryContext?: string | null;
  /** 雙 AI 會議室強制唯讀討論旗標 */
  readOnlyMeeting?: boolean;
  /** 唯讀會議模式允許安全讀取檔案的白名單根目錄清單 */
  readOnlyAllowedRoots?: readonly string[];
}

/**
 * Provider 管理器契約（server/src/adapters/）
 * 負責管理多引擎註冊、模型快取與下架模型優雅降級。
 */
export interface IProviderManager {
  getAdapter(provider: ProviderId): IProviderAdapter;
  listAdapters(): readonly IProviderAdapter[];
  checkAllHealth(signal?: AbortSignal): Promise<ProviderHealthStatus[]>;
  listModels(
    provider: ProviderId,
    options?: { refresh?: boolean; signal?: AbortSignal },
  ): Promise<{
    models: DynamicModelInfo[];
    fromCache: boolean;
    fetchedAt: string;
    warning?: string;
  }>;
  /** 載入或執行 Thread 時驗證選定模型是否仍存在，若已下架則回傳降級建議與警語 */
  resolveModelForThread(
    provider: ProviderId,
    requestedModelId: string | null,
  ): Promise<{
    modelId: string | null;
    fallbackWarning?: string;
  }>;
  startTurn(
    params: StartProviderTurnParams,
    onEvent: (event: AgentStreamEvent) => void,
  ): Promise<ProviderTurnResult>;
  abortThread(threadId: string): Promise<{ aborted: boolean; killedPids: number[] }>;
  /** 執行期覆寫或還原指定引擎的可執行檔路徑並清除其模型快取 */
  setExecutableOverride?(provider: ManageableProviderId, executablePath: string | null): void;
  disposeAll(): Promise<void>;
}

export interface BuildHandoffParams {
  project: ProjectWhitelistEntry;
  thread: Thread;
  turns: readonly Turn[];
  fromProvider: ProviderId;
  toProvider: ProviderId;
  changedFiles: readonly FileDiffSummary[];
  diffExcerpt: string;
}

/**
 * 跨引擎上下文交接與 HANDOFF.md 匯出契約（server/src/adapters/）
 */
export interface IHandoffService {
  buildHandoff(params: BuildHandoffParams): Promise<HandoffPayload>;
  /** 將交接內容寫入專案目錄內之 HANDOFF.md（須通過白名單邊界檢查） */
  writeHandoffFile(
    projectRoot: string,
    handoff: HandoffPayload,
    allowedWorktreeRoot?: string | null,
  ): Promise<string>;
}

// ============================================================================
// 3. Git Worktree、Checkpoint 與 Diff 引擎（由 git-engine 實作於 server/src/git/）
// ============================================================================

export interface CreateWorktreeOptions {
  projectId: string;
  repoPath: string;
  threadId?: string;
  branchName?: string;
  baseBranch?: string;
}

export interface CreateCheckpointOptions {
  threadId: string;
  turnId: string;
  turnNumber: number;
  worktreePath: string;
  summary?: string;
}

/**
 * Git 狀態、Worktree 隔離、隱藏 refs Checkpoint 與 Diff 引擎契約（server/src/git/）
 */
export interface IGitEngine {
  /** 偵測專案目錄是否為 Git Repo、Dirty Tree 統計與降級警語 */
  getRepoStatus(repoPath: string): Promise<RepoGitStatus>;
  /** 列出專案所屬之主工作目錄與獨立 Worktree 清單 */
  listWorktrees(projectId: string, repoPath: string): Promise<WorktreeInfo[]>;
  /** 建立隔離 Git Worktree（不干擾主分支工作目錄） */
  createWorktree(options: CreateWorktreeOptions): Promise<WorktreeInfo>;
  /** 移除指定 Worktree */
  removeWorktree(
    repoPath: string,
    worktreePath: string,
    options?: { force?: boolean },
  ): Promise<void>;
  /** 掃描並清理無對應活躍 Thread 的孤兒 Worktree */
  cleanupOrphanWorktrees(
    projectId: string,
    repoPath: string,
    activeThreadIds: ReadonlySet<string>,
  ): Promise<string[]>;
  /** 於回合結束建立隱藏 Git refs Checkpoint（refs/local-agent-desk/checkpoints/...） */
  createCheckpoint(options: CreateCheckpointOptions): Promise<CheckpointInfo>;
  /** 列出指定 Thread 的所有隱藏 refs Checkpoint */
  listCheckpoints(repoPath: string, threadId: string): Promise<CheckpointInfo[]>;
  /** 取得變更檔案清單摘要 */
  getDiffSummary(targetPath: string, baseRef?: string): Promise<FileDiffSummary[]>;
  /** 計算單檔完整 Inline Diff */
  getInlineDiff(
    targetPath: string,
    filePath: string,
    options?: { baseRef?: string; targetRef?: string; maxBytes?: number },
  ): Promise<InlineDiffResult>;
  /** 還原單一檔案至 HEAD 或指定 Checkpoint */
  restoreFile(
    targetPath: string,
    filePath: string,
    checkpointRef?: string,
  ): Promise<{ restoredFrom: string }>;
  /** 將整個工作目錄回滾至指定 Checkpoint */
  restoreCheckpoint(
    targetPath: string,
    checkpointRef: string,
  ): Promise<{ restoredFilesCount: number }>;
}

// ============================================================================
// 4. 本機 CLI 掃描、官方安裝與使用者級 PATH 管理（server/src/cli-setup/）
// ============================================================================

export interface ICliConfigStore {
  getCliBinding(provider: ManageableProviderId): string | null;
  listCliBindings(): Record<ManageableProviderId, string | null>;
  setCliBinding(provider: ManageableProviderId, executablePath: string): void;
  deleteCliBinding(provider: ManageableProviderId): boolean;
  getManagedPathEntry(provider: ManageableProviderId): ManagedPathRecord | null;
  listManagedPathEntries(): ManagedPathRecord[];
  saveManagedPathEntry(record: ManagedPathRecord): void;
  deleteManagedPathEntry(provider: ManageableProviderId): boolean;
}

export interface CliActionOutcome {
  setup: ProviderCliSetupInfo;
  message: string;
  output?: string;
  durationMs?: number;
}

export interface ICliSetupService {
  readonly userPathSupported: boolean;
  getAllSetupInfo(options?: { scan?: boolean }): Promise<ProviderCliSetupInfo[]>;
  getProviderSetupInfo(
    provider: ManageableProviderId,
    options?: { scan?: boolean },
  ): Promise<ProviderCliSetupInfo>;
  bindExecutable(provider: ManageableProviderId, executablePath: string): Promise<CliActionOutcome>;
  unbindExecutable(provider: ManageableProviderId): Promise<CliActionOutcome>;
  addToUserPath(provider: ManageableProviderId, directory?: string): Promise<CliActionOutcome>;
  removeFromUserPath(provider: ManageableProviderId): Promise<CliActionOutcome>;
  installCli(
    provider: ManageableProviderId,
    options?: { addToPath?: boolean },
  ): Promise<CliActionOutcome>;
  uninstallCli(
    provider: ManageableProviderId,
    options?: { removeManagedPath?: boolean },
  ): Promise<CliActionOutcome>;
}

// ============================================================================
// 5. HTTP + WebSocket 伺服器組裝依賴（server/src/http/）
// ============================================================================

export interface ServerDependencies {
  config: ServerConfig;
  securityGuard: ISecurityGuard;
  auditStore: IAuditStore;
  providerManager: IProviderManager;
  approvalGate: IApprovalGate;
  handoffService: IHandoffService;
  gitEngine: IGitEngine;
  cliSetupService?: ICliSetupService;
}

export interface StartedServerAddress {
  host: '127.0.0.1';
  port: number;
  baseUrl: string;
  wsUrl: string;
  sessionToken: string;
}

export interface ILocalServer {
  start(): Promise<StartedServerAddress>;
  stop(): Promise<void>;
  broadcastStreamEvent(event: AgentStreamEvent): void;
}
