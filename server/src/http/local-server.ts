import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import {
  API_ROUTES,
  formatMeetingTurnPrompt,
  isApprovalMode,
  isManageableProviderId,
  isProviderId,
  type AbortTurnResponse,
  type AddProjectRequest,
  type AddProjectResponse,
  type AgentStreamEvent,
  type ApprovalDecision,
  type ApprovalRequest,
  type ApprovalScope,
  type ApprovalStatus,
  type Attachment,
  type AuditDecision,
  type AuditEventCategory,
  type AuditLogEntry,
  type AuditQueryFilter,
  type AuditSeverity,
  type BindCliExecutableRequest,
  type CheckpointInfo,
  type CleanupOrphanWorktreesResponse,
  type CliPathAddRequest,
  type CliSetupMutationResponse,
  type CreateHandoffRequest,
  type CreateHandoffResponse,
  type CreateThreadRequest,
  type CreateThreadResponse,
  type CreateWorktreeRequest,
  type CreateWorktreeResponse,
  type DoctorResponse,
  type GetCliSetupResponse,
  type GetDiffSummaryResponse,
  type GetInlineDiffResponse,
  type GetProjectGitStatusResponse,
  type GetThreadDetailResponse,
  type HandoffPayload,
  type InstallCliRequest,
  type ListApprovalsResponse,
  type ListCheckpointsResponse,
  type ListModelsResponse,
  type ListProjectsResponse,
  type ListThreadsResponse,
  type ListWorktreesResponse,
  type ProjectWhitelistEntry,
  type ProviderId,
  type QueryAuditLogsResponse,
  type RemoveProjectResponse,
  type RemoveWorktreeRequest,
  type RemoveWorktreeResponse,
  type ResolveApprovalRequest,
  type ResolveApprovalResponse,
  type RestoreCheckpointRequest,
  type RestoreCheckpointResponse,
  type RestoreFileRequest,
  type RestoreFileResponse,
  type ServerInfoResponse,
  type StartMeetingRequest,
  type StartMeetingResponse,
  type StartTurnRequest,
  type StartTurnResponse,
  type Thread,
  type ThreadStatus,
  type TokenUsage,
  type Turn,
  type UninstallCliRequest,
  type UpdateThreadApprovalModeRequest,
  type UpdateThreadApprovalModeResponse,
  type UpdateThreadProviderRequest,
  type UpdateThreadProviderResponse,
  type WorktreeInfo,
} from '@local-agent-desk/shared';
import { LOOPBACK_HOST, SecurityConfigError } from '../config.js';
import {
  buildLocalConversationMemory,
  buildMeetingProjectBrief,
  buildMeetingSpeakerContext,
  buildMeetingSteps,
  getMeetingSpeakerName,
  resolveMeetingTargetProject,
  sanitizeMeetingNoCodeOutput,
  type MeetingTranscriptEntry,
} from '../adapters/index.js';
import type {
  ILocalServer,
  ServerDependencies,
  StartedServerAddress,
} from '../contracts.js';
import { normalizePathForMatch } from '../security/index.js';
import {
  HttpError,
  applyCorsHeaders,
  extractSessionToken,
  readJsonBody,
  sendError,
  sendJson,
  tryServeStaticAsset,
} from './http-helpers.js';
import { WsHub } from './ws-hub.js';

const FETCH_UNSAFE_PORTS = new Set<number>([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668,
  6669, 6679, 6697, 10080,
]);

interface ActiveTurnState {
  turnId: string;
  promise: Promise<unknown>;
}

function addTokenUsage(base: TokenUsage, delta: TokenUsage | undefined): TokenUsage {
  if (!delta) {
    return base;
  }
  const result: TokenUsage = {
    inputTokens: base.inputTokens + (delta.inputTokens ?? 0),
    outputTokens: base.outputTokens + (delta.outputTokens ?? 0),
    totalTokens: base.totalTokens + (delta.totalTokens ?? 0),
  };
  if (base.cachedInputTokens !== undefined || delta.cachedInputTokens !== undefined) {
    result.cachedInputTokens = (base.cachedInputTokens ?? 0) + (delta.cachedInputTokens ?? 0);
  }
  if (base.reasoningTokens !== undefined || delta.reasoningTokens !== undefined) {
    result.reasoningTokens = (base.reasoningTokens ?? 0) + (delta.reasoningTokens ?? 0);
  }
  if (base.costUsd !== undefined || delta.costUsd !== undefined) {
    result.costUsd = (base.costUsd ?? 0) + (delta.costUsd ?? 0);
  }
  return result;
}

function isValidApprovalScope(value: unknown): value is ApprovalScope {
  return value === 'once' || value === 'turn-safe-edits';
}

function decodePathParam(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, 'INVALID_PATH_PARAM', '無效的 URL 路徑參數編碼');
  }
}

/**
 * 建立純本機（127.0.0.1）HTTP REST API 與 WebSocket 控制中樞伺服器。
 * 強制驗證 Origin 與高熵 Session Token，全程零遙測、不發出任何對外網路請求。
 */
export function createLocalServer(deps: ServerDependencies): ILocalServer {
  if (deps.config.host !== LOOPBACK_HOST) {
    throw new SecurityConfigError(
      `違反安全紅線：僅允許綁定 ${LOOPBACK_HOST}，拒絕 host="${String(deps.config.host)}"`,
    );
  }
  if (deps.config.telemetryEnabled !== false) {
    throw new SecurityConfigError('違反安全紅線：禁止啟用任何遙測功能');
  }

  let httpServer: http.Server | null = null;
  let boundPort = 0;
  let startedAt = '';
  let stopped = false;

  const activeTurns = new Map<string, ActiveTurnState>();
  const activeMeetings = new Map<
    string,
    {
      meetingId: string;
      aborted: boolean;
      originalProvider: ProviderId;
      originalModelId: string | null;
    }
  >();
  const threadSeqCounters = new Map<string, number>();
  const pendingHandoffs = new Map<string, HandoffPayload>();
  const cleanupListeners: Array<() => void> = [];

  const recordAudit = (params: {
    category: AuditEventCategory;
    action: string;
    severity?: AuditSeverity;
    projectId?: string | null;
    threadId?: string | null;
    turnId?: string | null;
    provider?: ProviderId | null;
    actor?: AuditLogEntry['actor'];
    summary: string;
    targetPaths?: string[];
    command?: string;
    decision?: AuditDecision;
    metadata?: Record<string, unknown>;
  }): void => {
    const entry: AuditLogEntry = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      category: params.category,
      action: params.action,
      severity: params.severity ?? 'info',
      projectId: params.projectId ?? null,
      threadId: params.threadId ?? null,
      turnId: params.turnId ?? null,
      provider: params.provider ?? null,
      actor: params.actor ?? 'system',
      summary: params.summary,
    };
    if (params.targetPaths) {
      entry.targetPaths = params.targetPaths;
    }
    if (params.command) {
      entry.command = params.command;
    }
    if (params.decision) {
      entry.decision = params.decision;
    }
    if (params.metadata) {
      entry.metadata = params.metadata;
    }
    try {
      deps.auditStore.appendAuditLog(entry);
    } catch {
      // 稽核寫入異常不應導致主流程崩潰
    }
  };

  const nextThreadSeq = (threadId: string, preferredSeq?: number): number => {
    let current = threadSeqCounters.get(threadId);
    if (current === undefined) {
      const existingEvents = deps.auditStore.listStreamEvents(threadId);
      current = existingEvents.length > 0 ? existingEvents[existingEvents.length - 1]!.seq : 0;
    }
    const next =
      preferredSeq !== undefined && Number.isInteger(preferredSeq) && preferredSeq > current
        ? preferredSeq
        : current + 1;
    threadSeqCounters.set(threadId, next);
    return next;
  };

  const wsHub = new WsHub(deps, {
    getBoundPort: () => boundPort,
    recordSecurityAudit: ({ action, summary, metadata }) => {
      recordAudit({
        category: 'security',
        action,
        severity: 'warn',
        actor: 'policy-guard',
        summary,
        decision: 'blocked',
        metadata,
      });
    },
    onAbortThread: async (threadId) => {
      await abortThreadInternal(threadId);
    },
  });

  const emitAndPersistStreamEvent = (event: AgentStreamEvent): AgentStreamEvent => {
    const normalizedSeq = nextThreadSeq(event.threadId, event.seq);
    const normalizedEvent: AgentStreamEvent =
      normalizedSeq === event.seq ? event : { ...event, seq: normalizedSeq };
    deps.auditStore.appendStreamEvent(normalizedEvent);
    wsHub.broadcastStreamEvent(normalizedEvent);
    return normalizedEvent;
  };

  const abortThreadInternal = async (threadId: string): Promise<AbortTurnResponse> => {
    const thread = deps.auditStore.getThread(threadId);
    if (!thread) {
      throw new HttpError(404, 'THREAD_NOT_FOUND', `找不到執行緒：${threadId}`);
    }

    const activeMeeting = activeMeetings.get(threadId);
    if (activeMeeting) {
      activeMeeting.aborted = true;
    }
    const active = activeTurns.get(threadId);
    const activeTurnId = active?.turnId ?? null;

    deps.approvalGate.cancelPendingForThread(threadId, '使用者中斷執行緒');
    const abortResult = await deps.providerManager.abortThread(threadId);

    const now = new Date().toISOString();
    if (activeTurnId) {
      deps.auditStore.updateTurn(activeTurnId, {
        status: 'aborted',
        completedAt: now,
      });
    }
    const updatedThread = deps.auditStore.updateThread(threadId, {
      status: 'idle',
      updatedAt: now,
    });
    if (updatedThread) {
      wsHub.broadcastGlobal({ type: 'thread_updated', thread: updatedThread });
    }

    recordAudit({
      category: 'turn',
      action: 'turn.abort',
      severity: 'warn',
      projectId: thread.projectId,
      threadId,
      turnId: activeTurnId,
      provider: thread.provider,
      actor: 'user',
      summary: `中斷執行緒 ${thread.title}（已終止 PID：${abortResult.killedPids.join(', ') || '無'}）`,
      metadata: {
        aborted: abortResult.aborted,
        killedPids: abortResult.killedPids,
      },
    });

    return {
      threadId,
      turnId: activeTurnId,
      aborted: abortResult.aborted,
      killedPids: abortResult.killedPids,
    };
  };

  const resolveTargetContext = (params: {
    threadId?: string | null;
    projectId?: string | null;
  }): { project: ProjectWhitelistEntry; thread: Thread | null; targetPath: string } => {
    if (params.threadId) {
      const thread = deps.auditStore.getThread(params.threadId);
      if (!thread) {
        throw new HttpError(404, 'THREAD_NOT_FOUND', `找不到執行緒：${params.threadId}`);
      }
      const project = deps.auditStore.getProject(thread.projectId);
      if (!project) {
        throw new HttpError(404, 'PROJECT_NOT_FOUND', `找不到所屬專案：${thread.projectId}`);
      }
      return {
        project,
        thread,
        targetPath: thread.worktreePath ?? project.rootPath,
      };
    }

    if (params.projectId) {
      const project = deps.auditStore.getProject(params.projectId);
      if (!project) {
        throw new HttpError(404, 'PROJECT_NOT_FOUND', `找不到專案：${params.projectId}`);
      }
      return {
        project,
        thread: null,
        targetPath: project.rootPath,
      };
    }

    throw new HttpError(400, 'MISSING_TARGET', '必須提供 threadId 或 projectId');
  };

  const buildDiffExcerptForHandoff = async (
    targetPath: string,
    changedFiles: readonly { filePath: string; isBinary: boolean }[],
  ): Promise<string> => {
    const excerpts: string[] = [];
    for (const file of changedFiles.slice(0, 5)) {
      if (file.isBinary) {
        continue;
      }
      try {
        const inline = await deps.gitEngine.getInlineDiff(targetPath, file.filePath, {
          maxBytes: Math.min(deps.config.maxInlineDiffBytes, 16 * 1024),
        });
        if (inline.unifiedDiff) {
          excerpts.push(inline.unifiedDiff);
        }
      } catch {
        // 忽略單檔 diff 擷取失敗
      }
    }
    return excerpts.join('\n\n').slice(0, 32 * 1024);
  };

  const executeTurnInBackground = async (params: {
    project: ProjectWhitelistEntry;
    thread: Thread;
    turn: Turn;
    cwd: string;
    prompt: string;
    attachments: readonly Attachment[];
    modelId: string | null;
    handoffContext: HandoffPayload | null;
    memoryContext: string | null;
    readOnlyMeeting?: boolean;
    readOnlyAllowedRoots?: readonly string[];
    enforceNoCode?: boolean;
    skipCheckpoint?: boolean;
    skipFinalIdleBroadcast?: boolean;
  }): Promise<{ status: 'completed' | 'aborted' | 'failed'; assistantText: string }> => {
    const {
      project,
      thread,
      turn,
      cwd,
      prompt,
      attachments,
      modelId,
      handoffContext,
      memoryContext,
      readOnlyMeeting,
      readOnlyAllowedRoots,
      enforceNoCode,
      skipCheckpoint,
      skipFinalIdleBroadcast,
    } = params;
    let accumulatedText = '';
    let accumulatedThought = '';
    let sawTurnCompleted = false;
    const startedMs = Date.now();

    try {
      const result = await deps.providerManager.startTurn(
        {
          thread,
          turn,
          projectRoot: project.rootPath,
          cwd,
          prompt,
          attachments,
          modelId,
          handoffContext,
          memoryContext,
          readOnlyMeeting,
          readOnlyAllowedRoots,
        },
        (event) => {
          if (event.type === 'text_delta') {
            accumulatedText += event.delta;
          } else if (event.type === 'thought_delta') {
            accumulatedThought += event.delta;
          } else if (event.type === 'turn_completed') {
            sawTurnCompleted = true;
          } else if (event.type === 'approval_required') {
            deps.auditStore.updateTurn(turn.id, { status: 'awaiting-approval' });
            const waitingThread = deps.auditStore.updateThread(thread.id, {
              status: 'awaiting-approval',
            });
            if (waitingThread) {
              wsHub.broadcastGlobal({ type: 'thread_updated', thread: waitingThread });
            }
          } else if (event.type === 'approval_resolved') {
            deps.auditStore.updateTurn(turn.id, { status: 'running' });
            const runningThread = deps.auditStore.updateThread(thread.id, {
              status: 'running',
            });
            if (runningThread) {
              wsHub.broadcastGlobal({ type: 'thread_updated', thread: runningThread });
            }
          }
          emitAndPersistStreamEvent(event);
        },
      );

      let checkpointRef: string | undefined;
      if (result.status === 'completed' && project.isGitRepo && !skipCheckpoint) {
        try {
          const checkpoint = await deps.gitEngine.createCheckpoint({
            threadId: thread.id,
            turnId: turn.id,
            turnNumber: turn.turnNumber,
            worktreePath: cwd,
            summary: prompt.slice(0, 120),
          });
          deps.auditStore.saveCheckpoint(checkpoint);
          checkpointRef = checkpoint.refName;
          emitAndPersistStreamEvent({
            id: crypto.randomUUID(),
            threadId: thread.id,
            turnId: turn.id,
            provider: thread.provider,
            timestamp: new Date().toISOString(),
            seq: nextThreadSeq(thread.id),
            type: 'checkpoint_created',
            checkpoint,
          });
          recordAudit({
            category: 'git',
            action: 'checkpoint.create',
            projectId: project.id,
            threadId: thread.id,
            turnId: turn.id,
            provider: thread.provider,
            actor: 'system',
            summary: `回合 #${turn.turnNumber} 自動建立 Checkpoint：${checkpoint.refName}`,
            metadata: {
              checkpointId: checkpoint.id,
              commitHash: checkpoint.commitHash,
              changedFilesCount: checkpoint.changedFilesCount,
            },
          });
        } catch (err) {
          recordAudit({
            category: 'git',
            action: 'checkpoint.create_failed',
            severity: 'warn',
            projectId: project.id,
            threadId: thread.id,
            turnId: turn.id,
            provider: thread.provider,
            actor: 'system',
            summary: `回合 #${turn.turnNumber} 建立 Checkpoint 失敗：${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }

      const completedAt = new Date().toISOString();
      const rawAssistantText = result.assistantText || accumulatedText;
      const sanitizedResult = enforceNoCode
        ? sanitizeMeetingNoCodeOutput(rawAssistantText)
        : { text: rawAssistantText, strippedCount: 0 };
      const finalAssistantText = sanitizedResult.text;
      const finalThoughtText = result.thoughtText ?? (accumulatedThought || undefined);

      deps.auditStore.updateTurn(turn.id, {
        assistantText: finalAssistantText,
        thoughtText: finalThoughtText,
        status: result.status,
        usage: result.usage,
        checkpointRef,
        errorMessage: result.errorMessage,
        completedAt,
        durationMs: result.durationMs ?? Date.now() - startedMs,
      });

      if (!sawTurnCompleted || sanitizedResult.strippedCount > 0) {
        emitAndPersistStreamEvent({
          id: crypto.randomUUID(),
          threadId: thread.id,
          turnId: turn.id,
          provider: thread.provider,
          timestamp: completedAt,
          seq: nextThreadSeq(thread.id),
          type: 'turn_completed',
          status: result.status,
          finalText: finalAssistantText,
          usage: result.usage,
          durationMs: result.durationMs ?? Date.now() - startedMs,
        });
      }

      const latestThread = deps.auditStore.getThread(thread.id) ?? thread;
      if (!skipFinalIdleBroadcast) {
        const updatedThread = deps.auditStore.updateThread(thread.id, {
          status: result.status === 'failed' ? 'error' : 'idle',
          totalUsage: addTokenUsage(latestThread.totalUsage, result.usage),
          updatedAt: completedAt,
        });
        if (updatedThread) {
          wsHub.broadcastGlobal({ type: 'thread_updated', thread: updatedThread });
        }
      } else {
        deps.auditStore.updateThread(thread.id, {
          totalUsage: addTokenUsage(latestThread.totalUsage, result.usage),
          updatedAt: completedAt,
        });
      }

      recordAudit({
        category: 'turn',
        action: 'turn.complete',
        severity: result.status === 'failed' ? 'error' : 'info',
        projectId: project.id,
        threadId: thread.id,
        turnId: turn.id,
        provider: thread.provider,
        actor: 'agent',
        summary: `回合 #${turn.turnNumber} 結束（狀態：${result.status}）`,
        metadata: {
          status: result.status,
          durationMs: result.durationMs,
          checkpointRef,
          ...(readOnlyMeeting ? { readOnlyMeeting: true } : {}),
        },
      });
      return { status: result.status, assistantText: finalAssistantText };
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      const completedAt = new Date().toISOString();
      const durationMs = Date.now() - startedMs;

      deps.auditStore.updateTurn(turn.id, {
        assistantText: accumulatedText,
        thoughtText: accumulatedThought || undefined,
        status: 'failed',
        errorMessage,
        completedAt,
        durationMs,
      });

      emitAndPersistStreamEvent({
        id: crypto.randomUUID(),
        threadId: thread.id,
        turnId: turn.id,
        provider: thread.provider,
        timestamp: completedAt,
        seq: nextThreadSeq(thread.id),
        type: 'error',
        code: 'TURN_EXECUTION_ERROR',
        message: errorMessage,
        recoverable: true,
      });

      emitAndPersistStreamEvent({
        id: crypto.randomUUID(),
        threadId: thread.id,
        turnId: turn.id,
        provider: thread.provider,
        timestamp: completedAt,
        seq: nextThreadSeq(thread.id),
        type: 'turn_completed',
        status: 'failed',
        finalText: accumulatedText,
        durationMs,
      });

      if (!skipFinalIdleBroadcast) {
        const updatedThread = deps.auditStore.updateThread(thread.id, {
          status: 'error',
          updatedAt: completedAt,
        });
        if (updatedThread) {
          wsHub.broadcastGlobal({ type: 'thread_updated', thread: updatedThread });
        }
      }

      recordAudit({
        category: 'turn',
        action: 'turn.failed',
        severity: 'error',
        projectId: project.id,
        threadId: thread.id,
        turnId: turn.id,
        provider: thread.provider,
        actor: 'system',
        summary: `回合 #${turn.turnNumber} 執行發生錯誤：${errorMessage}`,
      });
      return { status: 'failed', assistantText: accumulatedText };
    } finally {
      activeTurns.delete(thread.id);
    }
  };

  // ============================================================================
  // REST API 路由處理
  // ============================================================================

  const handleApiRequest = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();
    const pathname = url.pathname;
    const maxBodyBytes = deps.config.maxAttachmentBytes + 1024 * 1024;

    // 1. GET /api/info
    if (method === 'GET' && pathname === API_ROUTES.INFO) {
      const payload: ServerInfoResponse = {
        version: deps.config.version,
        host: LOOPBACK_HOST,
        port: boundPort,
        startedAt,
        telemetryEnabled: false,
        defaultApprovalMode: deps.config.defaultApprovalMode,
      };
      sendJson(res, 200, payload);
      return;
    }

    // 2. GET /api/doctor
    if (method === 'GET' && pathname === API_ROUTES.DOCTOR) {
      const providers = await deps.providerManager.checkAllHealth();
      const payload: DoctorResponse = {
        checkedAt: new Date().toISOString(),
        providers,
      };
      wsHub.broadcastGlobal({ type: 'doctor_updated', providers });
      sendJson(res, 200, payload);
      return;
    }

    // 2.5 CLI 一鍵安裝、掃描綁定與安全 Windows 使用者級 PATH 管理（/api/cli-setup）
    if (pathname === API_ROUTES.CLI_SETUP || pathname.startsWith(`${API_ROUTES.CLI_SETUP}/`)) {
      const cliSetup = deps.cliSetupService;
      if (!cliSetup) {
        throw new HttpError(501, 'CLI_SETUP_UNAVAILABLE', '目前伺服器未啟用本機 CLI 管理服務');
      }

      if (method === 'GET' && pathname === API_ROUTES.CLI_SETUP) {
        const scan =
          url.searchParams.get('scan') === 'true' || url.searchParams.get('scan') === '1';
        const payload: GetCliSetupResponse = {
          checkedAt: new Date().toISOString(),
          userPathSupported: cliSetup.userPathSupported,
          providers: await cliSetup.getAllSetupInfo({ scan }),
        };
        sendJson(res, 200, payload);
        return;
      }

      if (method === 'POST' && pathname === `${API_ROUTES.CLI_SETUP}/scan`) {
        const payload: GetCliSetupResponse = {
          checkedAt: new Date().toISOString(),
          userPathSupported: cliSetup.userPathSupported,
          providers: await cliSetup.getAllSetupInfo({ scan: true }),
        };
        sendJson(res, 200, payload);
        return;
      }

      const cliActionMatch =
        /^\/api\/cli-setup\/([^/]+)\/(bind|path\/add|path\/remove|install|uninstall)$/.exec(
          pathname,
        );
      if (cliActionMatch) {
        const rawProvider = decodePathParam(cliActionMatch[1]!);
        const action = cliActionMatch[2]!;
        if (!isManageableProviderId(rawProvider)) {
          throw new HttpError(
            400,
            'INVALID_CLI_PROVIDER',
            '僅支援管理真實本機助手（codex / agy / gemini）',
          );
        }

        const buildMutationResponse = async (outcome: {
          setup: CliSetupMutationResponse['setup'];
          message: string;
          output?: string;
          durationMs?: number;
        }): Promise<CliSetupMutationResponse> => {
          const [providers, setupProviders] = await Promise.all([
            deps.providerManager.checkAllHealth(),
            cliSetup.getAllSetupInfo({ scan: false }),
          ]);
          wsHub.broadcastGlobal({ type: 'doctor_updated', providers });
          return {
            provider: rawProvider,
            setup: outcome.setup,
            providers,
            setupProviders,
            message: outcome.message,
            ...(outcome.output ? { output: outcome.output } : {}),
            ...(outcome.durationMs !== undefined ? { durationMs: outcome.durationMs } : {}),
          };
        };

        try {
          if (action === 'bind' && method === 'POST') {
            const body = await readJsonBody<BindCliExecutableRequest>(req, maxBodyBytes);
            if (typeof body.executablePath !== 'string' || body.executablePath.trim().length === 0) {
              throw new HttpError(400, 'INVALID_EXECUTABLE_PATH', '請提供有效的執行檔完整路徑');
            }
            const outcome = await cliSetup.bindExecutable(rawProvider, body.executablePath);
            sendJson(res, 200, await buildMutationResponse(outcome));
            return;
          }

          if (action === 'bind' && method === 'DELETE') {
            const outcome = await cliSetup.unbindExecutable(rawProvider);
            sendJson(res, 200, await buildMutationResponse(outcome));
            return;
          }

          if (action === 'path/add' && method === 'POST') {
            const body = await readJsonBody<CliPathAddRequest>(req, maxBodyBytes).catch(
              () => ({}) as CliPathAddRequest,
            );
            const outcome = await cliSetup.addToUserPath(rawProvider, body.directory);
            sendJson(res, 200, await buildMutationResponse(outcome));
            return;
          }

          if (action === 'path/remove' && method === 'POST') {
            const outcome = await cliSetup.removeFromUserPath(rawProvider);
            sendJson(res, 200, await buildMutationResponse(outcome));
            return;
          }

          if (action === 'install' && method === 'POST') {
            req.setTimeout(660_000);
            res.setTimeout(660_000);
            const body = await readJsonBody<InstallCliRequest>(req, maxBodyBytes).catch(
              () => ({}) as InstallCliRequest,
            );
            const outcome = await cliSetup.installCli(rawProvider, {
              addToPath: body.addToPath,
            });
            sendJson(res, 200, await buildMutationResponse(outcome));
            return;
          }

          if (action === 'uninstall' && method === 'POST') {
            const body = await readJsonBody<UninstallCliRequest>(req, maxBodyBytes).catch(
              () => ({}) as UninstallCliRequest,
            );
            const outcome = await cliSetup.uninstallCli(rawProvider, {
              removeManagedPath: body.removeManagedPath,
            });
            sendJson(res, 200, await buildMutationResponse(outcome));
            return;
          }
        } catch (err) {
          if (err instanceof HttpError) {
            throw err;
          }
          throw new HttpError(
            400,
            'CLI_SETUP_ERROR',
            err instanceof Error ? err.message : String(err),
          );
        }
      }
    }

    // 3. GET /api/models
    if (method === 'GET' && pathname === API_ROUTES.MODELS) {
      const providerParam = url.searchParams.get('provider');
      if (!isProviderId(providerParam)) {
        throw new HttpError(400, 'INVALID_PROVIDER', '請提供有效的 provider 參數（codex / agy / gemini / mock）');
      }
      const refresh = url.searchParams.get('refresh') === 'true' || url.searchParams.get('refresh') === '1';
      const result = await deps.providerManager.listModels(providerParam, { refresh });
      const payload: ListModelsResponse = {
        provider: providerParam,
        models: result.models,
        fetchedAt: result.fetchedAt,
        fromCache: result.fromCache,
        warning: result.warning,
      };
      sendJson(res, 200, payload);
      return;
    }

    // 4. Projects 白名單 CRUD
    if (pathname === API_ROUTES.PROJECTS) {
      if (method === 'GET') {
        const payload: ListProjectsResponse = {
          projects: deps.auditStore.listProjects(),
        };
        sendJson(res, 200, payload);
        return;
      }

      if (method === 'POST') {
        const body = await readJsonBody<AddProjectRequest>(req, maxBodyBytes);
        if (typeof body.rootPath !== 'string' || body.rootPath.trim().length === 0) {
          throw new HttpError(400, 'INVALID_ROOT_PATH', '必須提供有效的專案 rootPath');
        }

        const resolvedRoot = path.resolve(body.rootPath.trim());

        let stat: fs.Stats;
        try {
          stat = fs.statSync(resolvedRoot);
        } catch {
          throw new HttpError(400, 'PROJECT_DIR_NOT_FOUND', `找不到指定的專案目錄：${resolvedRoot}`);
        }
        if (!stat.isDirectory()) {
          throw new HttpError(400, 'PROJECT_PATH_NOT_DIRECTORY', 'rootPath 必須為已存在的資料夾');
        }

        // 展開符號連結真實路徑後再比對敏感路徑規則，防止透過 symlink 將憑證目錄加入白名單
        let realRoot = resolvedRoot;
        try {
          realRoot = fs.realpathSync.native(resolvedRoot);
        } catch {
          realRoot = resolvedRoot;
        }
        const candidatesForRule = Array.from(
          new Set([normalizePathForMatch(resolvedRoot), normalizePathForMatch(realRoot)]),
        );
        for (const rule of deps.config.sensitivePathRules) {
          if (candidatesForRule.some((candidate) => rule.pattern.test(candidate))) {
            recordAudit({
              category: 'security',
              action: 'project.add_blocked',
              severity: 'critical',
              actor: 'policy-guard',
              summary: `禁止將敏感目錄加入專案白名單：${resolvedRoot}`,
              targetPaths: [resolvedRoot, realRoot],
              decision: 'blocked',
            });
            throw new HttpError(403, 'SENSITIVE_PROJECT_PATH', rule.reason);
          }
        }

        const existing = deps.auditStore.getProjectByPath(resolvedRoot);
        if (existing) {
          throw new HttpError(409, 'PROJECT_ALREADY_EXISTS', '該專案路徑已存在於白名單中', {
            projectId: existing.id,
          });
        }

        const gitStatus = await deps.gitEngine.getRepoStatus(resolvedRoot);
        const now = new Date().toISOString();
        const projectEntry: ProjectWhitelistEntry = {
          id: crypto.randomUUID(),
          name:
            typeof body.name === 'string' && body.name.trim().length > 0
              ? body.name.trim()
              : path.basename(resolvedRoot) || resolvedRoot,
          rootPath: resolvedRoot,
          isGitRepo: gitStatus.isGitRepo,
          defaultBranch: gitStatus.branch,
          addedAt: now,
          lastOpenedAt: now,
          notes: typeof body.notes === 'string' ? body.notes : undefined,
        };

        const saved = deps.auditStore.addProject(projectEntry);
        recordAudit({
          category: 'project',
          action: 'project.add',
          projectId: saved.id,
          actor: 'user',
          summary: `加入白名單專案：${saved.name}（${saved.rootPath}）`,
          targetPaths: [saved.rootPath],
          decision: 'allowed',
        });

        const payload: AddProjectResponse = { project: saved, gitStatus };
        sendJson(res, 201, payload);
        return;
      }
    }

    const projectMatch = /^\/api\/projects\/([^/]+)$/.exec(pathname);
    if (projectMatch) {
      const projectId = decodePathParam(projectMatch[1]!);
      if (method === 'GET') {
        const project = deps.auditStore.getProject(projectId);
        if (!project) {
          throw new HttpError(404, 'PROJECT_NOT_FOUND', `找不到專案：${projectId}`);
        }
        const gitStatus = await deps.gitEngine.getRepoStatus(project.rootPath);
        sendJson(res, 200, { project, gitStatus });
        return;
      }
      if (method === 'DELETE') {
        const project = deps.auditStore.getProject(projectId);
        if (!project) {
          throw new HttpError(404, 'PROJECT_NOT_FOUND', `找不到專案：${projectId}`);
        }
        deps.auditStore.removeProject(projectId);
        recordAudit({
          category: 'project',
          action: 'project.remove',
          projectId,
          actor: 'user',
          summary: `移除白名單專案：${project.name}`,
          targetPaths: [project.rootPath],
        });
        const payload: RemoveProjectResponse = { removedProjectId: projectId };
        sendJson(res, 200, payload);
        return;
      }
    }

    // 5. Threads CRUD 與設定更新
    if (pathname === API_ROUTES.THREADS) {
      if (method === 'GET') {
        const projectId = url.searchParams.get('projectId') ?? undefined;
        const status = (url.searchParams.get('status') ?? undefined) as ThreadStatus | undefined;
        const payload: ListThreadsResponse = {
          threads: deps.auditStore.listThreads({ projectId, status }),
        };
        sendJson(res, 200, payload);
        return;
      }

      if (method === 'POST') {
        const body = await readJsonBody<CreateThreadRequest>(req, maxBodyBytes);
        if (typeof body.projectId !== 'string' || body.projectId.trim().length === 0) {
          throw new HttpError(400, 'INVALID_PROJECT_ID', '必須提供有效的 projectId');
        }
        if (!isProviderId(body.provider)) {
          throw new HttpError(400, 'INVALID_PROVIDER', '不支援的 Provider');
        }
        const approvalMode = body.approvalMode ?? deps.config.defaultApprovalMode;
        if (!isApprovalMode(approvalMode)) {
          recordAudit({
            category: 'security',
            action: 'thread.invalid_approval_mode',
            severity: 'warn',
            projectId: body.projectId,
            actor: 'policy-guard',
            summary: `拒絕不允許的核准模式：${String(approvalMode)}`,
            decision: 'blocked',
          });
          throw new HttpError(
            400,
            'INVALID_APPROVAL_MODE',
            '僅允許 approval-required 或 auto-accept-safe-edits 模式',
          );
        }

        const project = deps.auditStore.getProject(body.projectId);
        if (!project) {
          throw new HttpError(404, 'PROJECT_NOT_FOUND', `找不到專案：${body.projectId}`);
        }

        const threadId = crypto.randomUUID();
        let worktree: WorktreeInfo | null = null;

        if (body.useWorktree) {
          const repoStatus = await deps.gitEngine.getRepoStatus(project.rootPath);
          if (!repoStatus.isGitRepo) {
            throw new HttpError(
              400,
              'NOT_A_GIT_REPO',
              repoStatus.warningMessage ?? '該專案不是 Git 儲存庫，無法建立隔離 Worktree',
            );
          }
          worktree = await deps.gitEngine.createWorktree({
            projectId: project.id,
            repoPath: project.rootPath,
            threadId,
            baseBranch: body.baseBranch,
          });
        }

        const resolvedModel = await deps.providerManager.resolveModelForThread(
          body.provider,
          body.modelId ?? null,
        );

        const now = new Date().toISOString();
        const thread: Thread = {
          id: threadId,
          projectId: project.id,
          title:
            typeof body.title === 'string' && body.title.trim().length > 0
              ? body.title.trim()
              : `新對話（${body.provider}）`,
          provider: body.provider,
          modelId: resolvedModel.modelId,
          modelFallbackWarning: resolvedModel.fallbackWarning,
          approvalMode,
          worktreePath: worktree?.path ?? null,
          worktreeBranch: worktree?.branch ?? null,
          status: 'idle',
          totalUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
          createdAt: now,
          updatedAt: now,
          lastTurnAt: null,
        };

        const created = deps.auditStore.createThread(thread);
        deps.auditStore.touchProject(project.id, now);

        recordAudit({
          category: 'thread',
          action: 'thread.create',
          projectId: project.id,
          threadId: created.id,
          provider: created.provider,
          actor: 'user',
          summary: `建立執行緒：${created.title}（${created.provider} / ${created.approvalMode}）`,
          metadata: { worktreePath: created.worktreePath, modelId: created.modelId },
        });
        wsHub.broadcastGlobal({ type: 'thread_updated', thread: created });

        const payload: CreateThreadResponse = { thread: created, worktree };
        sendJson(res, 201, payload);
        return;
      }
    }

    const threadMatch = /^\/api\/threads\/([^/]+)$/.exec(pathname);
    if (threadMatch) {
      const threadId = decodePathParam(threadMatch[1]!);
      if (method === 'GET') {
        const thread = deps.auditStore.getThread(threadId);
        if (!thread) {
          throw new HttpError(404, 'THREAD_NOT_FOUND', `找不到執行緒：${threadId}`);
        }
        const payload: GetThreadDetailResponse = {
          thread,
          turns: deps.auditStore.listTurns(threadId),
          pendingApprovals: deps.auditStore.listApprovals({ threadId, status: 'pending' }),
          checkpoints: deps.auditStore.listCheckpoints(threadId),
        };
        sendJson(res, 200, payload);
        return;
      }

      if (method === 'DELETE') {
        const thread = deps.auditStore.getThread(threadId);
        if (!thread) {
          throw new HttpError(404, 'THREAD_NOT_FOUND', `找不到執行緒：${threadId}`);
        }
        deps.approvalGate.cancelPendingForThread(threadId, '執行緒已刪除');
        await deps.providerManager.abortThread(threadId);
        activeTurns.delete(threadId);
        pendingHandoffs.delete(threadId);
        threadSeqCounters.delete(threadId);
        deps.auditStore.deleteThread(threadId);

        recordAudit({
          category: 'thread',
          action: 'thread.delete',
          projectId: thread.projectId,
          threadId,
          provider: thread.provider,
          actor: 'user',
          summary: `刪除執行緒：${thread.title}`,
        });
        sendJson(res, 200, { deletedThreadId: threadId });
        return;
      }
    }

    const threadProviderMatch = /^\/api\/threads\/([^/]+)\/provider$/.exec(pathname);
    if (threadProviderMatch && (method === 'PATCH' || method === 'PUT')) {
      const threadId = decodePathParam(threadProviderMatch[1]!);
      const thread = deps.auditStore.getThread(threadId);
      if (!thread) {
        throw new HttpError(404, 'THREAD_NOT_FOUND', `找不到執行緒：${threadId}`);
      }
      if (activeTurns.has(threadId)) {
        throw new HttpError(409, 'THREAD_BUSY', '執行緒正在執行回合中，請先中斷後再切換 Provider');
      }

      const body = await readJsonBody<UpdateThreadProviderRequest>(req, maxBodyBytes);
      if (!isProviderId(body.provider)) {
        throw new HttpError(400, 'INVALID_PROVIDER', '不支援的目標 Provider');
      }

      const project = deps.auditStore.getProject(thread.projectId);
      if (!project) {
        throw new HttpError(404, 'PROJECT_NOT_FOUND', `找不到所屬專案：${thread.projectId}`);
      }

      const resolvedModel = await deps.providerManager.resolveModelForThread(
        body.provider,
        body.modelId ?? null,
      );

      let handoff: HandoffPayload | undefined;
      if (body.injectHandoff) {
        const targetPath = thread.worktreePath ?? project.rootPath;
        const changedFiles = project.isGitRepo
          ? await deps.gitEngine.getDiffSummary(targetPath).catch(() => [])
          : [];
        const diffExcerpt = project.isGitRepo
          ? await buildDiffExcerptForHandoff(targetPath, changedFiles)
          : '';
        handoff = await deps.handoffService.buildHandoff({
          project,
          thread,
          turns: deps.auditStore.listTurns(threadId),
          fromProvider: thread.provider,
          toProvider: body.provider,
          changedFiles,
          diffExcerpt,
        });
        pendingHandoffs.set(threadId, handoff);
      }

      const updated = deps.auditStore.updateThread(threadId, {
        provider: body.provider,
        modelId: resolvedModel.modelId,
        modelFallbackWarning: resolvedModel.fallbackWarning,
        updatedAt: new Date().toISOString(),
      })!;

      recordAudit({
        category: 'thread',
        action: 'thread.switch_provider',
        projectId: project.id,
        threadId,
        provider: body.provider,
        actor: 'user',
        summary: `切換執行緒 Provider：${thread.provider} -> ${body.provider}`,
        metadata: {
          fromProvider: thread.provider,
          toProvider: body.provider,
          modelId: updated.modelId,
          injectHandoff: Boolean(body.injectHandoff),
        },
      });
      wsHub.broadcastGlobal({ type: 'thread_updated', thread: updated });

      const payload: UpdateThreadProviderResponse = handoff
        ? { thread: updated, handoff }
        : { thread: updated };
      sendJson(res, 200, payload);
      return;
    }

    const threadApprovalModeMatch = /^\/api\/threads\/([^/]+)\/approval-mode$/.exec(pathname);
    if (threadApprovalModeMatch && (method === 'PATCH' || method === 'PUT')) {
      const threadId = decodePathParam(threadApprovalModeMatch[1]!);
      const thread = deps.auditStore.getThread(threadId);
      if (!thread) {
        throw new HttpError(404, 'THREAD_NOT_FOUND', `找不到執行緒：${threadId}`);
      }

      const body = await readJsonBody<UpdateThreadApprovalModeRequest>(req, maxBodyBytes);
      if (!isApprovalMode(body.approvalMode)) {
        recordAudit({
          category: 'security',
          action: 'thread.invalid_approval_mode',
          severity: 'warn',
          projectId: thread.projectId,
          threadId,
          provider: thread.provider,
          actor: 'policy-guard',
          summary: `拒絕非法核准模式切換：${String(body.approvalMode)}`,
          decision: 'blocked',
        });
        throw new HttpError(
          400,
          'INVALID_APPROVAL_MODE',
          '僅允許 approval-required 或 auto-accept-safe-edits 模式',
        );
      }

      const updated = deps.auditStore.updateThread(threadId, {
        approvalMode: body.approvalMode,
        updatedAt: new Date().toISOString(),
      })!;

      recordAudit({
        category: 'thread',
        action: 'thread.update_approval_mode',
        projectId: thread.projectId,
        threadId,
        provider: thread.provider,
        actor: 'user',
        summary: `更新執行緒核准模式：${thread.approvalMode} -> ${body.approvalMode}`,
      });
      wsHub.broadcastGlobal({ type: 'thread_updated', thread: updated });

      const payload: UpdateThreadApprovalModeResponse = { thread: updated };
      sendJson(res, 200, payload);
      return;
    }

    // 6. Turns 建立與中斷
    const threadTurnsMatch = /^\/api\/threads\/([^/]+)\/turns$/.exec(pathname);
    if (threadTurnsMatch && method === 'POST') {
      const threadId = decodePathParam(threadTurnsMatch[1]!);
      const thread = deps.auditStore.getThread(threadId);
      if (!thread) {
        throw new HttpError(404, 'THREAD_NOT_FOUND', `找不到執行緒：${threadId}`);
      }
      if (activeTurns.has(threadId) || activeMeetings.has(threadId)) {
        throw new HttpError(409, 'TURN_ALREADY_RUNNING', '該執行緒已有執行中的回合或雙 AI 會議');
      }

      const project = deps.auditStore.getProject(thread.projectId);
      if (!project) {
        throw new HttpError(404, 'PROJECT_NOT_FOUND', `找不到所屬專案：${thread.projectId}`);
      }

      const body = await readJsonBody<StartTurnRequest>(req, maxBodyBytes);
      if (typeof body.prompt !== 'string' || body.prompt.trim().length === 0) {
        throw new HttpError(400, 'EMPTY_PROMPT', '提示內容 prompt 不得為空');
      }

      const attachments = Array.isArray(body.attachments) ? body.attachments : [];
      for (const att of attachments) {
        if (att.sizeBytes > deps.config.maxAttachmentBytes) {
          throw new HttpError(413, 'ATTACHMENT_TOO_LARGE', `附件 ${att.name} 超過大小上限`);
        }
        if (att.relativePath) {
          const check = deps.securityGuard.checkPathAccess(
            att.relativePath,
            project.rootPath,
            'read',
            thread.worktreePath,
          );
          if (!check.allowed || check.hardBlocked) {
            recordAudit({
              category: 'security',
              action: 'turn.attachment_blocked',
              severity: 'critical',
              projectId: project.id,
              threadId,
              provider: thread.provider,
              actor: 'policy-guard',
              summary: `攔截非法或敏感附件路徑：${att.relativePath}`,
              targetPaths: [att.relativePath],
              decision: 'blocked',
            });
            throw new HttpError(403, 'FORBIDDEN_ATTACHMENT_PATH', check.reasons.join('；'));
          }
        }
      }

      const requestedModelId = body.modelId !== undefined ? body.modelId : thread.modelId;
      const resolvedModel = await deps.providerManager.resolveModelForThread(
        thread.provider,
        requestedModelId,
      );

      const existingTurns = deps.auditStore.listTurns(threadId);
      const now = new Date().toISOString();
      const turn: Turn = {
        id: crypto.randomUUID(),
        threadId,
        turnNumber: existingTurns.length + 1,
        provider: thread.provider,
        modelId: resolvedModel.modelId,
        prompt: body.prompt,
        attachments,
        assistantText: '',
        status: 'running',
        startedAt: now,
        completedAt: null,
      };

      const savedTurn = deps.auditStore.createTurn(turn);
      const updatedThread = deps.auditStore.updateThread(threadId, {
        status: 'running',
        modelId: resolvedModel.modelId,
        modelFallbackWarning: resolvedModel.fallbackWarning,
        lastTurnAt: now,
        updatedAt: now,
      })!;

      recordAudit({
        category: 'turn',
        action: 'turn.start',
        projectId: project.id,
        threadId,
        turnId: savedTurn.id,
        provider: thread.provider,
        actor: 'user',
        summary: `啟動回合 #${savedTurn.turnNumber}（模型：${savedTurn.modelId ?? 'default'}）`,
      });
      wsHub.broadcastGlobal({ type: 'thread_updated', thread: updatedThread });

      const handoffContext = pendingHandoffs.get(threadId) ?? null;
      if (handoffContext) {
        pendingHandoffs.delete(threadId);
      }

      const cwd = thread.worktreePath ?? project.rootPath;
      let memoryContext: string | null = null;
      if (body.includeHistory !== false && !handoffContext) {
        const changedFiles = project.isGitRepo
          ? await deps.gitEngine.getDiffSummary(cwd).catch(() => [])
          : [];
        const checkpoints = project.isGitRepo ? deps.auditStore.listCheckpoints(threadId) : [];
        const latestCheckpoint = checkpoints.length > 0 ? checkpoints[checkpoints.length - 1]! : null;
        memoryContext = buildLocalConversationMemory({
          project,
          thread: updatedThread,
          previousTurns: existingTurns,
          changedFiles,
          latestCheckpoint,
        });
      }

      const promise = executeTurnInBackground({
        project,
        thread: updatedThread,
        turn: savedTurn,
        cwd,
        prompt: body.prompt,
        attachments,
        modelId: resolvedModel.modelId,
        handoffContext,
        memoryContext,
      });
      activeTurns.set(threadId, { turnId: savedTurn.id, promise });

      const payload: StartTurnResponse = { turn: savedTurn };
      sendJson(res, 202, payload);
      return;
    }

    // 6.5 雙 AI 會議室（唯讀、禁出程式碼、決定式輪流釐清）
    const threadMeetingMatch = /^\/api\/threads\/([^/]+)\/meeting$/.exec(pathname);
    if (threadMeetingMatch && method === 'POST') {
      const threadId = decodePathParam(threadMeetingMatch[1]!);
      const thread = deps.auditStore.getThread(threadId);
      if (!thread) {
        throw new HttpError(404, 'THREAD_NOT_FOUND', `找不到執行緒：${threadId}`);
      }
      if (activeTurns.has(threadId) || activeMeetings.has(threadId)) {
        throw new HttpError(409, 'TURN_ALREADY_RUNNING', '該執行緒目前已有執行中的對話或雙 AI 會議');
      }

      const project = deps.auditStore.getProject(thread.projectId);
      if (!project) {
        throw new HttpError(404, 'PROJECT_NOT_FOUND', `找不到所屬專案：${thread.projectId}`);
      }

      const body = await readJsonBody<StartMeetingRequest>(req, maxBodyBytes);
      const topic = typeof body.topic === 'string' ? body.topic.trim() : '';
      if (!topic) {
        throw new HttpError(400, 'EMPTY_MEETING_TOPIC', '會議議題 topic 不得為空');
      }

      const rawRounds = typeof body.rounds === 'number' && Number.isFinite(body.rounds) ? body.rounds : 2;
      const rounds = Math.min(3, Math.max(1, Math.floor(rawRounds)));
      const noCode = body.noCode !== false;
      const includeHistory = body.includeHistory !== false;

      const speakerA = {
        provider: body.speakerA?.provider ?? 'agy',
        modelId: body.speakerA?.modelId ?? null,
      };
      const speakerB = {
        provider: body.speakerB?.provider ?? 'codex',
        modelId: body.speakerB?.modelId ?? null,
      };

      if (!isProviderId(speakerA.provider) || !isProviderId(speakerB.provider)) {
        throw new HttpError(400, 'INVALID_PROVIDER', '會議參與者 provider 無效');
      }

      const steps = buildMeetingSteps({ rounds, speakerA, speakerB });
      const meetingId = `mtg_${crypto.randomUUID().slice(0, 8)}`;
      const meetingState = {
        meetingId,
        aborted: false,
        originalProvider: thread.provider,
        originalModelId: thread.modelId,
      };
      activeMeetings.set(threadId, meetingState);

      const allWhitelistedProjects = deps.auditStore.listProjects();
      const meetingProject = resolveMeetingTargetProject(topic, project, allWhitelistedProjects);
      const readOnlyAllowedRoots = allWhitelistedProjects.map((item) => item.rootPath);
      const meetingCwd =
        meetingProject.id === project.id
          ? (thread.worktreePath ?? project.rootPath)
          : meetingProject.rootPath;

      const projectBrief = await buildMeetingProjectBrief({
        targetRoot: meetingCwd,
        projectName: meetingProject.name,
        securityGuard: deps.securityGuard,
        allowedWorktreeRoot: meetingProject.id === project.id ? thread.worktreePath : null,
      });

      const existingTurnsBeforeMeeting = deps.auditStore.listTurns(threadId);
      let baseMemoryContext: string | null = null;
      if (includeHistory) {
        const changedFiles = meetingProject.isGitRepo
          ? await deps.gitEngine.getDiffSummary(meetingCwd).catch(() => [])
          : [];
        const checkpoints = project.isGitRepo ? deps.auditStore.listCheckpoints(threadId) : [];
        const latestCheckpoint = checkpoints.length > 0 ? checkpoints[checkpoints.length - 1]! : null;
        baseMemoryContext = buildLocalConversationMemory({
          project: meetingProject,
          thread,
          previousTurns: existingTurnsBeforeMeeting,
          changedFiles,
          latestCheckpoint,
        });
      }

      recordAudit({
        category: 'turn',
        action: 'meeting.start',
        projectId: project.id,
        threadId,
        provider: speakerA.provider,
        actor: 'user',
        summary: `啟動雙 AI 唯讀會議（${getMeetingSpeakerName(speakerA.provider, 'A')} ↔ ${getMeetingSpeakerName(speakerB.provider, 'B')}，共 ${rounds} 輪／${steps.length} 次發言，禁出程式碼：${noCode ? '是' : '否'}）`,
        metadata: { meetingId, rounds, totalSteps: steps.length, noCode, speakerA, speakerB },
      });

      const runningThreadInit = deps.auditStore.updateThread(threadId, {
        status: 'running',
        updatedAt: new Date().toISOString(),
      });
      if (runningThreadInit) {
        wsHub.broadcastGlobal({ type: 'thread_updated', thread: runningThreadInit });
      }

      void (async () => {
        const transcript: MeetingTranscriptEntry[] = [];
        let finalStatus: 'completed' | 'aborted' | 'failed' = 'completed';

        try {
          for (const stepPlan of steps) {
            if (meetingState.aborted) {
              finalStatus = 'aborted';
              break;
            }

            const resolvedModel = await deps.providerManager.resolveModelForThread(
              stepPlan.provider,
              stepPlan.modelId,
            );
            const stepNow = new Date().toISOString();
            const currentTurns = deps.auditStore.listTurns(threadId);
            const displayPrompt = formatMeetingTurnPrompt({
              meetingId,
              round: stepPlan.round,
              totalRounds: stepPlan.totalRounds,
              step: stepPlan.step,
              totalSteps: stepPlan.totalSteps,
              stage: stepPlan.stage,
              speakerRole: stepPlan.speakerRole,
              noCode,
              topic,
            });

            const turn: Turn = {
              id: crypto.randomUUID(),
              threadId,
              turnNumber: currentTurns.length + 1,
              provider: stepPlan.provider,
              modelId: resolvedModel.modelId,
              prompt: displayPrompt,
              attachments: [],
              assistantText: '',
              status: 'running',
              startedAt: stepNow,
              completedAt: null,
            };

            const savedTurn = deps.auditStore.createTurn(turn);
            const stepThread = deps.auditStore.updateThread(threadId, {
              provider: stepPlan.provider,
              modelId: resolvedModel.modelId,
              modelFallbackWarning: resolvedModel.fallbackWarning,
              status: 'running',
              lastTurnAt: stepNow,
              updatedAt: stepNow,
            })!;
            wsHub.broadcastGlobal({ type: 'thread_updated', thread: stepThread });

            const { speakerPrompt, meetingMemoryContext } = buildMeetingSpeakerContext({
              topic,
              stepPlan,
              speakerA,
              speakerB,
              transcript,
              noCode,
              baseMemoryContext,
              projectBrief,
            });

            const stepPromise = executeTurnInBackground({
              project: meetingProject,
              thread: stepThread,
              turn: savedTurn,
              cwd: meetingCwd,
              prompt: speakerPrompt,
              attachments: [],
              modelId: resolvedModel.modelId,
              handoffContext: null,
              memoryContext: meetingMemoryContext,
              readOnlyMeeting: true,
              readOnlyAllowedRoots,
              enforceNoCode: noCode,
              skipCheckpoint: true,
              skipFinalIdleBroadcast: true,
            });
            activeTurns.set(threadId, { turnId: savedTurn.id, promise: stepPromise });

            const outcome = await stepPromise;
            if (meetingState.aborted || outcome.status === 'aborted') {
              finalStatus = 'aborted';
              break;
            }
            if (outcome.status === 'failed') {
              finalStatus = 'failed';
              break;
            }
            if (outcome.assistantText.trim().length === 0) {
              const emptyMsg =
                '此席次未產出有效討論正文（可能因嘗試存取白名單外目錄、引擎權限受限或模型回傳空白），會議已暫停避免後續席次在缺乏依據下繼續討論；請確認目標專案已在左側「我的資料夾」白名單中，再重新啟動會議。';
              const failedAt = new Date().toISOString();
              deps.auditStore.updateTurn(savedTurn.id, {
                status: 'failed',
                errorMessage: emptyMsg,
                completedAt: failedAt,
              });
              emitAndPersistStreamEvent({
                id: crypto.randomUUID(),
                threadId,
                turnId: savedTurn.id,
                provider: stepPlan.provider,
                timestamp: failedAt,
                seq: nextThreadSeq(threadId),
                type: 'error',
                code: 'MEETING_EMPTY_RESPONSE',
                message: emptyMsg,
                recoverable: true,
              });
              emitAndPersistStreamEvent({
                id: crypto.randomUUID(),
                threadId,
                turnId: savedTurn.id,
                provider: stepPlan.provider,
                timestamp: failedAt,
                seq: nextThreadSeq(threadId),
                type: 'turn_completed',
                status: 'failed',
                finalText: '',
                durationMs: Date.now() - Date.parse(stepNow),
              });
              finalStatus = 'failed';
              break;
            }

            transcript.push({
              round: stepPlan.round,
              step: stepPlan.step,
              stage: stepPlan.stage,
              speakerRole: stepPlan.speakerRole,
              provider: stepPlan.provider,
              content: outcome.assistantText,
            });
          }
        } finally {
          activeMeetings.delete(threadId);
          const finishedAt = new Date().toISOString();
          const restoredThread = deps.auditStore.updateThread(threadId, {
            provider: meetingState.originalProvider,
            modelId: meetingState.originalModelId,
            status: finalStatus === 'failed' ? 'error' : 'idle',
            updatedAt: finishedAt,
          });
          if (restoredThread) {
            wsHub.broadcastGlobal({ type: 'thread_updated', thread: restoredThread });
          }
          recordAudit({
            category: 'turn',
            action: finalStatus === 'aborted' ? 'meeting.aborted' : 'meeting.complete',
            severity: finalStatus === 'failed' ? 'error' : finalStatus === 'aborted' ? 'warn' : 'info',
            projectId: project.id,
            threadId,
            provider: meetingState.originalProvider,
            actor: 'system',
            summary: `雙 AI 會議結束（狀態：${finalStatus}，完成 ${transcript.length}/${steps.length} 次發言）`,
            metadata: { meetingId, finalStatus, completedSteps: transcript.length, totalSteps: steps.length },
          });
        }
      })();

      const payload: StartMeetingResponse = {
        meetingId,
        threadId,
        topic,
        rounds,
        totalSteps: steps.length,
        noCode,
        speakerA,
        speakerB,
      };
      sendJson(res, 202, payload);
      return;
    }

    const threadAbortMatch = /^\/api\/threads\/([^/]+)\/(?:abort|turns\/abort)$/.exec(pathname);
    if (threadAbortMatch && method === 'POST') {
      const threadId = decodePathParam(threadAbortMatch[1]!);
      const payload = await abortThreadInternal(threadId);
      sendJson(res, 200, payload);
      return;
    }

    // 7. Approvals 查詢與核准/拒絕
    if (pathname === API_ROUTES.APPROVALS && method === 'GET') {
      const threadId = url.searchParams.get('threadId') ?? undefined;
      const status = (url.searchParams.get('status') ?? undefined) as ApprovalStatus | undefined;
      const payload: ListApprovalsResponse = {
        approvals: deps.auditStore.listApprovals({ threadId, status }),
      };
      sendJson(res, 200, payload);
      return;
    }

    const approvalResolveMatch = /^\/api\/approvals\/([^/]+)(?:\/(?:resolve|decision))?$/.exec(
      pathname,
    );
    if (approvalResolveMatch && method === 'POST') {
      const requestId = decodePathParam(approvalResolveMatch[1]!);
      const body = await readJsonBody<ResolveApprovalRequest>(req, maxBodyBytes);
      if (body.decision !== 'approve' && body.decision !== 'reject') {
        throw new HttpError(400, 'INVALID_DECISION', 'decision 必須為 approve 或 reject');
      }
      if (body.scope !== undefined && !isValidApprovalScope(body.scope)) {
        throw new HttpError(400, 'INVALID_SCOPE', 'scope 僅允許 once 或 turn-safe-edits');
      }

      const decision: ApprovalDecision = {
        requestId,
        decision: body.decision,
        scope: body.scope,
        reason: typeof body.reason === 'string' ? body.reason : undefined,
        decidedBy: 'user',
        decidedAt: new Date().toISOString(),
      };

      let resolvedRequest: ApprovalRequest;
      try {
        // 由 ApprovalGate 統一持久化與寫入稽核，並透過 onRequestResolved 單次廣播 approval_updated
        resolvedRequest = deps.approvalGate.resolveApproval(decision);
      } catch (err) {
        throw new HttpError(
          404,
          'APPROVAL_NOT_FOUND',
          err instanceof Error ? err.message : `找不到待決核准請求：${requestId}`,
        );
      }

      const payload: ResolveApprovalResponse = {
        request: resolvedRequest,
        decision,
      };
      sendJson(res, 200, payload);
      return;
    }

    // 8. Git 狀態、Worktree、Checkpoint、Diff 與還原
    const projectGitStatusMatch = /^\/api\/git\/projects\/([^/]+)\/status$/.exec(pathname);
    if (method === 'GET' && (pathname === `${API_ROUTES.GIT}/status` || projectGitStatusMatch)) {
      const projectId = projectGitStatusMatch
        ? decodePathParam(projectGitStatusMatch[1]!)
        : url.searchParams.get('projectId');
      const { project } = resolveTargetContext({ projectId });
      const status = await deps.gitEngine.getRepoStatus(project.rootPath);
      const payload: GetProjectGitStatusResponse = { status };
      sendJson(res, 200, payload);
      return;
    }

    if (pathname === `${API_ROUTES.GIT}/worktrees`) {
      if (method === 'GET') {
        const projectId = url.searchParams.get('projectId');
        const { project } = resolveTargetContext({ projectId });
        const worktrees = await deps.gitEngine.listWorktrees(project.id, project.rootPath);
        const payload: ListWorktreesResponse = { worktrees };
        sendJson(res, 200, payload);
        return;
      }

      if (method === 'POST') {
        const body = await readJsonBody<CreateWorktreeRequest>(req, maxBodyBytes);
        const { project } = resolveTargetContext({ projectId: body.projectId });
        const worktree = await deps.gitEngine.createWorktree({
          projectId: project.id,
          repoPath: project.rootPath,
          threadId: body.threadId,
          branchName: body.branchName,
          baseBranch: body.baseBranch,
        });
        recordAudit({
          category: 'git',
          action: 'worktree.create',
          projectId: project.id,
          threadId: body.threadId ?? null,
          actor: 'user',
          summary: `建立 Git Worktree：${worktree.branch}（${worktree.path}）`,
          targetPaths: [worktree.path],
        });
        const payload: CreateWorktreeResponse = { worktree };
        sendJson(res, 201, payload);
        return;
      }
    }

    if (method === 'POST' && pathname === `${API_ROUTES.GIT}/worktrees/cleanup`) {
      const body = await readJsonBody<{ projectId?: string }>(req, maxBodyBytes);
      const projectId = body.projectId ?? url.searchParams.get('projectId');
      const { project } = resolveTargetContext({ projectId });
      const activeThreads = deps.auditStore
        .listThreads({ projectId: project.id })
        .filter((t) => t.status !== 'archived');
      const activeIds = new Set(activeThreads.map((t) => t.id));
      const cleanedPaths = await deps.gitEngine.cleanupOrphanWorktrees(
        project.id,
        project.rootPath,
        activeIds,
      );
      recordAudit({
        category: 'git',
        action: 'worktree.cleanup_orphans',
        projectId: project.id,
        actor: 'user',
        summary: `清理孤兒 Worktree 共 ${cleanedPaths.length} 個`,
        targetPaths: cleanedPaths,
      });
      const payload: CleanupOrphanWorktreesResponse = {
        projectId: project.id,
        cleanedPaths,
      };
      sendJson(res, 200, payload);
      return;
    }

    const worktreeDeleteMatch = /^\/api\/git\/worktrees\/([^/]+)$/.exec(pathname);
    if (worktreeDeleteMatch && method === 'DELETE') {
      const worktreeId = decodePathParam(worktreeDeleteMatch[1]!);
      const body = await readJsonBody<RemoveWorktreeRequest & { projectId?: string }>(
        req,
        maxBodyBytes,
      );
      const force =
        body.force === true ||
        url.searchParams.get('force') === 'true' ||
        url.searchParams.get('force') === '1';

      const requestedProjectId = body.projectId ?? url.searchParams.get('projectId');
      const candidateProjects = requestedProjectId
        ? [resolveTargetContext({ projectId: requestedProjectId }).project]
        : deps.auditStore.listProjects();

      let matchedProject: ProjectWhitelistEntry | null = null;
      let matchedWorktree: WorktreeInfo | null = null;

      for (const proj of candidateProjects) {
        const list = await deps.gitEngine.listWorktrees(proj.id, proj.rootPath);
        const found = list.find((item) => item.id === worktreeId);
        if (found) {
          matchedProject = proj;
          matchedWorktree = found;
          break;
        }
      }

      if (!matchedProject || !matchedWorktree) {
        throw new HttpError(404, 'WORKTREE_NOT_FOUND', `找不到指定的 Worktree：${worktreeId}`);
      }
      if (matchedWorktree.isMain) {
        throw new HttpError(400, 'CANNOT_REMOVE_MAIN_WORKTREE', '禁止移除專案主工作目錄');
      }

      await deps.gitEngine.removeWorktree(matchedProject.rootPath, matchedWorktree.path, { force });
      recordAudit({
        category: 'git',
        action: 'worktree.remove',
        projectId: matchedProject.id,
        threadId: matchedWorktree.threadId,
        actor: 'user',
        summary: `移除 Worktree：${matchedWorktree.path}`,
        targetPaths: [matchedWorktree.path],
      });

      const payload: RemoveWorktreeResponse = { removedWorktreeId: worktreeId };
      sendJson(res, 200, payload);
      return;
    }

    const threadCheckpointsMatch = /^\/api\/threads\/([^/]+)\/checkpoints$/.exec(pathname);
    if (method === 'GET' && (pathname === `${API_ROUTES.GIT}/checkpoints` || threadCheckpointsMatch)) {
      const threadId = threadCheckpointsMatch
        ? decodePathParam(threadCheckpointsMatch[1]!)
        : url.searchParams.get('threadId');
      const { project, thread, targetPath } = resolveTargetContext({ threadId });
      const dbCheckpoints = deps.auditStore.listCheckpoints(thread!.id);
      let checkpoints: CheckpointInfo[] = dbCheckpoints;
      if (project.isGitRepo) {
        try {
          const gitCheckpoints = await deps.gitEngine.listCheckpoints(targetPath, thread!.id);
          if (gitCheckpoints.length > 0) {
            const byRef = new Map<string, CheckpointInfo>();
            for (const cp of gitCheckpoints) {
              byRef.set(cp.refName, cp);
            }
            for (const cp of dbCheckpoints) {
              byRef.set(cp.refName, cp);
            }
            checkpoints = Array.from(byRef.values()).sort((a, b) => a.turnNumber - b.turnNumber);
          }
        } catch {
          // 降級回傳資料庫保存的 Checkpoint 清單
        }
      }
      const payload: ListCheckpointsResponse = { checkpoints };
      sendJson(res, 200, payload);
      return;
    }

    if (method === 'GET' && pathname === `${API_ROUTES.GIT}/diff`) {
      const threadId = url.searchParams.get('threadId');
      const projectId = url.searchParams.get('projectId');
      const baseRef = url.searchParams.get('baseRef') ?? undefined;
      const { project, targetPath } = resolveTargetContext({ threadId, projectId });
      const files = project.isGitRepo
        ? await deps.gitEngine.getDiffSummary(targetPath, baseRef)
        : [];
      const payload: GetDiffSummaryResponse = {
        files,
        baseRef: baseRef ?? 'HEAD',
        targetPath,
      };
      sendJson(res, 200, payload);
      return;
    }

    if (method === 'GET' && pathname === `${API_ROUTES.GIT}/diff/inline`) {
      const threadId = url.searchParams.get('threadId');
      const projectId = url.searchParams.get('projectId');
      const filePath = url.searchParams.get('filePath');
      if (!filePath || filePath.trim().length === 0) {
        throw new HttpError(400, 'MISSING_FILE_PATH', '必須提供 filePath 參數');
      }
      const baseRef = url.searchParams.get('baseRef') ?? undefined;
      const targetRef = url.searchParams.get('targetRef') ?? undefined;
      const { project, thread, targetPath } = resolveTargetContext({ threadId, projectId });

      const check = deps.securityGuard.checkPathAccess(
        filePath,
        project.rootPath,
        'read',
        thread?.worktreePath,
      );
      if (!check.allowed || check.hardBlocked) {
        recordAudit({
          category: 'security',
          action: 'git.diff_path_blocked',
          severity: 'warn',
          projectId: project.id,
          threadId: thread?.id ?? null,
          actor: 'policy-guard',
          summary: `攔截越界或敏感檔案 Diff 查詢：${filePath}`,
          targetPaths: [filePath],
          decision: 'blocked',
        });
        throw new HttpError(403, 'FORBIDDEN_PATH', check.reasons.join('；'));
      }

      const diff = await deps.gitEngine.getInlineDiff(targetPath, filePath, {
        baseRef,
        targetRef,
        maxBytes: deps.config.maxInlineDiffBytes,
      });
      const payload: GetInlineDiffResponse = { diff };
      sendJson(res, 200, payload);
      return;
    }

    const threadRestoreFileMatch = /^\/api\/threads\/([^/]+)\/restore-file$/.exec(pathname);
    if (
      method === 'POST' &&
      (pathname === `${API_ROUTES.GIT}/restore-file` || threadRestoreFileMatch)
    ) {
      const body = await readJsonBody<
        RestoreFileRequest & { threadId?: string; projectId?: string }
      >(req, maxBodyBytes);
      const threadId = threadRestoreFileMatch
        ? decodePathParam(threadRestoreFileMatch[1]!)
        : body.threadId;
      if (typeof body.filePath !== 'string' || body.filePath.trim().length === 0) {
        throw new HttpError(400, 'MISSING_FILE_PATH', '必須提供 filePath');
      }

      const { project, thread, targetPath } = resolveTargetContext({
        threadId,
        projectId: body.projectId,
      });

      const check = deps.securityGuard.checkPathAccess(
        body.filePath,
        project.rootPath,
        'write',
        thread?.worktreePath,
      );
      if (!check.allowed || check.hardBlocked) {
        recordAudit({
          category: 'security',
          action: 'git.restore_file_blocked',
          severity: 'critical',
          projectId: project.id,
          threadId: thread?.id ?? null,
          actor: 'policy-guard',
          summary: `攔截非法或敏感檔案還原操作：${body.filePath}`,
          targetPaths: [body.filePath],
          decision: 'blocked',
        });
        throw new HttpError(403, 'FORBIDDEN_PATH', check.reasons.join('；'));
      }

      let checkpointRef: string | undefined;
      if (body.checkpointId) {
        const cp = deps.auditStore.getCheckpoint(body.checkpointId);
        if (!cp) {
          throw new HttpError(404, 'CHECKPOINT_NOT_FOUND', `找不到 Checkpoint：${body.checkpointId}`);
        }
        if (thread && cp.threadId !== thread.id) {
          throw new HttpError(400, 'CHECKPOINT_THREAD_MISMATCH', 'Checkpoint 不屬於指定的執行緒');
        }
        if (!thread) {
          const cpThread = deps.auditStore.getThread(cp.threadId);
          if (!cpThread || cpThread.projectId !== project.id) {
            throw new HttpError(400, 'CHECKPOINT_PROJECT_MISMATCH', 'Checkpoint 不屬於指定的專案');
          }
        }
        checkpointRef = cp.refName;
      }

      const restored = await deps.gitEngine.restoreFile(targetPath, body.filePath, checkpointRef);
      recordAudit({
        category: 'git',
        action: 'git.restore_file',
        projectId: project.id,
        threadId: thread?.id ?? null,
        actor: 'user',
        summary: `還原檔案 ${body.filePath}（來源：${restored.restoredFrom}）`,
        targetPaths: [body.filePath],
        decision: 'approved',
      });

      const payload: RestoreFileResponse = {
        filePath: body.filePath,
        restoredFrom: restored.restoredFrom,
      };
      sendJson(res, 200, payload);
      return;
    }

    const threadRestoreCheckpointMatch = /^\/api\/threads\/([^/]+)\/restore-checkpoint$/.exec(
      pathname,
    );
    if (
      method === 'POST' &&
      (pathname === `${API_ROUTES.GIT}/restore-checkpoint` || threadRestoreCheckpointMatch)
    ) {
      const body = await readJsonBody<RestoreCheckpointRequest & { threadId?: string }>(
        req,
        maxBodyBytes,
      );
      if (typeof body.checkpointId !== 'string' || body.checkpointId.trim().length === 0) {
        throw new HttpError(400, 'MISSING_CHECKPOINT_ID', '必須提供 checkpointId');
      }

      const checkpoint = deps.auditStore.getCheckpoint(body.checkpointId);
      if (!checkpoint) {
        throw new HttpError(404, 'CHECKPOINT_NOT_FOUND', `找不到 Checkpoint：${body.checkpointId}`);
      }

      const requestedThreadId = threadRestoreCheckpointMatch
        ? decodePathParam(threadRestoreCheckpointMatch[1]!)
        : body.threadId;
      if (requestedThreadId && requestedThreadId !== checkpoint.threadId) {
        throw new HttpError(400, 'CHECKPOINT_THREAD_MISMATCH', 'Checkpoint 不屬於指定的執行緒');
      }

      const { project, thread, targetPath } = resolveTargetContext({
        threadId: checkpoint.threadId,
      });

      const result = await deps.gitEngine.restoreCheckpoint(targetPath, checkpoint.refName);
      recordAudit({
        category: 'git',
        action: 'git.restore_checkpoint',
        projectId: project.id,
        threadId: thread!.id,
        actor: 'user',
        summary: `還原至 Checkpoint ${checkpoint.refName}（共還原 ${result.restoredFilesCount} 個檔案）`,
        decision: 'approved',
        metadata: {
          checkpointId: checkpoint.id,
          refName: checkpoint.refName,
          restoredFilesCount: result.restoredFilesCount,
        },
      });

      const payload: RestoreCheckpointResponse = {
        checkpoint,
        restoredFilesCount: result.restoredFilesCount,
      };
      sendJson(res, 200, payload);
      return;
    }

    // 9. Audit Logs 查詢
    if (method === 'GET' && pathname === API_ROUTES.AUDIT) {
      const limitRaw = url.searchParams.get('limit');
      const offsetRaw = url.searchParams.get('offset');
      const limit = limitRaw !== null ? Math.max(1, Math.min(Number(limitRaw) || 100, 1000)) : 100;
      const offset = offsetRaw !== null ? Math.max(0, Number(offsetRaw) || 0) : 0;

      const providerParam = url.searchParams.get('provider');
      const filter: AuditQueryFilter = {
        projectId: url.searchParams.get('projectId') ?? undefined,
        threadId: url.searchParams.get('threadId') ?? undefined,
        provider: providerParam && isProviderId(providerParam) ? providerParam : undefined,
        category: (url.searchParams.get('category') ?? undefined) as AuditEventCategory | undefined,
        severity: (url.searchParams.get('severity') ?? undefined) as AuditSeverity | undefined,
        decision: (url.searchParams.get('decision') ?? undefined) as AuditDecision | undefined,
        since: url.searchParams.get('since') ?? undefined,
        until: url.searchParams.get('until') ?? undefined,
        search: url.searchParams.get('search') ?? undefined,
        limit,
        offset,
      };

      const result = deps.auditStore.queryAuditLogs(filter);
      const payload: QueryAuditLogsResponse = {
        entries: result.entries,
        total: result.total,
        limit,
        offset,
      };
      sendJson(res, 200, payload);
      return;
    }

    // 10. Handoff 建置與匯出
    if (method === 'POST' && pathname === API_ROUTES.HANDOFF) {
      const body = await readJsonBody<CreateHandoffRequest>(req, maxBodyBytes);
      if (typeof body.threadId !== 'string' || body.threadId.trim().length === 0) {
        throw new HttpError(400, 'INVALID_THREAD_ID', '必須提供有效的 threadId');
      }
      if (!isProviderId(body.toProvider)) {
        throw new HttpError(400, 'INVALID_PROVIDER', '必須提供有效的目標 toProvider');
      }

      const { project, thread, targetPath } = resolveTargetContext({ threadId: body.threadId });
      const turns = deps.auditStore.listTurns(thread!.id);
      const changedFiles = project.isGitRepo
        ? await deps.gitEngine.getDiffSummary(targetPath).catch(() => [])
        : [];
      const diffExcerpt = project.isGitRepo
        ? await buildDiffExcerptForHandoff(targetPath, changedFiles)
        : '';

      const handoff = await deps.handoffService.buildHandoff({
        project,
        thread: thread!,
        turns,
        fromProvider: thread!.provider,
        toProvider: body.toProvider,
        changedFiles,
        diffExcerpt,
      });

      let writtenPath: string | undefined;
      if (body.writeToFile) {
        writtenPath = await deps.handoffService.writeHandoffFile(
          project.rootPath,
          handoff,
          thread!.worktreePath,
        );
      }

      recordAudit({
        category: 'handoff',
        action: 'handoff.create',
        projectId: project.id,
        threadId: thread!.id,
        provider: body.toProvider,
        actor: 'user',
        summary: `建立跨引擎交接（${thread!.provider} -> ${body.toProvider}）${writtenPath ? `，已匯出至 ${writtenPath}` : ''}`,
        targetPaths: writtenPath ? [writtenPath] : undefined,
      });

      const payload: CreateHandoffResponse = writtenPath ? { handoff, writtenPath } : { handoff };
      sendJson(res, 200, payload);
      return;
    }

    throw new HttpError(404, 'NOT_FOUND', `找不到 API 端點：${method} ${pathname}`);
  };

  // ============================================================================
  // HTTP 請求入口（安全中介層）
  // ============================================================================

  const handleHttpRequest = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://${LOOPBACK_HOST}:${boundPort || 80}`);
    } catch {
      sendError(res, 400, 'INVALID_URL', '無效的 HTTP 請求 URL');
      return;
    }
    const origin = req.headers.origin;
    const isApiRoute = url.pathname === '/api' || url.pathname.startsWith('/api/');

    // 1. Origin 檢查（防瀏覽器跨站 CSRF / CSWSH）
    if (origin !== undefined) {
      if (!deps.securityGuard.validateOrigin(origin, boundPort)) {
        recordAudit({
          category: 'security',
          action: 'http.origin_blocked',
          severity: 'warn',
          actor: 'policy-guard',
          summary: `拒絕非法 Origin HTTP 請求：${origin} (${req.method} ${url.pathname})`,
          decision: 'blocked',
          metadata: { origin, method: req.method, path: url.pathname },
        });
        sendError(res, 403, 'FORBIDDEN_ORIGIN', '禁止來自非白名單 Origin 的請求');
        return;
      }
      applyCorsHeaders(res, origin);
    }

    // 2. CORS Preflight（已通過 Origin 白名單驗證）
    if (req.method === 'OPTIONS' && isApiRoute) {
      res.statusCode = 204;
      res.end();
      return;
    }

    // 3. 所有 /api/* 端點強制驗證一次性高熵 Session Token
    if (isApiRoute) {
      const token = extractSessionToken(req, url, { allowQueryParam: false });
      if (!deps.securityGuard.validateToken(token)) {
        recordAudit({
          category: 'security',
          action: 'http.token_rejected',
          severity: 'warn',
          actor: 'policy-guard',
          summary: `拒絕無效或缺少 Session Token 的 API 請求：${req.method} ${url.pathname}`,
          decision: 'blocked',
          metadata: { method: req.method, path: url.pathname, hasToken: token !== null },
        });
        sendError(res, 401, 'UNAUTHORIZED', '無效或缺少 Session Token');
        return;
      }

      try {
        await handleApiRequest(req, res, url);
      } catch (err) {
        if (err instanceof HttpError) {
          sendError(res, err.statusCode, err.code, err.message, err.details);
          return;
        }
        const message = err instanceof Error ? err.message : '伺服器內部錯誤';
        recordAudit({
          category: 'system',
          action: 'http.internal_error',
          severity: 'error',
          actor: 'system',
          summary: `處理 ${req.method} ${url.pathname} 發生未預期錯誤：${message}`,
        });
        sendError(res, 500, 'INTERNAL_ERROR', message);
      }
      return;
    }

    // 4. 非 API 路徑：若存在前端建置靜態檔則安全伺服，否則 404
    if (tryServeStaticAsset(req, res, deps.config.webDistDir, url.pathname)) {
      return;
    }

    sendError(res, 404, 'NOT_FOUND', '找不到指定資源');
  };

  // ============================================================================
  // 訂閱核准閘門事件並單一廣播至 WebSocket（持久化與稽核由 ApprovalGate 單一負責）
  // ============================================================================

  const wireApprovalGateListeners = (): void => {
    const offCreated = deps.approvalGate.onRequestCreated((request) => {
      wsHub.broadcastGlobal({ type: 'approval_updated', request });
    });

    const offResolved = deps.approvalGate.onRequestResolved((request, decision) => {
      wsHub.broadcastGlobal({ type: 'approval_updated', request, decision });
    });

    cleanupListeners.push(offCreated, offResolved);
  };

  return {
    async start(): Promise<StartedServerAddress> {
      if (deps.config.host !== LOOPBACK_HOST) {
        throw new SecurityConfigError(
          `違反安全紅線：僅允許綁定 ${LOOPBACK_HOST}，拒絕 host="${String(deps.config.host)}"`,
        );
      }

      if (httpServer) {
        const token = deps.securityGuard.getSessionToken();
        return {
          host: LOOPBACK_HOST,
          port: boundPort,
          baseUrl: `http://${LOOPBACK_HOST}:${boundPort}`,
          wsUrl: `ws://${LOOPBACK_HOST}:${boundPort}${API_ROUTES.WS}`,
          sessionToken: token,
        };
      }

      stopped = false;
      deps.auditStore.init();
      wireApprovalGateListeners();

      const bindLoopbackServer = async (): Promise<{ server: http.Server; port: number }> => {
        const heldServers: http.Server[] = [];
        try {
          for (let attempt = 0; attempt < 12; attempt += 1) {
            const candidate = http.createServer((req, res) => {
              void handleHttpRequest(req, res);
            });
            candidate.on('upgrade', (req, socket, head) => {
              wsHub.handleUpgrade(req, socket, head);
            });

            await new Promise<void>((resolve, reject) => {
              const onError = (err: Error) => {
                candidate.off('listening', onListening);
                reject(err);
              };
              const onListening = () => {
                candidate.off('error', onError);
                resolve();
              };
              candidate.once('error', onError);
              candidate.once('listening', onListening);
              // 強制寫死綁定 LOOPBACK_HOST（127.0.0.1），絕不接受對外網路介面
              candidate.listen(deps.config.port, LOOPBACK_HOST);
            });

            const addr = candidate.address() as AddressInfo | null;
            if (!addr || typeof addr === 'string') {
              candidate.close();
              throw new Error('無法取得 HTTP 伺服器綁定位址');
            }

            // 當使用動態 port: 0 時，避開瀏覽器與 Fetch 標準封鎖的 Unsafe Ports
            if (deps.config.port === 0 && FETCH_UNSAFE_PORTS.has(addr.port)) {
              heldServers.push(candidate);
              continue;
            }

            return { server: candidate, port: addr.port };
          }
          throw new Error('多次嘗試仍無法分配瀏覽器允許的本機動態連接埠');
        } finally {
          for (const held of heldServers) {
            held.close();
          }
        }
      };

      const bound = await bindLoopbackServer();
      httpServer = bound.server;
      boundPort = bound.port;
      startedAt = new Date().toISOString();

      recordAudit({
        category: 'system',
        action: 'server.start',
        actor: 'system',
        summary: `本機控制中樞已啟動於 http://${LOOPBACK_HOST}:${boundPort}`,
        metadata: { port: boundPort, version: deps.config.version },
      });

      return {
        host: LOOPBACK_HOST,
        port: boundPort,
        baseUrl: `http://${LOOPBACK_HOST}:${boundPort}`,
        wsUrl: `ws://${LOOPBACK_HOST}:${boundPort}${API_ROUTES.WS}`,
        sessionToken: deps.securityGuard.getSessionToken(),
      };
    },

    async stop(): Promise<void> {
      if (stopped) {
        return;
      }
      stopped = true;

      for (const unsub of cleanupListeners.splice(0)) {
        try {
          unsub();
        } catch {
          // 忽略取消訂閱失敗
        }
      }

      for (const threadId of Array.from(activeTurns.keys())) {
        deps.approvalGate.cancelPendingForThread(threadId, '伺服器關閉');
        try {
          await deps.providerManager.abortThread(threadId);
        } catch {
          // 忽略關閉階段中止例外
        }
      }

      const pendingPromises = Array.from(activeTurns.values()).map((entry) =>
        entry.promise.catch(() => undefined),
      );
      if (pendingPromises.length > 0) {
        await Promise.allSettled(pendingPromises);
      }

      await wsHub.close();

      if (httpServer) {
        const serverToClose = httpServer;
        httpServer = null;
        await new Promise<void>((resolve, reject) => {
          serverToClose.close((err) => {
            if (err) {
              reject(err);
            } else {
              resolve();
            }
          });
        });
      }

      recordAudit({
        category: 'system',
        action: 'server.stop',
        actor: 'system',
        summary: '本機控制中樞已安全停止',
      });
    },

    broadcastStreamEvent(event: AgentStreamEvent): void {
      wsHub.broadcastStreamEvent(event);
    },
  };
}
