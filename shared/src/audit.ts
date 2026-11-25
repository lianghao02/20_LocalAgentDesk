import type { FileDiffSummary } from './git.js';
import type { ProviderId } from './providers.js';

/** 稽核日誌分類 */
export type AuditEventCategory =
  | 'security'
  | 'project'
  | 'thread'
  | 'turn'
  | 'approval'
  | 'tool'
  | 'git'
  | 'handoff'
  | 'system';

/** 稽核日誌嚴重程度 */
export type AuditSeverity = 'info' | 'warn' | 'error' | 'critical';

/** 稽核處置結果 */
export type AuditDecision = 'approved' | 'rejected' | 'blocked' | 'allowed';

/** 稽核事件發起角色 */
export type AuditActor = 'user' | 'agent' | 'system' | 'policy-guard';

/** 本機 SQLite 保存的稽核日誌項目 */
export interface AuditLogEntry {
  id: string;
  timestamp: string;
  category: AuditEventCategory;
  action: string;
  severity: AuditSeverity;
  projectId: string | null;
  threadId: string | null;
  turnId: string | null;
  provider: ProviderId | null;
  actor: AuditActor;
  summary: string;
  targetPaths?: string[];
  command?: string;
  decision?: AuditDecision;
  metadata?: Record<string, unknown>;
}

/** 稽核日誌查詢篩選條件 */
export interface AuditQueryFilter {
  projectId?: string;
  threadId?: string;
  provider?: ProviderId;
  category?: AuditEventCategory;
  severity?: AuditSeverity;
  decision?: AuditDecision;
  since?: string;
  until?: string;
  search?: string;
  limit?: number;
  offset?: number;
}

/** 手動授權加入白名單的本機專案紀錄 */
export interface ProjectWhitelistEntry {
  id: string;
  name: string;
  rootPath: string;
  isGitRepo: boolean;
  defaultBranch: string | null;
  addedAt: string;
  lastOpenedAt: string | null;
  notes?: string;
}

/** 跨引擎上下文交接載荷與 HANDOFF.md 匯出結構 */
export interface HandoffPayload {
  threadId: string;
  projectId: string;
  projectName: string;
  fromProvider: ProviderId;
  toProvider: ProviderId;
  generatedAt: string;
  goalSummary: string;
  completedSteps: string[];
  pendingSteps: string[];
  changedFiles: FileDiffSummary[];
  recentDecisions: string[];
  diffExcerpt: string;
  /** 可直接寫出為 HANDOFF.md 的結構化台灣繁體中文內容 */
  markdown: string;
}
