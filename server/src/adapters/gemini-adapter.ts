import type { ServerConfig } from '../config.js';
import { BaseAcpAdapter } from './acp-adapter.js';

export interface GeminiAdapterOptions {
  config: ServerConfig;
  executableOverride?: string;
  argsOverride?: readonly string[];
  probeTimeoutMs?: number;
}

/**
 * Gemini CLI Adapter（透過 `gemini --acp` 驅動 ACP JSON-RPC 2.0 介面）。
 */
export class GeminiAdapter extends BaseAcpAdapter {
  constructor(options: GeminiAdapterOptions) {
    super({
      providerId: 'gemini',
      config: options.config,
      executableName: options.executableOverride ?? options.config.cliExecutables.gemini,
      launchArgs: options.argsOverride ?? ['--acp'],
      loginHint: '請於本機終端機執行 `gemini` 完成 Google 帳號登入或設定本機認證後，再重新檢查。',
      probeTimeoutMs: options.probeTimeoutMs,
    });
  }
}
