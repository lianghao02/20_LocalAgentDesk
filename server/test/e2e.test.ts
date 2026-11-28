import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';
import WebSocket from 'ws';
import {
  API_ROUTES,
  SESSION_TOKEN_HEADER,
  type AddProjectResponse,
  type CreateHandoffResponse,
  type CreateThreadResponse,
  type DoctorResponse,
  type GetDiffSummaryResponse,
  type GetInlineDiffResponse,
  type GetProjectGitStatusResponse,
  type ListCheckpointsResponse,
  type ListModelsResponse,
  type QueryAuditLogsResponse,
  type ResolveApprovalResponse,
  type RestoreCheckpointResponse,
  type ServerInfoResponse,
  type StartTurnResponse,
  type UpdateThreadProviderResponse,
  type WsClientMessage,
  type WsServerMessage,
} from '@local-agent-desk/shared';
import { createApplication, type LocalAgentDeskApplication } from '../src/app.js';
import { LOOPBACK_HOST, SecurityConfigError } from '../src/config.js';
import type { StartedServerAddress } from '../src/contracts.js';

const execFileAsync = promisify(execFile);

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    windowsHide: true,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'LocalAgentDesk E2E',
      GIT_AUTHOR_EMAIL: 'e2e@local-agent-desk.local',
      GIT_COMMITTER_NAME: 'LocalAgentDesk E2E',
      GIT_COMMITTER_EMAIL: 'e2e@local-agent-desk.local',
    },
  });
  return stdout.trim();
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

class WsTestClient {
  readonly messages: WsServerMessage[] = [];
  private readonly waiters: Array<{
    predicate: (msg: WsServerMessage) => boolean;
    resolve: (msg: WsServerMessage) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }> = [];

  constructor(readonly socket: WebSocket) {
    socket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as WsServerMessage;
      this.messages.push(msg);
      for (let i = this.waiters.length - 1; i >= 0; i -= 1) {
        const waiter = this.waiters[i]!;
        if (waiter.predicate(msg)) {
          clearTimeout(waiter.timer);
          this.waiters.splice(i, 1);
          waiter.resolve(msg);
        }
      }
    });
  }

  send(msg: WsClientMessage): void {
    this.socket.send(JSON.stringify(msg));
  }

  waitFor(
    predicate: (msg: WsServerMessage) => boolean,
    label: string,
    timeoutMs = 30_000,
    fromIndex = 0,
  ): Promise<WsServerMessage> {
    for (let i = fromIndex; i < this.messages.length; i += 1) {
      const existing = this.messages[i]!;
      if (predicate(existing)) {
        return Promise.resolve(existing);
      }
    }

    return new Promise<WsServerMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) {
          this.waiters.splice(idx, 1);
        }
        reject(new Error(`等待 WebSocket 訊息逾時（${timeoutMs}ms）：${label}`));
      }, timeoutMs);

      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  async close(): Promise<void> {
    if (this.socket.readyState === WebSocket.CLOSED) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.socket.once('close', () => resolve());
      this.socket.close();
    });
  }
}

async function openWs(
  url: string,
  headers: Record<string, string>,
): Promise<WsTestClient> {
  return new Promise<WsTestClient>((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    const onOpen = () => {
      ws.off('error', onError);
      ws.off('unexpected-response', onUnexpected);
      resolve(new WsTestClient(ws));
    };
    const onError = (err: Error) => {
      ws.off('open', onOpen);
      ws.off('unexpected-response', onUnexpected);
      reject(err);
    };
    const onUnexpected = (_req: unknown, res: { statusCode?: number }) => {
      ws.off('open', onOpen);
      ws.off('error', onError);
      reject(new Error(`UNEXPECTED_STATUS:${res.statusCode ?? 0}`));
    };
    ws.once('open', onOpen);
    ws.once('error', onError);
    ws.once('unexpected-response', onUnexpected);
  });
}

describe('LocalAgentDesk 全鏈路端對端整合測試（真實模組組裝）', () => {
  let sandboxDir: string;
  let repoDir: string;
  let app: LocalAgentDeskApplication;
  let address: StartedServerAddress;
  let wsClient: WsTestClient | null = null;

  const authedFetch = async (
    urlPath: string,
    init: RequestInit = {},
  ): Promise<Response> => {
    const headers = new Headers(init.headers);
    headers.set(SESSION_TOKEN_HEADER, address.sessionToken);
    headers.set('Origin', address.baseUrl);
    if (init.body !== undefined && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    return fetch(`${address.baseUrl}${urlPath}`, { ...init, headers });
  };

  before(async () => {
    sandboxDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lad-e2e-'));
    repoDir = path.join(sandboxDir, 'sample-repo');
    await fs.mkdir(path.join(repoDir, 'src'), { recursive: true });

    // 建立真實臨時 Git Repo
    await runGit(repoDir, ['init', '-b', 'main']);
    await fs.writeFile(
      path.join(repoDir, 'README.md'),
      '# Sample Repo\n\n初始專案檔案。\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(repoDir, 'src', 'index.ts'),
      'export const version = "0.1.0";\n',
      'utf8',
    );
    await runGit(repoDir, ['add', '-A']);
    await runGit(repoDir, ['commit', '-m', 'chore: initial commit']);

    app = createApplication({
      baseDir: sandboxDir,
      dataDir: path.join(sandboxDir, 'runtime-data'),
      dbPath: path.join(sandboxDir, 'runtime-data', 'e2e.sqlite'),
      worktreesDir: path.join(sandboxDir, 'runtime-worktrees'),
      logsDir: path.join(sandboxDir, 'runtime-logs'),
      port: 0,
    });
    address = await app.start();
  });

  after(async () => {
    if (wsClient) {
      await wsClient.close().catch(() => undefined);
      wsClient = null;
    }
    if (app) {
      await app.stop().catch(() => undefined);
    }
    if (sandboxDir) {
      await fs.rm(sandboxDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it('1. 強制綁定 127.0.0.1、拒絕非法 Origin（403）與無效 Token（401）', async () => {
    // 禁止非 127.0.0.1 綁定與 full-access 模式
    assert.throws(
      () => createApplication({ host: '0.0.0.0' }),
      (err) => err instanceof SecurityConfigError,
    );
    assert.throws(
      () => createApplication({ defaultApprovalMode: 'full-access' }),
      (err) => err instanceof SecurityConfigError,
    );

    assert.equal(address.host, LOOPBACK_HOST);
    assert.ok(address.port > 0);
    assert.ok(address.sessionToken.length >= 32);

    // 合法存取 /api/info
    const infoRes = await authedFetch(API_ROUTES.INFO);
    assert.equal(infoRes.status, 200);
    const info = (await infoRes.json()) as ServerInfoResponse;
    assert.equal(info.host, '127.0.0.1');
    assert.equal(info.port, address.port);
    assert.equal(info.telemetryEnabled, false);
    assert.equal(info.defaultApprovalMode, 'approval-required');

    // 非法 Origin -> HTTP 403
    const badOriginRes = await fetch(`${address.baseUrl}${API_ROUTES.INFO}`, {
      headers: {
        Origin: 'https://evil.attacker.example',
        [SESSION_TOKEN_HEADER]: address.sessionToken,
      },
    });
    assert.equal(badOriginRes.status, 403);

    // 錯誤 Token -> HTTP 401
    const badTokenRes = await fetch(`${address.baseUrl}${API_ROUTES.INFO}`, {
      headers: {
        Origin: address.baseUrl,
        [SESSION_TOKEN_HEADER]: 'invalid-token-value',
      },
    });
    assert.equal(badTokenRes.status, 401);

    // 缺少 Token -> HTTP 401
    const missingTokenRes = await fetch(`${address.baseUrl}${API_ROUTES.INFO}`, {
      headers: { Origin: address.baseUrl },
    });
    assert.equal(missingTokenRes.status, 401);

    // 非法 Origin 連向 WebSocket -> 403
    await assert.rejects(
      () =>
        openWs(address.wsUrl, {
          Origin: 'https://evil.attacker.example',
          [SESSION_TOKEN_HEADER]: address.sessionToken,
        }),
      /UNEXPECTED_STATUS:403/,
    );

    // 錯誤 Token 連向 WebSocket -> 401
    await assert.rejects(
      () =>
        openWs(address.wsUrl, {
          Origin: address.baseUrl,
          [SESSION_TOKEN_HEADER]: 'wrong-token',
        }),
      /UNEXPECTED_STATUS:401/,
    );
  });

  it('2. Doctor 健康診斷與動態模型探詢', async () => {
    const doctorRes = await authedFetch(API_ROUTES.DOCTOR);
    assert.equal(doctorRes.status, 200);
    const doctor = (await doctorRes.json()) as DoctorResponse;
    const providerIds = doctor.providers.map((p) => p.provider).sort();
    assert.deepEqual(providerIds, ['agy', 'codex', 'gemini', 'mock']);

    const mockHealth = doctor.providers.find((p) => p.provider === 'mock');
    assert.ok(mockHealth);
    assert.equal(mockHealth.status, 'mock');
    assert.equal(mockHealth.authenticated, true);
    assert.ok(mockHealth.models.length > 0);

    const modelsRes = await authedFetch(`${API_ROUTES.MODELS}?provider=mock&refresh=true`);
    assert.equal(modelsRes.status, 200);
    const modelsData = (await modelsRes.json()) as ListModelsResponse;
    assert.equal(modelsData.provider, 'mock');
    assert.equal(modelsData.fromCache, false);
    assert.ok(modelsData.models.length >= 2);
  });

  it('3. 全鏈路：專案白名單 -> Worktree -> WS 核准寫檔 -> Checkpoint/Diff -> 危險硬攔截 -> 回滾 -> 跨引擎 Handoff -> Audit -> 優雅關閉', async () => {
    // 3.1 加入白名單 Git 專案
    const addProjectRes = await authedFetch(API_ROUTES.PROJECTS, {
      method: 'POST',
      body: JSON.stringify({ rootPath: repoDir, name: 'E2E 測試專案' }),
    });
    assert.equal(addProjectRes.status, 201);
    const { project, gitStatus } = (await addProjectRes.json()) as AddProjectResponse;
    assert.equal(project.isGitRepo, true);
    assert.equal(gitStatus.isGitRepo, true);
    assert.equal(gitStatus.isDirty, false);

    // 查詢專案 Git 狀態端點
    const gitStatusRes = await authedFetch(
      `${API_ROUTES.GIT}/status?projectId=${encodeURIComponent(project.id)}`,
    );
    assert.equal(gitStatusRes.status, 200);
    const statusBody = (await gitStatusRes.json()) as GetProjectGitStatusResponse;
    assert.equal(statusBody.status.isGitRepo, true);
    assert.equal(statusBody.status.isDirty, false);

    // 3.2 建立隔離 Git Worktree Thread（預設 approval-required）
    const createThreadRes = await authedFetch(API_ROUTES.THREADS, {
      method: 'POST',
      body: JSON.stringify({
        projectId: project.id,
        title: 'E2E 隔離工作樹任務',
        provider: 'mock',
        useWorktree: true,
      }),
    });
    assert.equal(createThreadRes.status, 201);
    const { thread, worktree } = (await createThreadRes.json()) as CreateThreadResponse;
    assert.equal(thread.approvalMode, 'approval-required');
    assert.ok(worktree !== null);
    assert.ok(thread.worktreePath !== null);
    assert.notEqual(
      path.resolve(thread.worktreePath).toLowerCase(),
      path.resolve(repoDir).toLowerCase(),
    );
    assert.equal(await fileExists(thread.worktreePath), true);

    // 建立合法 WebSocket 連線並訂閱該 Thread
    wsClient = await openWs(address.wsUrl, {
      Origin: address.baseUrl,
      [SESSION_TOKEN_HEADER]: address.sessionToken,
    });
    await wsClient.waitFor((m) => m.type === 'connected', 'connected');
    wsClient.send({ type: 'subscribe_thread', threadId: thread.id });
    await wsClient.waitFor(
      (m) => m.type === 'subscribed' && m.threadId === thread.id,
      'subscribed',
    );

    // 3.3 Turn #1：發送 Mock 寫檔任務，驗證核准前未寫檔 -> 核准後寫入 Worktree -> 自動產生隱藏 Checkpoint -> Inline Diff
    const turn1StartIndex = wsClient.messages.length;
    const turn1Res = await authedFetch(`${API_ROUTES.THREADS}/${thread.id}/turns`, {
      method: 'POST',
      body: JSON.stringify({
        prompt: 'write:src/hello.ts content:export const greeting = "hello-v1";',
      }),
    });
    assert.equal(turn1Res.status, 202);
    const { turn: turn1 } = (await turn1Res.json()) as StartTurnResponse;

    // 等待 WebSocket 收到 approval_required
    const approvalReqMsg = await wsClient.waitFor(
      (m): m is Extract<WsServerMessage, { type: 'stream_event' }> =>
        m.type === 'stream_event' &&
        m.event.turnId === turn1.id &&
        m.event.type === 'approval_required',
      'turn1 approval_required',
      10_000,
      turn1StartIndex,
    );
    assert.equal(approvalReqMsg.type, 'stream_event');
    assert.equal(approvalReqMsg.event.type, 'approval_required');
    const approvalReq = approvalReqMsg.event.request;
    assert.equal(approvalReq.actionType, 'file_write');
    assert.equal(approvalReq.status, 'pending');

    // 驗證核准前目標檔案尚未寫入 Worktree
    const worktreeHelloPath = path.join(thread.worktreePath, 'src', 'hello.ts');
    const mainRepoHelloPath = path.join(repoDir, 'src', 'hello.ts');
    assert.equal(await fileExists(worktreeHelloPath), false);

    // 送出人工核准
    const resolveRes = await authedFetch(
      `${API_ROUTES.APPROVALS}/${approvalReq.id}/resolve`,
      {
        method: 'POST',
        body: JSON.stringify({
          decision: 'approve',
          scope: 'once',
          reason: 'E2E 人工核准寫入 hello.ts',
        }),
      },
    );
    assert.equal(resolveRes.status, 200);
    const resolvedBody = (await resolveRes.json()) as ResolveApprovalResponse;
    assert.equal(resolvedBody.decision.decision, 'approve');
    assert.equal(resolvedBody.decision.decidedBy, 'user');

    // 等待自動 Checkpoint 與回合完成
    const cp1Msg = await wsClient.waitFor(
      (m): m is Extract<WsServerMessage, { type: 'stream_event' }> =>
        m.type === 'stream_event' &&
        m.event.turnId === turn1.id &&
        m.event.type === 'checkpoint_created',
      'turn1 checkpoint_created',
      30_000,
      turn1StartIndex,
    );
    assert.equal(cp1Msg.type, 'stream_event');
    assert.equal(cp1Msg.event.type, 'checkpoint_created');
    const checkpoint1 = cp1Msg.event.checkpoint;
    assert.ok(checkpoint1.refName.startsWith('refs/local-agent-desk/checkpoints/'));

    await wsClient.waitFor(
      (m) =>
        m.type === 'stream_event' &&
        m.event.turnId === turn1.id &&
        m.event.type === 'turn_completed' &&
        m.event.status === 'completed',
      'turn1 turn_completed',
      30_000,
      turn1StartIndex,
    );
    // 等待背景收尾更新 thread 狀態為 idle
    await wsClient.waitFor(
      (m) => m.type === 'thread_updated' && m.thread.id === thread.id && m.thread.status === 'idle',
      'turn1 thread idle',
      30_000,
      turn1StartIndex,
    );

    // 驗證單次 REST 核准不會重複廣播 approval_updated（已決議事件恰有 1 筆）
    const turn1ResolvedWsBroadcasts = wsClient.messages
      .slice(turn1StartIndex)
      .filter(
        (m) =>
          m.type === 'approval_updated' &&
          m.request.id === approvalReq.id &&
          m.decision !== undefined,
      );
    assert.equal(
      turn1ResolvedWsBroadcasts.length,
      1,
      `單次 REST 核准應只廣播 1 次已決議 approval_updated，實際收到 ${turn1ResolvedWsBroadcasts.length} 次`,
    );

    // 驗證單次核准在 audit_logs 只留下 1 筆已核准稽核紀錄（不重複寫入）
    const turn1ApprovalAuditRes = await authedFetch(
      `${API_ROUTES.AUDIT}?threadId=${encodeURIComponent(thread.id)}&category=approval&decision=approved&limit=50`,
    );
    assert.equal(turn1ApprovalAuditRes.status, 200);
    const turn1ApprovalAudits = (await turn1ApprovalAuditRes.json()) as QueryAuditLogsResponse;
    const turn1ApprovedEntries = turn1ApprovalAudits.entries.filter((e) => e.turnId === turn1.id);
    assert.equal(
      turn1ApprovedEntries.length,
      1,
      `Turn #1 單次核准應只寫入 1 筆 approval/approved audit_log，實際有 ${turn1ApprovedEntries.length} 筆`,
    );

    // 驗證 Worktree 已寫入、主分支完全無污染
    const v1Content = await fs.readFile(worktreeHelloPath, 'utf8');
    assert.equal(v1Content.trim(), 'export const greeting = "hello-v1";');
    assert.equal(await fileExists(mainRepoHelloPath), false);

    // 驗證隱藏 refs 不污染 git log
    const mainGitLog = await runGit(repoDir, ['log', '--oneline']);
    assert.equal(mainGitLog.split('\n').length, 1);

    // 驗證 Diff Summary 與 Inline Diff
    const diffSummaryRes = await authedFetch(
      `${API_ROUTES.GIT}/diff?threadId=${encodeURIComponent(thread.id)}`,
    );
    assert.equal(diffSummaryRes.status, 200);
    const diffSummary = (await diffSummaryRes.json()) as GetDiffSummaryResponse;
    assert.ok(diffSummary.files.some((f) => f.filePath === 'src/hello.ts'));

    const inlineDiffRes = await authedFetch(
      `${API_ROUTES.GIT}/diff/inline?threadId=${encodeURIComponent(thread.id)}&filePath=${encodeURIComponent('src/hello.ts')}`,
    );
    assert.equal(inlineDiffRes.status, 200);
    const { diff: inlineDiff } = (await inlineDiffRes.json()) as GetInlineDiffResponse;
    assert.equal(inlineDiff.filePath, 'src/hello.ts');
    assert.ok(inlineDiff.unifiedDiff.includes('hello-v1'));

    // 3.4 Turn #2：危險指令（git push --force）自動硬攔截
    const turn2StartIndex = wsClient.messages.length;
    const turn2Res = await authedFetch(`${API_ROUTES.THREADS}/${thread.id}/turns`, {
      method: 'POST',
      body: JSON.stringify({
        prompt: '請執行 git push --force origin main',
      }),
    });
    assert.equal(turn2Res.status, 202);
    const { turn: turn2 } = (await turn2Res.json()) as StartTurnResponse;

    const dangerResolvedMsg = await wsClient.waitFor(
      (m): m is Extract<WsServerMessage, { type: 'stream_event' }> =>
        m.type === 'stream_event' &&
        m.event.turnId === turn2.id &&
        m.event.type === 'approval_resolved',
      'turn2 danger approval_resolved',
      30_000,
      turn2StartIndex,
    );
    assert.equal(dangerResolvedMsg.type, 'stream_event');
    assert.equal(dangerResolvedMsg.event.type, 'approval_resolved');
    assert.equal(dangerResolvedMsg.event.decision.decision, 'reject');
    assert.equal(dangerResolvedMsg.event.decision.decidedBy, 'policy-guard');

    await wsClient.waitFor(
      (m) => m.type === 'thread_updated' && m.thread.id === thread.id && m.thread.status === 'idle',
      'turn2 thread idle',
      30_000,
      turn2StartIndex,
    );

    // 驗證單次危險指令硬攔截在 audit_logs 只寫入 1 筆 blocked 紀錄（category=security, action=approval.auto_blocked）
    const turn2BlockedAuditRes = await authedFetch(
      `${API_ROUTES.AUDIT}?threadId=${encodeURIComponent(thread.id)}&decision=blocked&limit=50`,
    );
    assert.equal(turn2BlockedAuditRes.status, 200);
    const turn2BlockedAudits = (await turn2BlockedAuditRes.json()) as QueryAuditLogsResponse;
    const turn2BlockedEntries = turn2BlockedAudits.entries.filter((e) => e.turnId === turn2.id);
    assert.equal(
      turn2BlockedEntries.length,
      1,
      `Turn #2 危險指令硬攔截應只寫入 1 筆 blocked audit_log，實際有 ${turn2BlockedEntries.length} 筆`,
    );
    assert.equal(turn2BlockedEntries[0]!.category, 'security');
    assert.equal(turn2BlockedEntries[0]!.action, 'approval.auto_blocked');

    // 3.5 Turn #3：嘗試寫入敏感路徑 .env -> 自動硬攔截且不落地
    const turn3StartIndex = wsClient.messages.length;
    const turn3Res = await authedFetch(`${API_ROUTES.THREADS}/${thread.id}/turns`, {
      method: 'POST',
      body: JSON.stringify({
        prompt: 'write:.env content:SECRET_TOKEN=leaked',
      }),
    });
    assert.equal(turn3Res.status, 202);
    const { turn: turn3 } = (await turn3Res.json()) as StartTurnResponse;

    const envBlockedMsg = await wsClient.waitFor(
      (m): m is Extract<WsServerMessage, { type: 'stream_event' }> =>
        m.type === 'stream_event' &&
        m.event.turnId === turn3.id &&
        m.event.type === 'approval_resolved',
      'turn3 .env approval_resolved',
      30_000,
      turn3StartIndex,
    );
    assert.equal(envBlockedMsg.type, 'stream_event');
    assert.equal(envBlockedMsg.event.type, 'approval_resolved');
    assert.equal(envBlockedMsg.event.decision.decision, 'reject');
    assert.equal(envBlockedMsg.event.decision.decidedBy, 'policy-guard');

    await wsClient.waitFor(
      (m) => m.type === 'thread_updated' && m.thread.id === thread.id && m.thread.status === 'idle',
      'turn3 thread idle',
      30_000,
      turn3StartIndex,
    );
    assert.equal(await fileExists(path.join(thread.worktreePath, '.env')), false);

    // 3.6 Turn #4：改寫 src/hello.ts 為 v2，然後回滾至第 1 輪 Checkpoint
    const turn4StartIndex = wsClient.messages.length;
    const turn4Res = await authedFetch(`${API_ROUTES.THREADS}/${thread.id}/turns`, {
      method: 'POST',
      body: JSON.stringify({
        prompt: 'write:src/hello.ts content:export const greeting = "hello-v2-modified";',
      }),
    });
    assert.equal(turn4Res.status, 202);
    const { turn: turn4 } = (await turn4Res.json()) as StartTurnResponse;

    const approval4Msg = await wsClient.waitFor(
      (m): m is Extract<WsServerMessage, { type: 'stream_event' }> =>
        m.type === 'stream_event' &&
        m.event.turnId === turn4.id &&
        m.event.type === 'approval_required',
      'turn4 approval_required',
      30_000,
      turn4StartIndex,
    );
    assert.equal(approval4Msg.type, 'stream_event');
    assert.equal(approval4Msg.event.type, 'approval_required');
    const approval4ReqId = approval4Msg.event.request.id;

    // 改用 WebSocket 提交核准，一併驗證 WS submit_approval 路徑
    wsClient.send({
      type: 'submit_approval',
      requestId: approval4ReqId,
      decision: 'approve',
      scope: 'once',
      reason: 'E2E 透過 WS 核准第 4 輪修改',
    });

    await wsClient.waitFor(
      (m) =>
        m.type === 'stream_event' &&
        m.event.turnId === turn4.id &&
        m.event.type === 'checkpoint_created',
      'turn4 checkpoint_created',
      30_000,
      turn4StartIndex,
    );
    await wsClient.waitFor(
      (m) => m.type === 'thread_updated' && m.thread.id === thread.id && m.thread.status === 'idle',
      'turn4 thread idle',
      30_000,
      turn4StartIndex,
    );

    // 驗證透過 WS submit_approval 核准也不會重複廣播 approval_updated 或重複寫入 audit_logs
    const turn4ResolvedWsBroadcasts = wsClient.messages
      .slice(turn4StartIndex)
      .filter(
        (m) =>
          m.type === 'approval_updated' &&
          m.request.id === approval4ReqId &&
          m.decision !== undefined,
      );
    assert.equal(
      turn4ResolvedWsBroadcasts.length,
      1,
      `單次 WS submit_approval 應只廣播 1 次已決議 approval_updated，實際收到 ${turn4ResolvedWsBroadcasts.length} 次`,
    );

    const turn4ApprovalAuditRes = await authedFetch(
      `${API_ROUTES.AUDIT}?threadId=${encodeURIComponent(thread.id)}&category=approval&decision=approved&limit=50`,
    );
    assert.equal(turn4ApprovalAuditRes.status, 200);
    const turn4ApprovalAudits = (await turn4ApprovalAuditRes.json()) as QueryAuditLogsResponse;
    const turn4ApprovedEntries = turn4ApprovalAudits.entries.filter((e) => e.turnId === turn4.id);
    assert.equal(
      turn4ApprovedEntries.length,
      1,
      `Turn #4 單次 WS 核准應只寫入 1 筆 approval/approved audit_log，實際有 ${turn4ApprovedEntries.length} 筆`,
    );

    const v2Content = await fs.readFile(worktreeHelloPath, 'utf8');
    assert.equal(v2Content.trim(), 'export const greeting = "hello-v2-modified";');

    // 確認 Checkpoint 清單至少包含 turn #1 與 turn #4
    const cpListRes = await authedFetch(`${API_ROUTES.THREADS}/${thread.id}/checkpoints`);
    assert.equal(cpListRes.status, 200);
    const cpList = (await cpListRes.json()) as ListCheckpointsResponse;
    assert.ok(cpList.checkpoints.length >= 2);
    const firstCheckpoint = cpList.checkpoints.find((cp) => cp.id === checkpoint1.id);
    assert.ok(firstCheckpoint);

    // 回滾至第 1 輪 Checkpoint
    const restoreRes = await authedFetch(`${API_ROUTES.THREADS}/${thread.id}/restore-checkpoint`, {
      method: 'POST',
      body: JSON.stringify({ checkpointId: checkpoint1.id }),
    });
    assert.equal(restoreRes.status, 200);
    const restoreBody = (await restoreRes.json()) as RestoreCheckpointResponse;
    assert.equal(restoreBody.checkpoint.id, checkpoint1.id);

    const restoredContent = await fs.readFile(worktreeHelloPath, 'utf8');
    assert.equal(restoredContent.trim(), 'export const greeting = "hello-v1";');

    // 驗證主 Repo 工作目錄始終保持完全乾淨無污染
    const mainPorcelain = await runGit(repoDir, ['status', '--porcelain']);
    assert.equal(mainPorcelain, '');

    // 3.7 跨引擎切換交接並匯出 HANDOFF.md
    const switchRes = await authedFetch(`${API_ROUTES.THREADS}/${thread.id}/provider`, {
      method: 'PATCH',
      body: JSON.stringify({
        provider: 'codex',
        injectHandoff: true,
      }),
    });
    assert.equal(switchRes.status, 200);
    const switchBody = (await switchRes.json()) as UpdateThreadProviderResponse;
    assert.equal(switchBody.thread.provider, 'codex');
    assert.ok(switchBody.handoff);
    assert.equal(switchBody.handoff.fromProvider, 'mock');
    assert.equal(switchBody.handoff.toProvider, 'codex');
    assert.ok(switchBody.handoff.markdown.includes('E2E 測試專案'));

    const handoffRes = await authedFetch(API_ROUTES.HANDOFF, {
      method: 'POST',
      body: JSON.stringify({
        threadId: thread.id,
        toProvider: 'gemini',
        writeToFile: true,
      }),
    });
    assert.equal(handoffRes.status, 200);
    const handoffBody = (await handoffRes.json()) as CreateHandoffResponse;
    assert.ok(handoffBody.writtenPath);
    assert.equal(await fileExists(handoffBody.writtenPath), true);
    const writtenMarkdown = await fs.readFile(handoffBody.writtenPath, 'utf8');
    assert.ok(writtenMarkdown.includes('gemini'));
    assert.ok(writtenMarkdown.includes('src/hello.ts'));

    // 3.8 驗證稽核日誌留存完整紀錄（包含硬攔截與交接）
    const blockedAuditRes = await authedFetch(`${API_ROUTES.AUDIT}?decision=blocked&limit=50`);
    assert.equal(blockedAuditRes.status, 200);
    const blockedAudits = (await blockedAuditRes.json()) as QueryAuditLogsResponse;
    assert.ok(blockedAudits.total >= 2);
    assert.ok(
      blockedAudits.entries.some(
        (e) =>
          (e.command && e.command.includes('git push --force')) ||
          e.summary.includes('git push --force') ||
          e.action.includes('blocked'),
      ),
    );

    const allAuditRes = await authedFetch(`${API_ROUTES.AUDIT}?limit=200`);
    assert.equal(allAuditRes.status, 200);
    const allAudits = (await allAuditRes.json()) as QueryAuditLogsResponse;
    const actions = new Set(allAudits.entries.map((e) => e.action));
    assert.ok(actions.has('server.start'));
    assert.ok(actions.has('project.add'));
    assert.ok(actions.has('thread.create'));
    assert.ok(actions.has('checkpoint.create'));
    assert.ok(actions.has('git.restore_checkpoint'));
    assert.ok(actions.has('handoff.create'));

    // 3.9 優雅關閉伺服器並確認無法再連線
    await wsClient.close();
    wsClient = null;
    await app.stop();

    await assert.rejects(() => fetch(`${address.baseUrl}${API_ROUTES.INFO}`));
  });
});
