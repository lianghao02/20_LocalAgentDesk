import type { ApprovalMode } from './approval.js';

/** 支援之本機代理引擎識別碼（mock 僅供無 CLI 環境測試與前端開發） */
export const PROVIDER_IDS = ['codex', 'agy', 'gemini', 'mock'] as const;

export type ProviderId = (typeof PROVIDER_IDS)[number];

/** 可由本機 CLI 管理員進行掃描、安裝與 PATH 管理的真實引擎 */
export const MANAGEABLE_PROVIDER_IDS = ['codex', 'agy', 'gemini'] as const;

export type ManageableProviderId = (typeof MANAGEABLE_PROVIDER_IDS)[number];

export function isProviderId(value: unknown): value is ProviderId {
  return typeof value === 'string' && (PROVIDER_IDS as readonly string[]).includes(value);
}

export function isManageableProviderId(value: unknown): value is ManageableProviderId {
  return (
    typeof value === 'string' && (MANAGEABLE_PROVIDER_IDS as readonly string[]).includes(value)
  );
}

/** 掃描本機常見目錄所發現之 CLI 候選可執行檔 */
export interface CliCandidateMatch {
  executablePath: string;
  directory: string;
  source: string;
}

/** 由本工具安全加入 Windows 使用者級 PATH 的追蹤紀錄（僅允許移除此紀錄內之路徑） */
export interface ManagedPathRecord {
  provider: ManageableProviderId;
  directory: string;
  addedAt: string;
}

/** 單一真實 AI 助手之本機安裝、路徑綁定與使用者 PATH 狀態 */
export interface ProviderCliSetupInfo {
  provider: ManageableProviderId;
  displayName: string;
  /** 本工具內自訂綁定之執行檔路徑（存在本機 SQLite，不需改動系統即可生效） */
  customExecutablePath: string | null;
  /** 目前實際生效之執行檔完整路徑（自訂綁定優先，否則從 PATH 偵測） */
  detectedExecutablePath: string | null;
  /** 實際生效執行檔所在資料夾 */
  executableDir: string | null;
  /** 該資料夾目前是否已存在於使用者級 PATH */
  inUserPath: boolean;
  /** 是否為本工具自行加入使用者級 PATH（僅為 true 時開放一鍵從 PATH 移除） */
  managedByAppInPath: boolean;
  /** 本工具追蹤之已加入使用者級 PATH 目錄 */
  managedPathDir: string | null;
  /** 本機掃描到的候選執行檔清單 */
  discoveredCandidates: CliCandidateMatch[];
  /** 是否支援透過官方套件管理工具一鍵安裝 */
  installSupported: boolean;
  installMethod: 'npm' | 'winget' | 'manual';
  /** 顯示給使用者確認的官方安裝指令文案（白名單固定指令） */
  installCommandLabel: string;
  /** 是否支援透過官方套件管理工具一鍵移除 */
  uninstallSupported: boolean;
  uninstallCommandLabel: string;
  /** 安裝完成後官方終端登入指令提示（BYOS，本工具絕不代管憑證） */
  loginCommand: string;
  loginHint: string;
}

/** 底層通訊協定類型 */
export type ProviderTransport = 'codex-app-server' | 'acp' | 'mock';

/**
 * 執行時動態探詢取得的模型資訊。
 * 依專案規範，禁止於原始碼寫死靜態模型清單。
 */
export interface DynamicModelInfo {
  /** 引擎原生模型識別碼 */
  id: string;
  /** 介面顯示名稱 */
  displayName: string;
  provider: ProviderId;
  description?: string;
  contextWindow?: number;
  supportsVision?: boolean;
  supportsReasoning?: boolean;
  isDefault?: boolean;
  deprecated?: boolean;
  /** 保留底層協定附帶中繼資料 */
  rawMeta?: Record<string, unknown>;
}

/** Doctor 健康檢查狀態 */
export type ProviderAvailabilityStatus =
  | 'ready'
  | 'not-installed'
  | 'not-authenticated'
  | 'error'
  | 'mock';

/** 單一 Provider 的健康診斷報告（Doctor） */
export interface ProviderHealthStatus {
  provider: ProviderId;
  transport: ProviderTransport;
  status: ProviderAvailabilityStatus;
  executablePath: string | null;
  version: string | null;
  authenticated: boolean;
  /** 本次探詢動態取得的模型清單 */
  models: DynamicModelInfo[];
  checkedAt: string;
  latencyMs?: number;
  errorMessage?: string;
  remediationHint?: string;
}

/** Token 與成本累計資訊 */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
  totalTokens: number;
  costUsd?: number;
}

/** 提示附件類型 */
export type AttachmentKind = 'image' | 'file' | 'text-snippet';

/** 使用者附加於 Turn 的檔案或截圖 */
export interface Attachment {
  id: string;
  kind: AttachmentKind;
  name: string;
  mimeType: string;
  sizeBytes: number;
  /** 專案白名單內之相對路徑 */
  relativePath?: string;
  /** 截圖或小型檔案之 Base64 資料 */
  dataBase64?: string;
  /** 純文字片段內容 */
  textContent?: string;
}

/** Thread 執行狀態 */
export type ThreadStatus =
  | 'idle'
  | 'running'
  | 'awaiting-approval'
  | 'error'
  | 'archived';

/** Turn 執行狀態 */
export type TurnStatus =
  | 'queued'
  | 'running'
  | 'awaiting-approval'
  | 'completed'
  | 'aborted'
  | 'failed';

/** 單一對話回合紀錄 */
export interface Turn {
  id: string;
  threadId: string;
  turnNumber: number;
  provider: ProviderId;
  modelId: string | null;
  prompt: string;
  attachments: Attachment[];
  assistantText: string;
  thoughtText?: string;
  status: TurnStatus;
  usage?: TokenUsage;
  checkpointRef?: string;
  errorMessage?: string;
  startedAt: string;
  completedAt: string | null;
  durationMs?: number;
}

/** 專案內單一對話工作執行緒 */
export interface Thread {
  id: string;
  projectId: string;
  title: string;
  provider: ProviderId;
  /** 執行時選定之模型 ID；null 表示採用引擎目前預設模型 */
  modelId: string | null;
  /** 若歷史綁定模型已下架，紀錄優雅降級提示 */
  modelFallbackWarning?: string;
  approvalMode: ApprovalMode;
  worktreePath: string | null;
  worktreeBranch: string | null;
  status: ThreadStatus;
  totalUsage: TokenUsage;
  createdAt: string;
  updatedAt: string;
  lastTurnAt: string | null;
}
