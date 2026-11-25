import type { ProviderId } from './providers.js';

/**
 * 核准模式：嚴格限定僅提供「預設必審」與「安全編輯自動核准」兩種模式。
 * 依安全紅線，絕不提供 full-access / bypassPermissions / danger-full-access。
 */
export const APPROVAL_MODES = ['approval-required', 'auto-accept-safe-edits'] as const;

export type ApprovalMode = (typeof APPROVAL_MODES)[number];

export const DEFAULT_APPROVAL_MODE: ApprovalMode = 'approval-required';

export function isApprovalMode(value: unknown): value is ApprovalMode {
  return typeof value === 'string' && (APPROVAL_MODES as readonly string[]).includes(value);
}

/** 須納入安全檢查與人工核准的動作類型 */
export type ApprovalActionType =
  | 'file_write'
  | 'file_delete'
  | 'shell_exec'
  | 'git_write'
  | 'network_access'
  | 'tool_exec';

/** 操作風險等級 */
export type RiskLevel = 'low' | 'medium' | 'high' | 'critical';

/** 核准請求生命週期狀態 */
export type ApprovalStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'expired'
  | 'auto-blocked';

/**
 * 核准生效範圍：
 * - once：僅本次單一操作放行
 * - turn-safe-edits：僅限本回合內低風險白名單路徑編輯（絕不涵蓋高風險或刪除/Shell 指令）
 */
export type ApprovalScope = 'once' | 'turn-safe-edits';

/** 危險偵測規則分類 */
export type DangerRuleCategory =
  | 'sensitive_path'
  | 'path_escape'
  | 'destructive_git'
  | 'destructive_shell'
  | 'credential_access'
  | 'network_exfiltration';

/** 規則引擎對路徑或指令之危險檢查結果 */
export interface DangerCheckResult {
  /** 是否允許繼續執行或進入人工核准流程 */
  allowed: boolean;
  /** 是否觸及不可繞過的硬防線（例如越界專案白名單、憑證檔存取、破壞性 Git 指令） */
  hardBlocked: boolean;
  /** 是否必須經過人工核准才可執行 */
  requiresApproval: boolean;
  /** 綜合評定風險等級 */
  riskLevel: RiskLevel;
  /** 命中的規則 ID 清單 */
  matchedRuleIds: string[];
  /** 命中的危險類別 */
  categories: DangerRuleCategory[];
  /** 繁體中文原因說明（供前端與稽核日誌呈現） */
  reasons: string[];
}

/** 送往前端等待人工核准的操作請求 */
export interface ApprovalRequest {
  id: string;
  threadId: string;
  turnId: string;
  provider: ProviderId;
  actionType: ApprovalActionType;
  riskLevel: RiskLevel;
  title: string;
  description: string;
  /** 若為指令類動作，呈現完整待執行命令 */
  command?: string;
  /** 受影響的目標檔案或目錄路徑 */
  targetPaths: string[];
  /** 若為寫檔／修改動作，可附帶差異預覽 */
  diffPreview?: string;
  /** 安全引擎檢查結果 */
  dangerCheck: DangerCheckResult;
  status: ApprovalStatus;
  requestedAt: string;
  resolvedAt: string | null;
  /** 保留底層協定原始請求欄位以利偵錯，不含任何憑證 */
  rawRequest?: Record<string, unknown>;
}

/** 人工或安全守門員對核准請求之最終決定 */
export interface ApprovalDecision {
  requestId: string;
  decision: 'approve' | 'reject';
  scope?: ApprovalScope;
  reason?: string;
  decidedBy: 'user' | 'policy-guard';
  decidedAt: string;
}
