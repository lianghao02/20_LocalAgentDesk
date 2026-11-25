import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import type {
  ApprovalDecision,
  ApprovalRequest,
  AuditLogEntry,
  DangerCheckResult,
} from '@local-agent-desk/shared';
import {
  DEFAULT_DANGEROUS_COMMAND_RULES,
  DEFAULT_SENSITIVE_PATH_RULES,
} from '../config.js';
import type {
  IAuditStore,
  ISecurityGuard,
  SecurityEvaluationInput,
} from '../contracts.js';
import { ApprovalGate } from './approval-gate.js';

function normalizeForMatch(p: string): string {
  return path.resolve(p).replace(/\\/g, '/');
}

function isWithinRoot(targetPath: string, rootPath: string): boolean {
  const rel = path.relative(path.resolve(rootPath), path.resolve(targetPath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function createTestSecurityGuard(): ISecurityGuard {
  const isPathWithinProject = (
    targetPath: string,
    projectRoot: string,
    allowedWorktreeRoot?: string | null,
  ): boolean => {
    if (isWithinRoot(targetPath, projectRoot)) {
      return true;
    }
    if (allowedWorktreeRoot && isWithinRoot(targetPath, allowedWorktreeRoot)) {
      return true;
    }
    return false;
  };

  const checkPathAccess = (
    targetPath: string,
    projectRoot: string,
    _action: 'read' | 'write' | 'delete',
    allowedWorktreeRoot?: string | null,
  ): DangerCheckResult => {
    if (!isPathWithinProject(targetPath, projectRoot, allowedWorktreeRoot)) {
      return {
        allowed: false,
        hardBlocked: true,
        requiresApproval: false,
        riskLevel: 'critical',
        matchedRuleIds: ['path-outside-project'],
        categories: ['path_escape'],
        reasons: [`目標路徑越界專案白名單：${targetPath}`],
      };
    }

    const normalized = normalizeForMatch(targetPath);
    for (const rule of DEFAULT_SENSITIVE_PATH_RULES) {
      if (rule.pattern.test(normalized)) {
        return {
          allowed: false,
          hardBlocked: rule.hardBlocked,
          requiresApproval: false,
          riskLevel: rule.riskLevel,
          matchedRuleIds: [rule.id],
          categories: [rule.category],
          reasons: [rule.reason],
        };
      }
    }

    return {
      allowed: true,
      hardBlocked: false,
      requiresApproval: true,
      riskLevel: 'low',
      matchedRuleIds: [],
      categories: [],
      reasons: [],
    };
  };

  const checkCommand = (command: string): DangerCheckResult => {
    for (const rule of DEFAULT_DANGEROUS_COMMAND_RULES) {
      if (rule.pattern.test(command)) {
        return {
          allowed: false,
          hardBlocked: rule.hardBlocked,
          requiresApproval: false,
          riskLevel: rule.riskLevel,
          matchedRuleIds: [rule.id],
          categories: [rule.category],
          reasons: [rule.reason],
        };
      }
    }
    return {
      allowed: true,
      hardBlocked: false,
      requiresApproval: true,
      riskLevel: 'medium',
      matchedRuleIds: [],
      categories: [],
      reasons: [],
    };
  };

  const evaluateAction = (input: SecurityEvaluationInput): DangerCheckResult => {
    if (input.command) {
      const cmdRes = checkCommand(input.command);
      if (cmdRes.hardBlocked) {
        return cmdRes;
      }
    }

    for (const p of input.targetPaths ?? []) {
      const pathRes = checkPathAccess(
        p,
        input.projectRoot,
        input.actionType === 'file_delete' ? 'delete' : 'write',
        input.allowedWorktreeRoot,
      );
      if (pathRes.hardBlocked) {
        return pathRes;
      }
    }

    if (
      input.approvalMode === 'auto-accept-safe-edits' &&
      input.actionType === 'file_write' &&
      !input.command
    ) {
      return {
        allowed: true,
        hardBlocked: false,
        requiresApproval: false,
        riskLevel: 'low',
        matchedRuleIds: [],
        categories: [],
        reasons: [],
      };
    }

    return {
      allowed: true,
      hardBlocked: false,
      requiresApproval: true,
      riskLevel: input.actionType === 'file_write' ? 'low' : 'medium',
      matchedRuleIds: [],
      categories: [],
      reasons: [],
    };
  };

  return {
    getSessionToken: () => 'test-token',
    validateToken: () => true,
    validateOrigin: () => true,
    isPathWithinProject,
    checkPathAccess,
    checkCommand,
    evaluateAction,
  };
}

function createMemoryAuditStore() {
  const savedApprovals = new Map<string, ApprovalRequest>();
  const auditLogs: AuditLogEntry[] = [];

  const store = {
    savedApprovals,
    auditLogs,
    saveApprovalRequest(request: ApprovalRequest) {
      savedApprovals.set(request.id, { ...request });
    },
    resolveApprovalRequest(decision: ApprovalDecision) {
      const existing = savedApprovals.get(decision.requestId);
      if (!existing) {
        return null;
      }
      const updated: ApprovalRequest = {
        ...existing,
        status: decision.decision === 'approve' ? 'approved' : 'rejected',
        resolvedAt: decision.decidedAt,
      };
      savedApprovals.set(decision.requestId, updated);
      return updated;
    },
    appendAuditLog(entry: AuditLogEntry) {
      auditLogs.push(entry);
    },
  };

  return store as unknown as IAuditStore & {
    savedApprovals: Map<string, ApprovalRequest>;
    auditLogs: AuditLogEntry[];
  };
}

test('ApprovalGate：命中安全硬防線時立即自動阻擋（policy-guard）並記錄稽核，不等待前端', async () => {
  const securityGuard = createTestSecurityGuard();
  const auditStore = createMemoryAuditStore();
  const gate = new ApprovalGate({ securityGuard, auditStore, approvalTimeoutMs: 5_000 });

  const createdEvents: ApprovalRequest[] = [];
  const resolvedEvents: Array<{ req: ApprovalRequest; dec: ApprovalDecision }> = [];
  gate.onRequestCreated((req) => createdEvents.push(req));
  gate.onRequestResolved((req, dec) => resolvedEvents.push({ req, dec }));

  const projectRoot = path.resolve('mock-project');
  const decision = await gate.requestApproval({
    threadId: 'th-1',
    turnId: 'turn-1',
    provider: 'mock',
    actionType: 'git_write',
    title: '危險強制推送',
    description: '嘗試執行 git push --force',
    command: 'git push --force origin main',
    targetPaths: [projectRoot],
    projectRoot,
    approvalMode: 'approval-required',
  });

  assert.equal(decision.decision, 'reject');
  assert.equal(decision.decidedBy, 'policy-guard');
  assert.equal(gate.getPendingRequests().length, 0);
  assert.equal(createdEvents.length, 1);
  assert.equal(createdEvents[0]?.status, 'auto-blocked');
  assert.equal(resolvedEvents.length, 1);
  assert.equal(resolvedEvents[0]?.req.status, 'auto-blocked');
  assert.ok(auditStore.auditLogs.some((log) => log.action === 'approval.auto_blocked' && log.decision === 'blocked'));

  // 敏感路徑 .env 亦必須在 auto-accept-safe-edits 模式下被硬防線阻擋
  const envDecision = await gate.requestApproval({
    threadId: 'th-1',
    turnId: 'turn-1',
    provider: 'mock',
    actionType: 'file_write',
    title: '嘗試寫入 .env',
    description: '修改環境變數檔',
    targetPaths: [path.join(projectRoot, '.env')],
    projectRoot,
    approvalMode: 'auto-accept-safe-edits',
  });

  assert.equal(envDecision.decision, 'reject');
  assert.equal(envDecision.decidedBy, 'policy-guard');
  assert.equal(gate.getPendingRequests().length, 0);

  gate.dispose();
});

test('ApprovalGate：預設 approval-required 模式暫停等待人工核准與拒絕', async () => {
  const securityGuard = createTestSecurityGuard();
  const auditStore = createMemoryAuditStore();
  const gate = new ApprovalGate({ securityGuard, auditStore, approvalTimeoutMs: 5_000 });
  const projectRoot = path.resolve('mock-project');

  // 1. 人工核准流程
  let capturedReqId = '';
  gate.onRequestCreated((req) => {
    capturedReqId = req.id;
  });

  const approvePromise = gate.requestApproval({
    threadId: 'th-approve',
    turnId: 'turn-1',
    provider: 'codex',
    actionType: 'file_write',
    title: '寫入 README.md',
    description: '更新說明文件',
    targetPaths: [path.join(projectRoot, 'README.md')],
    projectRoot,
    approvalMode: 'approval-required',
  });

  assert.ok(capturedReqId.length > 0);
  assert.equal(gate.getPendingRequests('th-approve').length, 1);

  const resolvedReq = gate.resolveApproval({
    requestId: capturedReqId,
    decision: 'approve',
    scope: 'once',
    decidedBy: 'user',
    decidedAt: new Date().toISOString(),
  });
  assert.equal(resolvedReq.status, 'approved');

  const approveDecision = await approvePromise;
  assert.equal(approveDecision.decision, 'approve');
  assert.equal(approveDecision.decidedBy, 'user');
  assert.equal(gate.getPendingRequests('th-approve').length, 0);

  // 2. 人工拒絕流程
  let rejectReqId = '';
  gate.onRequestCreated((req) => {
    rejectReqId = req.id;
  });

  const rejectPromise = gate.requestApproval({
    threadId: 'th-reject',
    turnId: 'turn-2',
    provider: 'agy',
    actionType: 'shell_exec',
    title: '執行 npm test',
    description: '執行測試',
    command: 'npm test',
    targetPaths: [projectRoot],
    projectRoot,
    approvalMode: 'approval-required',
  });

  gate.resolveApproval({
    requestId: rejectReqId,
    decision: 'reject',
    reason: '暫不執行測試',
    decidedBy: 'user',
    decidedAt: new Date().toISOString(),
  });

  const rejectDecision = await rejectPromise;
  assert.equal(rejectDecision.decision, 'reject');
  assert.equal(rejectDecision.reason, '暫不執行測試');

  gate.dispose();
});

test('ApprovalGate：auto-accept-safe-edits 僅自動核准專案內低風險檔案寫入，Shell 與刪除仍必審', async () => {
  const securityGuard = createTestSecurityGuard();
  const auditStore = createMemoryAuditStore();
  const gate = new ApprovalGate({ securityGuard, auditStore, approvalTimeoutMs: 5_000 });
  const projectRoot = path.resolve('mock-project');

  const autoDecision = await gate.requestApproval({
    threadId: 'th-auto',
    turnId: 'turn-1',
    provider: 'mock',
    actionType: 'file_write',
    title: '更新 src/app.ts',
    description: '低風險寫檔',
    targetPaths: [path.join(projectRoot, 'src', 'app.ts')],
    projectRoot,
    approvalMode: 'auto-accept-safe-edits',
  });

  assert.equal(autoDecision.decision, 'approve');
  assert.equal(autoDecision.decidedBy, 'policy-guard');
  assert.equal(gate.getPendingRequests().length, 0);
  assert.ok(auditStore.auditLogs.some((log) => log.action === 'approval.auto_approved'));

  // 同一模式下 shell_exec 絕不可自動放行
  let shellReqId = '';
  const off = gate.onRequestCreated((req) => {
    shellReqId = req.id;
  });

  const shellPromise = gate.requestApproval({
    threadId: 'th-auto',
    turnId: 'turn-1',
    provider: 'mock',
    actionType: 'shell_exec',
    title: '執行 node -v',
    description: '查詢 Node 版本',
    command: 'node -v',
    targetPaths: [projectRoot],
    projectRoot,
    approvalMode: 'auto-accept-safe-edits',
  });

  assert.equal(gate.getPendingRequests('th-auto').length, 1);
  gate.resolveApproval({
    requestId: shellReqId,
    decision: 'reject',
    reason: '測試取消',
    decidedBy: 'user',
    decidedAt: new Date().toISOString(),
  });
  off();

  const shellDecision = await shellPromise;
  assert.equal(shellDecision.decision, 'reject');

  gate.dispose();
});

test('ApprovalGate：支援 cancelPendingForThread 喚醒、AbortSignal 中斷與逾時自動拒絕', async () => {
  const securityGuard = createTestSecurityGuard();
  const gate = new ApprovalGate({ securityGuard, approvalTimeoutMs: 80 });
  const projectRoot = path.resolve('mock-project');

  // 1. 執行緒中斷喚醒（且不影響其他 thread）
  const p1 = gate.requestApproval({
    threadId: 'th-cancel-target',
    turnId: 'turn-1',
    provider: 'mock',
    actionType: 'file_write',
    title: '目標執行緒寫檔',
    description: '等待取消',
    targetPaths: [path.join(projectRoot, 'a.txt')],
    projectRoot,
    approvalMode: 'approval-required',
  });

  const abortController = new AbortController();
  const p2 = gate.requestApproval(
    {
      threadId: 'th-other',
      turnId: 'turn-1',
      provider: 'mock',
      actionType: 'file_write',
      title: '其他執行緒寫檔',
      description: '等待 AbortSignal',
      targetPaths: [path.join(projectRoot, 'b.txt')],
      projectRoot,
      approvalMode: 'approval-required',
    },
    abortController.signal,
  );

  gate.cancelPendingForThread('th-cancel-target', '使用者停止此執行緒');
  const d1 = await p1;
  assert.equal(d1.decision, 'reject');
  assert.equal(d1.reason, '使用者停止此執行緒');
  assert.equal(gate.getPendingRequests('th-other').length, 1);

  // 2. AbortSignal 觸發喚醒
  abortController.abort('手動中止訊號');
  const d2 = await p2;
  assert.equal(d2.decision, 'reject');
  assert.match(d2.reason ?? '', /手動中止訊號/);

  // 3. 逾時自動拒絕（approvalTimeoutMs = 80ms）
  let expiredStatus = '';
  gate.onRequestResolved((req) => {
    if (req.threadId === 'th-timeout') {
      expiredStatus = req.status;
    }
  });

  const d3 = await gate.requestApproval({
    threadId: 'th-timeout',
    turnId: 'turn-1',
    provider: 'mock',
    actionType: 'shell_exec',
    title: '逾時測試',
    description: '不回應直到逾時',
    command: 'echo hi',
    targetPaths: [projectRoot],
    projectRoot,
    approvalMode: 'approval-required',
  });

  assert.equal(d3.decision, 'reject');
  assert.equal(d3.decidedBy, 'policy-guard');
  assert.equal(expiredStatus, 'expired');

  gate.dispose();
});

test('ApprovalGate：空 targetPaths 在 auto-accept-safe-edits 下 fail-closed 不自動放行，且單次決議只寫 1 筆稽核並保留精確狀態', async () => {
  const securityGuard = createTestSecurityGuard();
  const auditStore = createMemoryAuditStore();
  const gate = new ApprovalGate({ securityGuard, auditStore, approvalTimeoutMs: 5_000 });
  const projectRoot = path.resolve('mock-project');

  let pendingReqId = '';
  gate.onRequestCreated((req) => {
    pendingReqId = req.id;
  });

  // 1. auto-accept-safe-edits 下 targetPaths 為空 -> 必進入 pending，絕不自動核准
  const emptyPathPromise = gate.requestApproval({
    threadId: 'th-fail-closed',
    turnId: 'turn-1',
    provider: 'codex',
    actionType: 'file_write',
    title: '缺少目標路徑的寫檔請求',
    description: '協定未提供檔案路徑，必須 fail-closed 進人工審核',
    targetPaths: [],
    projectRoot,
    approvalMode: 'auto-accept-safe-edits',
  });

  assert.equal(gate.getPendingRequests('th-fail-closed').length, 1);
  assert.ok(pendingReqId.length > 0);
  assert.equal(auditStore.savedApprovals.get(pendingReqId)?.status, 'pending');

  gate.resolveApproval({
    requestId: pendingReqId,
    decision: 'approve',
    scope: 'once',
    decidedBy: 'user',
    decidedAt: new Date().toISOString(),
  });
  const decision = await emptyPathPromise;
  assert.equal(decision.decision, 'approve');
  assert.equal(decision.decidedBy, 'user');
  assert.equal(auditStore.savedApprovals.get(pendingReqId)?.status, 'approved');

  // 驗證單次人工核准僅寫入 1 筆決議稽核（approval.approved）
  const resolvedAuditEntries = auditStore.auditLogs.filter(
    (log) => log.metadata?.requestId === pendingReqId && log.action !== 'approval.requested',
  );
  assert.equal(resolvedAuditEntries.length, 1);
  assert.equal(resolvedAuditEntries[0]?.action, 'approval.approved');

  // 2. cancelPendingForThread 應精確保留 rejected 狀態（不得誤覆寫為 auto-blocked）且只寫 1 筆取消稽核
  let cancelReqId = '';
  gate.onRequestCreated((req) => {
    cancelReqId = req.id;
  });

  const cancelPromise = gate.requestApproval({
    threadId: 'th-cancel-status',
    turnId: 'turn-2',
    provider: 'agy',
    actionType: 'shell_exec',
    title: '待取消指令',
    description: '測試中斷取消狀態持久化',
    command: 'echo wait',
    targetPaths: [],
    projectRoot,
    approvalMode: 'approval-required',
  });

  gate.cancelPendingForThread('th-cancel-status', '執行緒已停止');
  await cancelPromise;

  assert.equal(auditStore.savedApprovals.get(cancelReqId)?.status, 'rejected');
  const cancelAuditEntries = auditStore.auditLogs.filter(
    (log) => log.metadata?.requestId === cancelReqId && log.action !== 'approval.requested',
  );
  assert.equal(cancelAuditEntries.length, 1);
  assert.equal(cancelAuditEntries[0]?.action, 'approval.cancelled');

  gate.dispose();
});
