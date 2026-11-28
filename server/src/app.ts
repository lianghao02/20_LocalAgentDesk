import type { ProviderId } from '@local-agent-desk/shared';
import {
  HandoffService,
  ProviderManager,
  type ProviderManagerOptions,
} from './adapters/index.js';
import { ApprovalGate } from './approval/index.js';
import { CliSetupService } from './cli-setup/index.js';
import {
  LOOPBACK_HOST,
  SecurityConfigError,
  loadServerConfig,
  type ServerConfig,
  type ServerConfigInput,
} from './config.js';
import type {
  ILocalServer,
  IProviderAdapter,
  ServerDependencies,
  StartedServerAddress,
} from './contracts.js';
import { createSqliteAuditStore } from './db/index.js';
import { createGitEngine } from './git/index.js';
import { createLocalServer } from './http/index.js';
import { createSecurityGuard, type SecurityGuardOptions } from './security/index.js';

export interface CreateApplicationOptions {
  /** 可覆寫特定 Provider Adapter（主要供測試注入） */
  adapters?: Partial<Record<ProviderId, IProviderAdapter>>;
  /** 安全守門員選項（例如測試固定 Token；正式環境請省略） */
  securityGuardOptions?: SecurityGuardOptions;
  /** 自訂時鐘（主要供測試注入） */
  now?: ProviderManagerOptions['now'];
  /** 自訂環境變數來源（預設 process.env） */
  env?: NodeJS.ProcessEnv;
}

export interface LocalAgentDeskApplication {
  readonly config: ServerConfig;
  readonly deps: ServerDependencies;
  readonly server: ILocalServer;
  start(): Promise<StartedServerAddress>;
  stop(): Promise<void>;
}

/**
 * 組裝 LocalAgentDesk 完整後端應用程式：
 * - 集中設定（強制 127.0.0.1、預設 approval-required、零遙測）
 * - SecurityGuard + SqliteAuditStore（Node 24 內建 node:sqlite）
 * - ApprovalGate + ProviderManager（codex / agy / gemini / mock）+ HandoffService
 * - GitEngine（Worktree / 隱藏 refs Checkpoint / Inline Diff）
 * - 本機 HTTP REST + WebSocket 控制中樞伺服器
 */
export function createApplication(
  configInput?: ServerConfigInput,
  options: CreateApplicationOptions = {},
): LocalAgentDeskApplication {
  const config = loadServerConfig(configInput, options.env);
  if (config.host !== LOOPBACK_HOST) {
    throw new SecurityConfigError(
      `違反安全紅線：僅允許綁定 ${LOOPBACK_HOST}，拒絕 host="${String(config.host)}"`,
    );
  }

  const securityGuard = createSecurityGuard(config, options.securityGuardOptions);
  const auditStore = createSqliteAuditStore(config.dbPath);
  const approvalGate = new ApprovalGate({
    securityGuard,
    auditStore,
    approvalTimeoutMs: config.approvalTimeoutMs,
    now: options.now,
  });
  const providerManager = new ProviderManager({
    config,
    approvalGate,
    securityGuard,
    adapters: options.adapters,
    now: options.now,
  });
  const handoffService = new HandoffService({
    securityGuard,
    auditStore,
    now: options.now,
  });
  const gitEngine = createGitEngine({
    worktreesDir: config.worktreesDir,
    maxInlineDiffBytes: config.maxInlineDiffBytes,
  });
  const cliSetupService = new CliSetupService({
    config,
    auditStore,
    cliConfigStore: auditStore,
    providerManager,
    env: options.env,
    now: options.now,
  });
  cliSetupService.restorePersistedBindings();

  const deps: ServerDependencies = {
    config,
    securityGuard,
    auditStore,
    providerManager,
    approvalGate,
    handoffService,
    gitEngine,
    cliSetupService,
  };

  const server = createLocalServer(deps);

  let stopPromise: Promise<void> | null = null;
  let started = false;

  return {
    config,
    deps,
    server,

    async start(): Promise<StartedServerAddress> {
      const address = await server.start();
      started = true;
      stopPromise = null;
      return address;
    },

    async stop(): Promise<void> {
      if (stopPromise) {
        return stopPromise;
      }

      stopPromise = (async () => {
        const errors: unknown[] = [];

        if (started) {
          try {
            await server.stop();
          } catch (err) {
            errors.push(err);
          } finally {
            started = false;
          }
        }

        try {
          await providerManager.disposeAll();
        } catch (err) {
          errors.push(err);
        }

        try {
          auditStore.close();
        } catch (err) {
          errors.push(err);
        }

        if (errors.length > 0) {
          throw errors[0];
        }
      })();

      return stopPromise;
    },
  };
}
