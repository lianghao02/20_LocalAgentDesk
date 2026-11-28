import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  AgentStreamEvent,
  ApprovalActionType,
  Attachment,
  HandoffPayload,
  ProviderId,
} from '@local-agent-desk/shared';

const execFileAsync = promisify(execFile);

/** 禁止傳遞給底層 CLI 的高風險全放行參數（對應 AGENTS.md 安全紅線） */
const FORBIDDEN_CLI_FLAGS = [
  'danger-full-access',
  'full-access',
  'bypasspermissions',
  '--yolo',
  '--dangerously-bypass-approvals-and-sandbox',
] as const;

/**
 * 檢查底層 CLI 參數是否誤觸安全紅線（禁止任何全放行旗標）。
 */
export function assertSafeCliArgs(args: readonly string[]): void {
  for (const arg of args) {
    const normalized = arg.trim().toLowerCase();
    for (const forbidden of FORBIDDEN_CLI_FLAGS) {
      if (normalized === forbidden || normalized.includes(forbidden)) {
        throw new Error(`違反安全紅線：禁止傳遞高風險全放行參數「${arg}」給底層 CLI`);
      }
    }
  }
}

/**
 * 偵測 CLI 可執行檔路徑（Windows 使用 where.exe，POSIX 使用 which）。
 * 不寫死任何磁碟代號或個人目錄。
 */
export async function resolveCliExecutable(
  command: string,
  signal?: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<string | null> {
  const trimmed = command.trim();
  if (!trimmed) {
    return null;
  }

  // 若已指定明確路徑（含分隔符號或副檔名存在於檔案系統），直接檢查可存取性
  if (trimmed.includes('/') || trimmed.includes('\\') || path.isAbsolute(trimmed)) {
    const resolved = path.resolve(trimmed);
    try {
      await fs.access(resolved);
      return resolved;
    } catch {
      return null;
    }
  }

  const locator = process.platform === 'win32' ? 'where.exe' : 'which';
  try {
    const { stdout } = await execFileAsync(locator, [trimmed], {
      windowsHide: true,
      timeout: 5_000,
      signal,
      ...(env ? { env } : {}),
    });
    const candidates = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);

    if (candidates.length === 0) {
      return null;
    }

    if (process.platform === 'win32') {
      const exeMatch = candidates.find((c) => c.toLowerCase().endsWith('.exe'));
      if (exeMatch) {
        return exeMatch;
      }
      const cmdMatch = candidates.find((c) => /\.(cmd|bat)$/i.test(c));
      if (cmdMatch) {
        return cmdMatch;
      }
    }

    return candidates[0] ?? null;
  } catch {
    return null;
  }
}

/**
 * 嘗試解析 npm 產生的 Windows `.cmd` wrapper，改以 `node <script.js>` 直接啟動，
 * 避免經過 cmd.exe 並維持乾淨的父子行程關係。
 */
async function tryResolveNpmCmdShim(
  cmdPath: string,
): Promise<{ command: string; prefixArgs: string[] } | null> {
  try {
    const content = await fs.readFile(cmdPath, 'utf8');
    // 常見 npm shim 格式："%_prog%"  "%dp0%\node_modules\...\cli.js" %*
    const match = /"%dp0%\\([^"]+\.(?:c?m?js))"/i.exec(content);
    if (!match?.[1]) {
      return null;
    }
    const scriptPath = path.resolve(path.dirname(cmdPath), match[1]);
    await fs.access(scriptPath);
    return {
      command: process.execPath,
      prefixArgs: [scriptPath],
    };
  } catch {
    return null;
  }
}

/**
 * 跨平台安全啟動 CLI 子程序（Windows 對 `.cmd`/`.bat` 自動解析 npm shim 或改以 cmd.exe /d /c 啟動）。
 */
export async function spawnSafeCli(
  executablePath: string,
  args: readonly string[],
  options: SpawnOptions = {},
): Promise<ChildProcess> {
  assertSafeCliArgs(args);

  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(executablePath)) {
    const shim = await tryResolveNpmCmdShim(executablePath);
    if (shim) {
      return spawn(shim.command, [...shim.prefixArgs, ...args], {
        ...options,
        shell: false,
        windowsHide: true,
      });
    }
    return spawn(executablePath, [...args], {
      ...options,
      shell: true,
      windowsHide: true,
    });
  }

  return spawn(executablePath, [...args], {
    ...options,
    shell: false,
    windowsHide: true,
  });
}

export interface CliVersionProbeResult {
  version: string | null;
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

/**
 * 執行 `<cli> --version` 取得版本號。
 */
export async function probeCliVersion(
  executablePath: string,
  args: readonly string[] = ['--version'],
  timeoutMs = 5_000,
  signal?: AbortSignal,
): Promise<CliVersionProbeResult> {
  const child = await spawnSafeCli(executablePath, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  return await new Promise<CliVersionProbeResult>((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (exitCode: number | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      const combined = `${stdout}\n${stderr}`.trim();
      const semverMatch = /\d+\.\d+\.\d+(?:[-+][\w.-]+)?/.exec(combined);
      const firstLine = combined.split(/\r?\n/)[0]?.trim() || null;
      resolve({
        version: semverMatch?.[0] ?? firstLine,
        stdout,
        stderr,
        exitCode,
      });
    };

    const onAbort = () => {
      try {
        child.kill();
      } catch {
        // 忽略
      }
      finish(null);
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // 忽略
      }
      finish(null);
    }, timeoutMs);

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.once('error', () => finish(null));
    child.once('close', (code) => finish(code));
  });
}

/**
 * 依工具名稱或指令推論對應的核准動作類型。
 */
export function classifyApprovalAction(params: {
  toolName?: string;
  kind?: string;
  command?: string;
}): ApprovalActionType {
  const cmd = params.command?.trim() ?? '';
  if (cmd.length > 0) {
    if (/^\s*git\b/i.test(cmd) || /\bgit\s+(commit|push|reset|clean|checkout|rebase|merge|branch|tag|stash|add)\b/i.test(cmd)) {
      return 'git_write';
    }
    if (/\b(curl|wget|invoke-webrequest|iwr|irm|fetch)\b/i.test(cmd)) {
      return 'network_access';
    }
    return 'shell_exec';
  }

  const label = `${params.kind ?? ''} ${params.toolName ?? ''}`.toLowerCase();
  if (/(delete|remove|unlink|\brm\b)/.test(label)) {
    return 'file_delete';
  }
  if (/(write|edit|patch|create|modify|save|replace|apply)/.test(label)) {
    return 'file_write';
  }
  if (/\bgit\b/.test(label)) {
    return 'git_write';
  }
  if (/\b(exec|shell|bash|terminal|command|run|powershell|cmd)\b/.test(label)) {
    return 'shell_exec';
  }
  if (/\b(fetch|http|web|network|url)\b/.test(label)) {
    return 'network_access';
  }
  return 'tool_exec';
}

/**
 * 偵測錯誤訊息是否偏向「未完成認證 / 尚未登入」。
 */
export function isLikelyAuthError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes('unauthenticated') ||
    lower.includes('not authenticated') ||
    lower.includes('not logged in') ||
    lower.includes('login required') ||
    lower.includes('unauthorized') ||
    lower.includes('401') ||
    lower.includes('api key') ||
    lower.includes('no longer supported for gemini code assist') ||
    lower.includes('failed to sign in') ||
    (lower.includes('auth') && lower.includes('login'))
  );
}

/**
 * 建立單一 Turn 內單調遞增的統一串流事件工廠。
 */
export function createStreamEventEmitter(
  meta: { threadId: string; turnId: string; provider: ProviderId; startingSeq?: number },
  onEvent: (event: AgentStreamEvent) => void,
) {
  let seq = meta.startingSeq ?? 0;

  return <T extends AgentStreamEvent['type']>(
    payload: Omit<Extract<AgentStreamEvent, { type: T }>, 'id' | 'threadId' | 'turnId' | 'provider' | 'timestamp' | 'seq'>,
  ): Extract<AgentStreamEvent, { type: T }> => {
    seq += 1;
    const event = {
      id: `evt_${crypto.randomUUID()}`,
      threadId: meta.threadId,
      turnId: meta.turnId,
      provider: meta.provider,
      timestamp: new Date().toISOString(),
      seq,
      ...payload,
    } as Extract<AgentStreamEvent, { type: T }>;
    onEvent(event);
    return event;
  };
}

/**
 * 將使用者提示、本機對話記憶、跨引擎交接脈絡與文字／檔案附件整理為最終送給底層引擎的提示文本。
 */
export function composePromptWithContext(
  prompt: string,
  handoffContext?: HandoffPayload | null,
  attachments: readonly Attachment[] = [],
  memoryContext?: string | null,
): string {
  const sections: string[] = [];

  if (memoryContext && memoryContext.trim().length > 0) {
    sections.push(`[本機對話記憶與工作區脈絡]\n${memoryContext.trim()}`);
  }

  if (handoffContext?.markdown) {
    sections.push(
      `[跨引擎交接脈絡（來源：${handoffContext.fromProvider} → 目標：${handoffContext.toProvider}）]\n${handoffContext.markdown}`,
    );
  }

  if (attachments.length > 0) {
    const attachmentLines = attachments.map((att) => {
      if (att.kind === 'text-snippet' && att.textContent) {
        return `- 片段「${att.name}」:\n\`\`\`\n${att.textContent}\n\`\`\``;
      }
      if (att.relativePath) {
        return `- 附加檔案：${att.relativePath}（${att.mimeType}，${att.sizeBytes} bytes）`;
      }
      return `- 附件：${att.name}（${att.kind}，${att.mimeType}）`;
    });
    sections.push(`[使用者附件]\n${attachmentLines.join('\n')}`);
  }

  if (sections.length === 0) {
    return prompt;
  }

  sections.push(`[使用者本次新指令]\n${prompt}`);
  return sections.join('\n\n---\n\n');
}
