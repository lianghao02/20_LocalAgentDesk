import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket } from 'ws';
import {
  SESSION_TOKEN_HEADER,
  type AgentStreamEvent,
  type ApprovalDecision,
  type ApprovalRequest,
  type CheckpointInfo,
  type DynamicModelInfo,
  type HandoffPayload,
  type ProviderHealthStatus,
  type ProviderId,
  type WorktreeInfo,
  type WsServerMessage,
} from '@local-agent-desk/shared';
import { loadServerConfig, SecurityConfigError } from '../config.js';
import type {
  CreateApprovalRequestInput,
  IApprovalGate,
  IGitEngine,
  IHandoffService,
  IProviderAdapter,
  IProviderManager,
  ProviderTurnResult,
  ServerDependencies,
  StartProviderTurnParams,
} from '../contracts.js';
import { SqliteAuditStore } from '../db/index.js';
import { SecurityGuard } from '../security/index.js';
import { createLocalServer } from './local-server.js';

function createStubDeps(tempDir: string): {
  deps: ServerDependencies;
  store: SqliteAuditStore;
  triggerApprovalRequest: (req: ApprovalRequest) => void;
  calls: {
    checkpointCreated: number;
    abortedThreads: string[];
    cancelledPendingThreads: string[];
    handoffWrittenPaths: string[];
    resolvedDecisions: ApprovalDecision[];
  };
} {
  const config = loadServerConfig({
    port: 0,
    baseDir: tempDir,
    devFrontendOrigin: 'http://localhost:5173',
  });
  const securityGuard = new SecurityGuard(config);
  const store = new SqliteAuditStore(':memory:');
  store.init();

  const calls = {
    checkpointCreated: 0,
    abortedThreads: [] as string[],
    cancelledPendingThreads: [] as string[],
    handoffWrittenPaths: [] as string[],
    resolvedDecisions: [] as ApprovalDecision[],
  };

  const pendingApprovals = new Map<string, ApprovalRequest>();
  const createdListeners = new Set<(req: ApprovalRequest) => void>();
  const resolvedListeners = new Set<(req: ApprovalRequest, decision: ApprovalDecision) => void>();

  const approvalGate: IApprovalGate = {
    async requestApproval(_input: CreateApprovalRequestInput): Promise<ApprovalDecision> {
      return {
        requestId: 'stub',
        decision: 'approve',
        decidedBy: 'user',
        decidedAt: new Date().toISOString(),
      };
    },
    resolveApproval(decision: ApprovalDecision): ApprovalRequest {
      const existing = pendingApprovals.get(decision.requestId);
      if (!existing) {
        throw new Error(`找不到核准請求：${decision.requestId}`);
      }
      const updated: ApprovalRequest = {
        ...existing,
        status: decision.decision === 'approve' ? 'approved' : 'rejected',
        resolvedAt: decision.decidedAt,
      };
      pendingApprovals.delete(decision.requestId);
      store.saveApprovalRequest(updated);
      calls.resolvedDecisions.push(decision);
      for (const listener of resolvedListeners) {
        listener(updated, decision);
      }
      return updated;
    },
    getPendingRequests(threadId?: string): ApprovalRequest[] {
      const all = Array.from(pendingApprovals.values());
      return threadId ? all.filter((r) => r.threadId === threadId) : all;
    },
    cancelPendingForThread(threadId: string): void {
      calls.cancelledPendingThreads.push(threadId);
      for (const [id, req] of pendingApprovals.entries()) {
        if (req.threadId === threadId) {
          pendingApprovals.delete(id);
        }
      }
    },
    onRequestCreated(listener) {
      createdListeners.add(listener);
      return () => createdListeners.delete(listener);
    },
    onRequestResolved(listener) {
      resolvedListeners.add(listener);
      return () => resolvedListeners.delete(listener);
    },
  };

  const triggerApprovalRequest = (req: ApprovalRequest) => {
    pendingApprovals.set(req.id, req);
    store.saveApprovalRequest(req);
    for (const listener of createdListeners) {
      listener(req);
    }
  };

  const mockModels: DynamicModelInfo[] = [
    { id: 'mock-fast', displayName: 'Mock Fast', provider: 'mock', isDefault: true },
  ];

  const stubAdapter: IProviderAdapter = {
    providerId: 'mock',
    transport: 'mock',
    async checkHealth(): Promise<ProviderHealthStatus> {
      return {
        provider: 'mock',
        transport: 'mock',
        status: 'mock',
        executablePath: null,
        version: '0.1.0',
        authenticated: true,
        models: mockModels,
        checkedAt: new Date().toISOString(),
      };
    },
    async listModels(): Promise<DynamicModelInfo[]> {
      return mockModels;
    },
    async runTurn(): Promise<ProviderTurnResult> {
      return { status: 'completed', assistantText: 'ok', durationMs: 10 };
    },
    async abortThread(): Promise<{ aborted: boolean; killedPids: number[] }> {
      return { aborted: true, killedPids: [9999] };
    },
    async dispose(): Promise<void> {},
  };

  const providerManager: IProviderManager = {
    getAdapter(): IProviderAdapter {
      return stubAdapter;
    },
    listAdapters(): readonly IProviderAdapter[] {
      return [stubAdapter];
    },
    async checkAllHealth(): Promise<ProviderHealthStatus[]> {
      return [await stubAdapter.checkHealth()];
    },
    async listModels(provider: ProviderId, options?: { refresh?: boolean }) {
      return {
        models: mockModels.map((m) => ({ ...m, provider })),
        fromCache: !options?.refresh,
        fetchedAt: new Date().toISOString(),
      };
    },
    async resolveModelForThread(_provider: ProviderId, requestedModelId: string | null) {
      if (requestedModelId === 'removed-model') {
        return { modelId: 'mock-fast', fallbackWarning: '模型 removed-model 已下架，已降級為 mock-fast' };
      }
      return { modelId: requestedModelId ?? 'mock-fast' };
    },
    async startTurn(
      params: StartProviderTurnParams,
      onEvent: (event: AgentStreamEvent) => void,
    ): Promise<ProviderTurnResult> {
      onEvent({
        id: `evt-init-${params.turn.id}`,
        threadId: params.thread.id,
        turnId: params.turn.id,
        provider: params.thread.provider,
        timestamp: new Date().toISOString(),
        seq: 1,
        type: 'init',
        modelId: params.modelId,
        cwd: params.cwd,
        approvalMode: params.thread.approvalMode,
      });
      onEvent({
        id: `evt-delta-${params.turn.id}`,
        threadId: params.thread.id,
        turnId: params.turn.id,
        provider: params.thread.provider,
        timestamp: new Date().toISOString(),
        seq: 2,
        type: 'text_delta',
        delta: params.prompt.includes('__EMPTY_MEETING_TEST__')
          ? ''
          : params.prompt.includes('__CODE_MEETING_TEST__')
            ? '重點討論：\n```ts\nconst leak = 1;\n```\n結束。'
            : `回覆：${params.prompt}`,
      });
      const replyText = params.prompt.includes('__EMPTY_MEETING_TEST__')
        ? ''
        : params.prompt.includes('__CODE_MEETING_TEST__')
          ? '重點討論：\n```ts\nconst leak = 1;\n```\n結束。'
          : `回覆：${params.prompt}`;
      return {
        status: 'completed',
        assistantText: replyText,
        usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
        durationMs: 25,
      };
    },
    async abortThread(threadId: string) {
      calls.abortedThreads.push(threadId);
      return { aborted: true, killedPids: [4242] };
    },
    async disposeAll() {},
  };

  const worktrees = new Map<string, WorktreeInfo>();
  const checkpoints: CheckpointInfo[] = [];

  const gitEngine: IGitEngine = {
    async getRepoStatus(repoPath: string) {
      return {
        rootPath: repoPath,
        isGitRepo: true,
        branch: 'main',
        headCommit: 'deadbeef',
        isDirty: false,
        stagedCount: 0,
        modifiedCount: 0,
        untrackedCount: 0,
        conflictCount: 0,
      };
    },
    async listWorktrees(projectId: string, repoPath: string): Promise<WorktreeInfo[]> {
      const main: WorktreeInfo = {
        id: 'wt-main',
        projectId,
        threadId: null,
        path: repoPath,
        branch: 'main',
        baseCommit: 'deadbeef',
        isMain: true,
        isDirty: false,
        isOrphan: false,
        createdAt: new Date().toISOString(),
      };
      return [main, ...Array.from(worktrees.values())];
    },
    async createWorktree(options): Promise<WorktreeInfo> {
      const wtDir = path.join(tempDir, 'wt', options.threadId ?? 'manual');
      fs.mkdirSync(wtDir, { recursive: true });
      const wt: WorktreeInfo = {
        id: `wt-${worktrees.size + 1}`,
        projectId: options.projectId,
        threadId: options.threadId ?? null,
        path: wtDir,
        branch: options.branchName ?? `lad/${options.threadId ?? 'manual'}`,
        baseCommit: 'deadbeef',
        isMain: false,
        isDirty: false,
        isOrphan: false,
        createdAt: new Date().toISOString(),
      };
      worktrees.set(wt.id, wt);
      return wt;
    },
    async removeWorktree(_repoPath, worktreePath) {
      for (const [id, wt] of worktrees.entries()) {
        if (wt.path === worktreePath) {
          worktrees.delete(id);
        }
      }
    },
    async cleanupOrphanWorktrees() {
      return ['cleaned/orphan-1'];
    },
    async createCheckpoint(options): Promise<CheckpointInfo> {
      calls.checkpointCreated += 1;
      const cp: CheckpointInfo = {
        id: `cp-${calls.checkpointCreated}`,
        threadId: options.threadId,
        turnId: options.turnId,
        turnNumber: options.turnNumber,
        refName: `refs/local-agent-desk/checkpoints/${options.threadId}/turn-${options.turnNumber}`,
        commitHash: `hash-${calls.checkpointCreated}`,
        parentHash: null,
        worktreePath: options.worktreePath,
        changedFilesCount: 1,
        summary: options.summary ?? '自動快照',
        createdAt: new Date().toISOString(),
      };
      checkpoints.push(cp);
      return cp;
    },
    async listCheckpoints(_repoPath, threadId) {
      return checkpoints.filter((c) => c.threadId === threadId);
    },
    async getDiffSummary() {
      return [
        {
          filePath: 'src/index.ts',
          status: 'modified',
          additions: 3,
          deletions: 1,
          isBinary: false,
        },
      ];
    },
    async getInlineDiff(_targetPath, filePath) {
      return {
        filePath,
        status: 'modified',
        isBinary: false,
        additions: 1,
        deletions: 0,
        unifiedDiff: `--- a/${filePath}\n+++ b/${filePath}\n@@ -1 +1 @@\n+hello`,
        hunks: [],
      };
    },
    async restoreFile(_targetPath, _filePath, checkpointRef) {
      return { restoredFrom: checkpointRef ?? 'HEAD' };
    },
    async restoreCheckpoint() {
      return { restoredFilesCount: 2 };
    },
  };

  const handoffService: IHandoffService = {
    async buildHandoff(params): Promise<HandoffPayload> {
      return {
        threadId: params.thread.id,
        projectId: params.project.id,
        projectName: params.project.name,
        fromProvider: params.fromProvider,
        toProvider: params.toProvider,
        generatedAt: new Date().toISOString(),
        goalSummary: params.thread.title,
        completedSteps: ['步驟一'],
        pendingSteps: ['步驟二'],
        changedFiles: [...params.changedFiles],
        recentDecisions: [],
        diffExcerpt: params.diffExcerpt,
        markdown: `# HANDOFF\n目標：${params.thread.title}\n`,
      };
    },
    async writeHandoffFile(projectRoot, handoff): Promise<string> {
      const target = path.join(projectRoot, 'HANDOFF.md');
      fs.writeFileSync(target, handoff.markdown, 'utf8');
      calls.handoffWrittenPaths.push(target);
      return target;
    },
  };

  const deps: ServerDependencies = {
    config,
    securityGuard,
    auditStore: store,
    providerManager,
    approvalGate,
    handoffService,
    gitEngine,
  };

  return { deps, store, triggerApprovalRequest, calls };
}

function connectWs(url: string, headers?: Record<string, string>): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.once('open', () => resolve(ws));
    ws.once('error', (err) => reject(err));
  });
}

function expectWsRejected(
  url: string,
  headers?: Record<string, string>,
): Promise<{ statusCode: number }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    let settled = false;
    ws.once('open', () => {
      if (!settled) {
        settled = true;
        ws.close();
        reject(new Error('預期 WebSocket 應被拒絕，但成功建立連線'));
      }
    });
    ws.once('unexpected-response', (_req, res) => {
      if (!settled) {
        settled = true;
        resolve({ statusCode: res.statusCode ?? 0 });
      }
    });
    ws.once('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

function waitForWsMessage(
  ws: WebSocket,
  predicate: (msg: WsServerMessage) => boolean,
  timeoutMs = 3000,
): Promise<WsServerMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error('等待 WebSocket 訊息逾時'));
    }, timeoutMs);

    const onMessage = (raw: WebSocket.RawData) => {
      const parsed = JSON.parse(raw.toString('utf8')) as WsServerMessage;
      if (predicate(parsed)) {
        clearTimeout(timer);
        ws.off('message', onMessage);
        resolve(parsed);
      }
    };
    ws.on('message', onMessage);
  });
}

test('createLocalServer: 拒絕非 127.0.0.1 綁定位址', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lad-http-host-'));
  try {
    const { deps, store } = createStubDeps(tmpDir);
    const badConfig = { ...deps.config, host: '0.0.0.0' } as unknown as ServerDependencies['config'];
    assert.throws(() => createLocalServer({ ...deps, config: badConfig }), SecurityConfigError);
    store.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createLocalServer: HTTP Origin 403、Token 401 防禦與核心 REST API 完整流程', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lad-http-api-'));
  const projectDir = path.join(tmpDir, 'demo-project');
  fs.mkdirSync(projectDir, { recursive: true });

  const { deps, store, triggerApprovalRequest, calls } = createStubDeps(tmpDir);
  const server = createLocalServer(deps);

  try {
    const addr = await server.start();
    assert.equal(addr.host, '127.0.0.1');
    assert.ok(addr.port > 0);

    // 1. 非法 Origin -> 403 Forbidden
    const badOriginRes = await fetch(`${addr.baseUrl}/api/info`, {
      headers: {
        Origin: 'http://evil.attacker.test',
        Authorization: `Bearer ${addr.sessionToken}`,
      },
    });
    assert.equal(badOriginRes.status, 403);

    // 2. 無 Token / 錯誤 Token -> 401 Unauthorized
    const noTokenRes = await fetch(`${addr.baseUrl}/api/info`);
    assert.equal(noTokenRes.status, 401);

    const badTokenRes = await fetch(`${addr.baseUrl}/api/info`, {
      headers: { [SESSION_TOKEN_HEADER]: 'wrong-token' },
    });
    assert.equal(badTokenRes.status, 401);

    // 3. 合法 Origin + 三種 Token 標頭格式皆放行
    const infoBearer = await fetch(`${addr.baseUrl}/api/info`, {
      headers: {
        Origin: 'http://localhost:5173',
        Authorization: `Bearer ${addr.sessionToken}`,
      },
    });
    assert.equal(infoBearer.status, 200);
    assert.equal(infoBearer.headers.get('access-control-allow-origin'), 'http://localhost:5173');
    const infoJson = (await infoBearer.json()) as { host: string; telemetryEnabled: boolean };
    assert.equal(infoJson.host, '127.0.0.1');
    assert.equal(infoJson.telemetryEnabled, false);

    const infoAlt = await fetch(`${addr.baseUrl}/api/info`, {
      headers: { 'x-session-token': addr.sessionToken },
    });
    assert.equal(infoAlt.status, 200);

    const authHeaders = {
      Authorization: `Bearer ${addr.sessionToken}`,
      'Content-Type': 'application/json',
    };

    // 4. Doctor & Models
    const doctorRes = await fetch(`${addr.baseUrl}/api/doctor`, { headers: authHeaders });
    assert.equal(doctorRes.status, 200);
    const modelsRes = await fetch(`${addr.baseUrl}/api/models?provider=mock&refresh=true`, {
      headers: authHeaders,
    });
    assert.equal(modelsRes.status, 200);
    const modelsBody = (await modelsRes.json()) as { fromCache: boolean; models: DynamicModelInfo[] };
    assert.equal(modelsBody.fromCache, false);
    assert.equal(modelsBody.models.length, 1);

    // 5. Projects CRUD
    const addProjRes = await fetch(`${addr.baseUrl}/api/projects`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ rootPath: projectDir, name: 'DemoProject' }),
    });
    assert.equal(addProjRes.status, 201);
    const { project } = (await addProjRes.json()) as { project: { id: string } };

    // 重複加入回 409
    const dupProjRes = await fetch(`${addr.baseUrl}/api/projects`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ rootPath: projectDir }),
    });
    assert.equal(dupProjRes.status, 409);

    // 6. Threads CRUD + 拒絕非法 approvalMode
    const badModeThread = await fetch(`${addr.baseUrl}/api/threads`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        projectId: project.id,
        provider: 'mock',
        approvalMode: 'full-access',
      }),
    });
    assert.equal(badModeThread.status, 400);

    const createThreadRes = await fetch(`${addr.baseUrl}/api/threads`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        projectId: project.id,
        title: '整合測試執行緒',
        provider: 'mock',
        modelId: 'removed-model',
        useWorktree: true,
      }),
    });
    assert.equal(createThreadRes.status, 201);
    const { thread, worktree } = (await createThreadRes.json()) as {
      thread: { id: string; modelFallbackWarning?: string };
      worktree: WorktreeInfo | null;
    };
    assert.ok(worktree);
    assert.ok(thread.modelFallbackWarning?.includes('removed-model'));

    // 7. 阻擋敏感附件路徑（.env）
    const badAttTurn = await fetch(`${addr.baseUrl}/api/threads/${thread.id}/turns`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        prompt: '讀取機密',
        attachments: [
          {
            id: 'att-1',
            kind: 'file',
            name: '.env',
            mimeType: 'text/plain',
            sizeBytes: 10,
            relativePath: '.env',
          },
        ],
      }),
    });
    assert.equal(badAttTurn.status, 403);

    // 8. 正常執行 Turn，驗證自動建立 Checkpoint 與 Turn 完成狀態
    const turnRes = await fetch(`${addr.baseUrl}/api/threads/${thread.id}/turns`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ prompt: '請產生測試摘要' }),
    });
    assert.equal(turnRes.status, 202);

    // 等待背景 Turn 與 Checkpoint 完成
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(calls.checkpointCreated, 1);

    const detailRes = await fetch(`${addr.baseUrl}/api/threads/${thread.id}`, {
      headers: authHeaders,
    });
    assert.equal(detailRes.status, 200);
    const detail = (await detailRes.json()) as {
      turns: Array<{ status: string; assistantText: string; checkpointRef?: string }>;
      checkpoints: CheckpointInfo[];
    };
    assert.equal(detail.turns[0]?.status, 'completed');
    assert.equal(detail.turns[0]?.assistantText, '回覆：請產生測試摘要');
    assert.ok(detail.turns[0]?.checkpointRef);
    assert.equal(detail.checkpoints.length, 1);

    // 9. Abort Thread
    const abortRes = await fetch(`${addr.baseUrl}/api/threads/${thread.id}/abort`, {
      method: 'POST',
      headers: authHeaders,
    });
    assert.equal(abortRes.status, 200);
    assert.ok(calls.abortedThreads.includes(thread.id));
    assert.ok(calls.cancelledPendingThreads.includes(thread.id));

    // 10. Approvals REST 決議
    triggerApprovalRequest({
      id: 'apr-http-1',
      threadId: thread.id,
      turnId: 'turn-1',
      provider: 'mock',
      actionType: 'file_write',
      riskLevel: 'low',
      title: '寫入 README.md',
      description: '更新說明',
      targetPaths: ['README.md'],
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
      requestedAt: new Date().toISOString(),
      resolvedAt: null,
    });

    const resolveRes = await fetch(`${addr.baseUrl}/api/approvals/apr-http-1/resolve`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ decision: 'approve', scope: 'once' }),
    });
    assert.equal(resolveRes.status, 200);

    // 11. Git Diff / Inline Diff（含阻擋 .env）/ Restore Checkpoint
    const blockedInline = await fetch(
      `${addr.baseUrl}/api/git/diff/inline?threadId=${thread.id}&filePath=.env`,
      { headers: authHeaders },
    );
    assert.equal(blockedInline.status, 403);

    const safeInline = await fetch(
      `${addr.baseUrl}/api/git/diff/inline?threadId=${thread.id}&filePath=src/index.ts`,
      { headers: authHeaders },
    );
    assert.equal(safeInline.status, 200);

    const restoreCp = await fetch(`${addr.baseUrl}/api/git/restore-checkpoint`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ checkpointId: detail.checkpoints[0]!.id }),
    });
    assert.equal(restoreCp.status, 200);

    // 12. Handoff 建置與寫出檔案
    const handoffRes = await fetch(`${addr.baseUrl}/api/handoff`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ threadId: thread.id, toProvider: 'codex', writeToFile: true }),
    });
    assert.equal(handoffRes.status, 200);
    assert.equal(calls.handoffWrittenPaths.length, 1);

    // 13. Audit Logs 應包含安全阻擋與業務事件
    const auditRes = await fetch(`${addr.baseUrl}/api/audit?category=security`, {
      headers: authHeaders,
    });
    assert.equal(auditRes.status, 200);
    const auditBody = (await auditRes.json()) as { total: number };
    assert.ok(auditBody.total >= 3);
  } finally {
    await server.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createLocalServer: WebSocket Upgrade 安全防禦（403/401）、斷線補播與核准決議', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lad-http-ws-'));
  const projectDir = path.join(tmpDir, 'ws-project');
  fs.mkdirSync(projectDir, { recursive: true });

  const { deps, store, triggerApprovalRequest, calls } = createStubDeps(tmpDir);
  const server = createLocalServer(deps);

  try {
    const addr = await server.start();

    // 1. WS 非法 Origin -> 403
    const badOrigin = await expectWsRejected(
      `${addr.wsUrl}?token=${addr.sessionToken}`,
      { Origin: 'http://evil.site' },
    );
    assert.equal(badOrigin.statusCode, 403);

    // 2. WS 無效 Token -> 401
    const badToken = await expectWsRejected(
      `${addr.wsUrl}?token=invalid`,
      { Origin: addr.baseUrl },
    );
    assert.equal(badToken.statusCode, 401);

    // 先建立專案與執行緒並寫入歷史串流事件供補播測試
    const now = new Date().toISOString();
    store.addProject({
      id: 'proj-ws',
      name: 'WsProj',
      rootPath: projectDir,
      isGitRepo: true,
      defaultBranch: 'main',
      addedAt: now,
      lastOpenedAt: now,
    });
    store.createThread({
      id: 'thread-ws',
      projectId: 'proj-ws',
      title: 'WS 測試',
      provider: 'mock',
      modelId: 'mock-fast',
      approvalMode: 'approval-required',
      worktreePath: null,
      worktreeBranch: null,
      status: 'idle',
      totalUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      createdAt: now,
      updatedAt: now,
      lastTurnAt: null,
    });
    store.appendStreamEvent({
      id: 'hist-1',
      threadId: 'thread-ws',
      turnId: 'turn-1',
      provider: 'mock',
      timestamp: now,
      seq: 1,
      type: 'text_delta',
      delta: '舊片段1',
    });
    store.appendStreamEvent({
      id: 'hist-2',
      threadId: 'thread-ws',
      turnId: 'turn-1',
      provider: 'mock',
      timestamp: now,
      seq: 2,
      type: 'text_delta',
      delta: '漏收片段2',
    });

    // 3. 合法連線 + Origin 白名單
    const ws = await connectWs(`${addr.wsUrl}?token=${addr.sessionToken}`, {
      Origin: addr.baseUrl,
    });
    try {
      const received: WsServerMessage[] = [];
      ws.on('message', (raw) => {
        received.push(JSON.parse(raw.toString('utf8')) as WsServerMessage);
      });

      // Ping / Pong
      const pongPromise = waitForWsMessage(ws, (m) => m.type === 'pong');
      ws.send(JSON.stringify({ type: 'ping', clientTime: '2026-11-25T08:00:00Z' }));
      const pong = await pongPromise;
      assert.equal(pong.type, 'pong');

      // 訂閱並補播 afterSeq=1
      const subPromise = waitForWsMessage(ws, (m) => m.type === 'subscribed');
      ws.send(JSON.stringify({ type: 'subscribe_thread', threadId: 'thread-ws', afterSeq: 1 }));
      const sub = await subPromise;
      assert.equal(sub.type, 'subscribed');
      assert.equal(sub.replayedCount, 1);

      const replayedDelta = received.find(
        (m) => m.type === 'stream_event' && m.event.id === 'hist-2',
      );
      assert.ok(replayedDelta);

      // 即時廣播串流事件
      const livePromise = waitForWsMessage(
        ws,
        (m) => m.type === 'stream_event' && m.event.id === 'live-3',
      );
      server.broadcastStreamEvent({
        id: 'live-3',
        threadId: 'thread-ws',
        turnId: 'turn-1',
        provider: 'mock',
        timestamp: new Date().toISOString(),
        seq: 3,
        type: 'text_delta',
        delta: '即時片段3',
      });
      await livePromise;

      // 透過 WS 提交核准決議
      triggerApprovalRequest({
        id: 'apr-ws-1',
        threadId: 'thread-ws',
        turnId: 'turn-1',
        provider: 'mock',
        actionType: 'shell_exec',
        riskLevel: 'medium',
        title: '執行 npm test',
        description: '驗證單元測試',
        command: 'npm test',
        targetPaths: [],
        dangerCheck: {
          allowed: true,
          hardBlocked: false,
          requiresApproval: true,
          riskLevel: 'medium',
          matchedRuleIds: [],
          categories: [],
          reasons: [],
        },
        status: 'pending',
        requestedAt: now,
        resolvedAt: null,
      });

      const resolvedPromise = waitForWsMessage(
        ws,
        (m) =>
          m.type === 'approval_updated' &&
          m.request.id === 'apr-ws-1' &&
          m.request.status === 'approved',
      );
      ws.send(
        JSON.stringify({
          type: 'submit_approval',
          requestId: 'apr-ws-1',
          decision: 'approve',
          scope: 'once',
        }),
      );
      await resolvedPromise;
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(calls.resolvedDecisions.length, 1);
      assert.equal(calls.resolvedDecisions[0]?.requestId, 'apr-ws-1');

      // 單次決議僅應廣播 1 次已核准的 approval_updated（禁止重複推播）
      const approvedBroadcasts = received.filter(
        (m) =>
          m.type === 'approval_updated' &&
          m.request.id === 'apr-ws-1' &&
          m.request.status === 'approved',
      );
      assert.equal(approvedBroadcasts.length, 1);
      // local-server 不應對核准事件額外重複寫入 approval audit_logs
      assert.equal(store.queryAuditLogs({ category: 'approval' }).total, 0);
    } finally {
      ws.close();
    }
  } finally {
    await server.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('createLocalServer: 安全加固（symlink 敏感專案阻擋、restore-file 跨執行緒檢查、畸形 URL 400）', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lad-http-harden-'));
  const projectDir = path.join(tmpDir, 'safe-project');
  const sshDir = path.join(tmpDir, '.ssh');
  const linkToSsh = path.join(tmpDir, 'harmless-alias');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(sshDir, { recursive: true });
  fs.symlinkSync(sshDir, linkToSsh, process.platform === 'win32' ? 'junction' : 'dir');

  const { deps, store } = createStubDeps(tmpDir);
  const server = createLocalServer(deps);

  try {
    const addr = await server.start();
    const authHeaders = {
      Authorization: `Bearer ${addr.sessionToken}`,
      'Content-Type': 'application/json',
    };

    // 1. 透過 symlink 指向 .ssh 敏感目錄加入專案白名單必回 403
    const symlinkProjRes = await fetch(`${addr.baseUrl}/api/projects`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ rootPath: linkToSsh, name: 'DisguisedSsh' }),
    });
    assert.equal(symlinkProjRes.status, 403);

    // 2. restore-file 帶入其他執行緒的 checkpointId 必回 400
    const addProjRes = await fetch(`${addr.baseUrl}/api/projects`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ rootPath: projectDir, name: 'SafeProj' }),
    });
    assert.equal(addProjRes.status, 201);
    const { project } = (await addProjRes.json()) as { project: { id: string } };

    const t1Res = await fetch(`${addr.baseUrl}/api/threads`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ projectId: project.id, provider: 'mock', title: 'T1' }),
    });
    const t2Res = await fetch(`${addr.baseUrl}/api/threads`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ projectId: project.id, provider: 'mock', title: 'T2' }),
    });
    const { thread: t1 } = (await t1Res.json()) as { thread: { id: string } };
    const { thread: t2 } = (await t2Res.json()) as { thread: { id: string } };

    store.saveCheckpoint({
      id: 'cp-from-t1',
      threadId: t1.id,
      turnId: 'turn-t1',
      turnNumber: 1,
      refName: `refs/local-agent-desk/checkpoints/${t1.id}/turn-1`,
      commitHash: 'abc123',
      parentHash: null,
      worktreePath: projectDir,
      changedFilesCount: 1,
      summary: 'T1 checkpoint',
      createdAt: new Date().toISOString(),
    });

    const mismatchRestore = await fetch(`${addr.baseUrl}/api/git/restore-file`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        threadId: t2.id,
        filePath: 'src/index.ts',
        checkpointId: 'cp-from-t1',
      }),
    });
    assert.equal(mismatchRestore.status, 400);

    // 3. 畸形 URL 安全回傳 400，且伺服器持續可用
    const rawResponse = await new Promise<string>((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: addr.port }, () => {
        sock.write(
          `GET http://[::1:bad/api/info HTTP/1.1\r\nHost: 127.0.0.1:${addr.port}\r\nConnection: close\r\n\r\n`,
        );
      });
      let data = '';
      sock.on('data', (chunk) => {
        data += chunk.toString('utf8');
      });
      sock.on('end', () => resolve(data));
      sock.on('error', reject);
    });
    assert.match(rawResponse, /^HTTP\/1\.1 400\b/);

    // 確認伺服器不受畸形 URL 影響仍可回應正常請求
    const healthAfter = await fetch(`${addr.baseUrl}/api/info`, { headers: authHeaders });
    assert.equal(healthAfter.status, 200);

    // 4. 雙 AI 會議室 REST API：2 輪共 4 次輪流發言、不建立多餘 Checkpoint、會後恢復原助手與待機狀態
    const meetingRes = await fetch(`${addr.baseUrl}/api/threads/${t1.id}/meeting`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        topic: '釐清權限分層與離線快取策略',
        rounds: 2,
        noCode: true,
        speakerA: { provider: 'agy' },
        speakerB: { provider: 'codex' },
      }),
    });
    assert.equal(meetingRes.status, 202);
    const meetingBody = (await meetingRes.json()) as {
      meetingId: string;
      rounds: number;
      totalSteps: number;
      noCode: boolean;
    };
    assert.equal(meetingBody.rounds, 2);
    assert.equal(meetingBody.totalSteps, 4);
    assert.equal(meetingBody.noCode, true);

    await new Promise((resolve) => setTimeout(resolve, 200));

    const t1DetailRes = await fetch(`${addr.baseUrl}/api/threads/${t1.id}`, {
      headers: authHeaders,
    });
    assert.equal(t1DetailRes.status, 200);
    const t1Detail = (await t1DetailRes.json()) as {
      thread: { provider: string; status: string };
      turns: Array<{ provider: string; status: string; prompt: string; assistantText: string }>;
      checkpoints: CheckpointInfo[];
    };
    assert.equal(t1Detail.thread.provider, 'mock');
    assert.equal(t1Detail.thread.status, 'idle');
    assert.equal(t1Detail.turns.length, 4);
    assert.deepEqual(
      t1Detail.turns.map((t) => t.provider),
      ['agy', 'codex', 'agy', 'codex'],
    );
    assert.ok(t1Detail.turns.every((t) => t.status === 'completed'));
    assert.match(t1Detail.turns[0]!.prompt, /^\[\[MEETING_TURN:.*step=1\/4.*nocode=1\]\]/);
    assert.match(t1Detail.turns[3]!.prompt, /^\[\[MEETING_TURN:.*step=4\/4.*nocode=1\]\]/);
    // t1 原先手動塞過 1 筆 cp-from-t1，會議過程強制唯讀不應多建任何 checkpoint
    assert.equal(t1Detail.checkpoints.length, 1);

    // 5. 空白發言不得推進：若第 1 席回傳空白正文，會議必須立即停在第 1 席並標記 failed
    const emptyMeetingRes = await fetch(`${addr.baseUrl}/api/threads/${t2.id}/meeting`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        topic: '__EMPTY_MEETING_TEST__',
        rounds: 2,
        noCode: true,
        speakerA: { provider: 'agy' },
        speakerB: { provider: 'codex' },
      }),
    });
    assert.equal(emptyMeetingRes.status, 202);
    await new Promise((resolve) => setTimeout(resolve, 160));
    const t2DetailRes = await fetch(`${addr.baseUrl}/api/threads/${t2.id}`, {
      headers: authHeaders,
    });
    const t2Detail = (await t2DetailRes.json()) as {
      thread: { status: string };
      turns: Array<{ status: string; errorMessage?: string }>;
    };
    assert.equal(t2Detail.turns.length, 1);
    assert.equal(t2Detail.turns[0]?.status, 'failed');
    assert.match(t2Detail.turns[0]?.errorMessage ?? '', /未產出有效討論正文/);
    assert.equal(t2Detail.thread.status, 'error');

    // 6. 禁出程式碼後端強制過濾：即使模型輸出 ``` 程式碼區塊，持久化正文仍會自動省略
    const codeMeetingRes = await fetch(`${addr.baseUrl}/api/threads/${t2.id}/meeting`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        topic: '__CODE_MEETING_TEST__',
        rounds: 1,
        noCode: true,
        speakerA: { provider: 'agy' },
        speakerB: { provider: 'codex' },
      }),
    });
    assert.equal(codeMeetingRes.status, 202);
    await new Promise((resolve) => setTimeout(resolve, 160));
    const t2AfterCodeRes = await fetch(`${addr.baseUrl}/api/threads/${t2.id}`, {
      headers: authHeaders,
    });
    const t2AfterCode = (await t2AfterCodeRes.json()) as {
      turns: Array<{ status: string; assistantText: string }>;
    };
    assert.equal(t2AfterCode.turns.length, 3);
    assert.doesNotMatch(t2AfterCode.turns[1]!.assistantText, /```/);
    assert.match(t2AfterCode.turns[1]!.assistantText, /自動省略一段程式碼區塊/);
  } finally {
    await server.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
