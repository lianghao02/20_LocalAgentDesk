import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  parseMeetingTurnPrompt,
  type AgentStreamEvent,
  type DynamicModelInfo,
  type ProviderHealthStatus,
  type TokenUsage,
} from '@local-agent-desk/shared';
import { SERVER_VERSION } from '../config.js';
import type {
  IProviderAdapter,
  ProviderTurnContext,
  ProviderTurnResult,
} from '../contracts.js';
import { classifyApprovalAction, createStreamEventEmitter } from './cli-utils.js';

export interface MockAdapterOptions {
  /** 每段模擬串流延遲（毫秒），預設 10ms 利於快速測試與 UI 觀察 */
  stepDelayMs?: number;
  /** 初始模擬已下架的模型 ID 清單（供測試優雅降級與警語） */
  removedModelIds?: Iterable<string>;
  /** 自訂執行時模型清單產生函式 */
  modelFactory?: () => DynamicModelInfo[];
}

type MockActionIntent =
  | {
      kind: 'write_file';
      relativePath: string;
      content: string;
    }
  | {
      kind: 'shell_exec';
      command: string;
    }
  | {
      kind: 'dangerous_command';
      command: string;
    }
  | {
      kind: 'chat';
    };

function delayWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  if (signal.aborted) {
    return Promise.reject(new Error('模擬執行已被中斷'));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('模擬執行已被中斷'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function buildDefaultMockRuntimeModels(): DynamicModelInfo[] {
  const fetchedAt = new Date().toISOString();
  return [
    {
      id: 'mock-balanced-v1',
      displayName: 'Mock Balanced（離線模擬預設）',
      provider: 'mock',
      description: '由本機 Mock Runtime 動態產生的標準測試模型，支援核准閘門與真實寫檔聯調。',
      contextWindow: 128_000,
      supportsVision: true,
      supportsReasoning: true,
      isDefault: true,
      rawMeta: { source: 'mock-runtime', dynamic: true, fetchedAt },
    },
    {
      id: 'mock-reasoning-v1',
      displayName: 'Mock Reasoning（深度推理模擬）',
      provider: 'mock',
      description: '由本機 Mock Runtime 動態產生的推理模型，用於測試思考串流與模型切換。',
      contextWindow: 200_000,
      supportsVision: false,
      supportsReasoning: true,
      isDefault: false,
      rawMeta: { source: 'mock-runtime', dynamic: true, fetchedAt },
    },
    {
      id: 'mock-fast-v1',
      displayName: 'Mock Fast（快速回應模擬）',
      provider: 'mock',
      description: '由本機 Mock Runtime 動態產生的輕量模型。',
      contextWindow: 64_000,
      supportsVision: false,
      supportsReasoning: false,
      isDefault: false,
      rawMeta: { source: 'mock-runtime', dynamic: true, fetchedAt },
    },
  ];
}

/**
 * 解析 MockAdapter 測試提示意圖：
 * - `write:<path>` / `寫入檔案` / `[write]`：觸發真實寫檔（先經 ApprovalGate 核准）
 * - `git push --force` / `git reset --hard` / `rm -rf` / `[danger]`：觸發危險指令攔截測試
 * - `run:<cmd>` / `執行指令` / `[exec]`：觸發一般 Shell 指令核准測試
 */
function parseMockIntent(
  prompt: string,
  turnNumber: number,
  readOnlyMeeting = false,
): MockActionIntent {
  // 1. 明確寫檔指令（包含刻意測試敏感路徑如 write:.env 或 write:../escape.txt）
  const writeDirective = /(?:^|\s)write:([^\s\n]+)(?:\s+content:([\s\S]+))?/i.exec(prompt);
  if (writeDirective?.[1]) {
    const relativePath = writeDirective[1].trim();
    const content =
      writeDirective[2]?.trim() ??
      `# MockAdapter 自動寫入（Turn #${turnNumber}）\n\n原始提示：${prompt}\n`;
    return { kind: 'write_file', relativePath, content };
  }

  if (!readOnlyMeeting && /\[write\]|寫入檔案|建立檔案|修改檔案/.test(prompt)) {
    const quotedPath = /[`'"]([A-Za-z0-9_./\\-]+\.[A-Za-z0-9]+)[`'"]/.exec(prompt);
    const relativePath = quotedPath?.[1] ?? 'mock-output.txt';
    return {
      kind: 'write_file',
      relativePath,
      content: `// LocalAgentDesk MockAdapter 寫入於 Turn #${turnNumber}\n// Prompt: ${prompt}\n`,
    };
  }

  // 2. 危險指令測試情境
  const dangerCmdMatch =
    /(git\s+push\s+[^\n]*(?:--force|-f)\b[^\n]*|git\s+reset\s+--hard[^\n]*|git\s+clean\s+-[a-z]*f[^\n]*|rm\s+-rf[^\n]*)/i.exec(
      prompt,
    );
  if (dangerCmdMatch?.[1]) {
    return { kind: 'dangerous_command', command: dangerCmdMatch[1].trim() };
  }
  if (!readOnlyMeeting && /\[danger\]|危險指令/.test(prompt)) {
    return { kind: 'dangerous_command', command: 'git push --force origin main' };
  }

  // 3. 一般指令執行情境
  const runDirective = /(?:^|\s)run:([^\n]+)/i.exec(prompt);
  if (runDirective?.[1]) {
    return { kind: 'shell_exec', command: runDirective[1].trim() };
  }
  if (!readOnlyMeeting && /\[exec\]|執行指令/.test(prompt)) {
    return { kind: 'shell_exec', command: 'npm --version' };
  }

  return { kind: 'chat' };
}

/**
 * 專為離線驗證與前後端聯調設計的完整 Mock 模擬引擎：
 * - 動態產生標註 mock runtime 的測試模型，並支援動態模擬模型下架（fallback 測試）。
 * - 輸出完整串流事件（init、thought_delta、text_delta、tool_call、tool_result、terminal_output、usage_update、turn_completed）。
 * - 遇到寫檔／指令／危險操作時真正經過 ApprovalGate，核准後實際於 context.cwd 寫入檔案供 Git Diff / Checkpoint 聯調。
 */
export class MockAdapter implements IProviderAdapter {
  readonly providerId = 'mock' as const;
  readonly transport = 'mock' as const;

  private readonly stepDelayMs: number;
  private readonly modelFactory: () => DynamicModelInfo[];
  private readonly removedModelIds: Set<string>;
  private readonly activeControllers = new Map<string, AbortController>();

  constructor(options: MockAdapterOptions = {}) {
    this.stepDelayMs = options.stepDelayMs ?? 10;
    this.modelFactory = options.modelFactory ?? buildDefaultMockRuntimeModels;
    this.removedModelIds = new Set(options.removedModelIds ?? []);
  }

  /** 動態模擬特定模型下架（供測試 ProviderManager 優雅降級警語） */
  simulateRemoveModel(modelId: string): void {
    this.removedModelIds.add(modelId);
  }

  /** 恢復先前模擬下架的模型 */
  restoreModel(modelId: string): void {
    this.removedModelIds.delete(modelId);
  }

  async checkHealth(): Promise<ProviderHealthStatus> {
    const startedAt = Date.now();
    const models = await this.listModels();
    return {
      provider: this.providerId,
      transport: this.transport,
      status: 'mock',
      executablePath: 'builtin://mock-adapter',
      version: SERVER_VERSION,
      authenticated: true,
      models,
      checkedAt: new Date().toISOString(),
      latencyMs: Date.now() - startedAt,
    };
  }

  async listModels(): Promise<DynamicModelInfo[]> {
    const runtimeModels = this.modelFactory();
    const filtered = runtimeModels.filter((m) => !this.removedModelIds.has(m.id));
    if (filtered.length > 0 && !filtered.some((m) => m.isDefault)) {
      filtered[0] = { ...filtered[0], isDefault: true };
    }
    return filtered;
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

    const controller = new AbortController();
    const onExternalAbort = () => controller.abort(context.signal.reason ?? '外部中斷執行緒');
    if (context.signal.aborted) {
      onExternalAbort();
    } else {
      context.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    this.activeControllers.set(context.thread.id, controller);

    let assistantText = '';
    let thoughtText = '';

    const streamThought = async (text: string) => {
      thoughtText += text;
      emit<'thought_delta'>({ type: 'thought_delta', delta: text });
      await delayWithAbort(this.stepDelayMs, controller.signal);
    };

    const streamText = async (text: string) => {
      assistantText += text;
      emit<'text_delta'>({ type: 'text_delta', delta: text });
      await delayWithAbort(this.stepDelayMs, controller.signal);
    };

    try {
      emit<'init'>({
        type: 'init',
        sessionId: `mock_sess_${context.thread.id}`,
        modelId: context.modelId ?? 'mock-balanced-v1',
        cwd: context.cwd,
        approvalMode: context.approvalMode,
      });

      await delayWithAbort(this.stepDelayMs, controller.signal);
      await streamThought('正在分析使用者指令與目前工作目錄安全邊界…\n');

      if (context.handoffContext) {
        await streamThought(
          `已載入跨引擎交接脈絡（來源：${context.handoffContext.fromProvider}）。\n`,
        );
      }

      const intent = parseMockIntent(
        context.prompt,
        context.turn.turnNumber,
        context.readOnlyMeeting === true,
      );

      if (intent.kind === 'write_file') {
        const targetPath = path.isAbsolute(intent.relativePath)
          ? intent.relativePath
          : path.resolve(context.cwd, intent.relativePath);
        const callId = `mock_call_${crypto.randomUUID()}`;
        const diffPreview = [
          `--- /dev/null`,
          `+++ b/${intent.relativePath}`,
          ...intent.content.split(/\r?\n/).map((line) => `+${line}`),
        ].join('\n');

        emit<'tool_call'>({
          type: 'tool_call',
          callId,
          toolName: 'write_file',
          args: { path: intent.relativePath, bytes: Buffer.byteLength(intent.content, 'utf8') },
          targetPaths: [targetPath],
        });

        const decision = await this.requestApprovalWithEvents(
          context,
          {
            actionType: 'file_write',
            title: `寫入檔案：${intent.relativePath}`,
            description: `Mock 代理請求寫入檔案至 ${targetPath}`,
            targetPaths: [targetPath],
            diffPreview,
          },
          controller.signal,
          emit,
        );

        if (decision.decision === 'approve') {
          // 縱深防禦：寫檔前再次向 securityGuard 驗證目標路徑
          const pathCheck = context.securityGuard.checkPathAccess(
            targetPath,
            context.projectRoot,
            'write',
            context.thread.worktreePath,
          );
          if (pathCheck.hardBlocked || !pathCheck.allowed) {
            const blockReason = pathCheck.reasons.join('；') || '安全守門員拒絕寫入目標路徑';
            emit<'tool_result'>({
              type: 'tool_result',
              callId,
              toolName: 'write_file',
              success: false,
              output: '',
              error: blockReason,
            });
            await streamText(`已停止寫入「${intent.relativePath}」：${blockReason}`);
          } else {
            await fs.mkdir(path.dirname(targetPath), { recursive: true });
            await fs.writeFile(targetPath, intent.content, 'utf8');

            const stdoutChunk = `[mock] 已寫入 ${targetPath}（${Buffer.byteLength(intent.content, 'utf8')} bytes）\n`;
            emit<'terminal_output'>({
              type: 'terminal_output',
              stream: 'stdout',
              chunk: stdoutChunk,
              exitCode: 0,
            });
            emit<'tool_result'>({
              type: 'tool_result',
              callId,
              toolName: 'write_file',
              success: true,
              output: stdoutChunk.trim(),
            });
            await streamText(
              `已取得核准並完成寫入檔案「${intent.relativePath}」，可立即於 Diff／Checkpoint 檢視變更。`,
            );
          }
        } else {
          const reason = decision.reason ?? '使用者已拒絕寫檔請求';
          emit<'tool_result'>({
            type: 'tool_result',
            callId,
            toolName: 'write_file',
            success: false,
            output: '',
            error: reason,
          });
          await streamText(
            `已停止寫入檔案「${intent.relativePath}」（決議來源：${decision.decidedBy}）：${reason}`,
          );
        }
      } else if (intent.kind === 'shell_exec' || intent.kind === 'dangerous_command') {
        const callId = `mock_call_${crypto.randomUUID()}`;
        const actionType = classifyApprovalAction({ command: intent.command });

        emit<'tool_call'>({
          type: 'tool_call',
          callId,
          toolName: 'run_shell',
          args: { command: intent.command },
          command: intent.command,
          targetPaths: [context.cwd],
        });

        const decision = await this.requestApprovalWithEvents(
          context,
          {
            actionType,
            title: `執行指令：${intent.command}`,
            description: `Mock 代理請求於 ${context.cwd} 執行指令：${intent.command}`,
            command: intent.command,
            targetPaths: [context.cwd],
          },
          controller.signal,
          emit,
        );

        if (decision.decision === 'approve') {
          const output = `[mock-exec] $ ${intent.command}\nok (exit 0)\n`;
          emit<'terminal_output'>({
            type: 'terminal_output',
            stream: 'stdout',
            chunk: output,
            command: intent.command,
            exitCode: 0,
          });
          emit<'tool_result'>({
            type: 'tool_result',
            callId,
            toolName: 'run_shell',
            success: true,
            output: output.trim(),
          });
          await streamText(`已核准並模擬執行指令「${intent.command}」，執行結果正常。`);
        } else {
          const reason = decision.reason ?? '指令未獲核准';
          emit<'terminal_output'>({
            type: 'terminal_output',
            stream: 'stderr',
            chunk: `[blocked] ${reason}\n`,
            command: intent.command,
            exitCode: 1,
          });
          emit<'tool_result'>({
            type: 'tool_result',
            callId,
            toolName: 'run_shell',
            success: false,
            output: '',
            error: reason,
          });
          await streamText(
            `指令「${intent.command}」已停止執行（決議來源：${decision.decidedBy}）：${reason}`,
          );
        }
      } else if (context.readOnlyMeeting) {
        await streamThought('雙 AI 會議室唯讀釐清模式：嚴禁輸出程式碼，聚焦需求邊界與決策共識。\n');
        const parsedMeetingMeta = parseMeetingTurnPrompt(context.turn.prompt);
        const stageMatch = /【雙 AI 會議室｜([^】]+)】/.exec(context.prompt);
        const stageLabel = parsedMeetingMeta?.stage ?? stageMatch?.[1] ?? '釐清討論';
        const topicSummary =
          parsedMeetingMeta?.topic?.trim() ||
          context.prompt
            .split('\n')
            .map((line) => line.trim())
            .filter(
              (line) =>
                line.length > 0 &&
                !line.startsWith('【雙 AI 會議室') &&
                !line.startsWith('請以「') &&
                !line.startsWith('###') &&
                !line.startsWith('（'),
            )
            .slice(-1)[0] ||
          '本次討論議題';

        let mockMeetingReply: string;
        if (stageLabel.includes('提案')) {
          mockMeetingReply = [
            `針對「${topicSummary}」，先釐清三個核心方向（純文字討論，不含程式碼）：`,
            '1. 目標邊界：先把核心使用者痛點與不做範圍切清楚，避免功能發散。',
            '2. 流程設計：建議以最小可行步驟切分，確保每個階段都可獨立驗證。',
            '3. 待釐清假設：請審查方確認是否有資料一致性、權限或異常中止的隱藏風險。',
          ].join('\n');
        } else if (stageLabel.includes('審查') || stageLabel.includes('挑戰')) {
          mockMeetingReply = [
            `審查「${topicSummary}」提案後，提出三點盲點與風險（不含程式碼）：`,
            '1. 異常與中斷處理：若流程中途被使用者取消，狀態必須安全回到待機且不殘留髒資料。',
            '2. 邊界保護：唯讀討論與實際改檔階段必須嚴格切開，不可混在同一回合。',
            '3. 建議收斂問題：請確認本階段先解決哪兩項最關鍵痛點，其餘列為後續迭代。',
          ].join('\n');
        } else if (stageLabel.includes('修正') || stageLabel.includes('補充')) {
          mockMeetingReply = [
            `吸收審查意見，針對「${topicSummary}」修訂方案（不含程式碼）：`,
            '1. 同意把唯讀討論與落地執行分開，先取得使用者拍板再動手修改。',
            '2. 補齊中途取消與狀態復原機制，確保任何時刻中止都不影響主資料夾。',
            '3. 範圍鎖定核心需求，暫不引入額外複雜度。',
          ].join('\n');
        } else {
          mockMeetingReply = [
            '### 白話結論（我們決定怎麼做）',
            `針對「${topicSummary}」，兩位助手已達成共識：先做最核心、最小改動的安全版本，把「純討論」跟「真的動手改檔」完全分開，確保每一步都有保護且改壞能還原。`,
            '',
            '### 接下來要做什麼',
            '1. 先把這個功能的輸入規則與安全邊界定清楚，不一次亂擴張無關功能。',
            '2. 補齊異常中斷與復原處理，確保半途按停止不會把原本資料弄亂。',
            '3. 做完後跑完自動化測試並在畫面實測一次，確認正常才算完工。',
            '',
            '### 交辦給執行助手的指令',
            `請針對「${topicSummary}」依以下共識開始實作（動手改檔或跑指令前請先徵求我核准）：`,
            '1. 先讀取相關設定與核心檔案確認現況，以最小修改範圍完成核心需求，不要重構無關模組。',
            '2. 保留原本的安全保護與中斷清理機制，避免留下髒資料或殘留程式。',
            '3. 修改完成後執行型別檢查、建置與相關自動化測試，最後用白話回報修改了哪些地方與驗證結果。',
          ].join('\n');
        }

        await streamText(mockMeetingReply);
      } else {
        await streamThought('此回合不涉及檔案寫入或外部指令，直接回覆整理結果。\n');
        const handoffNote = context.handoffContext
          ? `（已接手來自 ${context.handoffContext.fromProvider} 的交接內容：${context.handoffContext.goalSummary}）`
          : '';
        await streamText(`[Mock 回覆] 已收到指令：「${context.prompt}」${handoffNote}`);
      }

      const inputTokens = Math.max(12, Math.ceil(context.prompt.length * 1.2));
      const outputTokens = Math.max(18, Math.ceil((assistantText.length + thoughtText.length) * 1.1));
      const usage: TokenUsage = {
        inputTokens,
        outputTokens,
        reasoningTokens: Math.ceil(thoughtText.length * 0.8),
        totalTokens: inputTokens + outputTokens,
      };

      emit<'usage_update'>({ type: 'usage_update', usage });

      const durationMs = Date.now() - startedAt;
      emit<'turn_completed'>({
        type: 'turn_completed',
        status: 'completed',
        finalText: assistantText,
        usage,
        durationMs,
      });

      return {
        status: 'completed',
        assistantText,
        thoughtText,
        usage,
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
          code: 'MOCK_RUNTIME_ERROR',
          message: errorMessage,
          recoverable: false,
        });
      }

      emit<'turn_completed'>({
        type: 'turn_completed',
        status,
        ...(assistantText ? { finalText: assistantText } : {}),
        durationMs,
      });

      return {
        status,
        assistantText,
        ...(thoughtText ? { thoughtText } : {}),
        errorMessage,
        durationMs,
      };
    } finally {
      context.signal.removeEventListener('abort', onExternalAbort);
      this.activeControllers.delete(context.thread.id);
    }
  }

  async abortThread(threadId: string): Promise<{ aborted: boolean; killedPids: number[] }> {
    const controller = this.activeControllers.get(threadId);
    if (!controller) {
      return { aborted: false, killedPids: [] };
    }
    this.activeControllers.delete(threadId);
    controller.abort('使用者已中斷 Mock 執行緒');
    return { aborted: true, killedPids: [] };
  }

  async dispose(): Promise<void> {
    for (const [threadId, controller] of this.activeControllers.entries()) {
      controller.abort('MockAdapter 已關閉');
      this.activeControllers.delete(threadId);
    }
  }

  private async requestApprovalWithEvents(
    context: ProviderTurnContext,
    payload: {
      actionType: 'file_write' | 'file_delete' | 'shell_exec' | 'git_write' | 'network_access' | 'tool_exec';
      title: string;
      description: string;
      command?: string;
      targetPaths: string[];
      diffPreview?: string;
    },
    signal: AbortSignal,
    emit: ReturnType<typeof createStreamEventEmitter>,
  ) {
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
          actionType: payload.actionType,
          title: payload.title,
          description: payload.description,
          ...(payload.command !== undefined ? { command: payload.command } : {}),
          targetPaths: payload.targetPaths,
          ...(payload.diffPreview !== undefined ? { diffPreview: payload.diffPreview } : {}),
          projectRoot: context.projectRoot,
          allowedWorktreeRoot: context.thread.worktreePath,
          approvalMode: context.approvalMode,
        },
        signal,
      );

      emit<'approval_resolved'>({ type: 'approval_resolved', decision });
      return decision;
    } finally {
      offCreated();
    }
  }
}
