import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** 抽象化使用者級 PATH 讀寫後端（便於單元測試與跨平台防呆） */
export interface IUserPathBackend {
  readonly supported: boolean;
  getUserPath(): Promise<string>;
  setUserPath(nextValue: string): Promise<void>;
}

export function normalizeDirForCompare(dirPath: string): string {
  const resolved = path.resolve(dirPath).replace(/\\/g, '/').replace(/\/+/g, '/');
  const trimmed =
    resolved.length > 1 && !/^[a-zA-Z]:\/$/.test(resolved) && resolved.endsWith('/')
      ? resolved.slice(0, -1)
      : resolved;
  return process.platform === 'win32' || /^[a-zA-Z]:\//.test(trimmed)
    ? trimmed.toLowerCase()
    : trimmed;
}

export function splitPathEntries(rawPath: string): string[] {
  const delimiter = process.platform === 'win32' ? ';' : path.delimiter;
  return rawPath
    .split(delimiter)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

export function joinPathEntries(entries: readonly string[]): string {
  const delimiter = process.platform === 'win32' ? ';' : path.delimiter;
  return entries.join(delimiter);
}

/**
 * 保護系統必要目錄：即使有移除請求也硬性拒絕從 PATH 移除 Windows／Node／Git／Python 等核心目錄。
 */
export function isProtectedSystemDirectory(dirPath: string): boolean {
  const norm = normalizeDirForCompare(dirPath);
  if (/^[a-z]:\/?$/i.test(norm) || norm === '/') {
    return true;
  }

  const protectedPatterns: readonly RegExp[] = [
    /^[a-z]:\/windows(\/|$)/i,
    /^[a-z]:\/program files\/nodejs(\/|$)/i,
    /^[a-z]:\/program files\/git(\/|$)/i,
    /^[a-z]:\/program files\/powershell(\/|$)/i,
    /\/system32(\/|$)/i,
    /\/syswow64(\/|$)/i,
    /^\/(usr|bin|sbin|etc|system)(\/|$)/i,
  ];

  return protectedPatterns.some((pattern) => pattern.test(norm));
}

export function hasDirInPath(rawPath: string, targetDir: string): boolean {
  const targetNorm = normalizeDirForCompare(targetDir);
  return splitPathEntries(rawPath).some((entry) => normalizeDirForCompare(entry) === targetNorm);
}

export function appendDirToPath(
  rawPath: string,
  targetDir: string,
): { nextPath: string; changed: boolean } {
  const entries = splitPathEntries(rawPath);
  const targetNorm = normalizeDirForCompare(targetDir);
  if (entries.some((entry) => normalizeDirForCompare(entry) === targetNorm)) {
    return { nextPath: joinPathEntries(entries), changed: false };
  }
  const cleanDir = path.resolve(targetDir);
  return {
    nextPath: joinPathEntries([...entries, cleanDir]),
    changed: true,
  };
}

export function removeDirFromPath(
  rawPath: string,
  targetDir: string,
): { nextPath: string; changed: boolean } {
  const entries = splitPathEntries(rawPath);
  const targetNorm = normalizeDirForCompare(targetDir);
  const filtered = entries.filter((entry) => normalizeDirForCompare(entry) !== targetNorm);
  return {
    nextPath: joinPathEntries(filtered),
    changed: filtered.length !== entries.length,
  };
}

/**
 * 同步更新目標環境變數物件（預設為目前 Node 執行程序的 process.env.PATH），使新加入或移除的路徑不需重啟即刻生效。
 */
export function syncCurrentProcessPath(
  action: 'add' | 'remove',
  targetDir: string,
  targetEnv: NodeJS.ProcessEnv = process.env,
): void {
  const pathKey =
    Object.keys(targetEnv).find((key) => key.toLowerCase() === 'path') ??
    (process.platform === 'win32' ? 'Path' : 'PATH');
  const current = targetEnv[pathKey] ?? '';
  const result =
    action === 'add' ? appendDirToPath(current, targetDir) : removeDirFromPath(current, targetDir);
  if (result.changed || (action === 'add' && !targetEnv[pathKey])) {
    targetEnv[pathKey] = result.nextPath;
  }
}

/**
 * Windows 使用者層級（HKCU\Environment）PATH 讀寫器：
 * - 僅操作 'User' 層級，絕不碰觸系統級 'Machine' PATH，不需管理員權限。
 * - 透過環境變數 LAD_NEXT_USER_PATH 傳遞值，完全避免 PowerShell 字串拼接注入風險。
 */
export class WindowsUserPathBackend implements IUserPathBackend {
  readonly supported: boolean;

  constructor(platform: NodeJS.Platform = process.platform) {
    this.supported = platform === 'win32';
  }

  async getUserPath(): Promise<string> {
    if (!this.supported) {
      return '';
    }
    const { stdout } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $v = [Environment]::GetEnvironmentVariable('Path', 'User'); if ($null -ne $v) { [Console]::Out.Write($v) }",
      ],
      {
        windowsHide: true,
        timeout: 10_000,
      },
    );
    return stdout.trim();
  }

  async setUserPath(nextValue: string): Promise<void> {
    if (!this.supported) {
      throw new Error('目前作業系統不支援自動讀寫 Windows 使用者級 PATH。');
    }
    await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "[Environment]::SetEnvironmentVariable('Path', $env:LAD_NEXT_USER_PATH, 'User')",
      ],
      {
        windowsHide: true,
        timeout: 10_000,
        env: {
          ...process.env,
          LAD_NEXT_USER_PATH: nextValue,
        },
      },
    );
  }
}
