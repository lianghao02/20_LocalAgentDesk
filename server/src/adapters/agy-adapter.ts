import type { ServerConfig } from '../config.js';
import { BaseAcpAdapter } from './acp-adapter.js';

export interface AgyAdapterOptions {
  config: ServerConfig;
  executableOverride?: string;
  argsOverride?: readonly string[];
  probeTimeoutMs?: number;
}

/**
 * Antigravity CLI Adapter（透過 `agy acp` 驅動 ACP JSON-RPC 2.0 介面）。
 */
export class AgyAdapter extends BaseAcpAdapter {
  constructor(options: AgyAdapterOptions) {
    super({
      providerId: 'agy',
      config: options.config,
      executableName: options.executableOverride ?? options.config.cliExecutables.agy,
      launchArgs: options.argsOverride ?? ['acp'],
      loginHint: '請於本機終端機執行 `agy login`（或完成 Antigravity 帳號授權）後再重新檢查。',
      probeTimeoutMs: options.probeTimeoutMs,
    });
  }
}
