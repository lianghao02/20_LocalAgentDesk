import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

/** Git 空樹（Empty Tree）固定雜湊值，用於無初始提交（unborn HEAD）時的比對 */
export const EMPTY_TREE_HASH = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** 錯誤代碼分類 */
export type GitEngineErrorCode =
  | 'INVALID_ARGUMENT'
  | 'NOT_A_GIT_REPO'
  | 'PATH_TRAVERSAL'
  | 'INVALID_REF'
  | 'WORKTREE_ERROR'
  | 'CHECKPOINT_ERROR'
  | 'FILE_NOT_FOUND'
  | 'GIT_COMMAND_FAILED'
  | 'GIT_TIMEOUT';

/** GitEngine 專屬錯誤型別 */
export class GitEngineError extends Error {
  readonly code: GitEngineErrorCode;
  readonly exitCode?: number;
  readonly stderr?: string;

  constructor(
    code: GitEngineErrorCode,
    message: string,
    details?: { exitCode?: number; stderr?: string; cause?: unknown },
  ) {
    super(message, details?.cause ? { cause: details.cause } : undefined);
    this.name = 'GitEngineError';
    this.code = code;
    this.exitCode = details?.exitCode;
    this.stderr = details?.stderr;
  }
}

export interface RunGitOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  stdin?: string | Buffer;
  timeoutMs?: number;
  allowFailure?: boolean;
  /** 傳入 false 時不自動加上 -c core.quotepath=false 等設定（極少數情境用） */
  includeDefaultConfigs?: boolean;
}

export interface RunGitResult {
  exitCode: number;
  stdout: Buffer;
  stderr: Buffer;
  stdoutText: string;
  stderrText: string;
}

const DEFAULT_GIT_CONFIG_ARGS = [
  '-c',
  'core.quotepath=false',
  '-c',
  'i18n.logOutputEncoding=utf-8',
  '-c',
  'i18n.commitEncoding=utf-8',
  '-c',
  'color.ui=false',
] as const;

/**
 * 安全執行 Git 指令：
 * - 一律使用 spawn + 明確參數陣列（shell: false），杜絕命令注入
 * - 強制 windowsHide: true，避免 Windows 彈出主控台視窗
 * - 強制 UTF-8 輸出並關閉 core.quotepath，正確處理中文檔名
 */
export async function runGit(
  gitExecutable: string,
  args: readonly string[],
  options: RunGitOptions,
): Promise<RunGitResult> {
  const includeDefaults = options.includeDefaultConfigs ?? true;
  const fullArgs = includeDefaults ? [...DEFAULT_GIT_CONFIG_ARGS, ...args] : [...args];
  const timeoutMs = options.timeoutMs ?? 30_000;

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    ...options.env,
  };

  return await new Promise<RunGitResult>((resolve, reject) => {
    const child = spawn(gitExecutable, fullArgs, {
      cwd: options.cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let timedOut = false;

    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill();
          }, timeoutMs)
        : null;

    const finish = (fn: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      fn();
    };

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    child.on('error', (error: Error) => {
      finish(() => {
        reject(
          new GitEngineError(
            'GIT_COMMAND_FAILED',
            `無法啟動 Git 指令（${gitExecutable}）：${error.message}`,
            { cause: error },
          ),
        );
      });
    });

    child.on('close', (code: number | null) => {
      finish(() => {
        const stdout = Buffer.concat(stdoutChunks);
        const stderr = Buffer.concat(stderrChunks);
        const stdoutText = stdout.toString('utf8');
        const stderrText = stderr.toString('utf8');
        const exitCode = code ?? -1;

        if (timedOut) {
          reject(
            new GitEngineError(
              'GIT_TIMEOUT',
              `Git 指令逾時（超過 ${timeoutMs}ms）：git ${args[0] ?? ''}`,
              { exitCode, stderr: stderrText },
            ),
          );
          return;
        }

        if (exitCode !== 0 && !options.allowFailure) {
          reject(
            new GitEngineError(
              'GIT_COMMAND_FAILED',
              `Git 指令執行失敗（exit ${exitCode}）：${stderrText.trim() || args.join(' ')}`,
              { exitCode, stderr: stderrText },
            ),
          );
          return;
        }

        resolve({
          exitCode,
          stdout,
          stderr,
          stdoutText,
          stderrText,
        });
      });
    });

    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();
  });
}

/**
 * 解析路徑為規範化實體路徑（若路徑尚未建立，則向上解析存在的最深祖先路徑以處理 Windows 8.3 短路徑或符號連結）
 */
export async function resolveCanonicalPath(inputPath: string): Promise<string> {
  const resolved = path.resolve(inputPath);
  try {
    return await fs.realpath(resolved);
  } catch {
    // 向上尋找存在的祖先目錄並拼接剩餘區段
    const segments: string[] = [];
    let current = resolved;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      segments.unshift(path.basename(current));
      current = parent;
      try {
        const realAncestor = await fs.realpath(current);
        return path.join(realAncestor, ...segments);
      } catch {
        // 繼續往上找
      }
    }
  }
}

/**
 * 正規化路徑供跨平台比對（統一斜線、去除多餘尾端斜線、Windows 忽略大小寫）
 */
export function normalizePathForCompare(inputPath: string): string {
  let normalized = path.resolve(inputPath).replace(/\\/g, '/');
  // 保留根路徑如 "/" 或 "C:/"
  while (normalized.length > 1 && normalized.endsWith('/') && !/^[A-Za-z]:\/$/.test(normalized)) {
    normalized = normalized.slice(0, -1);
  }
  if (process.platform === 'win32') {
    normalized = normalized.toLowerCase();
  }
  return normalized;
}

/**
 * 檢查 target 是否嚴格位於 baseDir 之內（不包含相等本身）
 */
export function isPathStrictlyInside(targetPath: string, baseDir: string): boolean {
  const normTarget = normalizePathForCompare(targetPath);
  const normBase = normalizePathForCompare(baseDir);
  if (normTarget === normBase) {
    return false;
  }
  const prefix = normBase.endsWith('/') ? normBase : `${normBase}/`;
  return normTarget.startsWith(prefix);
}

/**
 * 檢查兩個路徑是否指向同一位置（支援 Windows 大小寫與斜線正規化）
 */
export function isSameNormalizedPath(a: string, b: string): boolean {
  return normalizePathForCompare(a) === normalizePathForCompare(b);
}

export interface SafeFilePathResult {
  /** 解析後的絕對路徑 */
  absolutePath: string;
  /** 供 Git 指令使用的 POSIX 相對路徑（一律使用 /） */
  gitRelativePath: string;
}

/**
 * 驗證檔案路徑嚴格位於 targetPath 之內，防禦 `..` 路徑穿越、絕對路徑注入、符號連結逃逸與 `.git` 內部篡改。
 */
export async function assertSafeRelativeFilePath(
  targetPath: string,
  filePath: string,
): Promise<SafeFilePathResult> {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    throw new GitEngineError('INVALID_ARGUMENT', '檔案路徑不得為空');
  }
  if (filePath.includes('\0')) {
    throw new GitEngineError('PATH_TRAVERSAL', '檔案路徑包含非法 NUL 字元');
  }

  // 拒絕絕對路徑（含 Windows 磁碟路徑、UNC 路徑與 POSIX 絕對路徑）
  if (
    path.isAbsolute(filePath) ||
    /^[A-Za-z]:/.test(filePath) ||
    filePath.startsWith('\\\\') ||
    filePath.startsWith('/')
  ) {
    throw new GitEngineError('PATH_TRAVERSAL', `拒絕絕對路徑，僅允許工作目錄內相對路徑：${filePath}`);
  }

  const canonicalRoot = await resolveCanonicalPath(targetPath);
  const candidateAbs = path.resolve(canonicalRoot, filePath);
  const canonicalCandidate = await resolveCanonicalPath(candidateAbs);

  if (!isPathStrictlyInside(canonicalCandidate, canonicalRoot)) {
    throw new GitEngineError(
      'PATH_TRAVERSAL',
      `路徑越界遭攔截：目標檔案 "${filePath}" 試圖逃逸出授權目錄`,
    );
  }

  const relativeOs = path.relative(canonicalRoot, canonicalCandidate);
  const gitRelativePath = relativeOs.split(path.sep).join('/');

  // 嚴禁存取或覆寫 .git 內部檔案
  const lowerSegments = gitRelativePath.toLowerCase().split('/');
  if (lowerSegments[0] === '.git' || lowerSegments.includes('.git')) {
    throw new GitEngineError('PATH_TRAVERSAL', `禁止存取或修改 .git 內部路徑：${filePath}`);
  }

  return {
    absolutePath: canonicalCandidate,
    gitRelativePath,
  };
}

/**
 * 驗證 Git Ref / Commit 識別字串安全（防止參數注入與非法控制字元）
 */
export function assertSafeGitRef(ref: string, label = 'ref'): string {
  const trimmed = ref.trim();
  if (trimmed.length === 0) {
    throw new GitEngineError('INVALID_REF', `${label} 不得為空`);
  }
  if (trimmed.startsWith('-')) {
    throw new GitEngineError('INVALID_REF', `無效的 ${label}（不得以 '-' 開頭）：${trimmed}`);
  }
  if (/[\0\r\n\t\x00-\x1f\x7f\s]/.test(trimmed)) {
    throw new GitEngineError('INVALID_REF', `無效的 ${label}（包含空白或控制字元）：${trimmed}`);
  }
  if (trimmed.includes('..') || trimmed.includes('@{') || trimmed.includes('\\')) {
    throw new GitEngineError('INVALID_REF', `無效的 ${label}（包含保留語法或反斜線）：${trimmed}`);
  }
  return trimmed;
}

/**
 * 將識別碼轉為可安全用於目錄名稱與 Git Ref 區段的字串
 */
export function sanitizeIdentifierSegment(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/\.{2,}/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '');

  if (cleaned.length === 0 || cleaned.endsWith('.lock')) {
    return `${fallback}-${cleaned.replace(/\.lock$/i, '') || 'default'}`;
  }
  return cleaned.slice(0, 80);
}

/**
 * 檢查路徑是否存在且為目錄
 */
export async function isDirectory(targetPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(targetPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

/**
 * 檢查路徑是否存在且為一般檔案
 */
export async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}
