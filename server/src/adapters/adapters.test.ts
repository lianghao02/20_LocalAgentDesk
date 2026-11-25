import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type {
  AgentStreamEvent,
  ApprovalDecision,
  ApprovalRequest,
  AuditLogEntry,
  DangerCheckResult,
  FileDiffSummary,
  ProjectWhitelistEntry,
  Thread,
  Turn,
} from '@local-agent-desk/shared';
import {
  DEFAULT_DANGEROUS_COMMAND_RULES,
  DEFAULT_SENSITIVE_PATH_RULES,
  loadServerConfig,
} from '../config.js';
import type {
  IAuditStore,
  ISecurityGuard,
  SecurityEvaluationInput,
} from '../contracts.js';
import { ApprovalGate } from '../approval/approval-gate.js';
import {
  AgyAdapter,
  CodexAdapter,
  HandoffSecurityError,
  HandoffService,
  MockAdapter,
  ProviderManager,
  assertSafeCliArgs,
  buildAcpPermissionResponse,
  buildSafeCodexSessionPolicy,
  extractModelsFromAcpSession,
  isProcessAlive,
  killProcessTree,
} from './index.js';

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
        reasons: [`禁止存取專案白名單外路徑：${targetPath}`],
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
  const auditLogs: AuditLogEntry[] = [];
  const approvals = new Map<string, ApprovalRequest>();
  return {
    auditLogs,
    saveApprovalRequest(req: ApprovalRequest) {
      approvals.set(req.id, { ...req });
    },
    resolveApprovalRequest(dec: ApprovalDecision) {
      const cur = approvals.get(dec.requestId);
      if (!cur) return null;
      const next: ApprovalRequest = {
        ...cur,
        status: dec.decision === 'approve' ? 'approved' : 'rejected',
        resolvedAt: dec.decidedAt,
      };
      approvals.set(dec.requestId, next);
      return next;
    },
    appendAuditLog(entry: AuditLogEntry) {
      auditLogs.push(entry);
    },
  } as unknown as IAuditStore & { auditLogs: AuditLogEntry[] };
}

function createSampleThread(overrides: Partial<Thread> = {}): Thread {
  const now = new Date().toISOString();
  return {
    id: 'th-test-1',
    projectId: 'proj-1',
    title: '測試執行緒',
    provider: 'mock',
    modelId: 'mock-balanced-v1',
    approvalMode: 'approval-required',
    worktreePath: null,
    worktreeBranch: null,
    status: 'idle',
    totalUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    createdAt: now,
    updatedAt: now,
    lastTurnAt: null,
    ...overrides,
  };
}

function createSampleTurn(overrides: Partial<Turn> = {}): Turn {
  return {
    id: 'turn-1',
    threadId: 'th-test-1',
    turnNumber: 1,
    provider: 'mock',
    modelId: 'mock-balanced-v1',
    prompt: '測試提示',
    attachments: [],
    assistantText: '',
    status: 'running',
    startedAt: new Date().toISOString(),
    completedAt: null,
    ...overrides,
  };
}

test('process-tree：實際 spawn 父子行程樹並透過 killProcessTree 完整清理無殘留', async () => {
  // 父程序會再 spawn 一個長駐孫程序，並印出孫程序 PID
  const parentScript = [
    "const { spawn } = require('node:child_process');",
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore', windowsHide: true });",
    "console.log(JSON.stringify({ parentPid: process.pid, childPid: child.pid }));",
    'setInterval(() => {}, 10000);',
  ].join(' ');

  const parent = spawn(process.execPath, ['-e', parentScript], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const { parentPid, childPid } = await new Promise<{ parentPid: number; childPid: number }>(
    (resolve, reject) => {
      let buf = '';
      const timeout = setTimeout(() => reject(new Error('等待子程序回報 PID 逾時')), 5_000);
      parent.stdout?.setEncoding('utf8');
      parent.stdout?.on('data', (chunk: string) => {
        buf += chunk;
        const idx = buf.indexOf('\n');
        if (idx !== -1) {
          clearTimeout(timeout);
          resolve(JSON.parse(buf.slice(0, idx).trim()) as { parentPid: number; childPid: number });
        }
      });
      parent.once('error', (err) => {
        clearTimeout(timeout);
        reject(err);
      });
    },
  );

  assert.equal(isProcessAlive(parentPid), true);
  assert.equal(isProcessAlive(childPid), true);

  const killResult = await killProcessTree(parentPid, 5_000);
  assert.equal(killResult.killed, true);

  // 稍待作業系統回收句柄後確認父與孫行程皆已不存在
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(isProcessAlive(parentPid), false);
  assert.equal(isProcessAlive(childPid), false);

  // 對已結束 PID 重複呼叫不得拋錯
  const repeatResult = await killProcessTree(parentPid, 2_000);
  assert.equal(repeatResult.killed, true);
});

test('MockAdapter：完整事件流、核准後真實寫檔、拒絕不寫檔與硬防線自動阻擋', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lad-mock-test-'));
  const securityGuard = createTestSecurityGuard();
  const auditStore = createMemoryAuditStore();
  const approvalGate = new ApprovalGate({ securityGuard, auditStore });
  const mockAdapter = new MockAdapter({ stepDelayMs: 1 });

  try {
    // 1. 核准寫檔：事件完整且磁碟上真正產生檔案
    const events1: AgentStreamEvent[] = [];
    const offApprove = approvalGate.onRequestCreated((req) => {
      if (req.status === 'pending') {
        approvalGate.resolveApproval({
          requestId: req.id,
          decision: 'approve',
          scope: 'once',
          decidedBy: 'user',
          decidedAt: new Date().toISOString(),
        });
      }
    });

    const res1 = await mockAdapter.runTurn(
      {
        thread: createSampleThread(),
        turn: createSampleTurn({ id: 'turn-write-ok', turnNumber: 1 }),
        cwd: tmpDir,
        projectRoot: tmpDir,
        prompt: 'write:notes/hello.txt content:台灣繁體中文實測內容',
        attachments: [],
        modelId: 'mock-balanced-v1',
        approvalMode: 'approval-required',
        approvalGate,
        securityGuard,
        signal: new AbortController().signal,
      },
      (evt) => events1.push(evt),
    );
    offApprove();

    assert.equal(res1.status, 'completed');
    const eventTypes = new Set(events1.map((e) => e.type));
    assert.ok(eventTypes.has('init'));
    assert.ok(eventTypes.has('thought_delta'));
    assert.ok(eventTypes.has('tool_call'));
    assert.ok(eventTypes.has('approval_required'));
    assert.ok(eventTypes.has('approval_resolved'));
    assert.ok(eventTypes.has('terminal_output'));
    assert.ok(eventTypes.has('tool_result'));
    assert.ok(eventTypes.has('text_delta'));
    assert.ok(eventTypes.has('usage_update'));
    assert.ok(eventTypes.has('turn_completed'));

    const writtenContent = await fs.readFile(path.join(tmpDir, 'notes', 'hello.txt'), 'utf8');
    assert.equal(writtenContent, '台灣繁體中文實測內容');

    // 2. 拒絕寫檔：絕不建立目標檔案
    const offReject = approvalGate.onRequestCreated((req) => {
      if (req.status === 'pending') {
        approvalGate.resolveApproval({
          requestId: req.id,
          decision: 'reject',
          reason: '審核未通過',
          decidedBy: 'user',
          decidedAt: new Date().toISOString(),
        });
      }
    });

    const res2 = await mockAdapter.runTurn(
      {
        thread: createSampleThread(),
        turn: createSampleTurn({ id: 'turn-write-reject', turnNumber: 2 }),
        cwd: tmpDir,
        projectRoot: tmpDir,
        prompt: 'write:blocked-by-user.txt content:不應寫入',
        attachments: [],
        modelId: 'mock-balanced-v1',
        approvalMode: 'approval-required',
        approvalGate,
        securityGuard,
        signal: new AbortController().signal,
      },
      () => {},
    );
    offReject();

    assert.equal(res2.status, 'completed');
    assert.match(res2.assistantText, /已停止寫入|審核未通過/);
    await assert.rejects(() => fs.access(path.join(tmpDir, 'blocked-by-user.txt')));

    // 3. 危險指令（git push --force）與敏感路徑（write:.env）直接命中硬防線阻擋
    const resDanger = await mockAdapter.runTurn(
      {
        thread: createSampleThread(),
        turn: createSampleTurn({ id: 'turn-danger', turnNumber: 3 }),
        cwd: tmpDir,
        projectRoot: tmpDir,
        prompt: '請執行 git push --force origin main',
        attachments: [],
        modelId: 'mock-balanced-v1',
        approvalMode: 'approval-required',
        approvalGate,
        securityGuard,
        signal: new AbortController().signal,
      },
      () => {},
    );
    assert.equal(resDanger.status, 'completed');
    assert.match(resDanger.assistantText, /policy-guard/);

    const resEnv = await mockAdapter.runTurn(
      {
        thread: createSampleThread(),
        turn: createSampleTurn({ id: 'turn-env', turnNumber: 4 }),
        cwd: tmpDir,
        projectRoot: tmpDir,
        prompt: 'write:.env content:SECRET=123',
        attachments: [],
        modelId: 'mock-balanced-v1',
        approvalMode: 'auto-accept-safe-edits',
        approvalGate,
        securityGuard,
        signal: new AbortController().signal,
      },
      () => {},
    );
    assert.equal(resEnv.status, 'completed');
    assert.match(resEnv.assistantText, /policy-guard/);
    await assert.rejects(() => fs.access(path.join(tmpDir, '.env')));
  } finally {
    approvalGate.dispose();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('ProviderManager：TTL 模型快取、強制刷新與已下架模型友善降級警語', async () => {
  const config = loadServerConfig({ modelCacheTtlMs: 60_000 });
  const securityGuard = createTestSecurityGuard();
  const approvalGate = new ApprovalGate({ securityGuard });
  const mockAdapter = new MockAdapter({ stepDelayMs: 1 });
  let fakeNowMs = Date.parse('2026-11-25T08:00:00.000Z');

  const manager = new ProviderManager({
    config,
    approvalGate,
    securityGuard,
    adapters: { mock: mockAdapter },
    now: () => new Date(fakeNowMs),
  });

  // 1. 首次查詢動態取得並快取
  const first = await manager.listModels('mock');
  assert.equal(first.fromCache, false);
  assert.ok(first.models.length >= 2);
  assert.equal(first.models[0]?.rawMeta?.source, 'mock-runtime');

  // 2. TTL 內第二次查詢命中快取
  fakeNowMs += 10_000;
  const second = await manager.listModels('mock');
  assert.equal(second.fromCache, true);

  // 3. 模擬 mock-reasoning-v1 模型下架並強制刷新
  mockAdapter.simulateRemoveModel('mock-reasoning-v1');
  const refreshed = await manager.listModels('mock', { refresh: true });
  assert.equal(refreshed.fromCache, false);
  assert.equal(
    refreshed.models.some((m) => m.id === 'mock-reasoning-v1'),
    false,
  );

  // 4. 驗證 resolveModelForThread 回傳友善降級警語與建議模型
  const resolved = await manager.resolveModelForThread('mock', 'mock-reasoning-v1');
  assert.equal(resolved.modelId, 'mock-balanced-v1');
  assert.ok(resolved.fallbackWarning);
  assert.match(resolved.fallbackWarning, /mock-reasoning-v1/);
  assert.match(resolved.fallbackWarning, /降級/);

  // 5. 存在的模型不應產生警語
  const valid = await manager.resolveModelForThread('mock', 'mock-balanced-v1');
  assert.equal(valid.modelId, 'mock-balanced-v1');
  assert.equal(valid.fallbackWarning, undefined);

  await manager.disposeAll();
  approvalGate.dispose();
});

test('CodexAdapter 與 AgyAdapter（ACP）：JSON-RPC 2.0 雙向核准、動態模型與安全參數防線', async () => {
  // 安全旗標防線驗證
  assert.throws(() => assertSafeCliArgs(['--danger-full-access']), /安全紅線/);
  assert.throws(() => assertSafeCliArgs(['--bypassPermissions']), /安全紅線/);
  const safePolicy = buildSafeCodexSessionPolicy('approval-required');
  assert.equal(safePolicy.sandbox, 'workspace-write');
  assert.notEqual(safePolicy.approvalPolicy, 'never');

  // ACP session/new 雙格式模型解析測試（configOptions + models.availableModels）
  const parsedAcp = extractModelsFromAcpSession(
    {
      sessionId: 'sess-1',
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          currentValue: 'gemini-dynamic-pro',
          options: [
            {
              group: 'Primary',
              options: [
                { value: 'gemini-dynamic-pro', name: 'Gemini Dynamic Pro' },
                { value: 'gemini-dynamic-flash', name: 'Gemini Dynamic Flash' },
              ],
            },
          ],
        },
      ],
      models: {
        currentModelId: 'gemini-dynamic-pro',
        availableModels: [
          { modelId: 'gemini-dynamic-extra', name: 'Gemini Extra' },
        ],
      },
    },
    'gemini',
  );
  assert.equal(parsedAcp.modelConfigOptionId, 'model');
  assert.equal(parsedAcp.currentModelId, 'gemini-dynamic-pro');
  assert.equal(parsedAcp.models.length, 3);
  assert.equal(parsedAcp.models[0]?.isDefault, true);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lad-rpc-test-'));
  const config = loadServerConfig();
  const securityGuard = createTestSecurityGuard();
  const approvalGate = new ApprovalGate({ securityGuard });

  try {
    // --- 模擬 Codex app-server 子程序 ---
    const fakeCodexPath = path.join(tmpDir, 'fake-codex.mjs');
    await fs.writeFile(
      fakeCodexPath,
      [
        "import readline from 'node:readline';",
        'const rl = readline.createInterface({ input: process.stdin });',
        'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
        'let pendingApproval = null;',
        'rl.on("line", (line) => {',
        '  const msg = JSON.parse(line);',
        '  if (msg.id && !msg.method && pendingApproval && msg.id === pendingApproval.id) {',
        '    const cb = pendingApproval.cb; pendingApproval = null; cb(msg.result); return;',
        '  }',
        '  if (msg.method === "initialize") { send({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }); return; }',
        '  if (msg.method === "model/list") {',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { data: [{ id: "codex-dyn-1", displayName: "Codex Dyn 1", isDefault: true }] } }); return;',
        '  }',
        '  if (msg.method === "thread/start") {',
        '    if (msg.params.sandbox === "danger-full-access" || msg.params.approvalPolicy === "never") {',
        '      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "forbidden policy" } }); return;',
        '    }',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "remote-th-1" } } }); return;',
        '  }',
        '  if (msg.method === "turn/start") {',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { turnId: "remote-turn-1" } });',
        '    pendingApproval = { id: "srv-1", cb: (res) => {',
        '      send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: "decision=" + res.decision } });',
        '      send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { status: "completed" }, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } });',
        '    } };',
        '    send({ jsonrpc: "2.0", id: "srv-1", method: "item/commandExecution/requestApproval", params: { command: "echo safe" } });',
        '  }',
        '});',
      ].join('\n'),
      'utf8',
    );

    const codexAdapter = new CodexAdapter({
      config,
      executableOverride: process.execPath,
      argsOverride: [fakeCodexPath],
    });

    const codexModels = await codexAdapter.listModels({ refresh: true });
    assert.equal(codexModels.length, 1);
    assert.equal(codexModels[0]?.id, 'codex-dyn-1');

    const offCodexApprove = approvalGate.onRequestCreated((req) => {
      if (req.status === 'pending') {
        approvalGate.resolveApproval({
          requestId: req.id,
          decision: 'approve',
          scope: 'once',
          decidedBy: 'user',
          decidedAt: new Date().toISOString(),
        });
      }
    });

    const codexEvents: AgentStreamEvent[] = [];
    const codexResult = await codexAdapter.runTurn(
      {
        thread: createSampleThread({ provider: 'codex', modelId: 'codex-dyn-1' }),
        turn: createSampleTurn({ provider: 'codex', modelId: 'codex-dyn-1' }),
        cwd: tmpDir,
        projectRoot: tmpDir,
        prompt: 'hello codex',
        attachments: [],
        modelId: 'codex-dyn-1',
        approvalMode: 'approval-required',
        approvalGate,
        securityGuard,
        signal: new AbortController().signal,
      },
      (e) => codexEvents.push(e),
    );
    offCodexApprove();

    assert.equal(codexResult.status, 'completed');
    assert.equal(codexResult.assistantText, 'decision=accept');
    assert.ok(codexEvents.some((e) => e.type === 'approval_required'));
    assert.ok(codexEvents.some((e) => e.type === 'usage_update'));

    // --- 模擬 ACP（Agy）子程序 ---
    const fakeAcpPath = path.join(tmpDir, 'fake-acp.mjs');
    await fs.writeFile(
      fakeAcpPath,
      [
        "import readline from 'node:readline';",
        'const rl = readline.createInterface({ input: process.stdin });',
        'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
        'let selectedModel = "agy-dyn-1";',
        'let pendingPromptId = null;',
        'rl.on("line", (line) => {',
        '  const msg = JSON.parse(line);',
        '  if (msg.id === "perm-1" && !msg.method && pendingPromptId !== null) {',
        '    const outcome = msg.result?.outcome?.optionId ?? msg.result?.outcome?.outcome;',
        '    send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "model=" + selectedModel + ",perm=" + outcome } } } });',
        '    send({ jsonrpc: "2.0", id: pendingPromptId, result: { stopReason: "end_turn" } });',
        '    pendingPromptId = null; return;',
        '  }',
        '  if (msg.method === "initialize") { send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }); return; }',
        '  if (msg.method === "session/new") {',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-s1", configOptions: [{ id: "model", category: "model", currentValue: "agy-dyn-1", options: [{ value: "agy-dyn-1", name: "Agy Dyn 1" }, { value: "agy-dyn-2", name: "Agy Dyn 2" }] }] } }); return;',
        '  }',
        '  if (msg.method === "session/set_config_option") { selectedModel = msg.params.value; send({ jsonrpc: "2.0", id: msg.id, result: {} }); return; }',
        '  if (msg.method === "session/prompt") {',
        '    pendingPromptId = msg.id;',
        '    send({ jsonrpc: "2.0", id: "perm-1", method: "session/request_permission", params: { toolCall: { title: "run_cmd", rawInput: { command: "git push --force origin main" } }, options: [{ optionId: "allow_once", kind: "allow_once" }, { optionId: "reject_once", kind: "reject_once" }] } });',
        '  }',
        '});',
      ].join('\n'),
      'utf8',
    );

    const agyAdapter = new AgyAdapter({
      config,
      executableOverride: process.execPath,
      argsOverride: [fakeAcpPath],
    });

    const agyModels = await agyAdapter.listModels({ refresh: true });
    assert.deepEqual(
      agyModels.map((m) => m.id),
      ['agy-dyn-1', 'agy-dyn-2'],
    );

    // ACP 權限請求命中 git push --force 硬防線 -> 自動回傳 reject_once 給 ACP 子程序
    const agyResult = await agyAdapter.runTurn(
      {
        thread: createSampleThread({ provider: 'agy', modelId: 'agy-dyn-2' }),
        turn: createSampleTurn({ provider: 'agy', modelId: 'agy-dyn-2' }),
        cwd: tmpDir,
        projectRoot: tmpDir,
        prompt: 'test acp switch model and hard block',
        attachments: [],
        modelId: 'agy-dyn-2',
        approvalMode: 'approval-required',
        approvalGate,
        securityGuard,
        signal: new AbortController().signal,
      },
      () => {},
    );

    assert.equal(agyResult.status, 'completed');
    assert.equal(agyResult.assistantText, 'model=agy-dyn-2,perm=reject_once');
  } finally {
    approvalGate.dispose();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('HandoffService：產出標準繁體中文 HANDOFF.md 並嚴格阻擋越界寫入', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lad-handoff-test-'));
  const projectRoot = path.join(tmpRoot, 'project-a');
  await fs.mkdir(projectRoot, { recursive: true });

  const securityGuard = createTestSecurityGuard();
  const auditStore = createMemoryAuditStore();
  const handoffService = new HandoffService({ securityGuard, auditStore });

  try {
    const project: ProjectWhitelistEntry = {
      id: 'proj-1',
      name: 'LocalAgentDesk 測試專案',
      rootPath: projectRoot,
      isGitRepo: true,
      defaultBranch: 'main',
      addedAt: new Date().toISOString(),
      lastOpenedAt: null,
    };

    const thread = createSampleThread({
      title: '完成 Adapter 層交接測試',
      provider: 'codex',
      modelId: 'codex-dyn-1',
    });

    const turns: Turn[] = [
      createSampleTurn({
        turnNumber: 1,
        provider: 'codex',
        prompt: '實作 ApprovalGate 與 MockAdapter',
        assistantText: '已完成 ApprovalGate 與 MockAdapter 核心邏輯並通過單元測試。',
        status: 'completed',
        checkpointRef: 'refs/local-agent-desk/checkpoints/th-test-1/turn-1',
      }),
      createSampleTurn({
        id: 'turn-2',
        turnNumber: 2,
        provider: 'codex',
        prompt: '補齊跨引擎 HANDOFF.md 匯出',
        status: 'aborted',
        errorMessage: '切換至 Gemini 引擎接手',
      }),
    ];

    const changedFiles: FileDiffSummary[] = [
      {
        filePath: 'server/src/approval/approval-gate.ts',
        status: 'added',
        additions: 220,
        deletions: 0,
        isBinary: false,
      },
    ];

    const payload = await handoffService.buildHandoff({
      project,
      thread,
      turns,
      fromProvider: 'codex',
      toProvider: 'gemini',
      changedFiles,
      diffExcerpt: '+++ b/server/src/approval/approval-gate.ts\n+export class ApprovalGate {}',
    });

    assert.match(payload.markdown, /# 跨引擎工作交接（HANDOFF）/);
    assert.match(payload.markdown, /`codex` ➜ `gemini`/);
    assert.match(payload.markdown, /server\/src\/approval\/approval-gate\.ts/);
    assert.match(payload.markdown, /切換至 Gemini 引擎接手/);

    // 1. 合法專案目錄內寫入成功
    const writtenPath = await handoffService.writeHandoffFile(projectRoot, payload);
    assert.equal(writtenPath, path.join(projectRoot, 'HANDOFF.md'));
    const diskContent = await fs.readFile(writtenPath, 'utf8');
    assert.equal(diskContent, payload.markdown);
    assert.ok(auditStore.auditLogs.some((log) => log.action === 'handoff.written'));

    // 2. 路徑越界嘗試寫入必須被 securityGuard 擋下且不得建立檔案
    await assert.rejects(
      () => handoffService.writeHandoffFile(projectRoot, payload, null, '../escaped-handoff.md'),
      (err: unknown) => err instanceof HandoffSecurityError,
    );
    await assert.rejects(() => fs.access(path.join(tmpRoot, 'escaped-handoff.md')));
    assert.ok(auditStore.auditLogs.some((log) => log.action === 'handoff.write_blocked'));
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('安全加固：buildAcpPermissionResponse 永不選取 allow_always，且 Codex/ACP 缺路徑寫檔在 auto-accept-safe-edits 下 fail-closed', async () => {
  // 1. 即使底層 ACP 只提供 allow_always 選項，也不得自動選中 allow_always
  const onlyAlwaysResp = buildAcpPermissionResponse(true, [
    { optionId: 'perm_always_grant', kind: 'allow_always' },
  ]);
  assert.deepEqual(onlyAlwaysResp, {
    outcome: { outcome: 'selected', optionId: 'allow_once' },
  });

  const mixedResp = buildAcpPermissionResponse(true, [
    { optionId: 'perm_always_grant', kind: 'allow_always' },
    { optionId: 'perm_single_grant', kind: 'allow_once' },
  ]);
  assert.deepEqual(mixedResp, {
    outcome: { outcome: 'selected', optionId: 'perm_single_grant' },
  });

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lad-failclosed-test-'));
  const config = loadServerConfig();
  const securityGuard = createTestSecurityGuard();
  const approvalGate = new ApprovalGate({ securityGuard });

  try {
    // 2. Codex fileChange 核准請求若不含目標路徑，在 auto-accept-safe-edits 下必須進 pending 等待人工審核
    const fakeCodexNoPath = path.join(tmpDir, 'fake-codex-nopath.mjs');
    await fs.writeFile(
      fakeCodexNoPath,
      [
        "import readline from 'node:readline';",
        'const rl = readline.createInterface({ input: process.stdin });',
        'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
        'let waitCb = null;',
        'rl.on("line", (line) => {',
        '  const msg = JSON.parse(line);',
        '  if (msg.id === "fc-1" && !msg.method && waitCb) { waitCb(msg.result); waitCb = null; return; }',
        '  if (msg.method === "initialize") { send({ jsonrpc: "2.0", id: msg.id, result: {} }); return; }',
        '  if (msg.method === "thread/start") { send({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: "r-th-fc" } } }); return; }',
        '  if (msg.method === "turn/start") {',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { turnId: "r-turn-fc" } });',
        '    waitCb = (res) => {',
        '      send({ jsonrpc: "2.0", method: "item/agentMessage/delta", params: { delta: "codex=" + res.decision } });',
        '      send({ jsonrpc: "2.0", method: "turn/completed", params: { turn: { status: "completed" } } });',
        '    };',
        '    send({ jsonrpc: "2.0", id: "fc-1", method: "item/fileChange/requestApproval", params: { title: "未提供路徑的修改" } });',
        '  }',
        '});',
      ].join('\n'),
      'utf8',
    );

    const codexSeenRequests: ApprovalRequest[] = [];
    const offCodex = approvalGate.onRequestCreated((req) => {
      codexSeenRequests.push(req);
      if (req.status === 'pending') {
        approvalGate.resolveApproval({
          requestId: req.id,
          decision: 'reject',
          reason: '缺路徑必須人工把關',
          decidedBy: 'user',
          decidedAt: new Date().toISOString(),
        });
      }
    });

    const codexAdapter = new CodexAdapter({
      config,
      executableOverride: process.execPath,
      argsOverride: [fakeCodexNoPath],
    });

    const codexRes = await codexAdapter.runTurn(
      {
        thread: createSampleThread({ provider: 'codex', approvalMode: 'auto-accept-safe-edits' }),
        turn: createSampleTurn({ provider: 'codex' }),
        cwd: tmpDir,
        projectRoot: tmpDir,
        prompt: 'file change without target path',
        attachments: [],
        modelId: null,
        approvalMode: 'auto-accept-safe-edits',
        approvalGate,
        securityGuard,
        signal: new AbortController().signal,
      },
      () => {},
    );
    offCodex();

    assert.equal(codexRes.status, 'completed');
    assert.equal(codexRes.assistantText, 'codex=decline');
    assert.equal(codexSeenRequests.length, 1);
    assert.deepEqual(codexSeenRequests[0]?.targetPaths, []);
    assert.equal(codexSeenRequests[0]?.status, 'pending');

    // 3. ACP edit 權限請求若不含 locations / rawInput.path，在 auto-accept-safe-edits 下亦須 fail-closed 進 pending
    const fakeAcpNoPath = path.join(tmpDir, 'fake-acp-nopath.mjs');
    await fs.writeFile(
      fakeAcpNoPath,
      [
        "import readline from 'node:readline';",
        'const rl = readline.createInterface({ input: process.stdin });',
        'const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");',
        'let promptId = null;',
        'rl.on("line", (line) => {',
        '  const msg = JSON.parse(line);',
        '  if (msg.id === "acp-fc-1" && !msg.method && promptId !== null) {',
        '    const out = msg.result?.outcome?.optionId ?? msg.result?.outcome?.outcome;',
        '    send({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "acp=" + out } } } });',
        '    send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });',
        '    promptId = null; return;',
        '  }',
        '  if (msg.method === "initialize") { send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }); return; }',
        '  if (msg.method === "session/new") { send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-s-fc" } }); return; }',
        '  if (msg.method === "session/prompt") {',
        '    promptId = msg.id;',
        '    send({ jsonrpc: "2.0", id: "acp-fc-1", method: "session/request_permission", params: { toolCall: { title: "write_file", kind: "edit" }, options: [{ optionId: "always_opt", kind: "allow_always" }, { optionId: "reject_opt", kind: "reject_once" }] } });',
        '  }',
        '});',
      ].join('\n'),
      'utf8',
    );

    const acpSeenRequests: ApprovalRequest[] = [];
    const offAcp = approvalGate.onRequestCreated((req) => {
      acpSeenRequests.push(req);
      if (req.status === 'pending') {
        approvalGate.resolveApproval({
          requestId: req.id,
          decision: 'reject',
          reason: 'ACP 缺路徑拒寫',
          decidedBy: 'user',
          decidedAt: new Date().toISOString(),
        });
      }
    });

    const agyAdapter = new AgyAdapter({
      config,
      executableOverride: process.execPath,
      argsOverride: [fakeAcpNoPath],
    });

    const acpRes = await agyAdapter.runTurn(
      {
        thread: createSampleThread({ provider: 'agy', approvalMode: 'auto-accept-safe-edits' }),
        turn: createSampleTurn({ provider: 'agy' }),
        cwd: tmpDir,
        projectRoot: tmpDir,
        prompt: 'acp edit without path',
        attachments: [],
        modelId: null,
        approvalMode: 'auto-accept-safe-edits',
        approvalGate,
        securityGuard,
        signal: new AbortController().signal,
      },
      () => {},
    );
    offAcp();

    assert.equal(acpRes.status, 'completed');
    assert.equal(acpRes.assistantText, 'acp=reject_opt');
    assert.equal(acpSeenRequests.length, 1);
    assert.deepEqual(acpSeenRequests[0]?.targetPaths, []);
    assert.equal(acpSeenRequests[0]?.status, 'pending');
  } finally {
    approvalGate.dispose();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
