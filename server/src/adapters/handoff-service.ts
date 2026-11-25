import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { FileDiffSummary, HandoffPayload, Turn } from '@local-agent-desk/shared';
import type {
  BuildHandoffParams,
  IAuditStore,
  IHandoffService,
  ISecurityGuard,
} from '../contracts.js';

export interface HandoffServiceOptions {
  securityGuard: ISecurityGuard;
  auditStore?: IAuditStore;
  /** Diff 摘錄最大字元數（預設 8,000 字元，避免過大上下文撐爆新引擎視窗） */
  maxDiffExcerptChars?: number;
  /** 可注入時鐘（便於測試） */
  now?: () => Date;
}

export class HandoffSecurityError extends Error {
  readonly targetPath: string;
  readonly reasons: readonly string[];

  constructor(targetPath: string, reasons: readonly string[]) {
    super(
      `拒絕寫入交接檔「${targetPath}」：${reasons.join('；') || '未通過專案白名單與安全邊界檢查'}`,
    );
    this.name = 'HandoffSecurityError';
    this.targetPath = targetPath;
    this.reasons = reasons;
  }
}

const DEFAULT_MAX_DIFF_EXCERPT_CHARS = 8_000;

function truncateInline(text: string, maxChars: number): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxChars) {
    return singleLine;
  }
  return `${singleLine.slice(0, Math.max(0, maxChars - 1))}…`;
}

function summarizeGoal(threadTitle: string, turns: readonly Turn[]): string {
  const firstPrompt = turns.find((t) => t.prompt.trim().length > 0)?.prompt;
  if (!firstPrompt) {
    return threadTitle.trim() || '延續目前專案開發與調整任務';
  }
  const cleanTitle = threadTitle.trim();
  const excerpt = truncateInline(firstPrompt, 180);
  if (cleanTitle && cleanTitle !== excerpt) {
    return `${cleanTitle} — ${excerpt}`;
  }
  return excerpt;
}

function summarizeCompletedSteps(turns: readonly Turn[]): string[] {
  const completed = turns.filter((t) => t.status === 'completed');
  if (completed.length === 0) {
    return ['尚無已完成之歷史回合，本次為初始脈絡交接。'];
  }

  return completed.slice(-8).map((turn) => {
    const promptPart = truncateInline(turn.prompt, 80);
    const replyPart = turn.assistantText.trim()
      ? `；結果摘錄：${truncateInline(turn.assistantText, 120)}`
      : '';
    const checkpointPart = turn.checkpointRef ? `（Checkpoint: \`${turn.checkpointRef}\`）` : '';
    return `Turn #${turn.turnNumber}（${turn.provider}）：${promptPart}${replyPart}${checkpointPart}`;
  });
}

function summarizePendingSteps(turns: readonly Turn[], toProvider: string): string[] {
  const pending: string[] = [];
  const unresolved = turns.filter(
    (t) => t.status === 'aborted' || t.status === 'failed' || t.status === 'running' || t.status === 'queued',
  );

  for (const turn of unresolved.slice(-4)) {
    const reason = turn.errorMessage ? `（原因：${truncateInline(turn.errorMessage, 100)}）` : '';
    pending.push(
      `接續處理 Turn #${turn.turnNumber}（原狀態：${turn.status}）：${truncateInline(turn.prompt, 100)}${reason}`,
    );
  }

  if (pending.length === 0) {
    pending.push(`由 ${toProvider} 引擎接手檢視既有變更與未完成需求，並依安全核准流程繼續推進。`);
  }

  return pending;
}

function summarizeRecentDecisions(params: BuildHandoffParams): string[] {
  const decisions: string[] = [
    `目前核准模式：\`${params.thread.approvalMode}\`（維持預設防禦邊界，禁止全放行）`,
    `引擎切換：\`${params.fromProvider}\` → \`${params.toProvider}\``,
  ];

  if (params.thread.modelId) {
    decisions.push(`先前使用模型：\`${params.thread.modelId}\``);
  }
  if (params.thread.modelFallbackWarning) {
    decisions.push(`模型降級提示：${params.thread.modelFallbackWarning}`);
  }
  if (params.thread.worktreePath) {
    decisions.push(
      `隔離 Worktree：\`${params.thread.worktreePath}\`${
        params.thread.worktreeBranch ? `（分支 \`${params.thread.worktreeBranch}\`）` : ''
      }`,
    );
  }

  return decisions;
}

function formatDiffExcerpt(rawDiff: string, maxChars: number): string {
  const trimmed = rawDiff.trim();
  if (!trimmed) {
    return '';
  }
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return `${trimmed.slice(0, maxChars)}\n\n...（Diff 摘錄已達 ${maxChars} 字元上限，其餘內容請直接查閱本機工作目錄）`;
}

function formatChangedFilesTable(changedFiles: readonly FileDiffSummary[]): string {
  if (changedFiles.length === 0) {
    return '_目前無已追蹤或未追蹤之檔案變更。_';
  }
  const lines = [
    '| 檔案路徑 | 狀態 | 增減行數 |',
    '| --- | --- | --- |',
  ];
  for (const file of changedFiles) {
    const stats = file.isBinary ? '二進位檔' : `+${file.additions} / -${file.deletions}`;
    const pathLabel = file.oldPath ? `${file.oldPath} → ${file.filePath}` : file.filePath;
    lines.push(`| \`${pathLabel}\` | ${file.status} | ${stats} |`);
  }
  return lines.join('\n');
}

function renderHandoffMarkdown(payload: Omit<HandoffPayload, 'markdown'>): string {
  const sections = [
    `# 跨引擎工作交接（HANDOFF）`,
    '',
    `- **專案名稱**：${payload.projectName}（\`${payload.projectId}\`）`,
    `- **執行緒 ID**：\`${payload.threadId}\``,
    `- **來源引擎 ➜ 目標引擎**：\`${payload.fromProvider}\` ➜ \`${payload.toProvider}\``,
    `- **產生時間**：${payload.generatedAt}`,
    '',
    '## 1. 任務目標摘要',
    '',
    payload.goalSummary,
    '',
    '## 2. 已完成項目與對話摘要',
    '',
    ...payload.completedSteps.map((step) => `- ${step}`),
    '',
    '## 3. 待接手步驟',
    '',
    ...payload.pendingSteps.map((step) => `- ${step}`),
    '',
    '## 4. 近期決策與執行邊界',
    '',
    ...payload.recentDecisions.map((item) => `- ${item}`),
    '',
    '## 5. 變更檔案清單',
    '',
    formatChangedFilesTable(payload.changedFiles),
    '',
    '## 6. 關鍵 Diff 摘錄',
    '',
    payload.diffExcerpt
      ? `\`\`\`diff\n${payload.diffExcerpt}\n\`\`\``
      : '_目前無可用之 Diff 摘錄。_',
    '',
  ];

  return sections.join('\n');
}

/**
 * 跨引擎上下文交接與標準台灣繁體中文 `HANDOFF.md` 匯出服務。
 * 所有寫檔前必經 `securityGuard.checkPathAccess` 驗證，嚴防越界寫入。
 */
export class HandoffService implements IHandoffService {
  private readonly securityGuard: ISecurityGuard;
  private readonly auditStore?: IAuditStore;
  private readonly maxDiffExcerptChars: number;
  private readonly now: () => Date;

  constructor(options: HandoffServiceOptions) {
    this.securityGuard = options.securityGuard;
    this.auditStore = options.auditStore;
    this.maxDiffExcerptChars = options.maxDiffExcerptChars ?? DEFAULT_MAX_DIFF_EXCERPT_CHARS;
    this.now = options.now ?? (() => new Date());
  }

  async buildHandoff(params: BuildHandoffParams): Promise<HandoffPayload> {
    const generatedAt = this.now().toISOString();
    const goalSummary = summarizeGoal(params.thread.title, params.turns);
    const completedSteps = summarizeCompletedSteps(params.turns);
    const pendingSteps = summarizePendingSteps(params.turns, params.toProvider);
    const changedFiles = params.changedFiles.map((file) => ({ ...file }));
    const recentDecisions = summarizeRecentDecisions(params);
    const diffExcerpt = formatDiffExcerpt(params.diffExcerpt, this.maxDiffExcerptChars);

    const basePayload: Omit<HandoffPayload, 'markdown'> = {
      threadId: params.thread.id,
      projectId: params.project.id,
      projectName: params.project.name,
      fromProvider: params.fromProvider,
      toProvider: params.toProvider,
      generatedAt,
      goalSummary,
      completedSteps,
      pendingSteps,
      changedFiles,
      recentDecisions,
      diffExcerpt,
    };

    const markdown = renderHandoffMarkdown(basePayload);
    return {
      ...basePayload,
      markdown,
    };
  }

  /**
   * 將交接內容寫入專案或授權 Worktree 目錄內之 HANDOFF.md（UTF-8 無 BOM）。
   * 寫入前強制經過 `securityGuard.checkPathAccess` 與白名單邊界檢查；任何越界或敏感路徑一律擋寫並記錄稽核。
   */
  async writeHandoffFile(
    projectRoot: string,
    handoff: HandoffPayload,
    allowedWorktreeRoot?: string | null,
    targetFileName = 'HANDOFF.md',
  ): Promise<string> {
    const baseTargetDir = allowedWorktreeRoot ?? projectRoot;
    const targetPath = path.resolve(baseTargetDir, targetFileName);

    const check = this.securityGuard.checkPathAccess(
      targetPath,
      projectRoot,
      'write',
      allowedWorktreeRoot ?? null,
    );

    if (check.hardBlocked || !check.allowed) {
      this.auditStore?.appendAuditLog({
        id: `aud_${crypto.randomUUID()}`,
        timestamp: this.now().toISOString(),
        category: 'security',
        action: 'handoff.write_blocked',
        severity: 'error',
        projectId: handoff.projectId,
        threadId: handoff.threadId,
        turnId: null,
        provider: handoff.toProvider,
        actor: 'policy-guard',
        summary: `安全守門員攔截越界或敏感路徑之 HANDOFF.md 寫入：${targetPath}`,
        targetPaths: [targetPath],
        decision: 'blocked',
        metadata: {
          reasons: check.reasons,
          matchedRuleIds: check.matchedRuleIds,
        },
      });
      throw new HandoffSecurityError(targetPath, check.reasons);
    }

    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    await fs.writeFile(targetPath, handoff.markdown, 'utf8');

    this.auditStore?.appendAuditLog({
      id: `aud_${crypto.randomUUID()}`,
      timestamp: this.now().toISOString(),
      category: 'handoff',
      action: 'handoff.written',
      severity: 'info',
      projectId: handoff.projectId,
      threadId: handoff.threadId,
      turnId: null,
      provider: handoff.toProvider,
      actor: 'system',
      summary: `已匯出跨引擎交接檔（${handoff.fromProvider} → ${handoff.toProvider}）：${targetPath}`,
      targetPaths: [targetPath],
      decision: 'allowed',
    });

    return targetPath;
  }
}
