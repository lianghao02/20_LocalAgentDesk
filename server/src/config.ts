import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_APPROVAL_MODE,
  isApprovalMode,
  type ApprovalMode,
  type DangerRuleCategory,
  type ProviderId,
  type RiskLevel,
} from '@local-agent-desk/shared';

/** 強制本機迴路位址，禁止改為 0.0.0.0 或對外介面 */
export const LOOPBACK_HOST = '127.0.0.1' as const;

/** 伺服器版本號 */
export const SERVER_VERSION = '0.1.0';

/** 安全設定驗證失敗錯誤 */
export class SecurityConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecurityConfigError';
  }
}

/** 敏感路徑攔截規則定義 */
export interface SensitivePathRule {
  readonly id: string;
  readonly category: DangerRuleCategory;
  readonly riskLevel: RiskLevel;
  readonly hardBlocked: boolean;
  /** 比對正規化後路徑（使用 `/` 分隔）的規則 */
  readonly pattern: RegExp;
  readonly reason: string;
}

/** 危險指令攔截規則定義 */
export interface DangerousCommandRule {
  readonly id: string;
  readonly category: DangerRuleCategory;
  readonly riskLevel: RiskLevel;
  readonly hardBlocked: boolean;
  readonly pattern: RegExp;
  readonly reason: string;
}

/** CLI 可執行檔設定（不含任何寫死模型清單） */
export type CliExecutablesConfig = Record<Exclude<ProviderId, 'mock'>, string>;

/** 伺服器完整執行期設定（不可變） */
export interface ServerConfig {
  readonly version: string;
  readonly host: typeof LOOPBACK_HOST;
  readonly port: number;
  readonly baseDir: string;
  readonly dataDir: string;
  readonly dbPath: string;
  readonly worktreesDir: string;
  readonly logsDir: string;
  readonly webDistDir: string;
  readonly defaultApprovalMode: ApprovalMode;
  readonly telemetryEnabled: false;
  readonly sessionTokenBytes: number;
  readonly devFrontendOrigin: string | null;
  readonly cliExecutables: CliExecutablesConfig;
  readonly sensitivePathRules: readonly SensitivePathRule[];
  readonly dangerousCommandRules: readonly DangerousCommandRule[];
  readonly approvalTimeoutMs: number;
  readonly processKillTimeoutMs: number;
  readonly modelCacheTtlMs: number;
  readonly maxInlineDiffBytes: number;
  readonly maxAttachmentBytes: number;
}

/** 載入設定時允許傳入的覆寫選項 */
export interface ServerConfigInput {
  host?: string;
  port?: number;
  baseDir?: string;
  dataDir?: string;
  dbPath?: string;
  worktreesDir?: string;
  logsDir?: string;
  webDistDir?: string;
  defaultApprovalMode?: string;
  telemetryEnabled?: boolean;
  sessionTokenBytes?: number;
  devFrontendOrigin?: string | null;
  cliExecutables?: Partial<CliExecutablesConfig>;
  sensitivePathRules?: readonly SensitivePathRule[];
  dangerousCommandRules?: readonly DangerousCommandRule[];
  approvalTimeoutMs?: number;
  processKillTimeoutMs?: number;
  modelCacheTtlMs?: number;
  maxInlineDiffBytes?: number;
  maxAttachmentBytes?: number;
}

/** 預設敏感路徑黑名單規則（跨 Windows / POSIX 正規化路徑比對） */
export const DEFAULT_SENSITIVE_PATH_RULES: readonly SensitivePathRule[] = Object.freeze([
  {
    id: 'path-dotenv',
    category: 'sensitive_path',
    riskLevel: 'critical',
    hardBlocked: true,
    pattern: /(^|\/)\.env(\.[^/]+)?$/i,
    reason: '禁止存取環境變數與機密設定檔（.env / .env.*）',
  },
  {
    id: 'path-ssh-dir',
    category: 'credential_access',
    riskLevel: 'critical',
    hardBlocked: true,
    pattern: /(^|\/)\.ssh(\/|$)/i,
    reason: '禁止存取 SSH 金鑰目錄（.ssh）',
  },
  {
    id: 'path-aws-gnupg',
    category: 'credential_access',
    riskLevel: 'critical',
    hardBlocked: true,
    pattern: /(^|\/)(\.aws|\.gnupg|\.kube)(\/|$)/i,
    reason: '禁止存取雲端或加密憑證目錄（.aws / .gnupg / .kube）',
  },
  {
    id: 'path-ai-cli-credentials',
    category: 'credential_access',
    riskLevel: 'critical',
    hardBlocked: true,
    pattern: /(^|\/)(\.codex\/auth\.json|\.claude\.json|\.claude\/credentials\.json|\.gemini\/oauth_creds\.json|\.gemini\/settings\.json)$/i,
    reason: '禁止讀取或修改 AI CLI 本機登入憑證檔案',
  },
  {
    id: 'path-private-keys',
    category: 'credential_access',
    riskLevel: 'critical',
    hardBlocked: true,
    pattern: /(^|\/)(id_rsa|id_ed25519|id_ecdsa|credentials\.json|secrets?\.[^/]+|[^/]+\.(pem|key|p12|pfx|jks))$/i,
    reason: '禁止存取私鑰、憑證與金鑰檔案',
  },
  {
    id: 'path-git-internal-config',
    category: 'sensitive_path',
    riskLevel: 'high',
    hardBlocked: true,
    pattern: /(^|\/)\.git\/(config|hooks\/|credentials)/i,
    reason: '禁止直接改寫 .git 內部設定、憑證或 hooks',
  },
]);

/** 預設危險指令硬防線規則清單 */
export const DEFAULT_DANGEROUS_COMMAND_RULES: readonly DangerousCommandRule[] = Object.freeze([
  {
    id: 'cmd-git-force-push',
    category: 'destructive_git',
    riskLevel: 'critical',
    hardBlocked: true,
    pattern: /\bgit\s+push\b[^\n]*(\s--force\b|\s-f\b|\s--force-with-lease\b)/i,
    reason: '硬攔截破壞性 Git 強制推送指令（git push --force / -f）',
  },
  {
    id: 'cmd-git-reset-hard',
    category: 'destructive_git',
    riskLevel: 'critical',
    hardBlocked: true,
    pattern: /\bgit\s+reset\b[^\n]*\s--hard\b/i,
    reason: '硬攔截不可逆 Git 重置指令（git reset --hard）',
  },
  {
    id: 'cmd-git-clean-force',
    category: 'destructive_git',
    riskLevel: 'critical',
    hardBlocked: true,
    pattern: /\bgit\s+clean\b[^\n]*\s-[a-z]*f[a-z]*\b/i,
    reason: '硬攔截會永久刪除未追蹤檔案的指令（git clean -f/-fd/-fdx）',
  },
  {
    id: 'cmd-rm-rf-root-or-parent',
    category: 'destructive_shell',
    riskLevel: 'critical',
    hardBlocked: true,
    pattern: /\brm\s+-[a-z]*r[a-z]*f[a-z]*\b|\brm\s+-[a-z]*f[a-z]*r[a-z]*\b/i,
    reason: '硬攔截遞迴強制刪除指令（rm -rf）',
  },
  {
    id: 'cmd-powershell-remove-recurse-force',
    category: 'destructive_shell',
    riskLevel: 'critical',
    hardBlocked: true,
    pattern: /\b(Remove-Item|ri|del|erase|rd|rmdir)\b[^\n]*(-Recurse[^\n]*-Force|-Force[^\n]*-Recurse|\/s\s+\/q|\/q\s+\/s)/i,
    reason: '硬攔截 Windows 遞迴強制刪除指令（Remove-Item -Recurse -Force / rmdir /s /q）',
  },
  {
    id: 'cmd-system-format-shutdown',
    category: 'destructive_shell',
    riskLevel: 'critical',
    hardBlocked: true,
    pattern: /\b(format(\.com)?\s+[a-z]:|diskpart\b|bcdedit\b|shutdown\s+\/[sr]|reg\s+delete\b)/i,
    reason: '硬攔截磁碟格式化、系統關機或登錄檔刪除指令',
  },
  {
    id: 'cmd-remote-pipe-exec',
    category: 'network_exfiltration',
    riskLevel: 'critical',
    hardBlocked: true,
    pattern: /\b(curl|wget|Invoke-WebRequest|iwr|irm)\b[^\n]*(\|\s*(sh|bash|pwsh|powershell|cmd|iex|Invoke-Expression)\b)/i,
    reason: '硬攔截自遠端下載並直接管線執行的腳本指令',
  },
  {
    id: 'cmd-credential-read',
    category: 'credential_access',
    riskLevel: 'critical',
    hardBlocked: true,
    pattern: /(\.codex[\\/]+auth\.json|\.claude\.json|\.ssh[\\/]+id_|\.aws[\\/]+credentials)/i,
    reason: '硬攔截嘗試讀取本機 AI CLI 或系統憑證檔案的指令',
  },
]);

/** 驗證僅允許本機迴路位址 Origin（用於開發期 Vite 前端） */
const LOCAL_DEV_ORIGIN_PATTERN = /^http:\/\/(127\.0\.0\.1|localhost):(\d{1,5})$/;

function resolveDefaultBaseDir(): string {
  const currentFile = fileURLToPath(import.meta.url);
  // server/src/config.ts -> 往上兩層回到 Monorepo 根目錄
  return path.resolve(path.dirname(currentFile), '..', '..');
}

function validatePort(port: number): number {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new SecurityConfigError(`無效的連接埠設定：${String(port)}（必須為 0 至 65535 的整數）`);
  }
  return port;
}

function validateDevOrigin(origin: string | null | undefined): string | null {
  if (!origin) {
    return null;
  }
  const match = LOCAL_DEV_ORIGIN_PATTERN.exec(origin);
  if (!match) {
    throw new SecurityConfigError(
      `拒絕非本機 devFrontendOrigin：${origin}（僅允許 http://127.0.0.1:<port> 或 http://localhost:<port>）`,
    );
  }
  const portNum = Number(match[2]);
  if (portNum < 1 || portNum > 65535) {
    throw new SecurityConfigError(`無效的 devFrontendOrigin 連接埠：${origin}`);
  }
  return origin;
}

/**
 * 載入並嚴格驗證伺服器設定。
 * 所有路徑皆以 baseDir 相對路徑解析，不寫死磁碟代號或個人目錄。
 */
export function loadServerConfig(
  overrides: ServerConfigInput = {},
  env: NodeJS.ProcessEnv = process.env,
): ServerConfig {
  const host = overrides.host ?? env.LAD_HOST ?? LOOPBACK_HOST;
  if (host !== LOOPBACK_HOST) {
    throw new SecurityConfigError(
      `違反安全紅線：伺服器僅允許綁定 ${LOOPBACK_HOST}，拒絕 host="${host}"`,
    );
  }

  if (overrides.telemetryEnabled === true || env.LAD_TELEMETRY === 'true') {
    throw new SecurityConfigError('違反安全紅線：本系統強制零遙測（telemetryEnabled 必須為 false）');
  }

  const rawApprovalMode =
    overrides.defaultApprovalMode ?? env.LAD_DEFAULT_APPROVAL_MODE ?? DEFAULT_APPROVAL_MODE;
  if (!isApprovalMode(rawApprovalMode)) {
    throw new SecurityConfigError(
      `違反安全紅線：不允許的預設核准模式 "${rawApprovalMode}"（僅允許 approval-required 或 auto-accept-safe-edits）`,
    );
  }

  const envPort = env.LAD_PORT !== undefined && env.LAD_PORT !== '' ? Number(env.LAD_PORT) : undefined;
  const port = validatePort(overrides.port ?? envPort ?? 0);

  const baseDir = path.resolve(overrides.baseDir ?? env.LAD_BASE_DIR ?? resolveDefaultBaseDir());
  const dataDir = path.resolve(baseDir, overrides.dataDir ?? env.LAD_DATA_DIR ?? 'data');
  const rawDbPath = overrides.dbPath ?? env.LAD_DB_PATH ?? 'local-agent-desk.sqlite';
  const dbPath = rawDbPath === ':memory:' ? ':memory:' : path.resolve(dataDir, rawDbPath);
  const worktreesDir = path.resolve(
    baseDir,
    overrides.worktreesDir ?? env.LAD_WORKTREES_DIR ?? '.worktrees',
  );
  const logsDir = path.resolve(baseDir, overrides.logsDir ?? env.LAD_LOGS_DIR ?? 'logs');
  const webDistDir = path.resolve(
    baseDir,
    overrides.webDistDir ?? env.LAD_WEB_DIST_DIR ?? path.join('web', 'dist'),
  );

  const sessionTokenBytes = overrides.sessionTokenBytes ?? 32;
  if (!Number.isInteger(sessionTokenBytes) || sessionTokenBytes < 16) {
    throw new SecurityConfigError('sessionTokenBytes 不得小於 16 bytes（128-bit）');
  }

  const devFrontendOrigin = validateDevOrigin(
    overrides.devFrontendOrigin !== undefined
      ? overrides.devFrontendOrigin
      : env.LAD_DEV_FRONTEND_ORIGIN ?? null,
  );

  const cliExecutables: CliExecutablesConfig = Object.freeze({
    codex: overrides.cliExecutables?.codex ?? env.LAD_CLI_CODEX ?? 'codex',
    agy: overrides.cliExecutables?.agy ?? env.LAD_CLI_AGY ?? 'agy',
    gemini: overrides.cliExecutables?.gemini ?? env.LAD_CLI_GEMINI ?? 'gemini',
  });

  return Object.freeze({
    version: SERVER_VERSION,
    host: LOOPBACK_HOST,
    port,
    baseDir,
    dataDir,
    dbPath,
    worktreesDir,
    logsDir,
    webDistDir,
    defaultApprovalMode: rawApprovalMode,
    telemetryEnabled: false as const,
    sessionTokenBytes,
    devFrontendOrigin,
    cliExecutables,
    sensitivePathRules: overrides.sensitivePathRules ?? DEFAULT_SENSITIVE_PATH_RULES,
    dangerousCommandRules: overrides.dangerousCommandRules ?? DEFAULT_DANGEROUS_COMMAND_RULES,
    approvalTimeoutMs: overrides.approvalTimeoutMs ?? 5 * 60 * 1000,
    processKillTimeoutMs: overrides.processKillTimeoutMs ?? 5_000,
    modelCacheTtlMs: overrides.modelCacheTtlMs ?? 5 * 60 * 1000,
    maxInlineDiffBytes: overrides.maxInlineDiffBytes ?? 512 * 1024,
    maxAttachmentBytes: overrides.maxAttachmentBytes ?? 10 * 1024 * 1024,
  });
}
