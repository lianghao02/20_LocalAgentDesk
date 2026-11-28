import path from 'node:path';
import type {
  AgentStreamEvent,
  DynamicModelInfo,
  ProviderHealthStatus,
  ProviderId,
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
  JsonRpcProtocolError,
  StdioJsonRpcClient,
  type JsonRpcIncomingRequest,
  type JsonRpcNotification,
} from './stdio-jsonrpc.js';

export interface BaseAcpAdapterOptions {
  providerId: Exclude<ProviderId, 'codex' | 'mock'>;
  config: ServerConfig;
  executableName: string;
  launchArgs: readonly string[];
  loginHint: string;
  probeTimeoutMs?: number;
}

interface ActiveAcpRun {
  client: StdioJsonRpcClient;
  controller: AbortController;
  sessionId?: string;
}

export interface ParsedAcpSessionModels {
  models: DynamicModelInfo[];
  modelConfigOptionId: string | null;
  currentModelId: string | null;
}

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
 * 自 ACP `session/new` 回應中動態解析模型清單。
 * 同時相容 `configOptions`（含群組化 options）與 `models.availableModels` / `availableModels`。
 * 嚴禁寫死靜態模型清單。
 */
export function extractModelsFromAcpSession(
  sessionResult: unknown,
  providerId: ProviderId,
): ParsedAcpSessionModels {
  const root = asRecord(sessionResult);
  if (!root) {
    return { models: [], modelConfigOptionId: null, currentModelId: null };
  }

  const seen = new Set<string>();
  const models: DynamicModelInfo[] = [];
  let modelConfigOptionId: string | null = null;
  let currentModelId: string | null = null;

  const pushModel = (
    id: string | undefined,
    displayName: string | undefined,
    description: string | undefined,
    isDefault: boolean,
    rawMeta: Record<string, unknown>,
  ) => {
    if (!id || seen.has(id)) {
      return;
    }
    seen.add(id);
    models.push({
      id,
      displayName: displayName ?? id,
      provider: providerId,
      ...(description ? { description } : {}),
      ...(isDefault ? { isDefault: true } : {}),
      rawMeta: { ...rawMeta, source: 'acp-session-new' },
    });
  };

  // 1. 解析標準 ACP configOptions（category === 'model' 或 id/name 含 model）
  if (Array.isArray(root.configOptions)) {
    for (const option of root.configOptions) {
      const optRec = asRecord(option);
      if (!optRec) {
        continue;
      }
      const category = asString(optRec.category)?.toLowerCase();
      const optId = asString(optRec.id);
      const optName = asString(optRec.name)?.toLowerCase() ?? '';
      const isModelConfig =
        category === 'model' ||
        optId?.toLowerCase() === 'model' ||
        optName.includes('model');
      if (!isModelConfig) {
        continue;
      }

      if (!modelConfigOptionId && optId) {
        modelConfigOptionId = optId;
      }
      const currentValue = asString(optRec.currentValue) ?? asString(optRec.value);
      if (!currentModelId && currentValue) {
        currentModelId = currentValue;
      }

      const rawChoices = Array.isArray(optRec.options) ? optRec.options : [];
      for (const choice of rawChoices) {
        const choiceRec = asRecord(choice);
        if (!choiceRec) {
          continue;
        }
        // 支援群組化選項 { group, options: [...] }
        if (Array.isArray(choiceRec.options)) {
          const groupLabel = asString(choiceRec.name) ?? asString(choiceRec.group);
          for (const sub of choiceRec.options) {
            const subRec = asRecord(sub);
            if (!subRec) {
              continue;
            }
            const id = asString(subRec.value) ?? asString(subRec.id);
            pushModel(
              id,
              asString(subRec.name) ?? asString(subRec.label) ?? id,
              asString(subRec.description),
              Boolean(id && currentValue && id === currentValue),
              { ...subRec, ...(groupLabel ? { group: groupLabel } : {}) },
            );
          }
        } else {
          const id = asString(choiceRec.value) ?? asString(choiceRec.id);
          pushModel(
            id,
            asString(choiceRec.name) ?? asString(choiceRec.label) ?? id,
            asString(choiceRec.description),
            Boolean(id && currentValue && id === currentValue),
            choiceRec,
          );
        }
      }
    }
  }

  // 2. 解析 ACP models metadata（sessionResult.models.availableModels / currentModelId）
  const modelsSection = asRecord(root.models);
  const currentFromMeta =
    asString(modelsSection?.currentModelId) ?? asString(root.currentModelId);
  if (!currentModelId && currentFromMeta) {
    currentModelId = currentFromMeta;
  }

  const availableList = Array.isArray(modelsSection?.availableModels)
    ? modelsSection.availableModels
    : Array.isArray(root.availableModels)
      ? root.availableModels
      : Array.isArray(root.models)
        ? root.models
        : [];

  for (const entry of availableList) {
    if (typeof entry === 'string') {
      pushModel(entry, entry, undefined, entry === currentModelId, { id: entry });
      continue;
    }
    const rec = asRecord(entry);
    if (!rec) {
      continue;
    }
    const id = asString(rec.modelId) ?? asString(rec.id) ?? asString(rec.value);
    pushModel(
      id,
      asString(rec.name) ?? asString(rec.displayName) ?? id,
      asString(rec.description),
      Boolean(id && currentModelId && id === currentModelId),
      rec,
    );
  }

  return {
    models,
    modelConfigOptionId,
    currentModelId,
  };
}

function extractAcpTextChunk(update: Record<string, unknown>): string {
  const content = asRecord(update.content);
  if (content && typeof content.text === 'string') {
    return content.text;
  }
  if (typeof update.text === 'string') {
    return update.text;
  }
  if (typeof update.delta === 'string') {
    return update.delta;
  }
  return '';
}

function normalizeAcpRawPath(raw: string): string {
  let cleaned = raw.trim();
  if (cleaned.startsWith('file:///')) {
    cleaned = decodeURIComponent(cleaned.slice('file:///'.length));
  }
  // Windows 下部分 ACP 工具會回傳 "/D:/Development/..." 形式，需去掉磁碟代號前的多餘斜線
  if (/^\/[A-Za-z]:[\\/]/.test(cleaned)) {
    cleaned = cleaned.slice(1);
  }
  return cleaned;
}

function extractAcpTargetPaths(toolCall: Record<string, unknown>, cwd: string): string[] {
  const paths: string[] = [];
  const pushPath = (raw: unknown) => {
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      return;
    }
    const normalized = normalizeAcpRawPath(raw);
    const resolved = path.isAbsolute(normalized) ? path.resolve(normalized) : path.resolve(cwd, normalized);
    if (!paths.includes(resolved)) {
      paths.push(resolved);
    }
  };

  if (Array.isArray(toolCall.locations)) {
    for (const loc of toolCall.locations) {
      const rec = asRecord(loc);
      if (rec) {
        pushPath(rec.path ?? rec.uri);
      } else if (typeof loc === 'string') {
        pushPath(loc);
      }
    }
  }

  const rawInput = asRecord(toolCall.rawInput) ?? asRecord(toolCall.args);
  if (rawInput) {
    pushPath(rawInput.path);
    pushPath(rawInput.Path);
    pushPath(rawInput.filePath);
    pushPath(rawInput.targetPath);
    pushPath(rawInput.AbsolutePath);
    pushPath(rawInput.DirectoryPath);
    pushPath(rawInput.SearchDirectory);
    pushPath(rawInput.SearchPath);
    if (Array.isArray(rawInput.paths)) {
      for (const p of rawInput.paths) {
        pushPath(p);
      }
    }
  }

  return paths;
}

const PURE_READ_TOOL_NAMES = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'list_dir',
  'find_by_name',
  'grep_search',
  'search',
]);

/**
 * 判斷 ACP `session/request_permission` 是否為「純唯讀查閱」工具呼叫（無指令、無寫入／刪除／執行關鍵字）。
 * 僅用於唯讀會議模式放行白名單內的非敏感檔案讀取，絕不放行 Shell 或任何寫入動作。
 */
export function isPureAcpReadRequest(
  toolCall: Record<string, unknown>,
  command?: string,
): boolean {
  if (command && command.trim().length > 0) {
    return false;
  }
  const kind = (asString(toolCall.kind) ?? '').toLowerCase();
  const toolName = (asString(toolCall.name) ?? '').toLowerCase();
  const title = (asString(toolCall.title) ?? '').toLowerCase();
  const mutatingPattern = /\b(write|edit|patch|delete|remove|unlink|create|modify|save|replace|apply|move|rename|exec|shell|terminal|run|bash|powershell|cmd)\b/;

  if (mutatingPattern.test(kind) || mutatingPattern.test(toolName)) {
    return false;
  }
  if (kind === 'read' || kind === 'search') {
    return true;
  }
  if (PURE_READ_TOOL_NAMES.has(toolName)) {
    return true;
  }
  if (/^(file|read|list|search|grep)\b/.test(title) && !mutatingPattern.test(title)) {
    return true;
  }
  return false;
}

function extractAcpCommand(toolCall: Record<string, unknown>): string | undefined {
  const rawInput = asRecord(toolCall.rawInput);
  if (rawInput) {
    if (typeof rawInput.command === 'string' && rawInput.command.trim().length > 0) {
      return rawInput.command.trim();
    }
    if (typeof rawInput.cmd === 'string' && rawInput.cmd.trim().length > 0) {
      return rawInput.cmd.trim();
    }
  }
  if (typeof toolCall.command === 'string' && toolCall.command.trim().length > 0) {
    return toolCall.command.trim();
  }
  return undefined;
}

function parseAcpUsage(raw: unknown): TokenUsage | undefined {
  const rec = asRecord(raw);
  if (!rec) {
    return undefined;
  }
  const inputTokens =
    asNumber(rec.inputTokens) ?? asNumber(rec.input_tokens) ?? asNumber(rec.promptTokens);
  const outputTokens =
    asNumber(rec.outputTokens) ?? asNumber(rec.output_tokens) ?? asNumber(rec.completionTokens);
  if (inputTokens === undefined && outputTokens === undefined) {
    return undefined;
  }
  const inVal = inputTokens ?? 0;
  const outVal = outputTokens ?? 0;
  return {
    inputTokens: inVal,
    outputTokens: outVal,
    totalTokens: asNumber(rec.totalTokens) ?? asNumber(rec.total_tokens) ?? inVal + outVal,
  };
}

/**
 * 選擇 ACP `session/request_permission` 回應選項。
 * 核准時只挑 `allow_once`（永不自動選 `allow_always` 以確保每次高風險操作皆經 ApprovalGate 審查）。
 */
export function buildAcpPermissionResponse(
  approved: boolean,
  rawOptions: unknown,
): Record<string, unknown> {
  const options = Array.isArray(rawOptions)
    ? rawOptions.map((o) => asRecord(o)).filter((o): o is Record<string, unknown> => o !== null)
    : [];

  if (approved) {
    const isAllowAlways = (o: Record<string, unknown>): boolean => {
      const kind = asString(o.kind)?.toLowerCase() ?? '';
      const optId = (asString(o.optionId) ?? asString(o.id) ?? '').toLowerCase();
      return kind === 'allow_always' || optId.includes('allow_always');
    };

    const allowOnce =
      options.find((o) => asString(o.kind) === 'allow_once') ??
      options.find(
        (o) => !isAllowAlways(o) && asString(o.optionId)?.toLowerCase().includes('allow_once'),
      ) ??
      options.find(
        (o) => !isAllowAlways(o) && asString(o.kind)?.toLowerCase().startsWith('allow'),
      );

    const optionId = asString(allowOnce?.optionId) ?? asString(allowOnce?.id);
    if (optionId) {
      return { outcome: { outcome: 'selected', optionId } };
    }
    return { outcome: { outcome: 'selected', optionId: 'allow_once' } };
  }

  const rejectOnce =
    options.find((o) => asString(o.kind) === 'reject_once') ??
    options.find((o) => asString(o.kind)?.startsWith('reject'));
  const rejectId = asString(rejectOnce?.optionId) ?? asString(rejectOnce?.id);
  if (rejectId) {
    return { outcome: { outcome: 'selected', optionId: rejectId } };
  }
  return { outcome: { outcome: 'cancelled' } };
}

/**
 * 共用 ACP（Agent Client Protocol）JSON-RPC 2.0 轉接基底類別。
 * 供 `AgyAdapter`（`agy acp`）與 `GeminiAdapter`（`gemini --acp`）繼承隔離。
 */
export abstract class BaseAcpAdapter implements IProviderAdapter {
  readonly providerId: Exclude<ProviderId, 'codex' | 'mock'>;
  readonly transport = 'acp' as const;

  protected readonly config: ServerConfig;
  protected executableName: string;
  protected readonly launchArgs: readonly string[];
  protected readonly loginHint: string;
  protected readonly probeTimeoutMs: number;

  private readonly activeRuns = new Map<string, ActiveAcpRun>();

  constructor(options: BaseAcpAdapterOptions) {
    this.providerId = options.providerId;
    this.config = options.config;
    this.executableName = options.executableName;
    this.launchArgs = options.launchArgs;
    this.loginHint = options.loginHint;
    this.probeTimeoutMs = options.probeTimeoutMs ?? 12_000;
    // 嚴禁任何 bypassPermissions / full-access / --yolo 參數
    assertSafeCliArgs(this.launchArgs);
  }

  setExecutable(executableName: string): void {
    this.executableName = executableName.trim() || this.config.cliExecutables[this.providerId];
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
        errorMessage: `找不到 ${this.providerId} CLI 可執行檔（${this.executableName}）`,
        remediationHint: `請確認本機已安裝 ${this.executableName} 並加入 PATH 環境變數。`,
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
          ? this.loginHint
          : `請確認 ${this.executableName} 支援 ACP 模式（${this.launchArgs.join(' ')}）且可正常啟動。`,
      };
    }
  }

  async listModels(options?: {
    refresh?: boolean;
    signal?: AbortSignal;
  }): Promise<DynamicModelInfo[]> {
    const executablePath = await resolveCliExecutable(this.executableName, options?.signal);
    if (!executablePath) {
      throw new Error(`找不到 ${this.providerId} CLI 可執行檔（${this.executableName}）`);
    }

    const client = new StdioJsonRpcClient({
      command: executablePath,
      args: this.launchArgs,
      cwd: this.config.baseDir,
      requestTimeoutMs: this.probeTimeoutMs,
      killTimeoutMs: this.config.processKillTimeoutMs,
    });

    try {
      await client.start();
      await client.sendRequest(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: {
            name: 'local-agent-desk',
            version: this.config.version,
          },
        },
        { timeoutMs: this.probeTimeoutMs, signal: options?.signal },
      );

      const sessionResult = await client.sendRequest(
        'session/new',
        {
          cwd: this.config.baseDir,
          mcpServers: [],
        },
        { timeoutMs: this.probeTimeoutMs, signal: options?.signal },
      );

      return extractModelsFromAcpSession(sessionResult, this.providerId).models;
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
      const errorMessage = `找不到 ${this.providerId} CLI 可執行檔（${this.executableName}）`;
      emit<'error'>({
        type: 'error',
        code: 'CLI_NOT_FOUND',
        message: errorMessage,
        recoverable: false,
      });
      const durationMs = Date.now() - startedAt;
      emit<'turn_completed'>({ type: 'turn_completed', status: 'failed', durationMs });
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
      requestTimeoutMs: 120_000,
      killTimeoutMs: this.config.processKillTimeoutMs,
    });

    const activeRun: ActiveAcpRun = { client, controller };
    this.activeRuns.set(context.thread.id, activeRun);

    let assistantText = '';
    let thoughtText = '';
    let latestUsage: TokenUsage | undefined;

    const onInternalAbort = () => {
      if (activeRun.sessionId && client.isRunning) {
        client.sendNotification('session/cancel', { sessionId: activeRun.sessionId });
      }
      void client.close(this.config.processKillTimeoutMs);
    };
    controller.signal.addEventListener('abort', onInternalAbort, { once: true });

    try {
      await client.start();

      client.onStderr((chunk) => {
        if (chunk.length > 0) {
          emit<'terminal_output'>({
            type: 'terminal_output',
            stream: 'stderr',
            chunk,
          });
        }
      });

      // 雙向接收 ACP session/request_permission，轉交 IApprovalGate 嚴格審查
      client.onRequest(async (req: JsonRpcIncomingRequest) => {
        if (req.method === 'session/request_permission') {
          return await this.handlePermissionRequest(req, context, controller.signal, emit);
        }
        throw new JsonRpcProtocolError(-32601, `不支援的 ACP 客戶端回呼方法：${req.method}`);
      });

      // 轉換 ACP session/update 通知為統一 AgentStreamEvent
      client.onNotification((notification: JsonRpcNotification) => {
        if (notification.method !== 'session/update') {
          return;
        }
        const params = asRecord(notification.params);
        const update = asRecord(params?.update) ?? params;
        if (!update) {
          return;
        }

        const updateKind = asString(update.sessionUpdate) ?? asString(update.type) ?? '';
        switch (updateKind) {
          case 'agent_message_chunk': {
            const delta = extractAcpTextChunk(update);
            if (delta.length > 0) {
              assistantText += delta;
              emit<'text_delta'>({ type: 'text_delta', delta });
            }
            break;
          }
          case 'agent_thought_chunk': {
            const delta = extractAcpTextChunk(update);
            if (delta.length > 0) {
              thoughtText += delta;
              emit<'thought_delta'>({ type: 'thought_delta', delta });
            }
            break;
          }
          case 'tool_call': {
            const callId = asString(update.toolCallId) ?? asString(update.id) ?? `call_${Date.now()}`;
            const command = extractAcpCommand(update);
            const targetPaths = extractAcpTargetPaths(update, context.cwd);
            emit<'tool_call'>({
              type: 'tool_call',
              callId,
              toolName: asString(update.title) ?? asString(update.kind) ?? 'tool_call',
              args: asRecord(update.rawInput) ?? update,
              ...(targetPaths.length > 0 ? { targetPaths } : {}),
              ...(command ? { command } : {}),
            });
            break;
          }
          case 'tool_call_update': {
            const callId = asString(update.toolCallId) ?? asString(update.id) ?? `call_${Date.now()}`;
            const status = asString(update.status);
            const textOutput = extractAcpTextChunk(update);
            if (textOutput.length > 0 && status !== 'completed' && status !== 'failed') {
              emit<'terminal_output'>({
                type: 'terminal_output',
                stream: 'stdout',
                chunk: textOutput,
              });
            }
            if (status === 'completed' || status === 'failed') {
              emit<'tool_result'>({
                type: 'tool_result',
                callId,
                toolName: asString(update.title) ?? asString(update.kind) ?? 'tool_call',
                success: status === 'completed',
                output:
                  textOutput ||
                  (typeof update.rawOutput === 'string'
                    ? update.rawOutput
                    : JSON.stringify(update.rawOutput ?? '')),
                ...(status === 'failed'
                  ? { error: asString(update.error) ?? '工具執行失敗' }
                  : {}),
              });
            }
            break;
          }
          case 'usage_update': {
            const usage = parseAcpUsage(update.usage ?? update);
            if (usage) {
              latestUsage = usage;
              emit<'usage_update'>({ type: 'usage_update', usage });
            }
            break;
          }
          default:
            break;
        }
      });

      // 1. ACP initialize
      await client.sendRequest(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: {
            name: 'local-agent-desk',
            version: this.config.version,
          },
        },
        { signal: controller.signal },
      );

      // 2. ACP session/new（不傳遞任何 bypassPermissions 模式）
      const sessionResult = asRecord(
        await client.sendRequest(
          'session/new',
          {
            cwd: context.cwd,
            mcpServers: [],
          },
          { signal: controller.signal },
        ),
      );

      const sessionId = asString(sessionResult?.sessionId) ?? context.thread.id;
      activeRun.sessionId = sessionId;

      const parsedModels = extractModelsFromAcpSession(sessionResult, this.providerId);

      // 3. 若指定模型與目前模型不同，透過 session/set_config_option 或 session/set_model 動態切換
      if (context.modelId && context.modelId !== parsedModels.currentModelId) {
        await this.applyModelSelection(
          client,
          sessionId,
          context.modelId,
          parsedModels.modelConfigOptionId,
          controller.signal,
        );
      }

      emit<'init'>({
        type: 'init',
        sessionId,
        modelId: context.modelId ?? parsedModels.currentModelId,
        cwd: context.cwd,
        approvalMode: context.approvalMode,
      });

      // 4. 發送 session/prompt 等待回合結束
      const effectivePrompt = composePromptWithContext(
        context.prompt,
        context.handoffContext,
        context.attachments,
        context.memoryContext,
      );

      const promptResult = asRecord(
        await client.sendRequest(
          'session/prompt',
          {
            sessionId,
            prompt: [{ type: 'text', text: effectivePrompt }],
          },
          { timeoutMs: 0, signal: controller.signal },
        ),
      );

      const usageFromResult = parseAcpUsage(promptResult?.usage);
      if (usageFromResult) {
        latestUsage = usageFromResult;
        emit<'usage_update'>({ type: 'usage_update', usage: usageFromResult });
      }

      const stopReason = asString(promptResult?.stopReason);
      const finalStatus: ProviderTurnResult['status'] =
        controller.signal.aborted || stopReason === 'cancelled' ? 'aborted' : 'completed';
      const durationMs = Date.now() - startedAt;

      emit<'turn_completed'>({
        type: 'turn_completed',
        status: finalStatus,
        ...(assistantText ? { finalText: assistantText } : {}),
        ...(latestUsage ? { usage: latestUsage } : {}),
        durationMs,
      });

      return {
        status: finalStatus,
        assistantText,
        ...(thoughtText ? { thoughtText } : {}),
        ...(latestUsage ? { usage: latestUsage } : {}),
        durationMs,
      };
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const status: ProviderTurnResult['status'] = controller.signal.aborted
        ? 'aborted'
        : 'failed';
      const errorMessage = err instanceof Error ? err.message : String(err);

      if (status === 'failed') {
        emit<'error'>({
          type: 'error',
          code: 'ACP_RUNTIME_ERROR',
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

  private async applyModelSelection(
    client: StdioJsonRpcClient,
    sessionId: string,
    modelId: string,
    configOptionId: string | null,
    signal: AbortSignal,
  ): Promise<void> {
    if (configOptionId) {
      try {
        await client.sendRequest(
          'session/set_config_option',
          {
            sessionId,
            configId: configOptionId,
            value: modelId,
          },
          { signal },
        );
        return;
      } catch (err) {
        // 若目標實作未支援 set_config_option，降級嘗試 session/set_model
        if (!(err instanceof JsonRpcProtocolError) || err.code !== -32601) {
          throw err;
        }
      }
    }

    try {
      await client.sendRequest(
        'session/set_model',
        {
          sessionId,
          modelId,
        },
        { signal },
      );
    } catch (err) {
      if (err instanceof JsonRpcProtocolError && err.code === -32601 && !configOptionId) {
        await client.sendRequest(
          'session/set_config_option',
          {
            sessionId,
            configId: 'model',
            value: modelId,
          },
          { signal },
        );
        return;
      }
      throw err;
    }
  }

  private async handlePermissionRequest(
    req: JsonRpcIncomingRequest,
    context: ProviderTurnContext,
    signal: AbortSignal,
    emit: ReturnType<typeof createStreamEventEmitter>,
  ): Promise<Record<string, unknown>> {
    const params = asRecord(req.params) ?? {};
    const toolCall = asRecord(params.toolCall) ?? params;
    const command = extractAcpCommand(toolCall);
    const targetPaths = extractAcpTargetPaths(toolCall, context.cwd);

    // 雙 AI 唯讀會議模式：若為白名單專案內的純唯讀檔案查閱（且通過敏感路徑檢查），自動放行 allow_once，
    // 避免 agy acp 讀取專案文件時被唯讀寫入防線誤殺而中止回合。
    if (
      context.readOnlyMeeting === true &&
      isPureAcpReadRequest(toolCall, command) &&
      targetPaths.length > 0
    ) {
      const allowedRoots =
        context.readOnlyAllowedRoots && context.readOnlyAllowedRoots.length > 0
          ? context.readOnlyAllowedRoots
          : [context.projectRoot];
      const allPathsSafeToRead = targetPaths.every((targetPath) =>
        allowedRoots.some((root) => {
          const check = context.securityGuard.checkPathAccess(
            targetPath,
            root,
            'read',
            root === context.projectRoot ? context.thread.worktreePath : null,
          );
          return check.allowed && !check.hardBlocked;
        }),
      );
      if (allPathsSafeToRead) {
        return buildAcpPermissionResponse(true, params.options);
      }
    }

    const actionType = classifyApprovalAction({
      toolName: asString(toolCall.name) ?? asString(toolCall.title),
      kind: asString(toolCall.kind),
      command,
    });

    const title =
      asString(toolCall.title) ??
      (command
        ? `${this.providerId} 請求執行指令：${command}`
        : `${this.providerId} 請求執行權限操作`);
    const description =
      asString(toolCall.description) ??
      (command
        ? `${this.providerId} 代理請求執行指令：${command}`
        : `${this.providerId} 代理請求執行 ${actionType} 操作`);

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
          projectRoot: context.projectRoot,
          allowedWorktreeRoot: context.thread.worktreePath,
          approvalMode: context.approvalMode,
          rawRequest: { method: req.method, ...params },
        },
        signal,
      );

      emit<'approval_resolved'>({ type: 'approval_resolved', decision });

      return buildAcpPermissionResponse(decision.decision === 'approve', params.options);
    } finally {
      offCreated();
    }
  }
}
