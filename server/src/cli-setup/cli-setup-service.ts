import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  MANAGEABLE_PROVIDER_IDS,
  type AuditLogEntry,
  type CliCandidateMatch,
  type ManageableProviderId,
  type ProviderCliSetupInfo,
} from '@local-agent-desk/shared';
import { resolveCliExecutable } from '../adapters/cli-utils.js';
import { killProcessTree } from '../adapters/process-tree.js';
import type { ServerConfig } from '../config.js';
import type {
  CliActionOutcome,
  IAuditStore,
  ICliConfigStore,
  ICliSetupService,
  IProviderManager,
} from '../contracts.js';
import {
  WindowsUserPathBackend,
  appendDirToPath,
  hasDirInPath,
  isProtectedSystemDirectory,
  normalizeDirForCompare,
  removeDirFromPath,
  syncCurrentProcessPath,
  type IUserPathBackend,
} from './user-path-manager.js';

export interface CommandRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export type CliCommandRunner = (
  command: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<CommandRunResult>;

export interface CliSetupServiceOptions {
  config: ServerConfig;
  auditStore: IAuditStore;
  cliConfigStore: ICliConfigStore;
  providerManager: IProviderManager;
  userPathBackend?: IUserPathBackend;
  commandRunner?: CliCommandRunner;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}

interface ProviderCliSpec {
  readonly provider: ManageableProviderId;
  readonly displayName: string;
  readonly defaultCommand: string;
  readonly expectedFileNames: readonly string[];
  readonly installMethod: 'npm' | 'winget' | 'manual';
  readonly installCommandLabel: string;
  readonly installExecutable: string;
  readonly installArgs: readonly string[];
  readonly uninstallCommandLabel: string;
  readonly uninstallExecutable: string;
  readonly uninstallArgs: readonly string[];
  readonly loginCommand: string;
  readonly loginHint: string;
}

/**
 * 嚴格白名單定義：僅允許官方套件來源與固定參數陣列，絕不接受外部自由拼接安裝命令。
 */
const PROVIDER_CLI_SPECS: Readonly<Record<ManageableProviderId, ProviderCliSpec>> = Object.freeze({
  codex: {
    provider: 'codex',
    displayName: 'Codex 助手',
    defaultCommand: 'codex',
    expectedFileNames: ['codex.exe', 'codex.cmd', 'codex.bat', 'codex'],
    installMethod: 'npm',
    installCommandLabel: 'npm install -g @openai/codex',
    installExecutable: 'npm',
    installArgs: ['install', '-g', '@openai/codex'],
    uninstallCommandLabel: 'npm uninstall -g @openai/codex',
    uninstallExecutable: 'npm',
    uninstallArgs: ['uninstall', '-g', '@openai/codex'],
    loginCommand: 'codex',
    loginHint: '安裝後請在終端機輸入 codex 並依畫面完成 OpenAI 帳號登入（本工具不代管憑證）。',
  },
  agy: {
    provider: 'agy',
    displayName: 'Antigravity 助手',
    defaultCommand: 'agy',
    expectedFileNames: ['agy.exe', 'agy.cmd', 'agy.bat', 'agy'],
    installMethod: 'winget',
    installCommandLabel: 'winget install --id Google.AntigravityCLI',
    installExecutable: 'winget',
    installArgs: [
      'install',
      '--id',
      'Google.AntigravityCLI',
      '--exact',
      '--silent',
      '--disable-interactivity',
      '--accept-source-agreements',
      '--accept-package-agreements',
    ],
    uninstallCommandLabel: 'winget uninstall --id Google.AntigravityCLI',
    uninstallExecutable: 'winget',
    uninstallArgs: [
      'uninstall',
      '--id',
      'Google.AntigravityCLI',
      '--exact',
      '--silent',
      '--disable-interactivity',
    ],
    loginCommand: 'agy',
    loginHint: '安裝後請在終端機輸入 agy 並依畫面完成 Google 帳號授權登入（本工具不代管憑證）。',
  },
  gemini: {
    provider: 'gemini',
    displayName: 'Gemini 助手',
    defaultCommand: 'gemini',
    expectedFileNames: ['gemini.exe', 'gemini.cmd', 'gemini.bat', 'gemini'],
    installMethod: 'npm',
    installCommandLabel: 'npm install -g @google/gemini-cli',
    installExecutable: 'npm',
    installArgs: ['install', '-g', '@google/gemini-cli'],
    uninstallCommandLabel: 'npm uninstall -g @google/gemini-cli',
    uninstallExecutable: 'npm',
    uninstallArgs: ['uninstall', '-g', '@google/gemini-cli'],
    loginCommand: 'gemini',
    loginHint:
      '請於終端機輸入 gemini 完成認證；若「Sign in with Google」顯示已不支援個人版，請改選「Use Gemini API Key」，或直接使用已就緒的 Antigravity 助手。',
  },
});

const MAX_OUTPUT_CHARS = 16_000;
const INSTALL_TIMEOUT_MS = 600_000;

function trimOutput(text: string): string {
  const cleaned = text.trim();
  if (cleaned.length <= MAX_OUTPUT_CHARS) {
    return cleaned;
  }
  return `…（前略）…\n${cleaned.slice(-MAX_OUTPUT_CHARS)}`;
}

function normalizeForRuleMatch(filePath: string): string {
  return path.resolve(filePath).replace(/\\/g, '/').replace(/\/+/g, '/');
}

/**
 * 直接尋找與目前 node.exe 同層的 npm-cli.js，完全繞開 Windows cmd.exe（避免 C:\Program Files 空白被切斷與 Big5 亂碼）。
 */
async function resolveNpmCliScript(resolvedNpmPath: string): Promise<string | null> {
  const candidates = [
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(path.dirname(resolvedNpmPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const candidate of candidates) {
    try {
      const stat = await fs.stat(candidate);
      if (stat.isFile()) {
        return candidate;
      }
    } catch {
      // 嘗試下一個候選位置
    }
  }
  return null;
}

function quoteCmdToken(token: string): string {
  return `"${token.replace(/"/g, '""')}"`;
}

export async function defaultCommandRunner(
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<CommandRunResult> {
  const startedAt = Date.now();
  const resolved = await resolveCliExecutable(command);
  if (!resolved) {
    return {
      exitCode: 127,
      stdout: '',
      stderr: `本機找不到「${command}」執行檔，請先確認是否已安裝 ${command}。`,
      durationMs: Date.now() - startedAt,
    };
  }

  // 針對 npm 直接以 node.exe 執行 npm-cli.js，徹底避免 cmd.exe 空白路徑斷裂與亂碼問題
  const npmCliScript =
    command.trim().toLowerCase() === 'npm' ? await resolveNpmCliScript(resolved) : null;

  return new Promise<CommandRunResult>((resolvePromise, reject) => {
    let child;
    if (npmCliScript) {
      child = spawn(process.execPath, [npmCliScript, ...args], {
        shell: false,
        windowsHide: true,
      });
    } else if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolved)) {
      // Windows cmd.exe /s /c 必須用外層雙引號包住整段指令，避免 C:\Program Files 空白被剝離
      const cmdLine = `"${[quoteCmdToken(resolved), ...args.map(quoteCmdToken)].join(' ')}"`;
      child = spawn('cmd.exe', ['/d', '/s', '/c', cmdLine], {
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: true,
      });
    } else {
      child = spawn(resolved, [...args], {
        shell: false,
        windowsHide: true,
      });
    }

    let stdout = '';
    let stderr = '';
    let finished = false;

    const timer = setTimeout(() => {
      if (finished) {
        return;
      }
      finished = true;
      if (child.pid) {
        void killProcessTree(child.pid, 5_000).catch(() => undefined);
      } else {
        try {
          child.kill();
        } catch {
          // 忽略清理例外
        }
      }
      resolvePromise({
        exitCode: 124,
        stdout: trimOutput(stdout),
        stderr: trimOutput(`${stderr}\n指令執行逾時（超過 ${Math.round(timeoutMs / 1000)} 秒）。`),
        durationMs: Date.now() - startedAt,
      });
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += chunk.toString();
      if (stdout.length > MAX_OUTPUT_CHARS * 2) {
        stdout = stdout.slice(-MAX_OUTPUT_CHARS);
      }
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += chunk.toString();
      if (stderr.length > MAX_OUTPUT_CHARS * 2) {
        stderr = stderr.slice(-MAX_OUTPUT_CHARS);
      }
    });
    child.on('error', (err) => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(timer);
      resolvePromise({
        exitCode: code ?? 1,
        stdout: trimOutput(stdout),
        stderr: trimOutput(stderr),
        durationMs: Date.now() - startedAt,
      });
    });
  });
}

async function scanDirectoryForNames(
  rootDir: string,
  expectedNamesLower: ReadonlySet<string>,
  maxDepth: number,
  sourceLabel: string,
  results: CliCandidateMatch[],
  seenPaths: Set<string>,
): Promise<void> {
  try {
    const stat = await fs.stat(rootDir);
    if (!stat.isDirectory()) {
      return;
    }
  } catch {
    return;
  }

  const walk = async (currentDir: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isFile() || entry.isSymbolicLink()) {
        if (expectedNamesLower.has(entry.name.toLowerCase())) {
          const normKey = normalizeDirForCompare(fullPath);
          if (!seenPaths.has(normKey)) {
            seenPaths.add(normKey);
            results.push({
              executablePath: path.resolve(fullPath),
              directory: path.dirname(path.resolve(fullPath)),
              source: sourceLabel,
            });
          }
        }
      } else if (entry.isDirectory() && depth < maxDepth) {
        // 避免深入大型 node_modules 造成掃描變慢
        if (entry.name.toLowerCase() === 'node_modules' || entry.name === '.git') {
          continue;
        }
        await walk(fullPath, depth + 1);
      }
    }
  };

  await walk(rootDir, 0);
}

/**
 * 本機 AI 助手 CLI 掃描、路徑綁定、官方白名單安裝與安全 Windows 使用者級 PATH 管理服務。
 */
export class CliSetupService implements ICliSetupService {
  readonly userPathSupported: boolean;

  private readonly config: ServerConfig;
  private readonly auditStore: IAuditStore;
  private readonly cliConfigStore: ICliConfigStore;
  private readonly providerManager: IProviderManager;
  private readonly userPathBackend: IUserPathBackend;
  private readonly commandRunner: CliCommandRunner;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => Date;
  private readonly discoveredCache = new Map<ManageableProviderId, CliCandidateMatch[]>();

  constructor(options: CliSetupServiceOptions) {
    this.config = options.config;
    this.auditStore = options.auditStore;
    this.cliConfigStore = options.cliConfigStore;
    this.providerManager = options.providerManager;
    this.userPathBackend = options.userPathBackend ?? new WindowsUserPathBackend();
    this.commandRunner = options.commandRunner ?? defaultCommandRunner;
    this.env = options.env ?? process.env;
    this.now = options.now ?? (() => new Date());
    this.userPathSupported = this.userPathBackend.supported;
  }

  /** 啟動時將 SQLite 中已保存的自訂執行檔路徑同步回 ProviderManager */
  restorePersistedBindings(): void {
    const bindings = this.cliConfigStore.listCliBindings();
    for (const provider of MANAGEABLE_PROVIDER_IDS) {
      const boundPath = bindings[provider];
      if (boundPath) {
        this.providerManager.setExecutableOverride?.(provider, boundPath);
      }
    }
  }

  private recordAudit(params: {
    action: string;
    provider: ManageableProviderId;
    severity?: AuditLogEntry['severity'];
    decision?: AuditLogEntry['decision'];
    summary: string;
    targetPaths?: string[];
    command?: string;
    metadata?: Record<string, unknown>;
  }): void {
    try {
      this.auditStore.appendAuditLog({
        id: crypto.randomUUID(),
        timestamp: this.now().toISOString(),
        category: 'system',
        action: params.action,
        severity: params.severity ?? 'info',
        projectId: null,
        threadId: null,
        turnId: null,
        provider: params.provider,
        actor: 'user',
        summary: params.summary,
        ...(params.targetPaths ? { targetPaths: params.targetPaths } : {}),
        ...(params.command ? { command: params.command } : {}),
        ...(params.decision ? { decision: params.decision } : {}),
        ...(params.metadata ? { metadata: params.metadata } : {}),
      });
    } catch {
      // 稽核寫入例外不中斷主流程
    }
  }

  private assertNotSensitivePath(targetPath: string): void {
    const normalized = normalizeForRuleMatch(targetPath);
    for (const rule of this.config.sensitivePathRules) {
      if (rule.pattern.test(normalized)) {
        throw new Error(`基於安全紅線禁止操作此敏感路徑：${rule.reason}`);
      }
    }
  }

  private getScanRoots(provider: ManageableProviderId): Array<{ dir: string; depth: number; label: string }> {
    const roots: Array<{ dir: string; depth: number; label: string }> = [];
    const appData = this.env.APPDATA;
    const localAppData = this.env.LOCALAPPDATA;
    const userProfile = this.env.USERPROFILE ?? this.env.HOME;

    if (appData) {
      roots.push({ dir: path.join(appData, 'npm'), depth: 0, label: 'npm 全域目錄' });
    }
    if (localAppData) {
      if (provider === 'agy') {
        roots.push({ dir: path.join(localAppData, 'agy', 'bin'), depth: 0, label: 'Antigravity CLI 目錄' });
      }
      roots.push({
        dir: path.join(localAppData, 'Microsoft', 'WinGet', 'Links'),
        depth: 0,
        label: 'WinGet 連結目錄',
      });
      roots.push({
        dir: path.join(localAppData, 'Microsoft', 'WinGet', 'Packages'),
        depth: 2,
        label: 'WinGet 套件目錄',
      });
      roots.push({
        dir: path.join(localAppData, 'Programs'),
        depth: 2,
        label: '本機使用者程式目錄',
      });
    }
    if (userProfile) {
      roots.push({ dir: path.join(userProfile, '.local', 'bin'), depth: 0, label: '使用者 .local/bin' });
      roots.push({ dir: path.join(userProfile, 'scoop', 'shims'), depth: 0, label: 'Scoop 指令目錄' });
      if (provider === 'codex') {
        roots.push({ dir: path.join(userProfile, '.codex'), depth: 2, label: '本機 .codex 目錄' });
      }
      if (provider === 'agy' || provider === 'gemini') {
        roots.push({ dir: path.join(userProfile, '.gemini'), depth: 2, label: '本機 .gemini 目錄' });
      }
    }

    return roots;
  }

  private async scanCandidatesForProvider(provider: ManageableProviderId): Promise<CliCandidateMatch[]> {
    const spec = PROVIDER_CLI_SPECS[provider];
    const expectedLower = new Set(spec.expectedFileNames.map((n) => n.toLowerCase()));
    const results: CliCandidateMatch[] = [];
    const seen = new Set<string>();

    // 先檢查目前 PATH 可解析的執行檔
    const pathResolved = await resolveCliExecutable(spec.defaultCommand, undefined, this.env);
    if (pathResolved) {
      const normKey = normalizeDirForCompare(pathResolved);
      seen.add(normKey);
      results.push({
        executablePath: path.resolve(pathResolved),
        directory: path.dirname(path.resolve(pathResolved)),
        source: '目前 PATH 環境變數',
      });
    }

    for (const root of this.getScanRoots(provider)) {
      await scanDirectoryForNames(root.dir, expectedLower, root.depth, root.label, results, seen);
    }

    // 優先排序：.exe / .cmd 放前面
    results.sort((a, b) => {
      const rank = (p: string) => {
        const lower = p.toLowerCase();
        if (lower.endsWith('.cmd')) return 0;
        if (lower.endsWith('.exe')) return 1;
        return 2;
      };
      return rank(a.executablePath) - rank(b.executablePath);
    });

    this.discoveredCache.set(provider, results);
    return results;
  }

  private async validateExecutableFile(
    provider: ManageableProviderId,
    rawPath: string,
  ): Promise<string> {
    const trimmed = rawPath.trim();
    if (!trimmed) {
      throw new Error('請提供有效的可執行檔完整路徑。');
    }
    const resolved = path.resolve(trimmed);
    this.assertNotSensitivePath(resolved);

    let stat;
    try {
      stat = await fs.stat(resolved);
    } catch {
      throw new Error(`找不到指定檔案：${resolved}`);
    }
    if (!stat.isFile()) {
      throw new Error(`指定路徑不是可執行檔案：${resolved}`);
    }

    let realPath = resolved;
    try {
      realPath = await fs.realpath(resolved);
    } catch {
      realPath = resolved;
    }
    this.assertNotSensitivePath(realPath);

    const spec = PROVIDER_CLI_SPECS[provider];
    const baseLower = path.basename(resolved).toLowerCase();
    const expectedLower = spec.expectedFileNames.map((n) => n.toLowerCase());
    if (!expectedLower.includes(baseLower)) {
      throw new Error(
        `為維護安全，${spec.displayName} 僅允許綁定官方檔名（${spec.expectedFileNames.join(' / ')}），拒絕「${path.basename(resolved)}」。`,
      );
    }

    return resolved;
  }

  private async verifyDirectoryContainsProviderBinary(
    provider: ManageableProviderId,
    directory: string,
  ): Promise<string> {
    const resolvedDir = path.resolve(directory.trim());
    this.assertNotSensitivePath(resolvedDir);

    let stat;
    try {
      stat = await fs.stat(resolvedDir);
    } catch {
      throw new Error(`找不到指定的資料夾：${resolvedDir}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`指定路徑不是資料夾：${resolvedDir}`);
    }

    const spec = PROVIDER_CLI_SPECS[provider];
    for (const fileName of spec.expectedFileNames) {
      const candidate = path.join(resolvedDir, fileName);
      try {
        const fstat = await fs.stat(candidate);
        if (fstat.isFile()) {
          return resolvedDir;
        }
      } catch {
        // 繼續檢查下一個檔名
      }
    }

    throw new Error(
      `資料夾「${resolvedDir}」內找不到 ${spec.displayName} 的執行檔（${spec.expectedFileNames.join(' / ')}），為防止污染系統已拒絕加入 PATH。`,
    );
  }

  async getProviderSetupInfo(
    provider: ManageableProviderId,
    options?: { scan?: boolean },
  ): Promise<ProviderCliSetupInfo> {
    const spec = PROVIDER_CLI_SPECS[provider];
    const customExecutablePath = this.cliConfigStore.getCliBinding(provider);
    const managedPathRecord = this.cliConfigStore.getManagedPathEntry(provider);

    const candidates = options?.scan
      ? await this.scanCandidatesForProvider(provider)
      : (this.discoveredCache.get(provider) ?? (await this.scanCandidatesForProvider(provider)));

    let detectedExecutablePath: string | null = null;
    if (customExecutablePath) {
      detectedExecutablePath = await resolveCliExecutable(customExecutablePath, undefined, this.env);
    }
    if (!detectedExecutablePath) {
      detectedExecutablePath = await resolveCliExecutable(
        this.config.cliExecutables[provider],
        undefined,
        this.env,
      );
    }

    if (!detectedExecutablePath && managedPathRecord) {
      const matchedInManaged = candidates.find(
        (c) => normalizeDirForCompare(c.directory) === normalizeDirForCompare(managedPathRecord.directory),
      );
      if (matchedInManaged) {
        detectedExecutablePath = matchedInManaged.executablePath;
      }
    }

    const executableDir = detectedExecutablePath
      ? path.dirname(path.resolve(detectedExecutablePath))
      : null;

    let currentUserPath = '';
    if (this.userPathSupported) {
      try {
        currentUserPath = await this.userPathBackend.getUserPath();
      } catch {
        currentUserPath = '';
      }
    }

    const inUserPath = Boolean(executableDir && hasDirInPath(currentUserPath, executableDir));
    const managedStillPresent = Boolean(
      managedPathRecord && hasDirInPath(currentUserPath, managedPathRecord.directory),
    );

    const isWin = process.platform === 'win32';
    const installSupported =
      spec.installMethod === 'npm' || (spec.installMethod === 'winget' && isWin);

    return {
      provider,
      displayName: spec.displayName,
      customExecutablePath,
      detectedExecutablePath,
      executableDir,
      inUserPath,
      managedByAppInPath: managedStillPresent,
      managedPathDir: managedStillPresent ? managedPathRecord!.directory : null,
      discoveredCandidates: candidates,
      installSupported,
      installMethod: installSupported ? spec.installMethod : 'manual',
      installCommandLabel: spec.installCommandLabel,
      uninstallSupported: installSupported,
      uninstallCommandLabel: spec.uninstallCommandLabel,
      loginCommand: spec.loginCommand,
      loginHint: spec.loginHint,
    };
  }

  async getAllSetupInfo(options?: { scan?: boolean }): Promise<ProviderCliSetupInfo[]> {
    const list: ProviderCliSetupInfo[] = [];
    for (const provider of MANAGEABLE_PROVIDER_IDS) {
      list.push(await this.getProviderSetupInfo(provider, options));
    }
    return list;
  }

  async bindExecutable(
    provider: ManageableProviderId,
    executablePath: string,
  ): Promise<CliActionOutcome> {
    const validated = await this.validateExecutableFile(provider, executablePath);
    this.cliConfigStore.setCliBinding(provider, validated);
    this.providerManager.setExecutableOverride?.(provider, validated);

    this.recordAudit({
      action: 'cli.bind_executable',
      provider,
      decision: 'approved',
      summary: `已為 ${PROVIDER_CLI_SPECS[provider].displayName} 綁定本機執行檔路徑：${validated}`,
      targetPaths: [validated],
    });

    const setup = await this.getProviderSetupInfo(provider, { scan: true });
    return {
      setup,
      message: `已綁定 ${PROVIDER_CLI_SPECS[provider].displayName} 執行檔並立即生效。`,
    };
  }

  async unbindExecutable(provider: ManageableProviderId): Promise<CliActionOutcome> {
    const previous = this.cliConfigStore.getCliBinding(provider);
    this.cliConfigStore.deleteCliBinding(provider);
    this.providerManager.setExecutableOverride?.(provider, null);

    this.recordAudit({
      action: 'cli.unbind_executable',
      provider,
      decision: 'approved',
      summary: `已移除 ${PROVIDER_CLI_SPECS[provider].displayName} 的自訂執行檔綁定，回復預設偵測`,
      ...(previous ? { targetPaths: [previous] } : {}),
    });

    const setup = await this.getProviderSetupInfo(provider, { scan: true });
    return {
      setup,
      message: `已取消 ${PROVIDER_CLI_SPECS[provider].displayName} 的自訂路徑綁定。`,
    };
  }

  async addToUserPath(
    provider: ManageableProviderId,
    directory?: string,
  ): Promise<CliActionOutcome> {
    if (!this.userPathSupported) {
      throw new Error('目前作業系統不支援自動修改 Windows 使用者級 PATH。');
    }

    const currentInfo = await this.getProviderSetupInfo(provider, { scan: true });
    const candidateDir =
      directory?.trim() ||
      currentInfo.executableDir ||
      currentInfo.discoveredCandidates[0]?.directory;

    if (!candidateDir) {
      throw new Error(
        `尚未偵測到 ${PROVIDER_CLI_SPECS[provider].displayName} 的執行檔，請先安裝或指定路徑後再加入 PATH。`,
      );
    }

    const validatedDir = await this.verifyDirectoryContainsProviderBinary(provider, candidateDir);
    const previousUserPath = await this.userPathBackend.getUserPath();
    const { nextPath, changed } = appendDirToPath(previousUserPath, validatedDir);

    if (!changed) {
      syncCurrentProcessPath('add', validatedDir, this.env);
      const setup = await this.getProviderSetupInfo(provider, { scan: true });
      return {
        setup,
        message: `資料夾「${validatedDir}」原本就已在 Windows 使用者級 PATH 中，無需重複加入。`,
      };
    }

    // 寫入前先將原 User PATH 完整備份至本機 SQLite 稽核紀錄
    this.recordAudit({
      action: 'cli.user_path_add',
      provider,
      decision: 'approved',
      summary: `將 ${PROVIDER_CLI_SPECS[provider].displayName} 目錄加入 Windows 使用者級 PATH：${validatedDir}`,
      targetPaths: [validatedDir],
      metadata: {
        scope: 'User',
        addedDirectory: validatedDir,
        previousUserPathBackup: previousUserPath,
      },
    });

    await this.userPathBackend.setUserPath(nextPath);
    syncCurrentProcessPath('add', validatedDir, this.env);

    this.cliConfigStore.saveManagedPathEntry({
      provider,
      directory: validatedDir,
      addedAt: this.now().toISOString(),
    });

    const setup = await this.getProviderSetupInfo(provider, { scan: true });
    return {
      setup,
      message: `已將「${validatedDir}」安全加入 Windows 使用者級 PATH 並立即生效（舊設定已備份至動作紀錄）。`,
    };
  }

  async removeFromUserPath(provider: ManageableProviderId): Promise<CliActionOutcome> {
    if (!this.userPathSupported) {
      throw new Error('目前作業系統不支援自動修改 Windows 使用者級 PATH。');
    }

    const managed = this.cliConfigStore.getManagedPathEntry(provider);
    if (!managed) {
      throw new Error(
        '這個助手的 PATH 不是由本工具加入的；為防止誤刪系統必要環境變數，僅允許一鍵移除本工具加入過的路徑。',
      );
    }

    if (isProtectedSystemDirectory(managed.directory)) {
      throw new Error(
        `安全攔截：目錄「${managed.directory}」屬於受保護的系統核心目錄，禁止從 PATH 移除。`,
      );
    }

    const previousUserPath = await this.userPathBackend.getUserPath();
    const { nextPath, changed } = removeDirFromPath(previousUserPath, managed.directory);

    this.recordAudit({
      action: 'cli.user_path_remove',
      provider,
      decision: 'approved',
      summary: `自 Windows 使用者級 PATH 移除本工具先前加入之目錄：${managed.directory}`,
      targetPaths: [managed.directory],
      metadata: {
        scope: 'User',
        removedDirectory: managed.directory,
        previousUserPathBackup: previousUserPath,
        wasPresentInUserPath: changed,
      },
    });

    if (changed) {
      await this.userPathBackend.setUserPath(nextPath);
    }
    syncCurrentProcessPath('remove', managed.directory, this.env);
    this.cliConfigStore.deleteManagedPathEntry(provider);

    const setup = await this.getProviderSetupInfo(provider, { scan: true });
    return {
      setup,
      message: `已從 Windows 使用者級 PATH 移除「${managed.directory}」（其他系統路徑皆未變動）。`,
    };
  }

  async installCli(
    provider: ManageableProviderId,
    options?: { addToPath?: boolean },
  ): Promise<CliActionOutcome> {
    const spec = PROVIDER_CLI_SPECS[provider];
    const shouldAddToPath = options?.addToPath !== false;

    const runResult = await this.commandRunner(
      spec.installExecutable,
      spec.installArgs,
      INSTALL_TIMEOUT_MS,
    );

    const combinedOutput = [runResult.stdout, runResult.stderr].filter(Boolean).join('\n').trim();

    // WinGet 若回傳「已安裝現有套件且無可用升級」（0x8A15002B = 2316632107 / -1978335189），視同已安裝並直接掃描綁定
    const isWingetAlreadyInstalled =
      spec.installMethod === 'winget' &&
      (runResult.exitCode === 2316632107 || runResult.exitCode === -1978335189);

    if (runResult.exitCode !== 0 && !isWingetAlreadyInstalled) {
      this.recordAudit({
        action: 'cli.install_failed',
        provider,
        severity: 'error',
        decision: 'rejected',
        summary: `安裝 ${spec.displayName} 失敗（退出碼 ${runResult.exitCode}）`,
        command: spec.installCommandLabel,
        metadata: { exitCode: runResult.exitCode, durationMs: runResult.durationMs },
      });
      throw new Error(
        `安裝 ${spec.displayName} 失敗（退出碼 ${runResult.exitCode}）：${combinedOutput || '請確認網路連線與套件管理工具可用。'}`,
      );
    }

    // 掃描剛裝好或已存在的執行檔並自動綁定，讓使用者免重啟即可使用
    const candidates = await this.scanCandidatesForProvider(provider);
    const preferred = candidates[0] ?? null;

    if (isWingetAlreadyInstalled && !preferred) {
      throw new Error(
        `WinGet 回報 ${spec.displayName} 已安裝，但尚未在常見目錄找到執行檔；請於進階管理手動指定執行檔路徑。`,
      );
    }

    if (preferred) {
      this.cliConfigStore.setCliBinding(provider, preferred.executablePath);
      this.providerManager.setExecutableOverride?.(provider, preferred.executablePath);
    }

    let pathNote = '';
    if (shouldAddToPath && this.userPathSupported && preferred) {
      try {
        const previousUserPath = await this.userPathBackend.getUserPath();
        if (!hasDirInPath(previousUserPath, preferred.directory)) {
          const { nextPath, changed } = appendDirToPath(previousUserPath, preferred.directory);
          if (changed) {
            await this.userPathBackend.setUserPath(nextPath);
            syncCurrentProcessPath('add', preferred.directory, this.env);
            this.cliConfigStore.saveManagedPathEntry({
              provider,
              directory: preferred.directory,
              addedAt: this.now().toISOString(),
            });
            pathNote = '，並已自動加入 Windows 使用者級 PATH';
          }
        } else {
          syncCurrentProcessPath('add', preferred.directory, this.env);
          pathNote = '（所在資料夾已在 Windows PATH 中）';
        }
      } catch {
        pathNote = '（已於本工具內綁定路徑，自動寫入 Windows PATH 未成功，可再手動點擊加入）';
      }
    }

    const actionVerb = isWingetAlreadyInstalled ? '已偵測到現有安裝並完成設定' : '已透過官方指令完成安裝';
    this.recordAudit({
      action: 'cli.install',
      provider,
      decision: 'approved',
      summary: `${actionVerb} ${spec.displayName}${pathNote}`,
      command: spec.installCommandLabel,
      ...(preferred ? { targetPaths: [preferred.executablePath] } : {}),
      metadata: {
        durationMs: runResult.durationMs,
        addToPath: shouldAddToPath,
        alreadyInstalled: isWingetAlreadyInstalled,
      },
    });

    const setup = await this.getProviderSetupInfo(provider, { scan: true });
    return {
      setup,
      message: `${isWingetAlreadyInstalled ? '已偵測到本機已安裝' : '已完成安裝'} ${spec.displayName}${pathNote}。若尚未登入帳號，請在終端機輸入「${spec.loginCommand}」完成官方登入。`,
      output: combinedOutput || undefined,
      durationMs: runResult.durationMs,
    };
  }

  async uninstallCli(
    provider: ManageableProviderId,
    options?: { removeManagedPath?: boolean },
  ): Promise<CliActionOutcome> {
    const spec = PROVIDER_CLI_SPECS[provider];
    const shouldRemoveManagedPath = options?.removeManagedPath !== false;

    const runResult = await this.commandRunner(
      spec.uninstallExecutable,
      spec.uninstallArgs,
      INSTALL_TIMEOUT_MS,
    );

    const combinedOutput = [runResult.stdout, runResult.stderr].filter(Boolean).join('\n').trim();

    if (runResult.exitCode !== 0) {
      this.recordAudit({
        action: 'cli.uninstall_failed',
        provider,
        severity: 'error',
        decision: 'rejected',
        summary: `移除安裝 ${spec.displayName} 失敗（退出碼 ${runResult.exitCode}）`,
        command: spec.uninstallCommandLabel,
        metadata: { exitCode: runResult.exitCode, durationMs: runResult.durationMs },
      });
      throw new Error(
        `移除 ${spec.displayName} 失敗（退出碼 ${runResult.exitCode}）：${combinedOutput || '請檢查套件狀態。'}`,
      );
    }

    // 清除自訂綁定
    this.cliConfigStore.deleteCliBinding(provider);
    this.providerManager.setExecutableOverride?.(provider, null);

    let pathRemovedNote = '';
    if (shouldRemoveManagedPath && this.userPathSupported) {
      const managed = this.cliConfigStore.getManagedPathEntry(provider);
      if (managed && !isProtectedSystemDirectory(managed.directory)) {
        try {
          const previousUserPath = await this.userPathBackend.getUserPath();
          const { nextPath, changed } = removeDirFromPath(previousUserPath, managed.directory);
          if (changed) {
            await this.userPathBackend.setUserPath(nextPath);
          }
          syncCurrentProcessPath('remove', managed.directory, this.env);
          this.cliConfigStore.deleteManagedPathEntry(provider);
          pathRemovedNote = '，並已一併移出本工具先前加入的 PATH';
        } catch {
          // 移除 PATH 失敗不覆蓋移除安裝成功結果
        }
      }
    }

    this.recordAudit({
      action: 'cli.uninstall',
      provider,
      decision: 'approved',
      summary: `已透過官方指令移除安裝 ${spec.displayName}${pathRemovedNote}`,
      command: spec.uninstallCommandLabel,
      metadata: { durationMs: runResult.durationMs },
    });

    const setup = await this.getProviderSetupInfo(provider, { scan: true });
    return {
      setup,
      message: `已移除 ${spec.displayName}${pathRemovedNote}。`,
      output: combinedOutput || undefined,
      durationMs: runResult.durationMs,
    };
  }
}
