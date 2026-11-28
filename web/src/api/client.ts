import {
  API_ROUTES,
  SESSION_TOKEN_HEADER,
  type AbortTurnResponse,
  type AddProjectRequest,
  type AddProjectResponse,
  type ApiErrorResponse,
  type AuditQueryFilter,
  type BindCliExecutableRequest,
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
  type InstallCliRequest,
  type ListApprovalsQuery,
  type ListApprovalsResponse,
  type ListCheckpointsResponse,
  type ListModelsResponse,
  type ListProjectsResponse,
  type ListThreadsQuery,
  type ListThreadsResponse,
  type ListWorktreesResponse,
  type ManageableProviderId,
  type ProjectWhitelistEntry,
  type ProviderId,
  type QueryAuditLogsResponse,
  type RemoveProjectResponse,
  type RemoveWorktreeRequest,
  type RemoveWorktreeResponse,
  type RepoGitStatus,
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
  type UninstallCliRequest,
  type UpdateThreadApprovalModeRequest,
  type UpdateThreadApprovalModeResponse,
  type UpdateThreadProviderRequest,
  type UpdateThreadProviderResponse,
} from '@local-agent-desk/shared';
import { normalizeLoopbackBaseUrl, type AuthCredentials } from './auth.js';

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function buildFriendlyHttpMessage(status: number, serverMessage?: string): string {
  if (serverMessage && serverMessage.trim().length > 0) {
    if (status === 401) {
      return `驗證失敗（401）：${serverMessage}，請確認 Session Token 是否與後端終端機一致。`;
    }
    if (status === 403) {
      return `安全策略拒絕（403）：${serverMessage}`;
    }
    return serverMessage;
  }

  switch (status) {
    case 400:
      return '請求參數格式無效，請檢查輸入內容。';
    case 401:
      return 'Session Token 無效或已過期，請重新輸入後端終端機顯示的一次性 Token。';
    case 403:
      return '請求遭本機安全防線拒絕（非允許的 Origin 或觸及敏感路徑／規則）。';
    case 404:
      return '找不到指定的資源或端點。';
    case 409:
      return '目前狀態衝突（例如執行緒仍在執行中或專案已存在於白名單）。';
    case 413:
      return '傳送的附件或內容超過本機伺服器大小上限。';
    default:
      return `本機伺服器回傳異常狀態碼（HTTP ${status}）。`;
  }
}

function appendQueryParams(
  pathname: string,
  params: Record<string, string | number | boolean | undefined | null>,
): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      search.set(key, String(value));
    }
  }
  const qs = search.toString();
  return qs.length > 0 ? `${pathname}?${qs}` : pathname;
}

/**
 * LocalAgentDesk 型別化本機 HTTP REST API 客戶端。
 * 強制僅連線至 127.0.0.1 / localhost，並統一於 Header 附加一次性 Session Token。
 */
export class DeskApiClient {
  private baseUrl: string;
  private token: string;

  constructor(credentials: AuthCredentials) {
    this.baseUrl = normalizeLoopbackBaseUrl(credentials.baseUrl);
    this.token = credentials.token.trim();
  }

  updateCredentials(credentials: AuthCredentials): void {
    this.baseUrl = normalizeLoopbackBaseUrl(credentials.baseUrl);
    this.token = credentials.token.trim();
  }

  getCredentials(): AuthCredentials {
    return { baseUrl: this.baseUrl, token: this.token };
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    pathWithQuery: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const safeBase = normalizeLoopbackBaseUrl(this.baseUrl);
    const headers: Record<string, string> = {
      Accept: 'application/json',
      [SESSION_TOKEN_HEADER]: this.token,
    };

    let serializedBody: string | undefined;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      serializedBody = JSON.stringify(body);
    }

    let response: Response;
    try {
      response = await fetch(`${safeBase}${pathWithQuery}`, {
        method,
        headers,
        body: serializedBody,
        signal,
        credentials: 'omit',
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new ApiClientError(0, 'REQUEST_ABORTED', '請求已取消');
      }
      throw new ApiClientError(
        0,
        'NETWORK_ERROR',
        `無法連線至本機控制中樞（${safeBase}），請確認後端服務已啟動。`,
      );
    }

    let parsedJson: unknown = null;
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('application/json')) {
      try {
        parsedJson = await response.json();
      } catch {
        parsedJson = null;
      }
    }

    if (!response.ok) {
      const apiErr = parsedJson as Partial<ApiErrorResponse> | null;
      const code = apiErr?.error?.code ?? `HTTP_${response.status}`;
      const message = buildFriendlyHttpMessage(response.status, apiErr?.error?.message);
      throw new ApiClientError(response.status, code, message, apiErr?.error?.details);
    }

    return parsedJson as T;
  }

  // --- 系統與診斷 ---

  getInfo(signal?: AbortSignal): Promise<ServerInfoResponse> {
    return this.request<ServerInfoResponse>('GET', API_ROUTES.INFO, undefined, signal);
  }

  getDoctor(signal?: AbortSignal): Promise<DoctorResponse> {
    return this.request<DoctorResponse>('GET', API_ROUTES.DOCTOR, undefined, signal);
  }

  listModels(
    provider: ProviderId,
    options: { refresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<ListModelsResponse> {
    const url = appendQueryParams(API_ROUTES.MODELS, {
      provider,
      refresh: options.refresh ? 'true' : undefined,
    });
    return this.request<ListModelsResponse>('GET', url, undefined, options.signal);
  }

  // --- 專案白名單 ---

  listProjects(signal?: AbortSignal): Promise<ListProjectsResponse> {
    return this.request<ListProjectsResponse>('GET', API_ROUTES.PROJECTS, undefined, signal);
  }

  addProject(req: AddProjectRequest): Promise<AddProjectResponse> {
    return this.request<AddProjectResponse>('POST', API_ROUTES.PROJECTS, req);
  }

  getProject(
    projectId: string,
    signal?: AbortSignal,
  ): Promise<{ project: ProjectWhitelistEntry; gitStatus: RepoGitStatus }> {
    return this.request<{ project: ProjectWhitelistEntry; gitStatus: RepoGitStatus }>(
      'GET',
      `${API_ROUTES.PROJECTS}/${encodeURIComponent(projectId)}`,
      undefined,
      signal,
    );
  }

  removeProject(projectId: string): Promise<RemoveProjectResponse> {
    return this.request<RemoveProjectResponse>(
      'DELETE',
      `${API_ROUTES.PROJECTS}/${encodeURIComponent(projectId)}`,
    );
  }

  // --- Threads 與 Turns ---

  listThreads(query: ListThreadsQuery = {}, signal?: AbortSignal): Promise<ListThreadsResponse> {
    const url = appendQueryParams(API_ROUTES.THREADS, {
      projectId: query.projectId,
      status: query.status,
    });
    return this.request<ListThreadsResponse>('GET', url, undefined, signal);
  }

  createThread(req: CreateThreadRequest): Promise<CreateThreadResponse> {
    return this.request<CreateThreadResponse>('POST', API_ROUTES.THREADS, req);
  }

  getThreadDetail(threadId: string, signal?: AbortSignal): Promise<GetThreadDetailResponse> {
    return this.request<GetThreadDetailResponse>(
      'GET',
      `${API_ROUTES.THREADS}/${encodeURIComponent(threadId)}`,
      undefined,
      signal,
    );
  }

  deleteThread(threadId: string): Promise<{ deletedThreadId: string }> {
    return this.request<{ deletedThreadId: string }>(
      'DELETE',
      `${API_ROUTES.THREADS}/${encodeURIComponent(threadId)}`,
    );
  }

  updateThreadProvider(
    threadId: string,
    req: UpdateThreadProviderRequest,
  ): Promise<UpdateThreadProviderResponse> {
    return this.request<UpdateThreadProviderResponse>(
      'PATCH',
      `${API_ROUTES.THREADS}/${encodeURIComponent(threadId)}/provider`,
      req,
    );
  }

  updateThreadApprovalMode(
    threadId: string,
    req: UpdateThreadApprovalModeRequest,
  ): Promise<UpdateThreadApprovalModeResponse> {
    return this.request<UpdateThreadApprovalModeResponse>(
      'PATCH',
      `${API_ROUTES.THREADS}/${encodeURIComponent(threadId)}/approval-mode`,
      req,
    );
  }

  startTurn(threadId: string, req: StartTurnRequest): Promise<StartTurnResponse> {
    return this.request<StartTurnResponse>(
      'POST',
      `${API_ROUTES.THREADS}/${encodeURIComponent(threadId)}/turns`,
      req,
    );
  }

  startMeeting(threadId: string, req: StartMeetingRequest): Promise<StartMeetingResponse> {
    return this.request<StartMeetingResponse>(
      'POST',
      `${API_ROUTES.THREADS}/${encodeURIComponent(threadId)}/meeting`,
      req,
    );
  }

  abortTurn(threadId: string): Promise<AbortTurnResponse> {
    return this.request<AbortTurnResponse>(
      'POST',
      `${API_ROUTES.THREADS}/${encodeURIComponent(threadId)}/abort`,
      {},
    );
  }

  // --- 核准閘門 ---

  listApprovals(
    query: ListApprovalsQuery = {},
    signal?: AbortSignal,
  ): Promise<ListApprovalsResponse> {
    const url = appendQueryParams(API_ROUTES.APPROVALS, {
      threadId: query.threadId,
      status: query.status,
    });
    return this.request<ListApprovalsResponse>('GET', url, undefined, signal);
  }

  resolveApproval(
    requestId: string,
    req: ResolveApprovalRequest,
  ): Promise<ResolveApprovalResponse> {
    return this.request<ResolveApprovalResponse>(
      'POST',
      `${API_ROUTES.APPROVALS}/${encodeURIComponent(requestId)}/resolve`,
      req,
    );
  }

  // --- Git 狀態、Worktree、Checkpoint、Diff 與還原 ---

  getProjectGitStatus(
    projectId: string,
    signal?: AbortSignal,
  ): Promise<GetProjectGitStatusResponse> {
    const url = appendQueryParams(`${API_ROUTES.GIT}/status`, { projectId });
    return this.request<GetProjectGitStatusResponse>('GET', url, undefined, signal);
  }

  listWorktrees(projectId: string, signal?: AbortSignal): Promise<ListWorktreesResponse> {
    const url = appendQueryParams(`${API_ROUTES.GIT}/worktrees`, { projectId });
    return this.request<ListWorktreesResponse>('GET', url, undefined, signal);
  }

  createWorktree(req: CreateWorktreeRequest): Promise<CreateWorktreeResponse> {
    return this.request<CreateWorktreeResponse>('POST', `${API_ROUTES.GIT}/worktrees`, req);
  }

  removeWorktree(
    worktreeId: string,
    options: RemoveWorktreeRequest & { projectId?: string } = {},
  ): Promise<RemoveWorktreeResponse> {
    const url = appendQueryParams(`${API_ROUTES.GIT}/worktrees/${encodeURIComponent(worktreeId)}`, {
      projectId: options.projectId,
      force: options.force ? 'true' : undefined,
    });
    return this.request<RemoveWorktreeResponse>('DELETE', url, {
      force: options.force,
      projectId: options.projectId,
    });
  }

  cleanupOrphanWorktrees(projectId: string): Promise<CleanupOrphanWorktreesResponse> {
    return this.request<CleanupOrphanWorktreesResponse>(
      'POST',
      `${API_ROUTES.GIT}/worktrees/cleanup`,
      { projectId },
    );
  }

  listCheckpoints(threadId: string, signal?: AbortSignal): Promise<ListCheckpointsResponse> {
    const url = appendQueryParams(`${API_ROUTES.GIT}/checkpoints`, { threadId });
    return this.request<ListCheckpointsResponse>('GET', url, undefined, signal);
  }

  getDiffSummary(
    params: { threadId?: string; projectId?: string; baseRef?: string },
    signal?: AbortSignal,
  ): Promise<GetDiffSummaryResponse> {
    const url = appendQueryParams(`${API_ROUTES.GIT}/diff`, {
      threadId: params.threadId,
      projectId: params.projectId,
      baseRef: params.baseRef,
    });
    return this.request<GetDiffSummaryResponse>('GET', url, undefined, signal);
  }

  getInlineDiff(
    params: {
      threadId?: string;
      projectId?: string;
      filePath: string;
      baseRef?: string;
      targetRef?: string;
    },
    signal?: AbortSignal,
  ): Promise<GetInlineDiffResponse> {
    const url = appendQueryParams(`${API_ROUTES.GIT}/diff/inline`, {
      threadId: params.threadId,
      projectId: params.projectId,
      filePath: params.filePath,
      baseRef: params.baseRef,
      targetRef: params.targetRef,
    });
    return this.request<GetInlineDiffResponse>('GET', url, undefined, signal);
  }

  restoreFile(
    req: RestoreFileRequest & { threadId?: string; projectId?: string },
  ): Promise<RestoreFileResponse> {
    return this.request<RestoreFileResponse>('POST', `${API_ROUTES.GIT}/restore-file`, req);
  }

  restoreCheckpoint(
    req: RestoreCheckpointRequest & { threadId?: string },
  ): Promise<RestoreCheckpointResponse> {
    return this.request<RestoreCheckpointResponse>(
      'POST',
      `${API_ROUTES.GIT}/restore-checkpoint`,
      req,
    );
  }

  // --- Audit Log 與 Handoff ---

  queryAuditLogs(
    filter: AuditQueryFilter = {},
    signal?: AbortSignal,
  ): Promise<QueryAuditLogsResponse> {
    const url = appendQueryParams(API_ROUTES.AUDIT, {
      projectId: filter.projectId,
      threadId: filter.threadId,
      provider: filter.provider,
      category: filter.category,
      severity: filter.severity,
      decision: filter.decision,
      since: filter.since,
      until: filter.until,
      search: filter.search,
      limit: filter.limit,
      offset: filter.offset,
    });
    return this.request<QueryAuditLogsResponse>('GET', url, undefined, signal);
  }

  createHandoff(req: CreateHandoffRequest): Promise<CreateHandoffResponse> {
    return this.request<CreateHandoffResponse>('POST', API_ROUTES.HANDOFF, req);
  }

  // --- 本機 CLI 一鍵安裝、掃描綁定與安全 Windows 使用者級 PATH 管理 ---

  getCliSetup(scan = false, signal?: AbortSignal): Promise<GetCliSetupResponse> {
    const url = appendQueryParams(API_ROUTES.CLI_SETUP, { scan: scan ? 'true' : undefined });
    return this.request<GetCliSetupResponse>('GET', url, undefined, signal);
  }

  scanCliSetup(): Promise<GetCliSetupResponse> {
    return this.request<GetCliSetupResponse>('POST', `${API_ROUTES.CLI_SETUP}/scan`, {});
  }

  bindCliExecutable(
    provider: ManageableProviderId,
    req: BindCliExecutableRequest,
  ): Promise<CliSetupMutationResponse> {
    return this.request<CliSetupMutationResponse>(
      'POST',
      `${API_ROUTES.CLI_SETUP}/${encodeURIComponent(provider)}/bind`,
      req,
    );
  }

  unbindCliExecutable(provider: ManageableProviderId): Promise<CliSetupMutationResponse> {
    return this.request<CliSetupMutationResponse>(
      'DELETE',
      `${API_ROUTES.CLI_SETUP}/${encodeURIComponent(provider)}/bind`,
    );
  }

  addCliToUserPath(
    provider: ManageableProviderId,
    req: CliPathAddRequest = {},
  ): Promise<CliSetupMutationResponse> {
    return this.request<CliSetupMutationResponse>(
      'POST',
      `${API_ROUTES.CLI_SETUP}/${encodeURIComponent(provider)}/path/add`,
      req,
    );
  }

  removeCliFromUserPath(provider: ManageableProviderId): Promise<CliSetupMutationResponse> {
    return this.request<CliSetupMutationResponse>(
      'POST',
      `${API_ROUTES.CLI_SETUP}/${encodeURIComponent(provider)}/path/remove`,
      {},
    );
  }

  installCli(
    provider: ManageableProviderId,
    req: InstallCliRequest = {},
  ): Promise<CliSetupMutationResponse> {
    return this.request<CliSetupMutationResponse>(
      'POST',
      `${API_ROUTES.CLI_SETUP}/${encodeURIComponent(provider)}/install`,
      req,
    );
  }

  uninstallCli(
    provider: ManageableProviderId,
    req: UninstallCliRequest = {},
  ): Promise<CliSetupMutationResponse> {
    return this.request<CliSetupMutationResponse>(
      'POST',
      `${API_ROUTES.CLI_SETUP}/${encodeURIComponent(provider)}/uninstall`,
      req,
    );
  }
}
