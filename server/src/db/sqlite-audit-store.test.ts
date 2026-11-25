import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type {
  AgentStreamEvent,
  ApprovalRequest,
  AuditLogEntry,
  CheckpointInfo,
  ProjectWhitelistEntry,
  Thread,
  Turn,
} from '@local-agent-desk/shared';
import { SqliteAuditStore } from './sqlite-audit-store.js';

function seedFixtures(store: SqliteAuditStore): {
  project: ProjectWhitelistEntry;
  thread: Thread;
  turn: Turn;
} {
  const now = '2026-11-25T08:00:00.000Z';
  const project = store.addProject({
    id: 'proj-1',
    name: 'DemoRepo',
    rootPath: path.resolve('C:\\Workspace\\DemoRepo'),
    isGitRepo: true,
    defaultBranch: 'main',
    addedAt: now,
    lastOpenedAt: now,
    notes: '測試專案',
  });

  const thread = store.createThread({
    id: 'thread-1',
    projectId: project.id,
    title: '初始化架構',
    provider: 'codex',
    modelId: 'gpt-5-codex',
    approvalMode: 'approval-required',
    worktreePath: null,
    worktreeBranch: null,
    status: 'idle',
    totalUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    createdAt: now,
    updatedAt: now,
    lastTurnAt: null,
  });

  const turn = store.createTurn({
    id: 'turn-1',
    threadId: thread.id,
    turnNumber: 1,
    provider: 'codex',
    modelId: 'gpt-5-codex',
    prompt: '請檢查專案結構',
    attachments: [],
    assistantText: '',
    status: 'running',
    startedAt: now,
    completedAt: null,
  });

  return { project, thread, turn };
}

test('SqliteAuditStore: 檔案模式自動建立父目錄並可安全重複 init 與重啟讀取', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lad-db-test-'));
  const dbPath = path.join(tmpDir, 'nested', 'dir', 'audit.sqlite');
  try {
    const store1 = new SqliteAuditStore(dbPath);
    store1.init();
    store1.init(); // 冪等檢查
    seedFixtures(store1);
    store1.close();

    assert.equal(fs.existsSync(dbPath), true);

    const store2 = new SqliteAuditStore(dbPath);
    store2.init();
    const project = store2.getProject('proj-1');
    assert.ok(project);
    assert.equal(project.name, 'DemoRepo');
    assert.equal(project.notes, '測試專案');
    store2.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SqliteAuditStore: 完整涵蓋 Projects、Threads、Turns、Stream Events、Approvals 與 Checkpoints CRUD', () => {
  const store = new SqliteAuditStore(':memory:');
  store.init();
  try {
    const { project, thread, turn } = seedFixtures(store);

    // 專案路徑大小寫／斜線一致查詢
    const byPath = store.getProjectByPath(project.rootPath.toLowerCase().replace(/\\/g, '/'));
    assert.ok(byPath);
    assert.equal(byPath.id, project.id);

    store.touchProject(project.id, '2026-11-25T09:00:00.000Z');
    assert.equal(store.getProject(project.id)?.lastOpenedAt, '2026-11-25T09:00:00.000Z');

    // Thread 更新與篩選
    const updatedThread = store.updateThread(thread.id, {
      status: 'running',
      modelFallbackWarning: '舊模型已下架，已切換預設模型',
      totalUsage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
    });
    assert.equal(updatedThread?.status, 'running');
    assert.equal(updatedThread?.totalUsage.totalTokens, 150);
    assert.equal(store.listThreads({ projectId: project.id, status: 'running' }).length, 1);

    // Turn 更新
    const updatedTurn = store.updateTurn(turn.id, {
      assistantText: '已完成分析',
      thoughtText: '檢查目錄完畢',
      status: 'completed',
      checkpointRef: 'refs/local-agent-desk/checkpoints/thread-1/turn-1',
      completedAt: '2026-11-25T08:01:00.000Z',
      durationMs: 1234,
    });
    assert.equal(updatedTurn?.status, 'completed');
    assert.equal(updatedTurn?.assistantText, '已完成分析');
    assert.equal(store.listTurns(thread.id).length, 1);

    // Stream Events 寫入與 afterSeq 斷線補播
    const events: AgentStreamEvent[] = [
      {
        id: 'evt-1',
        threadId: thread.id,
        turnId: turn.id,
        provider: 'codex',
        timestamp: '2026-11-25T08:00:01.000Z',
        seq: 1,
        type: 'text_delta',
        delta: '第一段',
      },
      {
        id: 'evt-2',
        threadId: thread.id,
        turnId: turn.id,
        provider: 'codex',
        timestamp: '2026-11-25T08:00:02.000Z',
        seq: 2,
        type: 'text_delta',
        delta: '第二段',
      },
      {
        id: 'evt-3',
        threadId: thread.id,
        turnId: turn.id,
        provider: 'codex',
        timestamp: '2026-11-25T08:00:03.000Z',
        seq: 3,
        type: 'turn_completed',
        status: 'completed',
        durationMs: 1234,
      },
    ];
    for (const evt of events) {
      store.appendStreamEvent(evt);
    }
    assert.equal(store.listStreamEvents(thread.id).length, 3);
    const replayed = store.listStreamEvents(thread.id, 1);
    assert.equal(replayed.length, 2);
    assert.equal(replayed[0]?.seq, 2);
    assert.equal(replayed[1]?.seq, 3);

    // Approvals 保存與決議
    const approval1: ApprovalRequest = {
      id: 'apr-1',
      threadId: thread.id,
      turnId: turn.id,
      provider: 'codex',
      actionType: 'file_write',
      riskLevel: 'low',
      title: '修改 src/app.ts',
      description: '更新設定檔',
      targetPaths: ['src/app.ts'],
      dangerCheck: {
        allowed: true,
        hardBlocked: false,
        requiresApproval: true,
        riskLevel: 'low',
        matchedRuleIds: [],
        categories: [],
        reasons: [],
      },
      status: 'pending',
      requestedAt: '2026-11-25T08:00:10.000Z',
      resolvedAt: null,
    };
    const approval2: ApprovalRequest = {
      ...approval1,
      id: 'apr-2',
      actionType: 'shell_exec',
      command: 'git push --force',
      riskLevel: 'critical',
      dangerCheck: {
        allowed: false,
        hardBlocked: true,
        requiresApproval: false,
        riskLevel: 'critical',
        matchedRuleIds: ['cmd-git-force-push'],
        categories: ['destructive_git'],
        reasons: ['硬攔截破壞性 Git 強制推送指令'],
      },
      requestedAt: '2026-11-25T08:00:11.000Z',
    };
    const approvalExpired: ApprovalRequest = {
      ...approval1,
      id: 'apr-expired',
      status: 'expired',
      requestedAt: '2026-11-25T08:00:12.000Z',
      resolvedAt: '2026-11-25T08:05:12.000Z',
    };
    const approvalCanceled: ApprovalRequest = {
      ...approval1,
      id: 'apr-canceled',
      status: 'pending',
      requestedAt: '2026-11-25T08:00:13.000Z',
    };
    store.saveApprovalRequest(approval1);
    store.saveApprovalRequest(approval2);
    store.saveApprovalRequest(approvalExpired);
    store.saveApprovalRequest(approvalCanceled);
    assert.equal(store.listApprovals({ threadId: thread.id, status: 'pending' }).length, 3);

    const approved = store.resolveApprovalRequest({
      requestId: 'apr-1',
      decision: 'approve',
      scope: 'once',
      decidedBy: 'user',
      decidedAt: '2026-11-25T08:00:15.000Z',
    });
    assert.equal(approved?.status, 'approved');

    const blocked = store.resolveApprovalRequest({
      requestId: 'apr-2',
      decision: 'reject',
      reason: '硬攔截',
      decidedBy: 'policy-guard',
      decidedAt: '2026-11-25T08:00:16.000Z',
    });
    assert.equal(blocked?.status, 'auto-blocked');

    // 已為 expired 的請求不可被 policy-guard 誤覆寫為 auto-blocked
    const stillExpired = store.resolveApprovalRequest({
      requestId: 'apr-expired',
      decision: 'reject',
      reason: '核准請求逾時',
      decidedBy: 'policy-guard',
      decidedAt: '2026-11-25T08:05:12.000Z',
    });
    assert.equal(stillExpired?.status, 'expired');

    // 非硬攔截且由 policy-guard 中斷取消時，應為 rejected 而非 auto-blocked
    const canceled = store.resolveApprovalRequest({
      requestId: 'apr-canceled',
      decision: 'reject',
      reason: '使用者中斷執行緒',
      decidedBy: 'policy-guard',
      decidedAt: '2026-11-25T08:00:17.000Z',
    });
    assert.equal(canceled?.status, 'rejected');

    // Checkpoints
    const cp: CheckpointInfo = {
      id: 'cp-1',
      threadId: thread.id,
      turnId: turn.id,
      turnNumber: 1,
      refName: 'refs/local-agent-desk/checkpoints/thread-1/turn-1',
      commitHash: 'abc1234',
      parentHash: null,
      worktreePath: project.rootPath,
      changedFilesCount: 2,
      summary: '第一回合快照',
      createdAt: '2026-11-25T08:01:00.000Z',
    };
    store.saveCheckpoint(cp);
    assert.equal(store.getCheckpoint('cp-1')?.commitHash, 'abc1234');
    assert.equal(store.listCheckpoints(thread.id).length, 1);

    // 刪除 Thread 與 Project
    assert.equal(store.deleteThread(thread.id), true);
    assert.equal(store.getThread(thread.id), null);
    assert.equal(store.listTurns(thread.id).length, 0);
    assert.equal(store.removeProject(project.id), true);
    assert.equal(store.listProjects().length, 0);
  } finally {
    store.close();
  }
});

test('SqliteAuditStore: Audit Logs 多條件篩選、分頁與刪除專案後歷史保留', () => {
  const store = new SqliteAuditStore(':memory:');
  store.init();
  try {
    const { project, thread } = seedFixtures(store);

    const logs: AuditLogEntry[] = [
      {
        id: 'log-1',
        timestamp: '2026-11-25T08:00:00.000Z',
        category: 'security',
        action: 'http.origin_blocked',
        severity: 'warn',
        projectId: null,
        threadId: null,
        turnId: null,
        provider: null,
        actor: 'policy-guard',
        summary: '拒絕惡意跨站 Origin',
        decision: 'blocked',
      },
      {
        id: 'log-2',
        timestamp: '2026-11-25T08:01:00.000Z',
        category: 'approval',
        action: 'approval.resolved',
        severity: 'info',
        projectId: project.id,
        threadId: thread.id,
        turnId: 'turn-1',
        provider: 'codex',
        actor: 'user',
        summary: '核准修改 src/main.ts',
        targetPaths: ['src/main.ts'],
        decision: 'approved',
      },
      {
        id: 'log-3',
        timestamp: '2026-11-25T08:02:00.000Z',
        category: 'security',
        action: 'command.blocked',
        severity: 'critical',
        projectId: project.id,
        threadId: thread.id,
        turnId: 'turn-1',
        provider: 'codex',
        actor: 'policy-guard',
        summary: '硬攔截 git push --force',
        command: 'git push --force',
        decision: 'blocked',
      },
    ];
    for (const log of logs) {
      store.appendAuditLog(log);
    }

    const blockedRes = store.queryAuditLogs({ category: 'security', decision: 'blocked' });
    assert.equal(blockedRes.total, 2);
    assert.equal(blockedRes.entries[0]?.id, 'log-3');

    const searchRes = store.queryAuditLogs({ search: 'git push' });
    assert.equal(searchRes.total, 1);
    assert.equal(searchRes.entries[0]?.id, 'log-3');

    const pagedRes = store.queryAuditLogs({ limit: 1, offset: 1 });
    assert.equal(pagedRes.total, 3);
    assert.equal(pagedRes.entries.length, 1);
    assert.equal(pagedRes.entries[0]?.id, 'log-2');

    // 移除專案後，稽核紀錄不可消失
    store.removeProject(project.id);
    const afterDelete = store.queryAuditLogs({});
    assert.equal(afterDelete.total, 3);
  } finally {
    store.close();
  }
});
