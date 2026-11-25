import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ApprovalActionType,
  DangerCheckResult,
  DangerRuleCategory,
  RiskLevel,
} from '@local-agent-desk/shared';
import type { ServerConfig } from '../config.js';
import type { ISecurityGuard, SecurityEvaluationInput } from '../contracts.js';

const RISK_ORDER: Record<RiskLevel, number> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

const STRICT_ORIGIN_PATTERN = /^https?:\/\/[^/\s?#]+$/i;
const HIGH_RISK_SHELL_PATTERN =
  /\b(rm|del|erase|rd|rmdir|Remove-Item|ri|git\s+(commit|push|merge|rebase|reset|checkout|switch|cherry-pick|revert|tag|branch\s+-[dD]|stash\s+(drop|clear))|curl|wget|Invoke-WebRequest|iwr|irm|chmod|chown|icacls|takeown|taskkill|Stop-Process|npm\s+publish)\b/i;

export interface SecurityGuardOptions {
  /** 僅供單元測試固定 Token 使用；正式執行應省略以產生高熵隨機 Token */
  sessionToken?: string;
}

function maxRisk(a: RiskLevel, b: RiskLevel): RiskLevel {
  return RISK_ORDER[a] >= RISK_ORDER[b] ? a : b;
}

function stripExtendedWindowsPrefix(p: string): string {
  if (p.startsWith('\\\\?\\UNC\\')) {
    return '\\\\' + p.slice(8);
  }
  if (p.startsWith('\\\\?\\')) {
    return p.slice(4);
  }
  return p;
}

/**
 * 將路徑正規化為 `/` 分隔格式（供規則比對與跨平台邊界檢查）。
 */
export function normalizePathForMatch(rawPath: string): string {
  const stripped = stripExtendedWindowsPrefix(rawPath.trim());
  return stripped.replace(/\\/g, '/').replace(/\/+/g, '/');
}

function normalizeForContainment(rawPath: string): string {
  let normalized = normalizePathForMatch(rawPath);
  const isWindowsLike = process.platform === 'win32' || /^[a-zA-Z]:\//.test(normalized);
  if (isWindowsLike) {
    normalized = normalized.toLowerCase();
  }
  // 保留根路徑尾斜線（如 "/" 或 "c:/"），其餘移除尾隨斜線
  if (normalized.length > 1 && !/^[a-z]:\/$/i.test(normalized) && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

/**
 * 解析包含尚不存在子路徑的真實路徑，防止透過上層符號連結（symlink / junction）逃逸專案白名單。
 */
function resolveRealPathPreservingMissing(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return stripExtendedWindowsPrefix(fs.realpathSync.native(resolved));
  } catch {
    // 目標可能尚未建立：逐層向上尋找最近存在的祖先目錄並解析其真實路徑
    const missingSegments: string[] = [];
    let cursor = resolved;
    while (true) {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return stripExtendedWindowsPrefix(resolved);
      }
      missingSegments.unshift(path.basename(cursor));
      cursor = parent;
      try {
        const realAncestor = stripExtendedWindowsPrefix(fs.realpathSync.native(cursor));
        return path.join(realAncestor, ...missingSegments);
      } catch {
        // 繼續往上尋找
      }
    }
  }
}

function isSubPathOf(candidatePath: string, rootPath: string): boolean {
  const candidate = normalizeForContainment(candidatePath);
  const root = normalizeForContainment(rootPath);
  if (candidate === root) {
    return true;
  }
  const prefix = root.endsWith('/') ? root : `${root}/`;
  return candidate.startsWith(prefix);
}

function isWindowsDriveAbsolute(p: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(p);
}

function isAbsoluteAnyPlatform(p: string): boolean {
  return path.isAbsolute(p) || isWindowsDriveAbsolute(p) || p.startsWith('\\\\');
}

/**
 * 從 Shell 指令切出參數 Token（支援單引號與雙引號）。
 */
function tokenizeCommand(command: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }

    if (/\s/.test(ch) || ch === ';' || ch === '|' || ch === '&') {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }

    current += ch;
  }

  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function extractPathCandidateFromToken(token: string): string | null {
  const trimmed = token.trim().replace(/^['"`]+|['"`]+$/g, '');
  if (!trimmed || trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    return null;
  }

  // 處理 --file=/path/to/.env 或 -o=C:\secret.txt 等 key=value 參數
  if (trimmed.startsWith('-')) {
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex > 1 && eqIndex < trimmed.length - 1) {
      return extractPathCandidateFromToken(trimmed.slice(eqIndex + 1));
    }
    return null;
  }

  // 處理 ~ 開頭家目錄縮寫（例如 ~/.ssh/id_rsa、~/.codex/auth.json）
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return trimmed;
  }

  if (
    isAbsoluteAnyPlatform(trimmed) ||
    trimmed.startsWith('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    /^\.env(\..+)?$/i.test(trimmed) ||
    /\.(pem|key|p12|pfx|jks)$/i.test(trimmed)
  ) {
    return trimmed;
  }

  return null;
}

function deduplicate<T>(items: readonly T[]): T[] {
  return Array.from(new Set(items));
}

/**
 * 本機安全守門員實作。
 * 涵蓋一次性高熵 Session Token、CSWSH Origin 防禦、專案白名單與符號連結邊界檢查、
 * 敏感路徑黑名單、危險指令硬攔截，以及最小權限核准評估。
 */
export class SecurityGuard implements ISecurityGuard {
  private readonly config: ServerConfig;
  private readonly sessionToken: string;
  private readonly sessionTokenBuffer: Buffer;

  constructor(config: ServerConfig, options: SecurityGuardOptions = {}) {
    this.config = config;
    const generated =
      options.sessionToken ?? crypto.randomBytes(config.sessionTokenBytes).toString('hex');
    if (generated.length < 16) {
      throw new Error('Session Token 長度過短，無法滿足本機安全驗證需求');
    }
    this.sessionToken = generated;
    this.sessionTokenBuffer = Buffer.from(generated, 'utf8');
  }

  getSessionToken(): string {
    return this.sessionToken;
  }

  validateToken(token: string | undefined | null): boolean {
    if (typeof token !== 'string' || token.length === 0) {
      return false;
    }
    const candidate = Buffer.from(token, 'utf8');
    if (candidate.length !== this.sessionTokenBuffer.length) {
      // 執行一次等長假比對以降低時序差異
      crypto.timingSafeEqual(this.sessionTokenBuffer, this.sessionTokenBuffer);
      return false;
    }
    return crypto.timingSafeEqual(candidate, this.sessionTokenBuffer);
  }

  validateOrigin(origin: string | undefined | null, boundPort: number): boolean {
    // 非瀏覽器本機工具（如 CLI / Node fetch）未傳送 Origin 標頭時，交由 Token 驗證保護
    if (origin === undefined || origin === null) {
      return true;
    }

    if (typeof origin !== 'string') {
      return false;
    }

    // 拒絕空字串、'null'（sandboxed iframe / file://）或含路徑／空白之非法 Origin
    if (origin.length === 0 || origin === 'null' || !STRICT_ORIGIN_PATTERN.test(origin)) {
      return false;
    }

    if (!Number.isInteger(boundPort) || boundPort < 1 || boundPort > 65535) {
      return false;
    }

    const allowedOrigins = new Set<string>([
      `http://127.0.0.1:${boundPort}`,
      `http://localhost:${boundPort}`,
    ]);
    if (this.config.devFrontendOrigin) {
      allowedOrigins.add(this.config.devFrontendOrigin);
    }

    try {
      const parsed = new URL(origin);
      // 必須完全等於正規化 origin，防止尾斜線或偽造子網域
      if (parsed.origin !== origin) {
        return false;
      }
      return allowedOrigins.has(parsed.origin);
    } catch {
      return false;
    }
  }

  isPathWithinProject(
    targetPath: string,
    projectRoot: string,
    allowedWorktreeRoot?: string | null,
  ): boolean {
    if (
      typeof targetPath !== 'string' ||
      targetPath.trim().length === 0 ||
      typeof projectRoot !== 'string' ||
      projectRoot.trim().length === 0
    ) {
      return false;
    }

    if (targetPath.includes('\0') || projectRoot.includes('\0')) {
      return false;
    }

    const baseForRelative =
      allowedWorktreeRoot && allowedWorktreeRoot.trim().length > 0
        ? allowedWorktreeRoot
        : projectRoot;

    const resolvedTarget = isAbsoluteAnyPlatform(targetPath)
      ? path.resolve(targetPath)
      : path.resolve(baseForRelative, targetPath);

    const resolvedProjectRoot = path.resolve(projectRoot);
    const resolvedWorktreeRoot =
      allowedWorktreeRoot && allowedWorktreeRoot.trim().length > 0
        ? path.resolve(allowedWorktreeRoot)
        : null;

    // 1. 先檢查邏輯路徑是否已越界（防止透過 .. 逃逸）
    const logicalAllowed =
      isSubPathOf(resolvedTarget, resolvedProjectRoot) ||
      (resolvedWorktreeRoot !== null && isSubPathOf(resolvedTarget, resolvedWorktreeRoot));

    if (!logicalAllowed) {
      return false;
    }

    // 2. 再檢查解析符號連結後的真實路徑，防止專案內 symlink 指向專案外機密目錄
    const realTarget = resolveRealPathPreservingMissing(resolvedTarget);
    const realProjectRoot = resolveRealPathPreservingMissing(resolvedProjectRoot);
    const realWorktreeRoot = resolvedWorktreeRoot
      ? resolveRealPathPreservingMissing(resolvedWorktreeRoot)
      : null;

    return (
      isSubPathOf(realTarget, realProjectRoot) ||
      (realWorktreeRoot !== null && isSubPathOf(realTarget, realWorktreeRoot))
    );
  }

  checkPathAccess(
    targetPath: string,
    projectRoot: string,
    action: 'read' | 'write' | 'delete',
    allowedWorktreeRoot?: string | null,
  ): DangerCheckResult {
    const matchedRuleIds: string[] = [];
    const categories: DangerRuleCategory[] = [];
    const reasons: string[] = [];
    let hardBlocked = false;
    let riskLevel: RiskLevel = action === 'delete' ? 'high' : 'low';

    const withinProject = this.isPathWithinProject(targetPath, projectRoot, allowedWorktreeRoot);
    if (!withinProject) {
      hardBlocked = true;
      riskLevel = maxRisk(riskLevel, 'critical');
      matchedRuleIds.push('path-outside-project');
      categories.push('path_escape');
      reasons.push(`路徑超出授權專案或 Worktree 白名單範圍：${targetPath}`);
    }

    const baseForRelative =
      allowedWorktreeRoot && allowedWorktreeRoot.trim().length > 0
        ? allowedWorktreeRoot
        : projectRoot;
    const resolvedTarget = isAbsoluteAnyPlatform(targetPath)
      ? path.resolve(targetPath)
      : path.resolve(baseForRelative, targetPath);
    const realTarget = resolveRealPathPreservingMissing(resolvedTarget);

    const candidateStrings = deduplicate([
      normalizePathForMatch(targetPath),
      normalizePathForMatch(resolvedTarget),
      normalizePathForMatch(realTarget),
    ]);

    for (const rule of this.config.sensitivePathRules) {
      const matched = candidateStrings.some((candidate) => rule.pattern.test(candidate));
      if (matched) {
        matchedRuleIds.push(rule.id);
        categories.push(rule.category);
        reasons.push(rule.reason);
        riskLevel = maxRisk(riskLevel, rule.riskLevel);
        if (rule.hardBlocked) {
          hardBlocked = true;
        }
      }
    }

    if (hardBlocked) {
      return {
        allowed: false,
        hardBlocked: true,
        requiresApproval: false,
        riskLevel,
        matchedRuleIds: deduplicate(matchedRuleIds),
        categories: deduplicate(categories),
        reasons: deduplicate(reasons),
      };
    }

    return {
      allowed: true,
      hardBlocked: false,
      requiresApproval: action !== 'read',
      riskLevel,
      matchedRuleIds: deduplicate(matchedRuleIds),
      categories: deduplicate(categories),
      reasons: deduplicate(reasons),
    };
  }

  checkCommand(
    command: string,
    projectRoot: string,
    allowedWorktreeRoot?: string | null,
  ): DangerCheckResult {
    const trimmed = command.trim();
    if (trimmed.length === 0) {
      return {
        allowed: false,
        hardBlocked: true,
        requiresApproval: false,
        riskLevel: 'high',
        matchedRuleIds: ['cmd-empty'],
        categories: ['destructive_shell'],
        reasons: ['拒絕執行空白指令'],
      };
    }

    const matchedRuleIds: string[] = [];
    const categories: DangerRuleCategory[] = [];
    const reasons: string[] = [];
    let hardBlocked = false;
    let riskLevel: RiskLevel = HIGH_RISK_SHELL_PATTERN.test(trimmed) ? 'high' : 'medium';

    // 1. 套用集中設定的危險指令規則
    for (const rule of this.config.dangerousCommandRules) {
      if (rule.pattern.test(trimmed)) {
        matchedRuleIds.push(rule.id);
        categories.push(rule.category);
        reasons.push(rule.reason);
        riskLevel = maxRisk(riskLevel, rule.riskLevel);
        if (rule.hardBlocked) {
          hardBlocked = true;
        }
      }
    }

    // 2. 掃描指令中的所有 Token（含首個可執行路徑 Token），防堵透過 Shell 指令繞過敏感路徑與越界防線
    const tokens = tokenizeCommand(trimmed);
    for (let i = 0; i < tokens.length; i += 1) {
      const candidate = extractPathCandidateFromToken(tokens[i]!);
      if (!candidate) {
        continue;
      }

      const normalizedCandidate = normalizePathForMatch(candidate);

      // 家目錄縮寫一律視為專案外存取
      if (normalizedCandidate.startsWith('~/')) {
        hardBlocked = true;
        riskLevel = maxRisk(riskLevel, 'critical');
        matchedRuleIds.push('cmd-home-path-escape');
        categories.push('path_escape');
        reasons.push(`指令嘗試存取使用者家目錄路徑：${candidate}`);
      }

      // 檢查是否命中敏感路徑規則（例如 cat .env、type .git/config）
      for (const rule of this.config.sensitivePathRules) {
        if (rule.pattern.test(normalizedCandidate)) {
          matchedRuleIds.push(rule.id);
          categories.push(rule.category);
          reasons.push(rule.reason);
          riskLevel = maxRisk(riskLevel, rule.riskLevel);
          if (rule.hardBlocked) {
            hardBlocked = true;
          }
        }
      }

      // 若為絕對路徑或向上穿越路徑（..），檢查是否超出授權專案白名單
      if (
        isAbsoluteAnyPlatform(candidate) ||
        normalizedCandidate === '..' ||
        normalizedCandidate.startsWith('../') ||
        normalizedCandidate.includes('/../')
      ) {
        if (!this.isPathWithinProject(candidate, projectRoot, allowedWorktreeRoot)) {
          hardBlocked = true;
          riskLevel = maxRisk(riskLevel, 'critical');
          matchedRuleIds.push('cmd-path-outside-project');
          categories.push('path_escape');
          reasons.push(`指令包含超出專案白名單之路徑參數：${candidate}`);
        }
      }
    }

    if (hardBlocked) {
      return {
        allowed: false,
        hardBlocked: true,
        requiresApproval: false,
        riskLevel,
        matchedRuleIds: deduplicate(matchedRuleIds),
        categories: deduplicate(categories),
        reasons: deduplicate(reasons),
      };
    }

    return {
      allowed: true,
      hardBlocked: false,
      requiresApproval: true,
      riskLevel,
      matchedRuleIds: deduplicate(matchedRuleIds),
      categories: deduplicate(categories),
      reasons: deduplicate(reasons),
    };
  }

  evaluateAction(input: SecurityEvaluationInput): DangerCheckResult {
    const matchedRuleIds: string[] = [];
    const categories: DangerRuleCategory[] = [];
    const reasons: string[] = [];
    let hardBlocked = false;
    let riskLevel: RiskLevel = baseRiskForAction(input.actionType);

    const targetPaths = input.targetPaths ?? [];
    const pathAction: 'read' | 'write' | 'delete' =
      input.actionType === 'file_delete' ? 'delete' : 'write';

    for (const targetPath of targetPaths) {
      const pathResult = this.checkPathAccess(
        targetPath,
        input.projectRoot,
        pathAction,
        input.allowedWorktreeRoot,
      );
      matchedRuleIds.push(...pathResult.matchedRuleIds);
      categories.push(...pathResult.categories);
      reasons.push(...pathResult.reasons);
      riskLevel = maxRisk(riskLevel, pathResult.riskLevel);
      if (pathResult.hardBlocked) {
        hardBlocked = true;
      }
    }

    if (input.command !== undefined && input.command.length > 0) {
      const cmdResult = this.checkCommand(
        input.command,
        input.projectRoot,
        input.allowedWorktreeRoot,
      );
      matchedRuleIds.push(...cmdResult.matchedRuleIds);
      categories.push(...cmdResult.categories);
      reasons.push(...cmdResult.reasons);
      riskLevel = maxRisk(riskLevel, cmdResult.riskLevel);
      if (cmdResult.hardBlocked) {
        hardBlocked = true;
      }
    }

    // 命中任何硬防線一律直接拒絕，不可進入人工核准繞過
    if (hardBlocked) {
      return {
        allowed: false,
        hardBlocked: true,
        requiresApproval: false,
        riskLevel,
        matchedRuleIds: deduplicate(matchedRuleIds),
        categories: deduplicate(categories),
        reasons: deduplicate(reasons),
      };
    }

    // 僅 auto-accept-safe-edits 模式且為「無命令、白名單專案內低風險檔案寫入」時才允許自動放行
    const isAutoAcceptableSafeEdit =
      input.approvalMode === 'auto-accept-safe-edits' &&
      input.actionType === 'file_write' &&
      targetPaths.length > 0 &&
      !input.command &&
      riskLevel === 'low' &&
      matchedRuleIds.length === 0;

    return {
      allowed: true,
      hardBlocked: false,
      requiresApproval: !isAutoAcceptableSafeEdit,
      riskLevel,
      matchedRuleIds: deduplicate(matchedRuleIds),
      categories: deduplicate(categories),
      reasons: deduplicate(reasons),
    };
  }
}

function baseRiskForAction(actionType: ApprovalActionType): RiskLevel {
  switch (actionType) {
    case 'file_write':
      return 'low';
    case 'tool_exec':
    case 'shell_exec':
      return 'medium';
    case 'file_delete':
    case 'git_write':
    case 'network_access':
      return 'high';
  }
}

export function createSecurityGuard(
  config: ServerConfig,
  options?: SecurityGuardOptions,
): ISecurityGuard {
  return new SecurityGuard(config, options);
}
