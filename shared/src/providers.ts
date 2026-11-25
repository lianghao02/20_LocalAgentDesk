import type { ApprovalMode } from './approval.js';

/** 支援之本機代理引擎識別碼（mock 僅供無 CLI 環境測試與前端開發） */
export const PROVIDER_IDS = ['codex', 'agy', 'gemini', 'mock'] as const;

export type ProviderId = (typeof PROVIDER_IDS)[number];

export function isProviderId(value: unknown): value is ProviderId {
  return typeof value === 'string' && (PROVIDER_IDS as readonly string[]).includes(value);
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
