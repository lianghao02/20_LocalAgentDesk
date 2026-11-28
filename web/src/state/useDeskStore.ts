import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  PROVIDER_IDS,
  type AgentStreamEvent,
  type ApprovalMode,
  type ApprovalRequest,
  type ApprovalScope,
  type Attachment,
  type AuditQueryFilter,
  type CheckpointInfo,
  type CreateThreadRequest,
  type DynamicModelInfo,
  type FileDiffSummary,
  type HandoffPayload,
  type InlineDiffResult,
  type ManageableProviderId,
  type ProjectWhitelistEntry,
  type ProviderCliSetupInfo,
  type ProviderHealthStatus,
  type ProviderId,
  type RepoGitStatus,
  type ServerInfoResponse,
  type StartMeetingRequest,
  type StartMeetingResponse,
  type Thread,
  type Turn,
  type WorktreeInfo,
  type WsServerMessage,
} from '@local-agent-desk/shared';
import {
  ApiClientError,
  DeskApiClient,
  DeskWsClient,
  clearSessionAuth,
  loadInitialAuth,
  normalizeLoopbackBaseUrl,
  saveSessionAuth,
  type WsConnectionStatus,
} from '../api/index.js';
import type {
  ConnectionStatus,
  DeskActions,
  DeskBusyState,
  DeskState,
  ProviderModelCatalog,
  RightPanelTab,
  StreamingTurnDraft,
  TerminalLogLine,
  ThemeMode,
  ToastNotice,
  UseDeskStoreResult,
} from './desk-types.js';

const THEME_SESSION_KEY = 'lad.ui.theme.v1';
const MAX_STREAM_EVENTS = 600;
const MAX_TERMINAL_LINES = 500;
const MAX_TOASTS = 5;

function createEmptyModelCatalogs(): Record<ProviderId, ProviderModelCatalog> {
  return {
    codex: { provider: 'codex', models: [], fetchedAt: null, fromCache: false, loading: false },
    agy: { provider: 'agy', models: [], fetchedAt: null, fromCache: false, loading: false },
    gemini: { provider: 'gemini', models: [], fetchedAt: null, fromCache: false, loading: false },
    mock: { provider: 'mock', models: [], fetchedAt: null, fromCache: false, loading: false },
  };
}

/** 預設採用舒適柔和的淺色模式（可一鍵切換深色） */
function getInitialTheme(): ThemeMode {
  if (typeof window !== 'undefined') {
    try {
      const saved = window.sessionStorage.getItem(THEME_SESSION_KEY);
      if (saved === 'light' || saved === 'dark') {
        return saved;
      }
    } catch {
      // 忽略 sessionStorage 讀取例外
    }
  }
  return 'light';
}

function getNotificationPermission(): NotificationPermission | 'unsupported' {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return 'unsupported';
  }
  return window.Notification.permission;
}

function formatErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof ApiClientError) {
    return err.message;
  }
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }
  return fallback;
}

function createInitialBusyState(): DeskBusyState {
  return {
    connecting: false,
    refreshingDoctor: false,
    addingProject: false,
    creatingThread: false,
    startingTurn: false,
    startingMeeting: false,
    resolvingApprovalId: null,
    loadingDiff: false,
    restoringGit: false,
    loadingAudit: false,
    creatingHandoff: false,
    scanningCli: false,
    cliActionProvider: null,
  };
}

function upsertById<T extends { id: string }>(items: T[], next: T, prepend = false): T[] {
  const index = items.findIndex((item) => item.id === next.id);
  if (index >= 0) {
    const copy = items.slice();
    copy[index] = next;
    return copy;
  }
  return prepend ? [next, ...items] : [...items, next];
}

/**
 * LocalAgentDesk 集中前端狀態與動作 Hook。
 * 管理本機安全連線、HTTP API、WebSocket 串流補播、多對話待確認佇列、右側審查抽屜、助手狀態彈窗與主題偏好。
 */
export function useDeskStore(): UseDeskStoreResult {
  const initialAuthRef = useRef(loadInitialAuth());
  const apiRef = useRef<DeskApiClient | null>(null);
  const wsRef = useRef<DeskWsClient | null>(null);

  const [baseUrl, setBaseUrl] = useState<string>(initialAuthRef.current.baseUrl);
  const [hasToken, setHasToken] = useState<boolean>(initialAuthRef.current.token.length > 0);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>(
    initialAuthRef.current.token.length > 0 ? 'connecting' : 'auth-required',
  );
  const [wsStatus, setWsStatus] = useState<WsConnectionStatus>('disconnected');
  const [wsStatusDetail, setWsStatusDetail] = useState<string | null>(null);
  const [serverInfo, setServerInfo] = useState<ServerInfoResponse | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [providers, setProviders] = useState<ProviderHealthStatus[]>([]);
  const [doctorCheckedAt, setDoctorCheckedAt] = useState<string | null>(null);
  const [cliSetupProviders, setCliSetupProviders] = useState<ProviderCliSetupInfo[]>([]);
  const [userPathSupported, setUserPathSupported] = useState<boolean>(false);
  const [cliActionLogsByProvider, setCliActionLogsByProvider] = useState<
    Partial<Record<ManageableProviderId, string>>
  >({});
  const [modelsByProvider, setModelsByProvider] =
    useState<Record<ProviderId, ProviderModelCatalog>>(createEmptyModelCatalogs);

  const [projects, setProjects] = useState<ProjectWhitelistEntry[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [projectGitStatusById, setProjectGitStatusById] = useState<Record<string, RepoGitStatus>>(
    {},
  );
  const [worktreesByProjectId, setWorktreesByProjectId] = useState<Record<string, WorktreeInfo[]>>(
    {},
  );

  const [threads, setThreads] = useState<Thread[]>([]);
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [streamEvents, setStreamEvents] = useState<AgentStreamEvent[]>([]);
  const [streamingDraft, setStreamingDraft] = useState<StreamingTurnDraft | null>(null);
  const [terminalLines, setTerminalLines] = useState<TerminalLogLine[]>([]);
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalRequest[]>([]);
  const [checkpoints, setCheckpoints] = useState<CheckpointInfo[]>([]);

  const [diffFiles, setDiffFiles] = useState<FileDiffSummary[]>([]);
  const [diffBaseRef, setDiffBaseRef] = useState<string>('HEAD');
  const [selectedDiffFilePath, setSelectedDiffFilePath] = useState<string | null>(null);
  const [selectedInlineDiff, setSelectedInlineDiff] = useState<InlineDiffResult | null>(null);

  const [auditLogs, setAuditLogs] = useState<DeskState['auditLogs']>([]);
  const [auditTotal, setAuditTotal] = useState<number>(0);
  const [auditFilter, setAuditFilter] = useState<AuditQueryFilter>({ limit: 100, offset: 0 });
  const [lastHandoff, setLastHandoff] = useState<HandoffPayload | null>(null);
  const [lastHandoffWrittenPath, setLastHandoffWrittenPath] = useState<string | null>(null);

  const [theme, setThemeState] = useState<ThemeMode>(getInitialTheme);
  const [rightPanelTab, setRightPanelTab] = useState<RightPanelTab>('diff');
  const [rightDrawerOpen, setRightDrawerOpen] = useState<boolean>(false);
  const [assistantModalOpen, setAssistantModalOpen] = useState<boolean>(false);
  const [terminalDrawerOpen, setTerminalDrawerOpen] = useState<boolean>(false);
  const [desktopNotificationsEnabled, setDesktopNotificationsEnabled] = useState<boolean>(false);
  const [notificationPermission, setNotificationPermission] = useState<
    NotificationPermission | 'unsupported'
  >(getNotificationPermission);
  const [toasts, setToasts] = useState<ToastNotice[]>([]);
  const [busy, setBusy] = useState<DeskBusyState>(createInitialBusyState);

  // 最新值 Ref，供非同步與 WebSocket 回呼安全讀取而無閉包過期問題
  const selectedThreadIdRef = useRef<string | null>(null);
  selectedThreadIdRef.current = selectedThreadId;
  const selectedProjectIdRef = useRef<string | null>(null);
  selectedProjectIdRef.current = selectedProjectId;
  const notificationsEnabledRef = useRef<boolean>(false);
  notificationsEnabledRef.current = desktopNotificationsEnabled;
  const auditFilterRef = useRef<AuditQueryFilter>(auditFilter);
  auditFilterRef.current = auditFilter;
  const selectedDiffFilePathRef = useRef<string | null>(selectedDiffFilePath);
  selectedDiffFilePathRef.current = selectedDiffFilePath;
  const streamingDraftRef = useRef<StreamingTurnDraft | null>(streamingDraft);
  streamingDraftRef.current = streamingDraft;

  // 同步主題至 <html data-theme="...">
  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.dataset.theme = theme;
    }
    try {
      window.sessionStorage.setItem(THEME_SESSION_KEY, theme);
    } catch {
      // 忽略 sessionStorage 例外
    }
  }, [theme]);

  const setBusyField = useCallback(
    <K extends keyof DeskBusyState>(key: K, value: DeskBusyState[K]) => {
      setBusy((prev) => (prev[key] === value ? prev : { ...prev, [key]: value }));
    },
    [],
  );

  const pushToast = useCallback(
    (level: ToastNotice['level'], title: string, detail?: string) => {
      const id = `toast_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const notice: ToastNotice = {
        id,
        level,
        title,
        ...(detail ? { detail } : {}),
        createdAt: new Date().toISOString(),
      };
      setToasts((prev) => [notice, ...prev].slice(0, MAX_TOASTS));
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((item) => item.id !== id));
      }, 6_000);
    },
    [],
  );

  const notifyBackgroundDesktop = useCallback((title: string, body: string) => {
    if (
      !notificationsEnabledRef.current ||
      typeof window === 'undefined' ||
      !('Notification' in window) ||
      window.Notification.permission !== 'granted'
    ) {
      return;
    }
    if (typeof document !== 'undefined' && !document.hidden) {
      return;
    }
    try {
      new window.Notification(title, { body });
    } catch {
      // 忽略瀏覽器通知例外
    }
  }, []);

  const requireApi = useCallback((): DeskApiClient => {
    if (!apiRef.current) {
      throw new Error('尚未連線至本機助手空間，請先輸入登入驗證碼。');
    }
    return apiRef.current;
  }, []);

  const loadModels = useCallback(
    async (provider: ProviderId, refresh = false): Promise<DynamicModelInfo[]> => {
      const api = requireApi();
      setModelsByProvider((prev) => ({
        ...prev,
        [provider]: { ...prev[provider], loading: true },
      }));
      try {
        const res = await api.listModels(provider, { refresh });
        setModelsByProvider((prev) => ({
          ...prev,
          [provider]: {
            provider,
            models: res.models,
            fetchedAt: res.fetchedAt,
            fromCache: res.fromCache,
            warning: res.warning,
            loading: false,
          },
        }));
        return res.models;
      } catch (err) {
        const msg = formatErrorMessage(err, `查詢 ${provider} 可用模型失敗`);
        setModelsByProvider((prev) => ({
          ...prev,
          [provider]: { ...prev[provider], loading: false, warning: msg },
        }));
        return [];
      }
    },
    [requireApi],
  );

  const refreshDoctor = useCallback(async () => {
    const api = requireApi();
    setBusyField('refreshingDoctor', true);
    try {
      const doctor = await api.getDoctor();
      setProviders(doctor.providers);
      setDoctorCheckedAt(doctor.checkedAt);
      setModelsByProvider((prev) => {
        const next = { ...prev };
        for (const item of doctor.providers) {
          if (item.models.length > 0) {
            next[item.provider] = {
              provider: item.provider,
              models: item.models,
              fetchedAt: doctor.checkedAt,
              fromCache: false,
              loading: false,
            };
          }
        }
        return next;
      });
    } catch (err) {
      setErrorMessage(formatErrorMessage(err, '檢查 AI 助手狀態失敗'));
    } finally {
      setBusyField('refreshingDoctor', false);
    }
  }, [requireApi, setBusyField]);

  const refreshProjectGitStatus = useCallback(
    async (projectId: string): Promise<RepoGitStatus | null> => {
      const api = requireApi();
      try {
        const { status } = await api.getProjectGitStatus(projectId);
        setProjectGitStatusById((prev) => ({ ...prev, [projectId]: status }));
        return status;
      } catch {
        return null;
      }
    },
    [requireApi],
  );

  const refreshWorktrees = useCallback(
    async (projectId: string): Promise<WorktreeInfo[]> => {
      const api = requireApi();
      try {
        const { worktrees } = await api.listWorktrees(projectId);
        setWorktreesByProjectId((prev) => ({ ...prev, [projectId]: worktrees }));
        return worktrees;
      } catch {
        return [];
      }
    },
    [requireApi],
  );

  const loadAuditLogs = useCallback(
    async (nextFilter?: AuditQueryFilter) => {
      const api = requireApi();
      const effectiveFilter = nextFilter ?? auditFilterRef.current;
      if (nextFilter) {
        auditFilterRef.current = nextFilter;
        setAuditFilter(nextFilter);
      }
      setBusyField('loadingAudit', true);
      try {
        const res = await api.queryAuditLogs(effectiveFilter);
        setAuditLogs(res.entries);
        setAuditTotal(res.total);
      } catch (err) {
        setErrorMessage(formatErrorMessage(err, '載入動作紀錄失敗'));
      } finally {
        setBusyField('loadingAudit', false);
      }
    },
    [requireApi, setBusyField],
  );

  const refreshDiffSummary = useCallback(
    async (baseRef?: string) => {
      const api = apiRef.current;
      const threadId = selectedThreadIdRef.current;
      const projectId = selectedProjectIdRef.current;
      if (!api || (!threadId && !projectId)) {
        setDiffFiles([]);
        setSelectedDiffFilePath(null);
        setSelectedInlineDiff(null);
        return;
      }
      setBusyField('loadingDiff', true);
      try {
        const res = await api.getDiffSummary({
          ...(threadId ? { threadId } : { projectId: projectId! }),
          ...(baseRef ? { baseRef } : {}),
        });
        setDiffFiles(res.files);
        setDiffBaseRef(res.baseRef);
        const currentFile = selectedDiffFilePathRef.current;
        if (currentFile && !res.files.some((f) => f.filePath === currentFile)) {
          setSelectedDiffFilePath(null);
          setSelectedInlineDiff(null);
        }
      } catch {
        setDiffFiles([]);
      } finally {
        setBusyField('loadingDiff', false);
      }
    },
    [setBusyField],
  );

  const selectDiffFile = useCallback(
    async (filePath: string | null, baseRef?: string) => {
      setSelectedDiffFilePath(filePath);
      if (!filePath) {
        setSelectedInlineDiff(null);
        return;
      }
      const api = requireApi();
      const threadId = selectedThreadIdRef.current;
      const projectId = selectedProjectIdRef.current;
      if (!threadId && !projectId) {
        return;
      }
      setBusyField('loadingDiff', true);
      try {
        const { diff } = await api.getInlineDiff({
          ...(threadId ? { threadId } : { projectId: projectId! }),
          filePath,
          ...(baseRef ? { baseRef } : {}),
        });
        setSelectedInlineDiff(diff);
      } catch (err) {
        setErrorMessage(formatErrorMessage(err, `讀取檔案修改內容失敗（${filePath}）`));
      } finally {
        setBusyField('loadingDiff', false);
      }
    },
    [requireApi, setBusyField],
  );

  /**
   * 載入單一對話詳情，並以 threadId 合併更新 pendingApprovals（絕不抹除其他對話的待確認項）。
   */
  const loadThreadDetailInternal = useCallback(
    async (threadId: string) => {
      const api = apiRef.current;
      if (!api) {
        return;
      }
      try {
        const detail = await api.getThreadDetail(threadId);
        setThreads((prev) => upsertById(prev, detail.thread));
        setPendingApprovals((prev) => {
          const others = prev.filter((item) => item.threadId !== threadId);
          return [...detail.pendingApprovals, ...others];
        });

        // 僅在仍停留在該對話時更新主畫面列表，避免快速切換對話造成競態覆寫
        if (selectedThreadIdRef.current === threadId) {
          setTurns(detail.turns);
          setCheckpoints(detail.checkpoints);
          setSelectedProjectId(detail.thread.projectId);
          await refreshDiffSummary();
        }
      } catch (err) {
        setErrorMessage(formatErrorMessage(err, '載入對話紀錄失敗'));
      }
    },
    [refreshDiffSummary],
  );

  const handleStreamEvent = useCallback(
    (event: AgentStreamEvent) => {
      if (event.threadId !== selectedThreadIdRef.current) {
        if (event.type === 'approval_required') {
          setPendingApprovals((prev) => upsertById(prev, event.request, true));
          notifyBackgroundDesktop('LocalAgentDesk 需要你的確認', event.request.title);
          pushToast('warn', '其他對話有動作等你確認', event.request.title);
        } else if (event.type === 'approval_resolved') {
          setPendingApprovals((prev) =>
            prev.filter((item) => item.id !== event.decision.requestId),
          );
        }
        return;
      }

      setStreamEvents((prev) => {
        if (prev.some((item) => item.id === event.id)) {
          return prev;
        }
        const next = [...prev, event];
        return next.length > MAX_STREAM_EVENTS ? next.slice(-MAX_STREAM_EVENTS) : next;
      });

      switch (event.type) {
        case 'init': {
          setStreamingDraft({
            turnId: event.turnId,
            provider: event.provider,
            assistantText: '',
            thoughtText: '',
            toolCalls: [],
          });
          // 雙 AI 會議室的後續發言由後端自動建立新 Turn，收到 init 時同步載入最新回合列表以顯示階段標籤
          void loadThreadDetailInternal(event.threadId);
          break;
        }
        case 'text_delta': {
          setStreamingDraft((prev) => {
            const base: StreamingTurnDraft =
              prev && prev.turnId === event.turnId
                ? prev
                : {
                    turnId: event.turnId,
                    provider: event.provider,
                    assistantText: '',
                    thoughtText: '',
                    toolCalls: [],
                  };
            return { ...base, assistantText: base.assistantText + event.delta };
          });
          break;
        }
        case 'thought_delta': {
          setStreamingDraft((prev) => {
            const base: StreamingTurnDraft =
              prev && prev.turnId === event.turnId
                ? prev
                : {
                    turnId: event.turnId,
                    provider: event.provider,
                    assistantText: '',
                    thoughtText: '',
                    toolCalls: [],
                  };
            return { ...base, thoughtText: base.thoughtText + event.delta };
          });
          break;
        }
        case 'tool_call': {
          setStreamingDraft((prev) => {
            const base: StreamingTurnDraft =
              prev && prev.turnId === event.turnId
                ? prev
                : { turnId: event.turnId, assistantText: '', thoughtText: '', toolCalls: [] };
            return {
              ...base,
              toolCalls: [
                ...base.toolCalls,
                {
                  callId: event.callId,
                  toolName: event.toolName,
                  command: event.command,
                  targetPaths: event.targetPaths,
                  status: 'running',
                },
              ],
            };
          });
          break;
        }
        case 'tool_result': {
          setStreamingDraft((prev) => {
            if (!prev || prev.turnId !== event.turnId) {
              return prev;
            }
            return {
              ...prev,
              toolCalls: prev.toolCalls.map((call) =>
                call.callId === event.callId
                  ? {
                      ...call,
                      status: event.success ? 'success' : 'error',
                      output: event.output,
                      error: event.error,
                      durationMs: event.durationMs,
                    }
                  : call,
              ),
            };
          });
          break;
        }
        case 'terminal_output': {
          const line: TerminalLogLine = {
            id: event.id,
            threadId: event.threadId,
            turnId: event.turnId,
            timestamp: event.timestamp,
            stream: event.stream,
            chunk: event.chunk,
            command: event.command,
            exitCode: event.exitCode,
          };
          setTerminalLines((prev) => {
            const next = [...prev, line];
            return next.length > MAX_TERMINAL_LINES ? next.slice(-MAX_TERMINAL_LINES) : next;
          });
          break;
        }
        case 'approval_required': {
          setPendingApprovals((prev) => upsertById(prev, event.request, true));
          setTurns((prev) =>
            prev.map((item) =>
              item.id === event.turnId ? { ...item, status: 'awaiting-approval' } : item,
            ),
          );
          notifyBackgroundDesktop('LocalAgentDesk 需要你的確認', event.request.title);
          break;
        }
        case 'approval_resolved': {
          setPendingApprovals((prev) =>
            prev.filter((item) => item.id !== event.decision.requestId),
          );
          setTurns((prev) =>
            prev.map((item) =>
              item.id === event.turnId && item.status === 'awaiting-approval'
                ? { ...item, status: 'running' }
                : item,
            ),
          );
          if (event.decision.decidedBy === 'policy-guard' && event.decision.decision === 'reject') {
            pushToast(
              'warn',
              '本機安全保護已自動擋下危險動作',
              event.decision.reason ?? '觸發敏感檔案或危險指令保護規則',
            );
          }
          break;
        }
        case 'checkpoint_created': {
          setCheckpoints((prev) => upsertById(prev, event.checkpoint));
          setTurns((prev) =>
            prev.map((item) =>
              item.id === event.turnId
                ? { ...item, checkpointRef: event.checkpoint.refName }
                : item,
            ),
          );
          void refreshDiffSummary();
          break;
        }
        case 'error': {
          setErrorMessage(event.message);
          pushToast('error', '對話執行發生問題', event.message);
          break;
        }
        case 'turn_completed': {
          // 立即將最新串流回覆與結束狀態同步進 turns，確保氣泡不等網路輪詢就瞬間完成
          const draft = streamingDraftRef.current;
          const draftText = draft && draft.turnId === event.turnId ? draft.assistantText : '';
          const draftThought = draft && draft.turnId === event.turnId ? draft.thoughtText : '';

          setTurns((prev) =>
            prev.map((item) =>
              item.id === event.turnId
                ? {
                    ...item,
                    status: event.status,
                    assistantText: event.finalText ?? (draftText || item.assistantText),
                    ...(draftThought ? { thoughtText: draftThought } : {}),
                    ...(event.usage ? { usage: event.usage } : {}),
                    completedAt: event.timestamp,
                    durationMs: event.durationMs,
                  }
                : item,
            ),
          );
          setStreamingDraft((prev) => (prev?.turnId === event.turnId ? null : prev));
          void loadThreadDetailInternal(event.threadId);
          notifyBackgroundDesktop(
            'LocalAgentDesk 回覆完成',
            event.status === 'completed'
              ? 'AI 助手已完成這輪任務，可回到視窗查看回覆與修改內容。'
              : `這輪對話已結束（狀態：${event.status}）。`,
          );
          break;
        }
        case 'usage_update':
          break;
      }
    },
    [loadThreadDetailInternal, notifyBackgroundDesktop, pushToast, refreshDiffSummary],
  );

  const handleWsMessage = useCallback(
    (msg: WsServerMessage) => {
      switch (msg.type) {
        case 'stream_event': {
          handleStreamEvent(msg.event);
          break;
        }
        case 'thread_updated': {
          setThreads((prev) => upsertById(prev, msg.thread, true));
          if (
            msg.thread.id === selectedThreadIdRef.current &&
            (msg.thread.status === 'idle' || msg.thread.status === 'error')
          ) {
            // 雙重保險：當執行緒回到 idle/error 時同步最新回合詳情，避免殘留等待狀態
            void loadThreadDetailInternal(msg.thread.id);
          }
          break;
        }
        case 'doctor_updated': {
          setProviders(msg.providers);
          setDoctorCheckedAt(new Date().toISOString());
          break;
        }
        case 'approval_updated': {
          if (msg.request.status === 'pending') {
            setPendingApprovals((prev) => upsertById(prev, msg.request, true));
          } else {
            setPendingApprovals((prev) => prev.filter((item) => item.id !== msg.request.id));
          }
          break;
        }
        case 'error': {
          setErrorMessage(msg.message);
          break;
        }
        case 'connected':
        case 'pong':
        case 'subscribed':
        case 'unsubscribed':
          break;
      }
    },
    [handleStreamEvent, loadThreadDetailInternal],
  );

  // 初始化單例 DeskWsClient 並於卸載時安全斷線
  useEffect(() => {
    const ws = new DeskWsClient();
    wsRef.current = ws;
    const offMsg = ws.onMessage(handleWsMessage);
    const offStatus = ws.onStatusChange((status, detail) => {
      setWsStatus(status);
      setWsStatusDetail(detail ?? null);
      if (status === 'auth-error' && detail) {
        setErrorMessage(detail);
      }
    });
    return () => {
      offMsg();
      offStatus();
      ws.disconnect();
      wsRef.current = null;
    };
  }, [handleWsMessage]);

  const refreshAll = useCallback(async () => {
    const api = requireApi();
    const [info, doctor, cliSetupRes, projectRes, threadRes, pendingRes, auditRes] =
      await Promise.all([
        api.getInfo(),
        api.getDoctor(),
        api.getCliSetup(false).catch(() => null),
        api.listProjects(),
        api.listThreads(),
        api.listApprovals({ status: 'pending' }),
        api.queryAuditLogs({ limit: 100, offset: 0 }),
      ]);

    setServerInfo(info);
    setProviders(doctor.providers);
    setDoctorCheckedAt(doctor.checkedAt);
    if (cliSetupRes) {
      setCliSetupProviders(cliSetupRes.providers);
      setUserPathSupported(cliSetupRes.userPathSupported);
    }
    setProjects(projectRes.projects);
    setThreads(threadRes.threads);
    setPendingApprovals(pendingRes.approvals);
    setAuditLogs(auditRes.entries);
    setAuditTotal(auditRes.total);

    setModelsByProvider((prev) => {
      const next = { ...prev };
      for (const provider of PROVIDER_IDS) {
        const matched = doctor.providers.find((p) => p.provider === provider);
        if (matched && matched.models.length > 0) {
          next[provider] = {
            provider,
            models: matched.models,
            fetchedAt: doctor.checkedAt,
            fromCache: false,
            loading: false,
          };
        }
      }
      return next;
    });

    await Promise.all(projectRes.projects.map((proj) => refreshProjectGitStatus(proj.id)));

    const nextProjectId =
      selectedProjectIdRef.current &&
      projectRes.projects.some((p) => p.id === selectedProjectIdRef.current)
        ? selectedProjectIdRef.current
        : (projectRes.projects[0]?.id ?? null);
    setSelectedProjectId(nextProjectId);

    const nextThreadId =
      selectedThreadIdRef.current &&
      threadRes.threads.some((t) => t.id === selectedThreadIdRef.current)
        ? selectedThreadIdRef.current
        : (threadRes.threads[0]?.id ?? null);

    if (nextThreadId) {
      setSelectedThreadId(nextThreadId);
      selectedThreadIdRef.current = nextThreadId;
      wsRef.current?.subscribeThread(nextThreadId);
      await loadThreadDetailInternal(nextThreadId);
    }
  }, [loadThreadDetailInternal, refreshProjectGitStatus, requireApi]);

  const connect = useCallback(
    async (rawBaseUrl: string, rawToken: string): Promise<boolean> => {
      const trimmedToken = rawToken.trim();
      if (!trimmedToken) {
        setErrorMessage('請貼上啟動視窗提供的一次性登入驗證碼。');
        setConnectionStatus('auth-required');
        return false;
      }

      let safeBaseUrl: string;
      try {
        safeBaseUrl = normalizeLoopbackBaseUrl(rawBaseUrl);
      } catch (err) {
        setErrorMessage(formatErrorMessage(err, '本機位址格式不正確'));
        setConnectionStatus('error');
        return false;
      }

      setBusyField('connecting', true);
      setErrorMessage(null);
      setConnectionStatus('connecting');

      try {
        const client = new DeskApiClient({ baseUrl: safeBaseUrl, token: trimmedToken });
        const info = await client.getInfo();
        apiRef.current = client;
        saveSessionAuth({ baseUrl: safeBaseUrl, token: trimmedToken });
        setBaseUrl(safeBaseUrl);
        setHasToken(true);
        setServerInfo(info);
        setConnectionStatus('connected');

        wsRef.current?.connect({ baseUrl: safeBaseUrl, token: trimmedToken });
        await refreshAll();
        pushToast('success', '已連線到本機助手空間', `${info.host}:${info.port}`);
        return true;
      } catch (err) {
        apiRef.current = null;
        wsRef.current?.disconnect();
        const isAuthFail =
          err instanceof ApiClientError && (err.status === 401 || err.status === 403);
        if (isAuthFail) {
          clearSessionAuth();
          setHasToken(false);
          setConnectionStatus('auth-required');
        } else {
          setConnectionStatus('error');
        }
        setErrorMessage(formatErrorMessage(err, '連線到本機助手空間失敗'));
        return false;
      } finally {
        setBusyField('connecting', false);
      }
    },
    [pushToast, refreshAll, setBusyField],
  );

  const disconnect = useCallback(() => {
    wsRef.current?.disconnect();
    apiRef.current = null;
    clearSessionAuth();
    setHasToken(false);
    setServerInfo(null);
    setConnectionStatus('auth-required');
    setErrorMessage(null);
    setTurns([]);
    setStreamEvents([]);
    setStreamingDraft(null);
    setPendingApprovals([]);
    setCheckpoints([]);
    setDiffFiles([]);
    setSelectedInlineDiff(null);
    setRightDrawerOpen(false);
    setAssistantModalOpen(false);
  }, []);

  // 啟動時若已有來自 #token=... 或同分頁 sessionStorage 的憑證，自動連線
  useEffect(() => {
    const initial = initialAuthRef.current;
    if (initial.token) {
      void connect(initial.baseUrl, initial.token);
    }
  }, [connect]);

  // --- 專案資料夾與獨立副本 ---

  const selectProject = useCallback(
    (projectId: string | null) => {
      setSelectedProjectId(projectId);
      if (projectId) {
        void refreshProjectGitStatus(projectId);
        void refreshWorktrees(projectId);
      }
    },
    [refreshProjectGitStatus, refreshWorktrees],
  );

  const addProject = useCallback(
    async (
      rootPath: string,
      name?: string,
      notes?: string,
    ): Promise<ProjectWhitelistEntry | null> => {
      const api = requireApi();
      setBusyField('addingProject', true);
      setErrorMessage(null);
      try {
        const res = await api.addProject({ rootPath, name, notes });
        setProjects((prev) => upsertById(prev, res.project, true));
        setProjectGitStatusById((prev) => ({ ...prev, [res.project.id]: res.gitStatus }));
        setSelectedProjectId(res.project.id);
        pushToast('success', '已加入授權資料夾', res.project.name);
        return res.project;
      } catch (err) {
        const msg = formatErrorMessage(err, '加入資料夾失敗');
        setErrorMessage(msg);
        pushToast('error', '加入資料夾失敗', msg);
        return null;
      } finally {
        setBusyField('addingProject', false);
      }
    },
    [pushToast, requireApi, setBusyField],
  );

  const removeProject = useCallback(
    async (projectId: string): Promise<boolean> => {
      const api = requireApi();
      try {
        await api.removeProject(projectId);
        setProjects((prev) => prev.filter((item) => item.id !== projectId));
        setSelectedProjectId((prev) => (prev === projectId ? null : prev));
        pushToast('info', '已取消該資料夾授權');
        return true;
      } catch (err) {
        setErrorMessage(formatErrorMessage(err, '取消資料夾授權失敗'));
        return false;
      }
    },
    [pushToast, requireApi],
  );

  const createWorktree = useCallback(
    async (
      projectId: string,
      options?: { threadId?: string; branchName?: string; baseBranch?: string },
    ): Promise<WorktreeInfo | null> => {
      const api = requireApi();
      try {
        const { worktree } = await api.createWorktree({ projectId, ...options });
        await refreshWorktrees(projectId);
        pushToast('success', '已建立獨立安全副本', worktree.branch);
        return worktree;
      } catch (err) {
        setErrorMessage(formatErrorMessage(err, '建立獨立安全副本失敗'));
        return null;
      }
    },
    [pushToast, refreshWorktrees, requireApi],
  );

  const removeWorktree = useCallback(
    async (projectId: string, worktreeId: string, force = false): Promise<boolean> => {
      const api = requireApi();
      try {
        await api.removeWorktree(worktreeId, { projectId, force });
        await refreshWorktrees(projectId);
        pushToast('info', '已移除獨立副本');
        return true;
      } catch (err) {
        setErrorMessage(formatErrorMessage(err, '移除獨立副本失敗'));
        return false;
      }
    },
    [pushToast, refreshWorktrees, requireApi],
  );

  const cleanupOrphanWorktrees = useCallback(
    async (projectId: string): Promise<string[]> => {
      const api = requireApi();
      try {
        const { cleanedPaths } = await api.cleanupOrphanWorktrees(projectId);
        await refreshWorktrees(projectId);
        pushToast('info', `已清理不再使用的副本（共 ${cleanedPaths.length} 個）`);
        return cleanedPaths;
      } catch (err) {
        setErrorMessage(formatErrorMessage(err, '清理副本失敗'));
        return [];
      }
    },
    [pushToast, refreshWorktrees, requireApi],
  );

  // --- 對話、回合與確認 ---

  const selectThread = useCallback(
    async (threadId: string | null) => {
      const prevId = selectedThreadIdRef.current;
      if (prevId && prevId !== threadId) {
        wsRef.current?.unsubscribeThread(prevId);
      }

      setSelectedThreadId(threadId);
      selectedThreadIdRef.current = threadId;
      setStreamEvents([]);
      setStreamingDraft(null);
      setSelectedDiffFilePath(null);
      setSelectedInlineDiff(null);

      if (!threadId) {
        setTurns([]);
        setCheckpoints([]);
        setDiffFiles([]);
        return;
      }

      wsRef.current?.subscribeThread(threadId, 0);
      await loadThreadDetailInternal(threadId);
    },
    [loadThreadDetailInternal],
  );

  const createThread = useCallback(
    async (req: CreateThreadRequest): Promise<Thread | null> => {
      const api = requireApi();
      setBusyField('creatingThread', true);
      setErrorMessage(null);
      try {
        const { thread } = await api.createThread(req);
        setThreads((prev) => upsertById(prev, thread, true));
        await selectThread(thread.id);
        if (req.useWorktree) {
          void refreshWorktrees(req.projectId);
        }
        pushToast('success', '已開啟新對話', thread.title);
        return thread;
      } catch (err) {
        const msg = formatErrorMessage(err, '建立新對話失敗');
        setErrorMessage(msg);
        pushToast('error', '建立新對話失敗', msg);
        return null;
      } finally {
        setBusyField('creatingThread', false);
      }
    },
    [pushToast, refreshWorktrees, requireApi, selectThread, setBusyField],
  );

  const deleteThread = useCallback(
    async (threadId: string): Promise<boolean> => {
      const api = requireApi();
      try {
        await api.deleteThread(threadId);
        wsRef.current?.resetThreadSeq(threadId);
        setThreads((prev) => prev.filter((item) => item.id !== threadId));
        setPendingApprovals((prev) => prev.filter((item) => item.threadId !== threadId));
        if (selectedThreadIdRef.current === threadId) {
          await selectThread(null);
        }
        pushToast('info', '已刪除對話');
        return true;
      } catch (err) {
        setErrorMessage(formatErrorMessage(err, '刪除對話失敗'));
        return false;
      }
    },
    [pushToast, requireApi, selectThread],
  );

  const switchThreadProvider = useCallback(
    async (
      threadId: string,
      provider: ProviderId,
      options: { modelId?: string | null; injectHandoff?: boolean } = {},
    ): Promise<HandoffPayload | undefined> => {
      const api = requireApi();
      try {
        const res = await api.updateThreadProvider(threadId, {
          provider,
          modelId: options.modelId ?? null,
          injectHandoff: options.injectHandoff,
        });
        setThreads((prev) => upsertById(prev, res.thread));
        if (res.handoff) {
          setLastHandoff(res.handoff);
        }
        pushToast(
          'success',
          `已切換助手為 ${provider}`,
          res.handoff ? '已自動整理前情提要，下一則訊息會帶給新助手' : undefined,
        );
        return res.handoff;
      } catch (err) {
        setErrorMessage(formatErrorMessage(err, '切換 AI 助手失敗'));
        return undefined;
      }
    },
    [pushToast, requireApi],
  );

  const updateApprovalMode = useCallback(
    async (threadId: string, approvalMode: ApprovalMode): Promise<boolean> => {
      const api = requireApi();
      try {
        const { thread } = await api.updateThreadApprovalMode(threadId, { approvalMode });
        setThreads((prev) => upsertById(prev, thread));
        pushToast(
          'info',
          approvalMode === 'approval-required'
            ? '已切換為「每次修改前先問我」'
            : '已切換為「安全改檔自動同意」',
        );
        return true;
      } catch (err) {
        setErrorMessage(formatErrorMessage(err, '切換確認方式失敗'));
        return false;
      }
    },
    [pushToast, requireApi],
  );

  const startTurn = useCallback(
    async (
      prompt: string,
      options: { attachments?: Attachment[]; modelId?: string | null; includeHistory?: boolean } = {},
    ): Promise<Turn | null> => {
      const threadId = selectedThreadIdRef.current;
      if (!threadId) {
        setErrorMessage('請先選擇或開啟一個對話。');
        return null;
      }
      const api = requireApi();
      setBusyField('startingTurn', true);
      setErrorMessage(null);
      try {
        const { turn } = await api.startTurn(threadId, {
          prompt,
          attachments: options.attachments,
          modelId: options.modelId,
          includeHistory: options.includeHistory,
        });
        setTurns((prev) => upsertById(prev, turn));
        return turn;
      } catch (err) {
        const msg = formatErrorMessage(err, '傳送訊息失敗');
        setErrorMessage(msg);
        pushToast('error', '傳送訊息失敗', msg);
        return null;
      } finally {
        setBusyField('startingTurn', false);
      }
    },
    [pushToast, requireApi, setBusyField],
  );

  const startMeeting = useCallback(
    async (req: StartMeetingRequest): Promise<StartMeetingResponse | null> => {
      const threadId = selectedThreadIdRef.current;
      if (!threadId) {
        setErrorMessage('請先選擇或開啟一個對話。');
        return null;
      }
      const api = requireApi();
      setBusyField('startingMeeting', true);
      setErrorMessage(null);
      try {
        const res = await api.startMeeting(threadId, req);
        pushToast(
          'info',
          '雙 AI 釐清會議已開始',
          `共 ${res.rounds} 輪（${res.totalSteps} 次發言），強制唯讀${res.noCode ? '且嚴禁輸出程式碼' : ''}`,
        );
        void loadThreadDetailInternal(threadId);
        return res;
      } catch (err) {
        const msg = formatErrorMessage(err, '啟動雙 AI 會議失敗');
        setErrorMessage(msg);
        pushToast('error', '啟動雙 AI 會議失敗', msg);
        return null;
      } finally {
        setBusyField('startingMeeting', false);
      }
    },
    [loadThreadDetailInternal, pushToast, requireApi, setBusyField],
  );

  const abortActiveThread = useCallback(async (): Promise<boolean> => {
    const threadId = selectedThreadIdRef.current;
    if (!threadId) {
      return false;
    }
    const api = requireApi();
    try {
      const res = await api.abortTurn(threadId);
      setStreamingDraft(null);
      setPendingApprovals((prev) => prev.filter((item) => item.threadId !== threadId));
      pushToast(
        'warn',
        '已停止目前任務',
        res.killedPids.length > 0 ? `已一併結束相關背景程式（${res.killedPids.length} 個）` : undefined,
      );
      await loadThreadDetailInternal(threadId);
      return true;
    } catch (err) {
      setErrorMessage(formatErrorMessage(err, '停止任務失敗'));
      return false;
    }
  }, [loadThreadDetailInternal, pushToast, requireApi]);

  const resolveApproval = useCallback(
    async (
      requestId: string,
      decision: 'approve' | 'reject',
      options: { scope?: ApprovalScope; reason?: string } = {},
    ): Promise<boolean> => {
      const api = requireApi();
      setBusyField('resolvingApprovalId', requestId);
      try {
        await api.resolveApproval(requestId, {
          decision,
          scope: options.scope,
          reason: options.reason,
        });
        setPendingApprovals((prev) => prev.filter((item) => item.id !== requestId));
        pushToast(
          decision === 'approve' ? 'success' : 'info',
          decision === 'approve' ? '已允許這項動作繼續執行' : '已拒絕這項動作',
        );
        return true;
      } catch (err) {
        setErrorMessage(formatErrorMessage(err, '送出確認結果失敗'));
        return false;
      } finally {
        setBusyField('resolvingApprovalId', null);
      }
    },
    [pushToast, requireApi, setBusyField],
  );

  // --- 檔案還原、時光機與換人接手 ---

  const restoreFile = useCallback(
    async (filePath: string, checkpointId?: string): Promise<boolean> => {
      const api = requireApi();
      const threadId = selectedThreadIdRef.current;
      const projectId = selectedProjectIdRef.current;
      if (!threadId && !projectId) {
        return false;
      }
      setBusyField('restoringGit', true);
      try {
        const res = await api.restoreFile({
          filePath,
          checkpointId,
          ...(threadId ? { threadId } : { projectId: projectId! }),
        });
        pushToast('success', `已復原檔案 ${res.filePath}`, `復原來源：${res.restoredFrom}`);
        await refreshDiffSummary();
        setSelectedInlineDiff(null);
        return true;
      } catch (err) {
        setErrorMessage(formatErrorMessage(err, `復原檔案失敗（${filePath}）`));
        return false;
      } finally {
        setBusyField('restoringGit', false);
      }
    },
    [pushToast, refreshDiffSummary, requireApi, setBusyField],
  );

  const restoreCheckpoint = useCallback(
    async (checkpointId: string): Promise<boolean> => {
      const api = requireApi();
      const threadId = selectedThreadIdRef.current;
      if (!threadId) {
        return false;
      }
      setBusyField('restoringGit', true);
      try {
        const res = await api.restoreCheckpoint({ checkpointId, threadId });
        pushToast(
          'success',
          `已回到第 ${res.checkpoint.turnNumber} 輪存檔點`,
          `共復原 ${res.restoredFilesCount} 個檔案`,
        );
        await refreshDiffSummary();
        setSelectedInlineDiff(null);
        return true;
      } catch (err) {
        setErrorMessage(formatErrorMessage(err, '回復存檔點失敗'));
        return false;
      } finally {
        setBusyField('restoringGit', false);
      }
    },
    [pushToast, refreshDiffSummary, requireApi, setBusyField],
  );

  const createHandoff = useCallback(
    async (toProvider: ProviderId, writeToFile: boolean): Promise<HandoffPayload | null> => {
      const api = requireApi();
      const threadId = selectedThreadIdRef.current;
      if (!threadId) {
        setErrorMessage('請先選擇對話再整理交接重點。');
        return null;
      }
      setBusyField('creatingHandoff', true);
      try {
        const res = await api.createHandoff({ threadId, toProvider, writeToFile });
        setLastHandoff(res.handoff);
        setLastHandoffWrittenPath(res.writtenPath ?? null);
        pushToast(
          'success',
          `已整理給 ${toProvider} 的交接重點`,
          res.writtenPath ? `已儲存至 ${res.writtenPath}` : undefined,
        );
        return res.handoff;
      } catch (err) {
        setErrorMessage(formatErrorMessage(err, '整理交接重點失敗'));
        return null;
      } finally {
        setBusyField('creatingHandoff', false);
      }
    },
    [pushToast, requireApi, setBusyField],
  );

  // --- UI 抽屜、彈窗、主題與桌面通知 ---

  const setTheme = useCallback((mode: ThemeMode) => {
    setThemeState(mode);
  }, []);

  const toggleTheme = useCallback(() => {
    setThemeState((prev) => (prev === 'dark' ? 'light' : 'dark'));
  }, []);

  const toggleRightDrawer = useCallback(() => {
    setRightDrawerOpen((prev) => !prev);
  }, []);

  const openRightDrawer = useCallback(
    (tab: RightPanelTab) => {
      setRightPanelTab(tab);
      setRightDrawerOpen(true);
      if (apiRef.current) {
        if (tab === 'diff') {
          void refreshDiffSummary();
        } else if (tab === 'audit') {
          void loadAuditLogs();
        }
      }
    },
    [loadAuditLogs, refreshDiffSummary],
  );

  const toggleTerminalDrawer = useCallback(() => {
    setTerminalDrawerOpen((prev) => !prev);
  }, []);

  const clearTerminalOutput = useCallback(() => {
    setTerminalLines([]);
  }, []);

  const toggleDesktopNotifications = useCallback(async () => {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      setNotificationPermission('unsupported');
      pushToast('warn', '目前瀏覽器不支援背景桌面提醒');
      return;
    }

    if (desktopNotificationsEnabled) {
      setDesktopNotificationsEnabled(false);
      pushToast('info', '已關閉背景桌面提醒');
      return;
    }

    let permission = window.Notification.permission;
    if (permission === 'default') {
      permission = await window.Notification.requestPermission();
    }
    setNotificationPermission(permission);

    if (permission === 'granted') {
      setDesktopNotificationsEnabled(true);
      pushToast('success', '已開啟背景桌面提醒', '需要確認動作或完成回覆時會主動通知你');
    } else {
      setDesktopNotificationsEnabled(false);
      pushToast('warn', '尚未取得通知權限', '請在瀏覽器網址列設定中允許通知');
    }
  }, [desktopNotificationsEnabled, pushToast]);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const clearError = useCallback(() => {
    setErrorMessage(null);
  }, []);

  // --- 本機 CLI 一鍵安裝、掃描綁定與安全 PATH 管理 ---

  const refreshCliSetup = useCallback(
    async (scan = false) => {
      const api = requireApi();
      setBusyField('scanningCli', true);
      try {
        const res = scan ? await api.scanCliSetup() : await api.getCliSetup(false);
        setCliSetupProviders(res.providers);
        setUserPathSupported(res.userPathSupported);
        if (scan) {
          pushToast('info', '已完成本機助手檔案掃描');
        }
      } catch (err) {
        setErrorMessage(formatErrorMessage(err, '讀取本機助手安裝狀態失敗'));
      } finally {
        setBusyField('scanningCli', false);
      }
    },
    [pushToast, requireApi, setBusyField],
  );

  const runCliMutation = useCallback(
    async (
      provider: ManageableProviderId,
      fallbackError: string,
      executor: (api: DeskApiClient) => Promise<{
        providers: ProviderHealthStatus[];
        setupProviders: ProviderCliSetupInfo[];
        message: string;
        output?: string;
      }>,
    ): Promise<boolean> => {
      const api = requireApi();
      setBusyField('cliActionProvider', provider);
      setErrorMessage(null);
      try {
        const res = await executor(api);
        setProviders(res.providers);
        setDoctorCheckedAt(new Date().toISOString());
        setCliSetupProviders(res.setupProviders);
        if (res.output) {
          setCliActionLogsByProvider((prev) => ({ ...prev, [provider]: res.output }));
        }
        setModelsByProvider((prev) => {
          const next = { ...prev };
          const matched = res.providers.find((p) => p.provider === provider);
          if (matched) {
            next[provider] = {
              provider,
              models: matched.models,
              fetchedAt: new Date().toISOString(),
              fromCache: false,
              loading: false,
            };
          }
          return next;
        });
        pushToast('success', res.message);
        return true;
      } catch (err) {
        const msg = formatErrorMessage(err, fallbackError);
        setErrorMessage(msg);
        pushToast('error', fallbackError, msg);
        return false;
      } finally {
        setBusyField('cliActionProvider', null);
      }
    },
    [pushToast, requireApi, setBusyField],
  );

  const bindCliExecutable = useCallback(
    (provider: ManageableProviderId, executablePath: string) =>
      runCliMutation(provider, '綁定本機執行檔路徑失敗', (api) =>
        api.bindCliExecutable(provider, { executablePath }),
      ),
    [runCliMutation],
  );

  const unbindCliExecutable = useCallback(
    (provider: ManageableProviderId) =>
      runCliMutation(provider, '取消自訂路徑綁定失敗', (api) => api.unbindCliExecutable(provider)),
    [runCliMutation],
  );

  const addCliToUserPath = useCallback(
    (provider: ManageableProviderId, directory?: string) =>
      runCliMutation(provider, '加入 Windows PATH 失敗', (api) =>
        api.addCliToUserPath(provider, { directory }),
      ),
    [runCliMutation],
  );

  const removeCliFromUserPath = useCallback(
    (provider: ManageableProviderId) =>
      runCliMutation(provider, '從 Windows PATH 移除失敗', (api) =>
        api.removeCliFromUserPath(provider),
      ),
    [runCliMutation],
  );

  const installCli = useCallback(
    (provider: ManageableProviderId, addToPath = true) =>
      runCliMutation(provider, '官方一鍵安裝失敗', (api) => api.installCli(provider, { addToPath })),
    [runCliMutation],
  );

  const uninstallCli = useCallback(
    (provider: ManageableProviderId, removeManagedPath = true) =>
      runCliMutation(provider, '官方移除安裝失敗', (api) =>
        api.uninstallCli(provider, { removeManagedPath }),
      ),
    [runCliMutation],
  );

  const state: DeskState = useMemo(
    () => ({
      baseUrl,
      hasToken,
      connectionStatus,
      wsStatus,
      wsStatusDetail,
      serverInfo,
      errorMessage,
      providers,
      doctorCheckedAt,
      cliSetupProviders,
      userPathSupported,
      cliActionLogsByProvider,
      modelsByProvider,
      projects,
      selectedProjectId,
      projectGitStatusById,
      worktreesByProjectId,
      threads,
      selectedThreadId,
      turns,
      streamEvents,
      streamingDraft,
      terminalLines,
      pendingApprovals,
      checkpoints,
      diffFiles,
      diffBaseRef,
      selectedDiffFilePath,
      selectedInlineDiff,
      auditLogs,
      auditTotal,
      auditFilter,
      lastHandoff,
      lastHandoffWrittenPath,
      theme,
      rightPanelTab,
      rightDrawerOpen,
      assistantModalOpen,
      terminalDrawerOpen,
      desktopNotificationsEnabled,
      notificationPermission,
      toasts,
      busy,
    }),
    [
      assistantModalOpen,
      auditFilter,
      auditLogs,
      auditTotal,
      baseUrl,
      busy,
      checkpoints,
      cliActionLogsByProvider,
      cliSetupProviders,
      connectionStatus,
      desktopNotificationsEnabled,
      diffBaseRef,
      diffFiles,
      doctorCheckedAt,
      errorMessage,
      hasToken,
      lastHandoff,
      lastHandoffWrittenPath,
      modelsByProvider,
      notificationPermission,
      pendingApprovals,
      projectGitStatusById,
      projects,
      providers,
      rightDrawerOpen,
      rightPanelTab,
      selectedDiffFilePath,
      selectedInlineDiff,
      selectedProjectId,
      selectedThreadId,
      serverInfo,
      streamEvents,
      streamingDraft,
      terminalDrawerOpen,
      terminalLines,
      theme,
      threads,
      toasts,
      turns,
      userPathSupported,
      worktreesByProjectId,
      wsStatus,
      wsStatusDetail,
    ],
  );

  const actions: DeskActions = useMemo(
    () => ({
      connect,
      disconnect,
      refreshAll,
      refreshDoctor,
      refreshCliSetup,
      bindCliExecutable,
      unbindCliExecutable,
      addCliToUserPath,
      removeCliFromUserPath,
      installCli,
      uninstallCli,
      loadModels,
      selectProject,
      addProject,
      removeProject,
      refreshProjectGitStatus,
      refreshWorktrees,
      createWorktree,
      removeWorktree,
      cleanupOrphanWorktrees,
      createThread,
      selectThread,
      deleteThread,
      switchThreadProvider,
      updateApprovalMode,
      startTurn,
      startMeeting,
      abortActiveThread,
      resolveApproval,
      refreshDiffSummary,
      selectDiffFile,
      restoreFile,
      restoreCheckpoint,
      loadAuditLogs,
      createHandoff,
      setTheme,
      toggleTheme,
      setRightPanelTab,
      setRightDrawerOpen,
      toggleRightDrawer,
      openRightDrawer,
      setAssistantModalOpen,
      setTerminalDrawerOpen,
      toggleTerminalDrawer,
      clearTerminalOutput,
      toggleDesktopNotifications,
      dismissToast,
      clearError,
    }),
    [
      abortActiveThread,
      addCliToUserPath,
      addProject,
      bindCliExecutable,
      cleanupOrphanWorktrees,
      clearError,
      clearTerminalOutput,
      connect,
      createHandoff,
      createThread,
      createWorktree,
      deleteThread,
      disconnect,
      dismissToast,
      installCli,
      loadAuditLogs,
      loadModels,
      openRightDrawer,
      refreshAll,
      refreshCliSetup,
      refreshDiffSummary,
      refreshDoctor,
      refreshProjectGitStatus,
      refreshWorktrees,
      removeCliFromUserPath,
      removeProject,
      removeWorktree,
      resolveApproval,
      restoreCheckpoint,
      restoreFile,
      selectDiffFile,
      selectProject,
      selectThread,
      setTheme,
      startMeeting,
      startTurn,
      switchThreadProvider,
      toggleDesktopNotifications,
      toggleRightDrawer,
      toggleTerminalDrawer,
      toggleTheme,
      unbindCliExecutable,
      uninstallCli,
      updateApprovalMode,
    ],
  );

  const selectedProject = useMemo(
    () => projects.find((item) => item.id === selectedProjectId) ?? null,
    [projects, selectedProjectId],
  );

  const selectedThread = useMemo(
    () => threads.find((item) => item.id === selectedThreadId) ?? null,
    [threads, selectedThreadId],
  );

  return { state, actions, selectedProject, selectedThread };
}
