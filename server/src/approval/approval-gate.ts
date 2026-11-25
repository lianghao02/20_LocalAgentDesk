import crypto from 'node:crypto';
import type {
  ApprovalDecision,
  ApprovalRequest,
  AuditSeverity,
  DangerCheckResult,
} from '@local-agent-desk/shared';
import type {
  CreateApprovalRequestInput,
  IApprovalGate,
  IAuditStore,
  ISecurityGuard,
} from '../contracts.js';

export interface ApprovalGateOptions {
  securityGuard: ISecurityGuard;
  auditStore?: IAuditStore;
  /** 核准請求等待逾時毫秒數（預設 5 分鐘；<= 0 表示停用逾時） */
  approvalTimeoutMs?: number;
  /** 自訂請求 ID 產生器 */
  idGenerator?: () => string;
  /** 自訂時鐘（供測試注入） */
  now?: () => Date;
}

interface PendingApprovalEntry {
  request: ApprovalRequest;
  resolve: (decision: ApprovalDecision) => void;
  timer: NodeJS.Timeout | null;
  cleanupAbort: (() => void) | null;
}

const DEFAULT_APPROVAL_TIMEOUT_MS = 5 * 60 * 1000;

function cloneRequest(request: ApprovalRequest): ApprovalRequest {
  return {
    ...request,
    targetPaths: [...request.targetPaths],
    dangerCheck: {
      ...request.dangerCheck,
      matchedRuleIds: [...request.dangerCheck.matchedRuleIds],
      categories: [...request.dangerCheck.categories],
      reasons: [...request.dangerCheck.reasons],
    },
    ...(request.rawRequest ? { rawRequest: { ...request.rawRequest } } : {}),
  };
}

function extractAbortReason(signal: AbortSignal): string {
  const raw = signal.reason;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    return raw.trim();
  }
  if (raw instanceof Error && raw.message.trim().length > 0) {
    return raw.message.trim();
  }
  return '操作已被中斷，核准請求自動取消';
}

function mapRiskToSeverity(riskLevel: DangerCheckResult['riskLevel']): AuditSeverity {
  switch (riskLevel) {
    case 'critical':
      return 'critical';
    case 'high':
      return 'error';
    case 'medium':
      return 'warn';
    case 'low':
    default:
      return 'info';
  }
}

/**
 * 統一核准閘門實作：
 * - 命中硬防線時立即自動阻擋（policy-guard）並寫入稽核，不等待前端。
 * - 僅在 auto-accept-safe-edits（或同回合已核准 turn-safe-edits）且符合「專案內低風險檔案寫入」
 *   條件時自動核准；其餘所有寫入／指令皆進入 pending 暫停等待人工決議。
 * - 支援 AbortSignal、逾時自動拒絕與 cancelPendingForThread 喚醒清理。
 */
export class ApprovalGate implements IApprovalGate {
  private readonly securityGuard: ISecurityGuard;
  private readonly auditStore?: IAuditStore;
  private readonly approvalTimeoutMs: number;
  private readonly idGenerator: () => string;
  private readonly now: () => Date;

  private readonly pending = new Map<string, PendingApprovalEntry>();
  private readonly turnSafeEditApprovedTurns = new Set<string>();
  private readonly createdListeners = new Set<(request: ApprovalRequest) => void>();
  private readonly resolvedListeners = new Set<
    (request: ApprovalRequest, decision: ApprovalDecision) => void
  >();

  constructor(options: ApprovalGateOptions) {
    this.securityGuard = options.securityGuard;
    this.auditStore = options.auditStore;
    this.approvalTimeoutMs = options.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
    this.idGenerator = options.idGenerator ?? (() => `apr_${crypto.randomUUID()}`);
    this.now = options.now ?? (() => new Date());
  }

  async requestApproval(
    input: CreateApprovalRequestInput,
    signal?: AbortSignal,
  ): Promise<ApprovalDecision> {
    const dangerCheck = this.securityGuard.evaluateAction({
      actionType: input.actionType,
      projectRoot: input.projectRoot,
      allowedWorktreeRoot: input.allowedWorktreeRoot ?? null,
      targetPaths: input.targetPaths,
      command: input.command,
      approvalMode: input.approvalMode,
    });

    const requestedAt = this.now().toISOString();
    const request: ApprovalRequest = {
      id: this.idGenerator(),
      threadId: input.threadId,
      turnId: input.turnId,
      provider: input.provider,
      actionType: input.actionType,
      riskLevel: dangerCheck.riskLevel,
      title: input.title,
      description: input.description,
      ...(input.command !== undefined ? { command: input.command } : {}),
      targetPaths: [...input.targetPaths],
      ...(input.diffPreview !== undefined ? { diffPreview: input.diffPreview } : {}),
      dangerCheck: {
        ...dangerCheck,
        matchedRuleIds: [...dangerCheck.matchedRuleIds],
        categories: [...dangerCheck.categories],
        reasons: [...dangerCheck.reasons],
      },
      status: 'pending',
      requestedAt,
      resolvedAt: null,
      ...(input.rawRequest ? { rawRequest: { ...input.rawRequest } } : {}),
    };

    // 1. 硬防線攔截：立即自動拒絕（policy-guard），絕不等待前端
    if (dangerCheck.hardBlocked || !dangerCheck.allowed) {
      const decidedAt = this.now().toISOString();
      request.status = 'auto-blocked';
      request.resolvedAt = decidedAt;

      const decision: ApprovalDecision = {
        requestId: request.id,
        decision: 'reject',
        reason: dangerCheck.reasons.join('；') || '觸及安全硬防線，已自動阻擋',
        decidedBy: 'policy-guard',
        decidedAt,
      };

      this.auditStore?.saveApprovalRequest(cloneRequest(request));
      this.appendAudit({
        category: 'security',
        action: 'approval.auto_blocked',
        severity: mapRiskToSeverity(dangerCheck.riskLevel),
        request,
        actor: 'policy-guard',
        decision: 'blocked',
        summary: `安全硬防線已自動阻擋操作「${request.title}」：${decision.reason}`,
        metadata: {
          requestId: request.id,
          matchedRuleIds: dangerCheck.matchedRuleIds,
          categories: dangerCheck.categories,
          riskLevel: dangerCheck.riskLevel,
        },
      });

      this.emitCreated(request);
      this.emitResolved(request, decision);
      return decision;
    }

    // 2. 低風險專案內安全編輯自動核准檢查
    if (this.canAutoApproveSafeEdit(input, dangerCheck)) {
      const decidedAt = this.now().toISOString();
      request.status = 'approved';
      request.resolvedAt = decidedAt;

      const viaTurnScope =
        input.approvalMode !== 'auto-accept-safe-edits' &&
        this.turnSafeEditApprovedTurns.has(input.turnId);
      const decision: ApprovalDecision = {
        requestId: request.id,
        decision: 'approve',
        scope: 'turn-safe-edits',
        reason: viaTurnScope
          ? '本回合已核准專案內低風險檔案編輯（turn-safe-edits）'
          : '符合安全編輯模式（auto-accept-safe-edits），自動核准專案內低風險檔案編輯',
        decidedBy: 'policy-guard',
        decidedAt,
      };

      this.auditStore?.saveApprovalRequest(cloneRequest(request));
      this.appendAudit({
        category: 'approval',
        action: 'approval.auto_approved',
        severity: 'info',
        request,
        actor: 'policy-guard',
        decision: 'approved',
        summary: `自動核准專案內低風險檔案編輯「${request.title}」`,
        metadata: {
          requestId: request.id,
          approvalMode: input.approvalMode,
          viaTurnScope,
        },
      });

      this.emitCreated(request);
      this.emitResolved(request, decision);
      return decision;
    }

    // 3. 若呼叫前 AbortSignal 已觸發，直接回傳拒絕結果而不掛起
    if (signal?.aborted) {
      const decidedAt = this.now().toISOString();
      const reason = extractAbortReason(signal);
      request.status = 'rejected';
      request.resolvedAt = decidedAt;

      const decision: ApprovalDecision = {
        requestId: request.id,
        decision: 'reject',
        reason,
        decidedBy: 'policy-guard',
        decidedAt,
      };

      this.auditStore?.saveApprovalRequest(cloneRequest(request));
      this.appendAudit({
        category: 'approval',
        action: 'approval.aborted',
        severity: 'warn',
        request,
        actor: 'policy-guard',
        decision: 'rejected',
        summary: `核准請求「${request.title}」因中斷訊號已取消：${reason}`,
        metadata: { requestId: request.id },
      });

      this.emitCreated(request);
      this.emitResolved(request, decision);
      return decision;
    }

    // 4. 進入 pending 狀態，暫停等待 resolveApproval / cancelPendingForThread / 逾時 / 中斷
    this.auditStore?.saveApprovalRequest(cloneRequest(request));
    this.appendAudit({
      category: 'approval',
      action: 'approval.requested',
      severity: mapRiskToSeverity(dangerCheck.riskLevel),
      request,
      actor: 'agent',
      summary: `等待人工核准操作「${request.title}」（${request.actionType} / ${request.riskLevel}）`,
      metadata: {
        requestId: request.id,
        actionType: request.actionType,
        riskLevel: request.riskLevel,
      },
    });

    return await new Promise<ApprovalDecision>((resolve) => {
      const entry: PendingApprovalEntry = {
        request,
        resolve,
        timer: null,
        cleanupAbort: null,
      };

      if (this.approvalTimeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.finalizePending(
            request.id,
            'expired',
            {
              requestId: request.id,
              decision: 'reject',
              reason: `核准請求超過 ${this.approvalTimeoutMs}ms 未回應，已逾時自動拒絕`,
              decidedBy: 'policy-guard',
              decidedAt: this.now().toISOString(),
            },
            'approval.expired',
          );
        }, this.approvalTimeoutMs);
      }

      if (signal) {
        const onAbort = () => {
          this.finalizePending(
            request.id,
            'rejected',
            {
              requestId: request.id,
              decision: 'reject',
              reason: extractAbortReason(signal),
              decidedBy: 'policy-guard',
              decidedAt: this.now().toISOString(),
            },
            'approval.aborted',
          );
        };
        signal.addEventListener('abort', onAbort, { once: true });
        entry.cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }

      this.pending.set(request.id, entry);
      this.emitCreated(request);
    });
  }

  resolveApproval(decision: ApprovalDecision): ApprovalRequest {
    const entry = this.pending.get(decision.requestId);
    if (!entry) {
      throw new Error(`找不到待決的核准請求或該請求已結束：${decision.requestId}`);
    }

    const normalizedDecision: ApprovalDecision = {
      ...decision,
      decidedAt: decision.decidedAt || this.now().toISOString(),
    };

    if (
      normalizedDecision.decision === 'approve' &&
      normalizedDecision.scope === 'turn-safe-edits'
    ) {
      this.turnSafeEditApprovedTurns.add(entry.request.turnId);
    }

    const nextStatus = normalizedDecision.decision === 'approve' ? 'approved' : 'rejected';
    const action =
      normalizedDecision.decision === 'approve' ? 'approval.approved' : 'approval.rejected';

    return this.finalizePending(decision.requestId, nextStatus, normalizedDecision, action);
  }

  getPendingRequests(threadId?: string): ApprovalRequest[] {
    const results: ApprovalRequest[] = [];
    for (const entry of this.pending.values()) {
      if (threadId === undefined || entry.request.threadId === threadId) {
        results.push(cloneRequest(entry.request));
      }
    }
    return results;
  }

  cancelPendingForThread(threadId: string, reason: string): void {
    const matchingIds: string[] = [];
    for (const [id, entry] of this.pending.entries()) {
      if (entry.request.threadId === threadId) {
        matchingIds.push(id);
      }
    }

    const effectiveReason = reason.trim() || '執行緒已中斷，取消等待中的核准請求';
    for (const requestId of matchingIds) {
      this.finalizePending(
        requestId,
        'rejected',
        {
          requestId,
          decision: 'reject',
          reason: effectiveReason,
          decidedBy: 'policy-guard',
          decidedAt: this.now().toISOString(),
        },
        'approval.cancelled',
      );
    }
  }

  /** 伺服器關閉或測試清理時釋放所有待決請求與計時器 */
  dispose(reason = '核准閘門已關閉'): void {
    const ids = [...this.pending.keys()];
    for (const requestId of ids) {
      this.finalizePending(
        requestId,
        'rejected',
        {
          requestId,
          decision: 'reject',
          reason,
          decidedBy: 'policy-guard',
          decidedAt: this.now().toISOString(),
        },
        'approval.cancelled',
      );
    }
    this.turnSafeEditApprovedTurns.clear();
  }

  onRequestCreated(listener: (request: ApprovalRequest) => void): () => void {
    this.createdListeners.add(listener);
    return () => {
      this.createdListeners.delete(listener);
    };
  }

  onRequestResolved(
    listener: (request: ApprovalRequest, decision: ApprovalDecision) => void,
  ): () => void {
    this.resolvedListeners.add(listener);
    return () => {
      this.resolvedListeners.delete(listener);
    };
  }

  private canAutoApproveSafeEdit(
    input: CreateApprovalRequestInput,
    dangerCheck: DangerCheckResult,
  ): boolean {
    const modeAllows =
      input.approvalMode === 'auto-accept-safe-edits' ||
      this.turnSafeEditApprovedTurns.has(input.turnId);
    if (!modeAllows) {
      return false;
    }

    // 嚴格限定僅「單純檔案寫入（file_write）」可自動核准；禁止涵蓋刪除、Shell、Git 寫入、網路或未知工具
    if (input.actionType !== 'file_write') {
      return false;
    }
    if (input.command && input.command.trim().length > 0) {
      return false;
    }
    if (dangerCheck.hardBlocked || !dangerCheck.allowed) {
      return false;
    }
    if (dangerCheck.riskLevel !== 'low' || dangerCheck.categories.length > 0) {
      return false;
    }
    if (
      input.approvalMode === 'auto-accept-safe-edits' &&
      dangerCheck.requiresApproval
    ) {
      return false;
    }
    if (input.targetPaths.length === 0) {
      return false;
    }

    return input.targetPaths.every((targetPath) =>
      this.securityGuard.isPathWithinProject(
        targetPath,
        input.projectRoot,
        input.allowedWorktreeRoot ?? null,
      ),
    );
  }

  private finalizePending(
    requestId: string,
    status: ApprovalRequest['status'],
    decision: ApprovalDecision,
    auditAction: string,
  ): ApprovalRequest {
    const entry = this.pending.get(requestId);
    if (!entry) {
      throw new Error(`找不到待決核准請求：${requestId}`);
    }

    this.pending.delete(requestId);
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.cleanupAbort) {
      entry.cleanupAbort();
      entry.cleanupAbort = null;
    }

    entry.request.status = status;
    entry.request.resolvedAt = decision.decidedAt;

    // 統一透過 saveApprovalRequest 保存最新完整狀態（保留精確的 approved / rejected / expired）
    this.auditStore?.saveApprovalRequest(cloneRequest(entry.request));

    this.appendAudit({
      category: 'approval',
      action: auditAction,
      severity: decision.decision === 'approve' ? 'info' : 'warn',
      request: entry.request,
      actor: decision.decidedBy === 'user' ? 'user' : 'policy-guard',
      decision: decision.decision === 'approve' ? 'approved' : 'rejected',
      summary:
        decision.decision === 'approve'
          ? `核准請求「${entry.request.title}」已核准`
          : `核准請求「${entry.request.title}」已拒絕（${status}）：${decision.reason ?? '未提供原因'}`,
      metadata: {
        requestId,
        status,
        scope: decision.scope,
        decidedBy: decision.decidedBy,
      },
    });

    const snapshot = cloneRequest(entry.request);
    entry.resolve(decision);
    this.emitResolved(snapshot, decision);
    return snapshot;
  }

  private appendAudit(params: {
    category: 'security' | 'approval';
    action: string;
    severity: AuditSeverity;
    request: ApprovalRequest;
    actor: 'user' | 'agent' | 'policy-guard';
    decision?: 'approved' | 'rejected' | 'blocked';
    summary: string;
    metadata?: Record<string, unknown>;
  }): void {
    if (!this.auditStore) {
      return;
    }
    this.auditStore.appendAuditLog({
      id: `aud_${crypto.randomUUID()}`,
      timestamp: this.now().toISOString(),
      category: params.category,
      action: params.action,
      severity: params.severity,
      projectId: null,
      threadId: params.request.threadId,
      turnId: params.request.turnId,
      provider: params.request.provider,
      actor: params.actor,
      summary: params.summary,
      ...(params.request.targetPaths.length > 0
        ? { targetPaths: [...params.request.targetPaths] }
        : {}),
      ...(params.request.command !== undefined ? { command: params.request.command } : {}),
      ...(params.decision !== undefined ? { decision: params.decision } : {}),
      ...(params.metadata !== undefined ? { metadata: params.metadata } : {}),
    });
  }

  private emitCreated(request: ApprovalRequest): void {
    const snapshot = cloneRequest(request);
    for (const listener of this.createdListeners) {
      try {
        listener(snapshot);
      } catch {
        // 避免單一監聽器異常阻斷核准流程
      }
    }
  }

  private emitResolved(request: ApprovalRequest, decision: ApprovalDecision): void {
    const snapshot = cloneRequest(request);
    const decisionCopy: ApprovalDecision = { ...decision };
    for (const listener of this.resolvedListeners) {
      try {
        listener(snapshot, decisionCopy);
      } catch {
        // 避免單一監聽器異常阻斷核准流程
      }
    }
  }
}
