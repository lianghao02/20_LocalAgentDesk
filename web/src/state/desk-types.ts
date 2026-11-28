import type {
  AgentStreamEvent,
  ApprovalMode,
  ApprovalRequest,
  ApprovalScope,
  Attachment,
  AuditLogEntry,
  AuditQueryFilter,
  CheckpointInfo,
  CreateThreadRequest,
  DynamicModelInfo,
  FileDiffSummary,
  HandoffPayload,
  InlineDiffResult,
  ManageableProviderId,
  ProjectWhitelistEntry,
  ProviderCliSetupInfo,
  ProviderHealthStatus,
  ProviderId,
  RepoGitStatus,
  ServerInfoResponse,
  StartMeetingRequest,
  StartMeetingResponse,
  Thread,
  Turn,
  WorktreeInfo,
} from '@local-agent-desk/shared';
import type { WsConnectionStatus } from '../api/ws-client.js';

export type ThemeMode = 'dark' | 'light';

export type ConnectionStatus =
  | 'auth-required'
  | 'connecting'
  | 'connected'
  | 'error'
  | 'disconnected';

export type RightPanelTab = 'diff' | 'checkpoints' | 'audit' | 'handoff';

export interface ProviderModelCatalog {
  provider: ProviderId;
  models: DynamicModelInfo[];
  fetchedAt: string | null;
  fromCache: boolean;
  warning?: string;
  loading: boolean;
}

export interface TerminalLogLine {
  id: string;
  threadId: string;
  turnId: string;
  timestamp: string;
  stream: 'stdout' | 'stderr';
  chunk: string;
  command?: string;
  exitCode?: number | null;
}

export interface ActiveToolCallItem {
  callId: string;
  toolName: string;
  command?: string;
  targetPaths?: string[];
  status: 'running' | 'success' | 'error';
  output?: string;
  error?: string;
  durationMs?: number;
}

export interface StreamingTurnDraft {
  turnId: string;
  provider?: ProviderId;
  assistantText: string;
  thoughtText: string;
  toolCalls: ActiveToolCallItem[];
}

export interface ToastNotice {
  id: string;
  level: 'info' | 'success' | 'warn' | 'error';
  title: string;
  detail?: string;
  createdAt: string;
}

export interface DeskBusyState {
  connecting: boolean;
  refreshingDoctor: boolean;
  addingProject: boolean;
  creatingThread: boolean;
  startingTurn: boolean;
  startingMeeting: boolean;
  resolvingApprovalId: string | null;
  loadingDiff: boolean;
  restoringGit: boolean;
  loadingAudit: boolean;
  creatingHandoff: boolean;
  scanningCli: boolean;
  cliActionProvider: ManageableProviderId | null;
}

export interface DeskState {
  // --- 連線與伺服器資訊 ---
  baseUrl: string;
  hasToken: boolean;
  connectionStatus: ConnectionStatus;
  wsStatus: WsConnectionStatus;
  wsStatusDetail: string | null;
  serverInfo: ServerInfoResponse | null;
  errorMessage: string | null;

  // --- AI 助手健康狀態與動態模型 ---
  providers: ProviderHealthStatus[];
  doctorCheckedAt: string | null;
  cliSetupProviders: ProviderCliSetupInfo[];
  userPathSupported: boolean;
  cliActionLogsByProvider: Partial<Record<ManageableProviderId, string>>;
  modelsByProvider: Record<ProviderId, ProviderModelCatalog>;

  // --- 資料夾白名單與版本狀態 ---
  projects: ProjectWhitelistEntry[];
  selectedProjectId: string | null;
  projectGitStatusById: Record<string, RepoGitStatus>;
  worktreesByProjectId: Record<string, WorktreeInfo[]>;

  // --- 對話與當前聊天室內容 ---
  threads: Thread[];
  selectedThreadId: string | null;
  turns: Turn[];
  streamEvents: AgentStreamEvent[];
  streamingDraft: StreamingTurnDraft | null;
  terminalLines: TerminalLogLine[];
  pendingApprovals: ApprovalRequest[];
  checkpoints: CheckpointInfo[];

  // --- 右側滑出抽屜（修改內容 / 時光機 / 動作紀錄 / 換人接手） ---
  diffFiles: FileDiffSummary[];
  diffBaseRef: string;
  selectedDiffFilePath: string | null;
  selectedInlineDiff: InlineDiffResult | null;
  auditLogs: AuditLogEntry[];
  auditTotal: number;
  auditFilter: AuditQueryFilter;
  lastHandoff: HandoffPayload | null;
  lastHandoffWrittenPath: string | null;

  // --- 介面偏好、抽屜與彈窗狀態 ---
  theme: ThemeMode;
  rightPanelTab: RightPanelTab;
  rightDrawerOpen: boolean;
  assistantModalOpen: boolean;
  terminalDrawerOpen: boolean;
  desktopNotificationsEnabled: boolean;
  notificationPermission: NotificationPermission | 'unsupported';
  toasts: ToastNotice[];
  busy: DeskBusyState;
}

export interface DeskActions {
  // --- 連線控制 ---
  connect(baseUrl: string, token: string): Promise<boolean>;
  disconnect(): void;
  refreshAll(): Promise<void>;
  refreshDoctor(): Promise<void>;
  refreshCliSetup(scan?: boolean): Promise<void>;
  bindCliExecutable(provider: ManageableProviderId, executablePath: string): Promise<boolean>;
  unbindCliExecutable(provider: ManageableProviderId): Promise<boolean>;
  addCliToUserPath(provider: ManageableProviderId, directory?: string): Promise<boolean>;
  removeCliFromUserPath(provider: ManageableProviderId): Promise<boolean>;
  installCli(provider: ManageableProviderId, addToPath?: boolean): Promise<boolean>;
  uninstallCli(provider: ManageableProviderId, removeManagedPath?: boolean): Promise<boolean>;
  loadModels(provider: ProviderId, refresh?: boolean): Promise<DynamicModelInfo[]>;

  // --- 專案資料夾與獨立副本 ---
  selectProject(projectId: string | null): void;
  addProject(rootPath: string, name?: string, notes?: string): Promise<ProjectWhitelistEntry | null>;
  removeProject(projectId: string): Promise<boolean>;
  refreshProjectGitStatus(projectId: string): Promise<RepoGitStatus | null>;
  refreshWorktrees(projectId: string): Promise<WorktreeInfo[]>;
  createWorktree(
    projectId: string,
    options?: { threadId?: string; branchName?: string; baseBranch?: string },
  ): Promise<WorktreeInfo | null>;
  removeWorktree(projectId: string, worktreeId: string, force?: boolean): Promise<boolean>;
  cleanupOrphanWorktrees(projectId: string): Promise<string[]>;

  // --- 對話與執行 ---
  createThread(req: CreateThreadRequest): Promise<Thread | null>;
  selectThread(threadId: string | null): Promise<void>;
  deleteThread(threadId: string): Promise<boolean>;
  switchThreadProvider(
    threadId: string,
    provider: ProviderId,
    options?: { modelId?: string | null; injectHandoff?: boolean },
  ): Promise<HandoffPayload | undefined>;
  updateApprovalMode(threadId: string, approvalMode: ApprovalMode): Promise<boolean>;
  startTurn(
    prompt: string,
    options?: { attachments?: Attachment[]; modelId?: string | null; includeHistory?: boolean },
  ): Promise<Turn | null>;
  startMeeting(req: StartMeetingRequest): Promise<StartMeetingResponse | null>;
  abortActiveThread(): Promise<boolean>;

  // --- 操作確認（先問再做） ---
  resolveApproval(
    requestId: string,
    decision: 'approve' | 'reject',
    options?: { scope?: ApprovalScope; reason?: string },
  ): Promise<boolean>;

  // --- 修改內容 / 時光機 / 還原 ---
  refreshDiffSummary(baseRef?: string): Promise<void>;
  selectDiffFile(filePath: string | null, baseRef?: string): Promise<void>;
  restoreFile(filePath: string, checkpointId?: string): Promise<boolean>;
  restoreCheckpoint(checkpointId: string): Promise<boolean>;

  // --- 動作紀錄與換人接手 ---
  loadAuditLogs(filter?: AuditQueryFilter): Promise<void>;
  createHandoff(toProvider: ProviderId, writeToFile: boolean): Promise<HandoffPayload | null>;

  // --- 介面狀態、抽屜、彈窗與通知 ---
  setTheme(mode: ThemeMode): void;
  toggleTheme(): void;
  setRightPanelTab(tab: RightPanelTab): void;
  setRightDrawerOpen(open: boolean): void;
  toggleRightDrawer(): void;
  openRightDrawer(tab: RightPanelTab): void;
  setAssistantModalOpen(open: boolean): void;
  setTerminalDrawerOpen(open: boolean): void;
  toggleTerminalDrawer(): void;
  clearTerminalOutput(): void;
  toggleDesktopNotifications(): Promise<void>;
  dismissToast(id: string): void;
  clearError(): void;
}

export interface UseDeskStoreResult {
  state: DeskState;
  actions: DeskActions;
  selectedProject: ProjectWhitelistEntry | null;
  selectedThread: Thread | null;
}
