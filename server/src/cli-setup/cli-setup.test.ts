import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { ManageableProviderId, ManagedPathRecord } from '@local-agent-desk/shared';
import { loadServerConfig } from '../config.js';
import type { ICliConfigStore, IProviderManager } from '../contracts.js';
import { createSqliteAuditStore } from '../db/index.js';
import {
  CliSetupService,
  appendDirToPath,
  defaultCommandRunner,
  hasDirInPath,
  isProtectedSystemDirectory,
  removeDirFromPath,
  type IUserPathBackend,
} from './index.js';

class MemoryUserPathBackend implements IUserPathBackend {
  readonly supported = true;
  currentPath: string;
  setCalls: string[] = [];

  constructor(initialPath: string) {
    this.currentPath = initialPath;
  }

  async getUserPath(): Promise<string> {
    return this.currentPath;
  }

  async setUserPath(nextValue: string): Promise<void> {
    this.currentPath = nextValue;
    this.setCalls.push(nextValue);
  }
}

class MemoryCliConfigStore implements ICliConfigStore {
  private readonly bindings = new Map<ManageableProviderId, string>();
  private readonly managedPaths = new Map<ManageableProviderId, ManagedPathRecord>();

  getCliBinding(provider: ManageableProviderId): string | null {
    return this.bindings.get(provider) ?? null;
  }

  listCliBindings(): Record<ManageableProviderId, string | null> {
    return {
      codex: this.bindings.get('codex') ?? null,
      agy: this.bindings.get('agy') ?? null,
      gemini: this.bindings.get('gemini') ?? null,
    };
  }

  setCliBinding(provider: ManageableProviderId, executablePath: string): void {
    this.bindings.set(provider, executablePath);
  }

  deleteCliBinding(provider: ManageableProviderId): boolean {
    return this.bindings.delete(provider);
  }

  getManagedPathEntry(provider: ManageableProviderId): ManagedPathRecord | null {
    return this.managedPaths.get(provider) ?? null;
  }

  listManagedPathEntries(): ManagedPathRecord[] {
    return [...this.managedPaths.values()];
  }

  saveManagedPathEntry(record: ManagedPathRecord): void {
    this.managedPaths.set(record.provider, record);
  }

  deleteManagedPathEntry(provider: ManageableProviderId): boolean {
    return this.managedPaths.delete(provider);
  }
}

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('CliSetupService 與安全 Windows 使用者級 PATH 管理', () => {
  it('defaultCommandRunner 在含空白路徑（如 C:\\Program Files\\nodejs）下執行 npm --version 應零錯誤回傳版本', async () => {
    const res = await defaultCommandRunner('npm', ['--version'], 15_000);
    assert.equal(res.exitCode, 0, `npm --version 應成功，stderr=${res.stderr}`);
    assert.match(res.stdout.trim(), /^\d+\.\d+\.\d+/);
  });

  it('純函式 PATH 操作與系統受保護目錄攔截應正確生效', () => {
    assert.equal(isProtectedSystemDirectory('C:\\Windows\\System32'), true);
    assert.equal(isProtectedSystemDirectory('C:\\Program Files\\nodejs'), true);
    assert.equal(isProtectedSystemDirectory('C:\\Program Files\\Git\\cmd'), true);
    assert.equal(isProtectedSystemDirectory('C:\\Users\\demo\\AppData\\Roaming\\npm'), false);

    const added = appendDirToPath('C:\\Tools\\A;C:\\Tools\\B', 'C:\\Users\\demo\\AppData\\Roaming\\npm');
    assert.equal(added.changed, true);
    assert.equal(hasDirInPath(added.nextPath, 'c:/users/demo/appdata/roaming/npm/'), true);

    const dup = appendDirToPath(added.nextPath, 'C:\\Users\\demo\\AppData\\Roaming\\npm');
    assert.equal(dup.changed, false);

    const removed = removeDirFromPath(added.nextPath, 'C:\\Users\\demo\\AppData\\Roaming\\npm');
    assert.equal(removed.changed, true);
    assert.equal(hasDirInPath(removed.nextPath, 'C:\\Users\\demo\\AppData\\Roaming\\npm'), false);
    assert.equal(hasDirInPath(removed.nextPath, 'C:\\Tools\\A'), true);
  });

  it('應掃描本機目錄、允許綁定合法檔名並拒絕任意非官方執行檔或敏感目錄', async () => {
    const fakeHome = await makeTempDir('lad-cli-scan-');
    const codexDir = path.join(fakeHome, '.codex', '.sandbox-bin');
    await fs.mkdir(codexDir, { recursive: true });
    const fakeCodex = path.join(codexDir, 'codex.exe');
    await fs.writeFile(fakeCodex, 'stub', 'utf8');
    const fakeEvil = path.join(codexDir, 'powershell.exe');
    await fs.writeFile(fakeEvil, 'stub', 'utf8');

    const config = loadServerConfig({ dbPath: ':memory:' });
    const auditStore = createSqliteAuditStore(':memory:');
    const cliConfigStore = new MemoryCliConfigStore();
    const overrides: Array<{ provider: ManageableProviderId; path: string | null }> = [];
    const providerManager = {
      setExecutableOverride(provider: ManageableProviderId, executablePath: string | null) {
        overrides.push({ provider, path: executablePath });
      },
    } as unknown as IProviderManager;

    const userPath = new MemoryUserPathBackend('C:\\Existing\\Tools');
    const service = new CliSetupService({
      config,
      auditStore,
      cliConfigStore,
      providerManager,
      userPathBackend: userPath,
      env: { USERPROFILE: fakeHome, APPDATA: path.join(fakeHome, 'AppData', 'Roaming') },
    });

    const info = await service.getProviderSetupInfo('codex', { scan: true });
    assert.ok(
      info.discoveredCandidates.some(
        (c) => c.executablePath.toLowerCase() === fakeCodex.toLowerCase(),
      ),
    );

    // 拒絕綁定非官方檔名
    await assert.rejects(() => service.bindExecutable('codex', fakeEvil), /僅允許綁定官方檔名/);

    // 綁定合法檔名並立即生效
    const bound = await service.bindExecutable('codex', fakeCodex);
    assert.equal(bound.setup.customExecutablePath?.toLowerCase(), fakeCodex.toLowerCase());
    assert.equal(overrides.at(-1)?.path?.toLowerCase(), fakeCodex.toLowerCase());

    // 取消綁定回復預設
    const unbound = await service.unbindExecutable('codex');
    assert.equal(unbound.setup.customExecutablePath, null);
    assert.equal(overrides.at(-1)?.path, null);

    auditStore.close();
  });

  it('一鍵加入與移除使用者級 PATH 應備份原設定並嚴格拒絕移除非本工具加入的路徑', async () => {
    const fakeRoot = await makeTempDir('lad-cli-path-');
    const npmDir = path.join(fakeRoot, 'npm');
    await fs.mkdir(npmDir, { recursive: true });
    const fakeGemini = path.join(npmDir, 'gemini.cmd');
    await fs.writeFile(fakeGemini, '@echo off', 'utf8');

    const config = loadServerConfig({ dbPath: ':memory:' });
    const auditStore = createSqliteAuditStore(':memory:');
    const cliConfigStore = new MemoryCliConfigStore();
    const providerManager = {
      setExecutableOverride() {},
    } as unknown as IProviderManager;

    const initialUserPath = 'C:\\MyCustomTools\\bin';
    const userPath = new MemoryUserPathBackend(initialUserPath);
    const service = new CliSetupService({
      config,
      auditStore,
      cliConfigStore,
      providerManager,
      userPathBackend: userPath,
      env: { APPDATA: fakeRoot, SystemRoot: process.env.SystemRoot },
    });

    // 尚未由本工具加入前，嚴禁呼叫移除
    await assert.rejects(() => service.removeFromUserPath('gemini'), /僅允許一鍵移除本工具加入過的路徑/);

    // 拒絕加入不含該助手執行檔的目錄
    const emptyDir = path.join(fakeRoot, 'empty');
    await fs.mkdir(emptyDir, { recursive: true });
    await assert.rejects(() => service.addToUserPath('gemini', emptyDir), /找不到 Gemini 助手 的執行檔/);

    // 一鍵加入使用者級 PATH
    const added = await service.addToUserPath('gemini', npmDir);
    assert.equal(added.setup.inUserPath, true);
    assert.equal(added.setup.managedByAppInPath, true);
    assert.equal(hasDirInPath(userPath.currentPath, npmDir), true);
    assert.equal(hasDirInPath(userPath.currentPath, 'C:\\MyCustomTools\\bin'), true);

    // 稽核日誌必須備份加入前的原 User PATH
    const logsAfterAdd = auditStore.queryAuditLogs({ provider: 'gemini' });
    const addLog = logsAfterAdd.entries.find((e) => e.action === 'cli.user_path_add');
    assert.ok(addLog);
    assert.equal(addLog.metadata?.previousUserPathBackup, initialUserPath);

    // 一鍵移除本工具加入的路徑（原本的 C:\MyCustomTools\bin 完整保留）
    const removed = await service.removeFromUserPath('gemini');
    assert.equal(removed.setup.managedByAppInPath, false);
    assert.equal(hasDirInPath(userPath.currentPath, npmDir), false);
    assert.equal(hasDirInPath(userPath.currentPath, 'C:\\MyCustomTools\\bin'), true);

    auditStore.close();
  });

  it('一鍵官方安裝與移除安裝應只執行固定白名單指令並自動連動綁定與 PATH', async () => {
    const fakeAppData = await makeTempDir('lad-cli-install-');
    const npmDir = path.join(fakeAppData, 'npm');
    const geminiCmd = path.join(npmDir, 'gemini.cmd');

    const config = loadServerConfig({ dbPath: ':memory:' });
    const auditStore = createSqliteAuditStore(':memory:');
    const cliConfigStore = new MemoryCliConfigStore();
    const providerManager = {
      setExecutableOverride() {},
    } as unknown as IProviderManager;

    const userPath = new MemoryUserPathBackend('C:\\KeepMe\\bin');
    const invokedCommands: Array<{ command: string; args: readonly string[] }> = [];

    const service = new CliSetupService({
      config,
      auditStore,
      cliConfigStore,
      providerManager,
      userPathBackend: userPath,
      env: { APPDATA: fakeAppData },
      commandRunner: async (command, args) => {
        invokedCommands.push({ command, args });
        if (args[0] === 'install') {
          await fs.mkdir(npmDir, { recursive: true });
          await fs.writeFile(geminiCmd, '@echo off', 'utf8');
          return { exitCode: 0, stdout: 'added 1 package', stderr: '', durationMs: 120 };
        }
        if (args[0] === 'uninstall') {
          await fs.rm(geminiCmd, { force: true });
          return { exitCode: 0, stdout: 'removed 1 package', stderr: '', durationMs: 80 };
        }
        return { exitCode: 1, stdout: '', stderr: 'unexpected', durationMs: 1 };
      },
    });

    const installed = await service.installCli('gemini', { addToPath: true });
    assert.equal(invokedCommands[0]?.command, 'npm');
    assert.deepEqual(invokedCommands[0]?.args, ['install', '-g', '@google/gemini-cli']);
    assert.equal(installed.setup.customExecutablePath?.toLowerCase(), geminiCmd.toLowerCase());
    assert.equal(installed.setup.managedByAppInPath, true);
    assert.equal(hasDirInPath(userPath.currentPath, npmDir), true);

    const uninstalled = await service.uninstallCli('gemini', { removeManagedPath: true });
    assert.equal(invokedCommands[1]?.command, 'npm');
    assert.deepEqual(invokedCommands[1]?.args, ['uninstall', '-g', '@google/gemini-cli']);
    assert.equal(uninstalled.setup.customExecutablePath, null);
    assert.equal(uninstalled.setup.managedByAppInPath, false);
    assert.equal(hasDirInPath(userPath.currentPath, npmDir), false);
    assert.equal(hasDirInPath(userPath.currentPath, 'C:\\KeepMe\\bin'), true);

    auditStore.close();
  });

  it('應掃描到 WinGet Packages 內的 agy.exe，且 winget 回傳 2316632107（已安裝最新版）時自動綁定並加入 PATH', async () => {
    const fakeLocalAppData = await makeTempDir('lad-winget-agy-');
    const pkgDir = path.join(
      fakeLocalAppData,
      'Microsoft',
      'WinGet',
      'Packages',
      'Google.AntigravityCLI_Microsoft.Winget.Source_8wekyb3d8bbwe',
    );
    await fs.mkdir(pkgDir, { recursive: true });
    const fakeAgy = path.join(pkgDir, 'agy.exe');
    await fs.writeFile(fakeAgy, 'stub', 'utf8');

    const config = loadServerConfig({ dbPath: ':memory:' });
    const auditStore = createSqliteAuditStore(':memory:');
    const cliConfigStore = new MemoryCliConfigStore();
    const providerManager = {
      setExecutableOverride() {},
    } as unknown as IProviderManager;

    const userPath = new MemoryUserPathBackend('C:\\Existing\\bin');
    const service = new CliSetupService({
      config,
      auditStore,
      cliConfigStore,
      providerManager,
      userPathBackend: userPath,
      env: { LOCALAPPDATA: fakeLocalAppData },
      commandRunner: async () => ({
        exitCode: 2316632107,
        stdout: '發現已安裝的現有套件。找不到可用的升級。',
        stderr: '',
        durationMs: 400,
      }),
    });

    const info = await service.getProviderSetupInfo('agy', { scan: true });
    assert.ok(
      info.discoveredCandidates.some((c) => c.executablePath.toLowerCase() === fakeAgy.toLowerCase()),
    );

    const installed = await service.installCli('agy', { addToPath: true });
    assert.equal(installed.setup.customExecutablePath?.toLowerCase(), fakeAgy.toLowerCase());
    assert.equal(installed.setup.managedByAppInPath, true);
    assert.equal(hasDirInPath(userPath.currentPath, pkgDir), true);

    auditStore.close();
  });
});
