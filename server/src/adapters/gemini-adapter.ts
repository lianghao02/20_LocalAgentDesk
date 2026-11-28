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
      loginHint:
        '請於本機終端機執行 `gemini` 完成認證；若「Sign in with Google」顯示不支援個人版，請改選「Use Gemini API Key」，或直接使用已內建全部 Gemini 模型的 Antigravity 助手。',
      probeTimeoutMs: options.probeTimeoutMs,
    });
  }
}
