import path from 'node:path';
import type {
  AgentStreamEvent,
  ApprovalMode,
  DynamicModelInfo,
  ProviderHealthStatus,
  TokenUsage,
} from '@local-agent-desk/shared';
import type { ServerConfig } from '../config.js';
import type {
  IProviderAdapter,
  ProviderTurnContext,
  ProviderTurnResult,
} from '../contracts.js';
import {
  assertSafeCliArgs,
  classifyApprovalAction,
  composePromptWithContext,
  createStreamEventEmitter,
  isLikelyAuthError,
  probeCliVersion,
  resolveCliExecutable,
} from './cli-utils.js';
import {
  StdioJsonRpcClient,
  type JsonRpcIncomingRequest,
  type JsonRpcNotification,
} from './stdio-jsonrpc.js';

export interface CodexAdapterOptions {
  config: ServerConfig;
  /** 可覆寫可執行檔（主要供整合測試注入模擬 app-server） */
  executableOverride?: string;
  /** 可覆寫啟動參數（預設 ['app-server']） */
  argsOverride?: readonly string[];
  /** 模型探詢逾時毫秒數 */
  probeTimeoutMs?: number;
}

interface ActiveCodexRun {
  client: StdioJsonRpcClient;
  controller: AbortController;
  remoteThreadId?: string;
}

/** 嚴格禁止傳入 Codex 的高風險權限／沙盒設定值 */
const FORBIDDEN_CODEX_POLICIES = new Set([
  'danger-full-access',
  'full-access',
  'never',
  'bypasspermissions',
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * 解析 Codex `model/list` 回傳結構為統一的 DynamicModelInfo[]。
 * 嚴禁寫死任何靜態後備模型清單。
 */
export function parseCodexModelList(rawResult: unknown): DynamicModelInfo[] {
  const root = asRecord(rawResult);
  const items = Array.isArray(rawResult)
    ? rawResult
    : Array.isArray(root?.data)
      ? root.data
      : Array.isArray(root?.models)
        ? root.models
        : [];

  const seen = new Set<string>();
  const models: DynamicModelInfo[] = [];

  for (const item of items) {
    const rec = asRecord(item);
    if (!rec) {
      continue;
    }
    const id = asString(rec.id) ?? asString(rec.model) ?? asString(rec.slug);
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);

    const displayName = asString(rec.displayName) ?? asString(rec.name) ?? id;
    const description = asString(rec.description);
    const contextWindow =
      asNumber(rec.contextWindow) ?? asNumber(rec.context_window) ?? asNumber(rec.maxContextTokens);
    const isDefault =
      typeof rec.isDefault === 'boolean'
        ? rec.isDefault
        : typeof rec.default === 'boolean'
          ? rec.default
          : undefined;
    const deprecated =
      typeof rec.deprecated === 'boolean'
        ? rec.deprecated
        : typeof rec.hidden === 'boolean'
          ? rec.hidden
          : undefined;

    models.push({
      id,
      displayName,
      provider: 'codex',
      ...(description ? { description } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(typeof rec.supportsVision === 'boolean' ? { supportsVision: rec.supportsVision } : {}),
      ...(typeof rec.supportsReasoning === 'boolean'
        ? { supportsReasoning: rec.supportsReasoning }
        : Array.isArray(rec.supportedReasoningEfforts) && rec.supportedReasoningEfforts.length > 0
          ? { supportsReasoning: true }
          : {}),
      ...(isDefault !== undefined ? { isDefault } : {}),
      ...(deprecated !== undefined ? { deprecated } : {}),
      rawMeta: { ...rec, source: 'codex-app-server' },
    });
  }

  return models;
}

/**
 * 計算送給 Codex app-server 的安全核准與沙盒參數。
 * - 一般對話：回傳受控的 workspace-write + on-request/untrusted。
 * - 雙 AI 唯讀會議：強制降級為 read-only + untrusted，從底層 CLI 沙盒徹底禁止寫檔。
 * 絕不輸出 danger-full-access 或 full-access。
 */
export function buildSafeCodexSessionPolicy(
  approvalMode: ApprovalMode,
  readOnlyMeeting = false,
): {
  approvalPolicy: 'on-request' | 'untrusted';
  sandbox: 'workspace-write' | 'read-only';
} {
  // 即使在 auto-accept-safe-edits 模式，仍保持底層 CLI on-request 讓 ApprovalGate 統一審核
  const approvalPolicy =
    readOnlyMeeting || approvalMode === 'approval-required' ? 'untrusted' : 'on-request';
  const sandbox = readOnlyMeeting ? ('read-only' as const) : ('workspace-write' as const);

  if (
    FORBIDDEN_CODEX_POLICIES.has(approvalPolicy.toLowerCase()) ||
    FORBIDDEN_CODEX_POLICIES.has(sandbox.toLowerCase())
  ) {
    throw new Error('違反安全紅線：禁止傳遞 danger-full-access 或 full-access 給 Codex');
  }

  return { approvalPolicy, sandbox };
}

function extractPathsFromCodexParams(params: Record<string, unknown>, cwd: string): string[] {
  const paths: string[] = [];
  const candidates: unknown[] = [
    params.filePath,
    params.path,
    params.targetPath,
    params.paths,
    params.targetPaths,
    params.files,
  ];

  const fileChanges = params.fileChanges ?? params.changes;
  if (Array.isArray(fileChanges)) {
    for (const item of fileChanges) {
      const rec = asRecord(item);
      if (rec) {
        candidates.push(rec.path, rec.filePath, rec.targetPath);
      } else if (typeof item === 'string') {
        candidates.push(item);
      }
    }
  } else if (asRecord(fileChanges)) {
    for (const key of Object.keys(fileChanges as Record<string, unknown>)) {
      candidates.push(key);
    }
  }

  for (const entry of candidates) {
    if (typeof entry === 'string' && entry.trim().length > 0) {
      const resolved = path.isAbsolute(entry) ? entry : path.resolve(cwd, entry);
      if (!paths.includes(resolved)) {
        paths.push(resolved);
      }
    } else if (Array.isArray(entry)) {
      for (const nested of entry) {
        if (typeof nested === 'string' && nested.trim().length > 0) {
          const resolved = path.isAbsolute(nested) ? nested : path.resolve(cwd, nested);
          if (!paths.includes(resolved)) {
            paths.push(resolved);
          }
        }
      }
    }
  }

  return paths;
}

function extractCommandFromCodexParams(params: Record<string, unknown>): string | undefined {
  if (typeof params.command === 'string' && params.command.trim().length > 0) {
    return params.command.trim();
  }
  if (Array.isArray(params.command)) {
    const joined = params.command.map((part) => String(part)).join(' ').trim();
    return joined.length > 0 ? joined : undefined;
  }
  if (typeof params.parsedCmd === 'string' && params.parsedCmd.trim().length > 0) {
    return params.parsedCmd.trim();
  }
  return undefined;
}

function parseTokenUsage(raw: unknown): TokenUsage | undefined {
  const rec = asRecord(raw);
  if (!rec) {
    return undefined;
  }
  const nested =
    asRecord(rec.total) ??
    asRecord(rec.last) ??
    asRecord(rec.tokenUsage) ??
    asRecord(rec.usage) ??
    rec;
  const inputTokens =
    asNumber(nested.inputTokens) ?? asNumber(nested.input_tokens) ?? asNumber(nested.promptTokens);
  const outputTokens =
    asNumber(nested.outputTokens) ??
    asNumber(nested.output_tokens) ??
    asNumber(nested.completionTokens);
  if (inputTokens === undefined && outputTokens === undefined) {
    return undefined;
  }
  const inVal = inputTokens ?? 0;
  const outVal = outputTokens ?? 0;
  const totalTokens =
    asNumber(nested.totalTokens) ?? asNumber(nested.total_tokens) ?? inVal + outVal;
  const cachedInputTokens =
    asNumber(nested.cachedInputTokens) ?? asNumber(nested.cached_input_tokens);
  const reasoningTokens =
    asNumber(nested.reasoningTokens) ??
    asNumber(nested.reasoning_output_tokens) ??
    asNumber(nested.reasoning_tokens);
  return {
    inputTokens: inVal,
    outputTokens: outVal,
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    totalTokens,
  };
}

/**
 * OpenAI Codex CLI Adapter（透過 `codex app-server` stdio JSON-RPC 2.0 雙向通訊）。
 */
export class CodexAdapter implements IProviderAdapter {
  readonly providerId = 'codex' as const;
  readonly transport = 'codex-app-server' as const;

  private readonly config: ServerConfig;
  private executableName: string;
  private readonly launchArgs: readonly string[];
  private readonly probeTimeoutMs: number;
  private readonly activeRuns = new Map<string, ActiveCodexRun>();

  constructor(options: CodexAdapterOptions) {
    this.config = options.config;
    this.executableName = options.executableOverride ?? options.config.cliExecutables.codex;
    this.launchArgs = options.argsOverride ?? ['app-server'];
    this.probeTimeoutMs = options.probeTimeoutMs ?? 12_000;
    assertSafeCliArgs(this.launchArgs);
  }

  setExecutable(executableName: string): void {
    this.executableName = executableName.trim() || this.config.cliExecutables.codex;
  }

  async checkHealth(signal?: AbortSignal): Promise<ProviderHealthStatus> {
    const startedAt = Date.now();
    const checkedAt = new Date().toISOString();
    const executablePath = await resolveCliExecutable(this.executableName, signal);

    if (!executablePath) {
      return {
        provider: this.providerId,
        transport: this.transport,
        status: 'not-installed',
        executablePath: null,
        version: null,
        authenticated: false,
        models: [],
        checkedAt,
        latencyMs: Date.now() - startedAt,
        errorMessage: `找不到 Codex CLI 可執行檔（${this.executableName}）`,
        remediationHint: '請先於本機安裝 OpenAI Codex CLI 並確認已加入 PATH，再重新執行健康檢查。',
      };
    }

    const versionProbe = await probeCliVersion(executablePath, ['--version'], 5_000, signal);

    try {
      const models = await this.listModels({ refresh: true, signal });
      return {
        provider: this.providerId,
        transport: this.transport,
        status: 'ready',
        executablePath,
        version: versionProbe.version,
        authenticated: true,
        models,
        checkedAt: new Date().toISOString(),
        latencyMs: Date.now() - startedAt,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const authFailed = isLikelyAuthError(message);
      return {
        provider: this.providerId,
        transport: this.transport,
        status: authFailed ? 'not-authenticated' : 'error',
        executablePath,
        version: versionProbe.version,
        authenticated: false,
        models: [],
        checkedAt: new Date().toISOString(),
        latencyMs: Date.now() - startedAt,
        errorMessage: message,
        remediationHint: authFailed
          ? '請於本機終端機執行 `codex login` 完成登入認證後，再重新檢查。'
          : '請確認本機 Codex CLI 版本支援 `codex app-server` 且可正常啟動。',
      };
    }
  }

  async listModels(options?: {
    refresh?: boolean;
    signal?: AbortSignal;
  }): Promise<DynamicModelInfo[]> {
    const executablePath = await resolveCliExecutable(this.executableName, options?.signal);
    if (!executablePath) {
      throw new Error(`找不到 Codex CLI 可執行檔（${this.executableName}）`);
    }

    const client = new StdioJsonRpcClient({
      command: executablePath,
      args: this.launchArgs,
      requestTimeoutMs: this.probeTimeoutMs,
      killTimeoutMs: this.config.processKillTimeoutMs,
    });

    try {
      await client.start();
      await client.sendRequest(
        'initialize',
        {
          clientInfo: {
            name: 'local-agent-desk',
            version: this.config.version,
          },
        },
        { timeoutMs: this.probeTimeoutMs, signal: options?.signal },
      );
      client.sendNotification('initialized', {});

      const rawResult = await client.sendRequest(
        'model/list',
        {},
        { timeoutMs: this.probeTimeoutMs, signal: options?.signal },
      );

      return parseCodexModelList(rawResult);
    } finally {
      await client.close(this.config.processKillTimeoutMs);
    }
  }

  async runTurn(
    context: ProviderTurnContext,
    onEvent: (event: AgentStreamEvent) => void,
  ): Promise<ProviderTurnResult> {
    const startedAt = Date.now();
    const emit = createStreamEventEmitter(
      {
        threadId: context.thread.id,
        turnId: context.turn.id,
        provider: this.providerId,
      },
      onEvent,
    );

    const executablePath = await resolveCliExecutable(this.executableName, context.signal);
    if (!executablePath) {
      const errorMessage = `找不到 Codex CLI 可執行檔（${this.executableName}）`;
      emit<'error'>({
        type: 'error',
        code: 'CLI_NOT_FOUND',
        message: errorMessage,
        recoverable: false,
      });
      const durationMs = Date.now() - startedAt;
      emit<'turn_completed'>({
        type: 'turn_completed',
        status: 'failed',
        durationMs,
      });
      return { status: 'failed', assistantText: '', errorMessage, durationMs };
    }

    const controller = new AbortController();
    const onExternalAbort = () => controller.abort(context.signal.reason ?? '外部中斷執行緒');
    if (context.signal.aborted) {
      onExternalAbort();
    } else {
      context.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const client = new StdioJsonRpcClient({
      command: executablePath,
      args: this.launchArgs,
      cwd: context.cwd,
      requestTimeoutMs: 60_000,
      killTimeoutMs: this.config.processKillTimeoutMs,
    });

    const activeRun: ActiveCodexRun = { client, controller };
    this.activeRuns.set(context.thread.id, activeRun);

    let assistantText = '';
    let thoughtText = '';
    let latestUsage: TokenUsage | undefined;
    let turnDoneResolve!: (outcome: { status: 'completed' | 'aborted' | 'failed'; errorMessage?: string }) => void;
    let turnSettled = false;

    const settleTurn = (outcome: {
      status: 'completed' | 'aborted' | 'failed';
      errorMessage?: string;
    }) => {
      if (turnSettled) {
        return;
      }
      turnSettled = true;
      turnDoneResolve(outcome);
    };

    const turnDonePromise = new Promise<{
      status: 'completed' | 'aborted' | 'failed';
      errorMessage?: string;
    }>((resolve) => {
      turnDoneResolve = resolve;
    });

    const onInternalAbort = () => {
      if (activeRun.remoteThreadId && client.isRunning) {
        client.sendNotification('turn/interrupt', { threadId: activeRun.remoteThreadId });
      }
      settleTurn({ status: 'aborted', errorMessage: '使用者已中斷執行緒' });
      void client.close(this.config.processKillTimeoutMs);
    };
    controller.signal.addEventListener('abort', onInternalAbort, { once: true });

    try {
      await client.start();

      // 監聽 stderr 並以 terminal_output 事件回傳
      client.onStderr((chunk) => {
        if (chunk.length > 0) {
          emit<'terminal_output'>({
            type: 'terminal_output',
            stream: 'stderr',
            chunk,
          });
        }
      });

      // 雙向接收 Codex 主動發起的核准請求，全部轉交 IApprovalGate
      client.onRequest(async (req: JsonRpcIncomingRequest) => {
        return await this.handleIncomingApprovalRequest(req, context, controller.signal, emit);
      });

      // 轉換 Codex 通知事件為統一 AgentStreamEvent
      client.onNotification((notification: JsonRpcNotification) => {
        const method = notification.method;
        const params = asRecord(notification.params) ?? {};

        if (
          method === 'item/agentMessage/delta' ||
          method === 'codex/event/agent_message_delta' ||
          method === 'agentMessage/delta'
        ) {
          const delta =
            asString(params.delta) ?? asString(params.text) ?? asString(params.content) ?? '';
          if (delta.length > 0) {
            assistantText += delta;
            emit<'text_delta'>({ type: 'text_delta', delta });
          }
          return;
        }

        if (
          method === 'item/reasoning/summaryTextDelta' ||
          method === 'item/reasoning/textDelta' ||
          method === 'codex/event/agent_reasoning_delta'
        ) {
          const delta = asString(params.delta) ?? asString(params.text) ?? '';
          if (delta.length > 0) {
            thoughtText += delta;
            emit<'thought_delta'>({ type: 'thought_delta', delta });
          }
          return;
        }

        if (
          method === 'item/commandExecution/outputDelta' ||
          method === 'codex/event/exec_command_output_delta'
        ) {
          const chunk = asString(params.delta) ?? asString(params.output) ?? '';
          if (chunk.length > 0) {
            emit<'terminal_output'>({
              type: 'terminal_output',
              stream: params.stream === 'stderr' ? 'stderr' : 'stdout',
              chunk,
              ...(asString(params.command) ? { command: asString(params.command) } : {}),
            });
          }
          return;
        }

        if (method === 'item/started') {
          const item = asRecord(params.item) ?? params;
          const itemType = asString(item.type) ?? 'tool';
          if (itemType !== 'agentMessage' && itemType !== 'reasoning' && itemType !== 'userMessage') {
            const callId = asString(item.id) ?? `call_${Date.now()}`;
            const command = extractCommandFromCodexParams(item);
            const targetPaths = extractPathsFromCodexParams(item, context.cwd);
            emit<'tool_call'>({
              type: 'tool_call',
              callId,
              toolName: asString(item.toolName) ?? asString(item.name) ?? itemType,
              args: item,
              ...(targetPaths.length > 0 ? { targetPaths } : {}),
              ...(command ? { command } : {}),
            });
          }
          return;
        }

        if (method === 'item/completed') {
          const item = asRecord(params.item) ?? params;
          const itemType = asString(item.type) ?? '';
          if (itemType === 'agentMessage') {
            const fullText = asString(item.text);
            if (fullText && assistantText.length === 0) {
              assistantText = fullText;
              emit<'text_delta'>({ type: 'text_delta', delta: fullText });
            }
          } else if (itemType !== 'reasoning' && itemType !== 'userMessage' && itemType.length > 0) {
            const callId = asString(item.id) ?? `call_${Date.now()}`;
            const failed = item.status === 'failed' || Boolean(item.error);
            emit<'tool_result'>({
              type: 'tool_result',
              callId,
              toolName: asString(item.toolName) ?? asString(item.name) ?? itemType,
              success: !failed,
              output:
                asString(item.aggregatedOutput) ??
                asString(item.output) ??
                JSON.stringify(item.result ?? ''),
              ...(failed ? { error: asString(item.error) ?? '工具執行失敗' } : {}),
            });
          }
          return;
        }

        if (method === 'thread/tokenUsage/updated' || method === 'turn/usage') {
          const usage = parseTokenUsage(params);
          if (usage) {
            latestUsage = usage;
            emit<'usage_update'>({ type: 'usage_update', usage });
          }
          return;
        }

        if (method === 'error' || method === 'turn/error') {
          const errMsg =
            asString(params.message) ??
            asString(asRecord(params.error)?.message) ??
            'Codex 回報執行錯誤';
          emit<'error'>({
            type: 'error',
            code: asString(params.code) ?? 'CODEX_ERROR',
            message: errMsg,
            recoverable: false,
            details: params,
          });
          if (method === 'turn/error') {
            settleTurn({ status: 'failed', errorMessage: errMsg });
          }
          return;
        }

        if (method === 'turn/completed' || method === 'codex/event/task_complete') {
          const usage = parseTokenUsage(params.usage ?? params);
          if (usage) {
            latestUsage = usage;
            emit<'usage_update'>({ type: 'usage_update', usage });
          }
          const turnObj = asRecord(params.turn);
          const turnStatus = asString(turnObj?.status) ?? asString(params.status);
          if (turnStatus === 'interrupted' || turnStatus === 'aborted') {
            settleTurn({ status: 'aborted' });
          } else if (turnStatus === 'failed') {
            const errMsg =
              asString(asRecord(turnObj?.error)?.message) ??
              asString(params.error) ??
              'Codex 回合執行失敗';
            settleTurn({ status: 'failed', errorMessage: errMsg });
          } else {
            settleTurn({ status: 'completed' });
          }
        }
      });

      client.onExit(({ code }) => {
        if (!turnSettled) {
          if (controller.signal.aborted) {
            settleTurn({ status: 'aborted', errorMessage: '使用者已中斷執行緒' });
          } else {
            settleTurn({
              status: code === 0 ? 'completed' : 'failed',
              ...(code !== 0
                ? {
                    errorMessage: `Codex 子程序異常結束（exit code=${String(code)}）`,
                  }
                : {}),
            });
          }
        }
      });

      await client.sendRequest(
        'initialize',
        {
          clientInfo: {
            name: 'local-agent-desk',
            version: this.config.version,
          },
        },
        { signal: controller.signal },
      );
      client.sendNotification('initialized', {});

      const policy = buildSafeCodexSessionPolicy(
        context.approvalMode,
        context.readOnlyMeeting === true,
      );
      const threadStartResult = asRecord(
        await client.sendRequest(
          'thread/start',
          {
            cwd: context.cwd,
            approvalPolicy: policy.approvalPolicy,
            sandbox: policy.sandbox,
            ...(context.modelId ? { model: context.modelId } : {}),
          },
          { signal: controller.signal },
        ),
      );

      const remoteThreadId =
        asString(asRecord(threadStartResult?.thread)?.id) ??
        asString(threadStartResult?.threadId) ??
        asString(threadStartResult?.id) ??
        context.thread.id;
      activeRun.remoteThreadId = remoteThreadId;

      emit<'init'>({
        type: 'init',
        sessionId: remoteThreadId,
        modelId: context.modelId,
        cwd: context.cwd,
        approvalMode: context.approvalMode,
      });

      const effectivePrompt = composePromptWithContext(
        context.prompt,
        context.handoffContext,
        context.attachments,
        context.memoryContext,
      );

      await client.sendRequest(
        'turn/start',
        {
          threadId: remoteThreadId,
          input: [{ type: 'text', text: effectivePrompt }],
          ...(context.modelId ? { model: context.modelId } : {}),
        },
        { signal: controller.signal },
      );

      const outcome = await turnDonePromise;
      const durationMs = Date.now() - startedAt;

      emit<'turn_completed'>({
        type: 'turn_completed',
        status: outcome.status,
        ...(assistantText ? { finalText: assistantText } : {}),
        ...(latestUsage ? { usage: latestUsage } : {}),
        durationMs,
      });

      return {
        status: outcome.status,
        assistantText,
        ...(thoughtText ? { thoughtText } : {}),
        ...(latestUsage ? { usage: latestUsage } : {}),
        ...(outcome.errorMessage ? { errorMessage: outcome.errorMessage } : {}),
        durationMs,
      };
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const status = controller.signal.aborted ? 'aborted' : 'failed';
      const errorMessage = err instanceof Error ? err.message : String(err);

      if (status === 'failed') {
        emit<'error'>({
          type: 'error',
          code: 'CODEX_RUNTIME_ERROR',
          message: errorMessage,
          recoverable: false,
        });
      }
      emit<'turn_completed'>({
        type: 'turn_completed',
        status,
        ...(assistantText ? { finalText: assistantText } : {}),
        ...(latestUsage ? { usage: latestUsage } : {}),
        durationMs,
      });

      return {
        status,
        assistantText,
        ...(thoughtText ? { thoughtText } : {}),
        ...(latestUsage ? { usage: latestUsage } : {}),
        errorMessage,
        durationMs,
      };
    } finally {
      context.signal.removeEventListener('abort', onExternalAbort);
      controller.signal.removeEventListener('abort', onInternalAbort);
      this.activeRuns.delete(context.thread.id);
      await client.close(this.config.processKillTimeoutMs);
    }
  }

  async abortThread(threadId: string): Promise<{ aborted: boolean; killedPids: number[] }> {
    const active = this.activeRuns.get(threadId);
    if (!active) {
      return { aborted: false, killedPids: [] };
    }
    this.activeRuns.delete(threadId);
    active.controller.abort('執行緒已強制中斷');
    const result = await active.client.close(this.config.processKillTimeoutMs);
    return {
      aborted: true,
      killedPids: result.pids,
    };
  }

  async dispose(): Promise<void> {
    const threadIds = [...this.activeRuns.keys()];
    await Promise.all(threadIds.map((id) => this.abortThread(id)));
  }

  private async handleIncomingApprovalRequest(
    req: JsonRpcIncomingRequest,
    context: ProviderTurnContext,
    signal: AbortSignal,
    emit: ReturnType<typeof createStreamEventEmitter>,
  ): Promise<Record<string, unknown>> {
    const params = asRecord(req.params) ?? {};
    const command = extractCommandFromCodexParams(params);
    const targetPaths = extractPathsFromCodexParams(params, context.cwd);
    const isFileChange =
      req.method.toLowerCase().includes('filechange') ||
      req.method.toLowerCase().includes('patch');
    const actionType = isFileChange
      ? 'file_write'
      : classifyApprovalAction({
          toolName: req.method,
          command,
        });

    const diffPreview = asString(params.diff) ?? asString(params.patch);
    const title =
      asString(params.title) ??
      (command ? `Codex 請求執行指令：${command}` : `Codex 請求執行工具：${req.method}`);
    const description =
      asString(params.reason) ??
      asString(params.description) ??
      (command
        ? `Codex 代理請求於工作目錄執行指令：${command}`
        : `Codex 代理請求執行 ${actionType} 操作`);

    // 暫時註冊一次監聽以將核准請求與決議同步回串流事件
    const offCreated = context.approvalGate.onRequestCreated((approvalReq) => {
      if (approvalReq.threadId === context.thread.id && approvalReq.turnId === context.turn.id) {
        emit<'approval_required'>({ type: 'approval_required', request: approvalReq });
      }
    });

    try {
      const decision = await context.approvalGate.requestApproval(
        {
          threadId: context.thread.id,
          turnId: context.turn.id,
          provider: this.providerId,
          actionType,
          title,
          description,
          ...(command ? { command } : {}),
          // 解析不到目標路徑時維持空陣列，讓 ApprovalGate fail-closed 強制進入人工核准
          targetPaths,
          ...(diffPreview ? { diffPreview } : {}),
          projectRoot: context.projectRoot,
          allowedWorktreeRoot: context.thread.worktreePath,
          approvalMode: context.approvalMode,
          rawRequest: { method: req.method, ...params },
        },
        signal,
      );

      emit<'approval_resolved'>({ type: 'approval_resolved', decision });

      return {
        decision: decision.decision === 'approve' ? 'accept' : 'decline',
        approved: decision.decision === 'approve',
        ...(decision.reason ? { reason: decision.reason } : {}),
      };
    } finally {
      offCreated();
    }
  }
}
