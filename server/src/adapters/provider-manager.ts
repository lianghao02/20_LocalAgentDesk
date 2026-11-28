import type {
  AgentStreamEvent,
  DynamicModelInfo,
  ManageableProviderId,
  ProviderHealthStatus,
  ProviderId,
} from '@local-agent-desk/shared';
import type { ServerConfig } from '../config.js';
import type {
  IApprovalGate,
  IProviderAdapter,
  IProviderManager,
  ISecurityGuard,
  ProviderTurnContext,
  ProviderTurnResult,
  StartProviderTurnParams,
} from '../contracts.js';
import { AgyAdapter } from './agy-adapter.js';
import { CodexAdapter } from './codex-adapter.js';
import { GeminiAdapter } from './gemini-adapter.js';
import { createReadOnlyMeetingApprovalGate } from './meeting-orchestrator.js';
import { MockAdapter } from './mock-adapter.js';

export interface ProviderManagerOptions {
  config: ServerConfig;
  approvalGate: IApprovalGate;
  securityGuard: ISecurityGuard;
  /** 可注入自訂或測試用 Adapter 覆寫預設實例 */
  adapters?: Partial<Record<ProviderId, IProviderAdapter>>;
  /** 可注入時鐘（便於 TTL 快取測試） */
  now?: () => Date;
}

interface ModelCacheEntry {
  models: DynamicModelInfo[];
  fetchedAtMs: number;
  fetchedAtIso: string;
}

interface ActiveThreadExecution {
  provider: ProviderId;
  controller: AbortController;
}

const PROVIDER_ORDER: readonly ProviderId[] = ['codex', 'agy', 'gemini', 'mock'];

/**
 * 統一管理四大本機代理引擎（Codex / Antigravity / Gemini / Mock）：
 * - 動態模型清單 TTL 快取與強制重新整理（嚴禁寫死模型清單）
 * - 已下架模型偵測與友善降級建議警語
 * - 集中式健康檢查（checkAllHealth）
 * - 執行緒執行生命週期管理與安全中斷（連同取消待決核准與清理子程序行程樹）
 */
export class ProviderManager implements IProviderManager {
  private readonly config: ServerConfig;
  private readonly approvalGate: IApprovalGate;
  private readonly securityGuard: ISecurityGuard;
  private readonly now: () => Date;

  private readonly adapters = new Map<ProviderId, IProviderAdapter>();
  private readonly modelCache = new Map<ProviderId, ModelCacheEntry>();
  private readonly activeThreads = new Map<string, ActiveThreadExecution>();

  constructor(options: ProviderManagerOptions) {
    this.config = options.config;
    this.approvalGate = options.approvalGate;
    this.securityGuard = options.securityGuard;
    this.now = options.now ?? (() => new Date());

    const defaultAdapters: Record<ProviderId, IProviderAdapter> = {
      codex: new CodexAdapter({ config: options.config }),
      agy: new AgyAdapter({ config: options.config }),
      gemini: new GeminiAdapter({ config: options.config }),
      mock: new MockAdapter(),
    };

    for (const providerId of PROVIDER_ORDER) {
      const adapter = options.adapters?.[providerId] ?? defaultAdapters[providerId];
      this.adapters.set(providerId, adapter);
    }
  }

  getAdapter(provider: ProviderId): IProviderAdapter {
    const adapter = this.adapters.get(provider);
    if (!adapter) {
      throw new Error(`未註冊的 Provider 引擎：${String(provider)}`);
    }
    return adapter;
  }

  listAdapters(): readonly IProviderAdapter[] {
    return PROVIDER_ORDER.map((id) => this.getAdapter(id));
  }

  async checkAllHealth(signal?: AbortSignal): Promise<ProviderHealthStatus[]> {
    const results = await Promise.all(
      this.listAdapters().map(async (adapter): Promise<ProviderHealthStatus> => {
        try {
          const status = await adapter.checkHealth(signal);
          if (status.models.length > 0) {
            const nowDate = this.now();
            this.modelCache.set(adapter.providerId, {
              models: status.models.map((m) => ({ ...m })),
              fetchedAtMs: nowDate.getTime(),
              fetchedAtIso: nowDate.toISOString(),
            });
          }
          return status;
        } catch (err) {
          return {
            provider: adapter.providerId,
            transport: adapter.transport,
            status: 'error',
            executablePath: null,
            version: null,
            authenticated: false,
            models: [],
            checkedAt: this.now().toISOString(),
            errorMessage: err instanceof Error ? err.message : String(err),
            remediationHint: `檢查 ${adapter.providerId} 健康狀態時發生例外，請確認本機 CLI 環境設定。`,
          };
        }
      }),
    );

    return results;
  }

  async listModels(
    provider: ProviderId,
    options?: { refresh?: boolean; signal?: AbortSignal },
  ): Promise<{
    models: DynamicModelInfo[];
    fromCache: boolean;
    fetchedAt: string;
    warning?: string;
  }> {
    const adapter = this.getAdapter(provider);
    const nowMs = this.now().getTime();
    const cached = this.modelCache.get(provider);

    if (
      !options?.refresh &&
      cached &&
      nowMs - cached.fetchedAtMs < this.config.modelCacheTtlMs
    ) {
      return {
        models: cached.models.map((m) => ({ ...m })),
        fromCache: true,
        fetchedAt: cached.fetchedAtIso,
      };
    }

    try {
      const models = await adapter.listModels({
        refresh: options?.refresh,
        signal: options?.signal,
      });
      const fetchedAtIso = this.now().toISOString();
      this.modelCache.set(provider, {
        models: models.map((m) => ({ ...m })),
        fetchedAtMs: this.now().getTime(),
        fetchedAtIso,
      });

      return {
        models: models.map((m) => ({ ...m })),
        fromCache: false,
        fetchedAt: fetchedAtIso,
        ...(models.length === 0
          ? { warning: `目前無法從 ${provider} 取得可用模型，將以引擎預設模型運作。` }
          : {}),
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      if (cached) {
        return {
          models: cached.models.map((m) => ({ ...m })),
          fromCache: true,
          fetchedAt: cached.fetchedAtIso,
          warning: `動態重新探詢 ${provider} 模型清單失敗（${reason}），暫時沿用先前快取清單。`,
        };
      }
      return {
        models: [],
        fromCache: false,
        fetchedAt: this.now().toISOString(),
        warning: `動態探詢 ${provider} 模型清單失敗：${reason}`,
      };
    }
  }

  async resolveModelForThread(
    provider: ProviderId,
    requestedModelId: string | null,
  ): Promise<{
    modelId: string | null;
    fallbackWarning?: string;
  }> {
    const { models, warning } = await this.listModels(provider);

    const pickRecommended = (): DynamicModelInfo | undefined =>
      models.find((m) => m.isDefault && !m.deprecated) ??
      models.find((m) => !m.deprecated) ??
      models[0];

    if (!requestedModelId) {
      const recommended = pickRecommended();
      return {
        modelId: recommended?.id ?? null,
        ...(warning ? { fallbackWarning: warning } : {}),
      };
    }

    const matched = models.find((m) => m.id === requestedModelId);
    if (matched && !matched.deprecated) {
      return { modelId: matched.id };
    }

    const recommended = pickRecommended();
    if (matched?.deprecated) {
      const suggestedLabel = recommended ? `「${recommended.displayName}」（${recommended.id}）` : '引擎預設模型';
      return {
        modelId: recommended?.id ?? null,
        fallbackWarning: `此執行緒先前選定的模型「${requestedModelId}」已標記棄用，建議切換並自動降級至 ${suggestedLabel}。`,
      };
    }

    if (models.length === 0) {
      return {
        modelId: null,
        fallbackWarning: `無法驗證原本綁定的模型「${requestedModelId}」（${warning ?? '目前引擎未回傳模型清單'}），已退回引擎預設模型。`,
      };
    }

    const suggestedLabel = recommended
      ? `「${recommended.displayName}」（${recommended.id}）`
      : '引擎預設模型';
    return {
      modelId: recommended?.id ?? null,
      fallbackWarning: `此執行緒原本綁定的模型「${requestedModelId}」已下架或目前帳號無使用權限，已自動降級切換至建議模型 ${suggestedLabel}。`,
    };
  }

  async startTurn(
    params: StartProviderTurnParams,
    onEvent: (event: AgentStreamEvent) => void,
  ): Promise<ProviderTurnResult> {
    const threadId = params.thread.id;
    if (this.activeThreads.has(threadId)) {
      throw new Error(`執行緒 ${threadId} 目前已有進行中的回合，請等待完成或先中斷執行。`);
    }

    const adapter = this.getAdapter(params.thread.provider);
    const controller = new AbortController();
    this.activeThreads.set(threadId, {
      provider: params.thread.provider,
      controller,
    });

    const effectiveApprovalGate = params.readOnlyMeeting
      ? createReadOnlyMeetingApprovalGate(this.approvalGate)
      : this.approvalGate;

    const context: ProviderTurnContext = {
      thread: params.thread,
      turn: params.turn,
      cwd: params.cwd,
      projectRoot: params.projectRoot,
      prompt: params.prompt,
      attachments: params.attachments,
      modelId: params.modelId,
      approvalMode: params.thread.approvalMode,
      handoffContext: params.handoffContext ?? null,
      memoryContext: params.memoryContext ?? null,
      readOnlyMeeting: params.readOnlyMeeting === true,
      readOnlyAllowedRoots: params.readOnlyAllowedRoots ?? [params.projectRoot],
      approvalGate: effectiveApprovalGate,
      securityGuard: this.securityGuard,
      signal: controller.signal,
    };

    try {
      return await adapter.runTurn(context, onEvent);
    } finally {
      this.activeThreads.delete(threadId);
    }
  }

  async abortThread(threadId: string): Promise<{ aborted: boolean; killedPids: number[] }> {
    // 優先喚醒並拒絕此執行緒所有等待中的核准請求，避免 Adapter 卡死在 await
    this.approvalGate.cancelPendingForThread(threadId, '執行緒已由使用者中斷');

    const active = this.activeThreads.get(threadId);
    if (active) {
      active.controller.abort('執行緒已由使用者中斷');
      this.activeThreads.delete(threadId);
      const adapter = this.getAdapter(active.provider);
      const result = await adapter.abortThread(threadId);
      return {
        aborted: true,
        killedPids: result.killedPids,
      };
    }

    // 若不在 activeThreads（例如競態階段），仍廣播詢問各 Adapter 確保無殘留子程序
    const results = await Promise.all(
      this.listAdapters().map((adapter) => adapter.abortThread(threadId)),
    );
    const killedPids = results.flatMap((r) => r.killedPids);
    const aborted = results.some((r) => r.aborted);
    return { aborted, killedPids };
  }

  setExecutableOverride(provider: ManageableProviderId, executablePath: string | null): void {
    const adapter = this.getAdapter(provider);
    const nextExecutable = executablePath?.trim() || this.config.cliExecutables[provider];
    adapter.setExecutable?.(nextExecutable);
    this.modelCache.delete(provider);
  }

  async disposeAll(): Promise<void> {
    const activeIds = [...this.activeThreads.keys()];
    await Promise.all(activeIds.map((id) => this.abortThread(id)));
    await Promise.all(this.listAdapters().map((adapter) => adapter.dispose()));
    this.modelCache.clear();
  }
}
