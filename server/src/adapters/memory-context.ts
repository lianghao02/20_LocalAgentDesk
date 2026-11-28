import {
  parseMeetingTurnPrompt,
  type CheckpointInfo,
  type FileDiffSummary,
  type ProjectWhitelistEntry,
  type ProviderId,
  type Thread,
  type Turn,
} from '@local-agent-desk/shared';

export interface BuildLocalMemoryParams {
  project: ProjectWhitelistEntry;
  thread: Thread;
  previousTurns: readonly Turn[];
  changedFiles?: readonly FileDiffSummary[];
  latestCheckpoint?: CheckpointInfo | null;
  options?: {
    recentTurnsLimit?: number;
    maxTotalChars?: number;
    maxMessageChars?: number;
  };
}

export const DEFAULT_LOCAL_MEMORY_LIMITS = Object.freeze({
  recentTurnsLimit: 10,
  maxTotalChars: 48_000,
  maxMessageChars: 6_000,
});

const PROVIDER_DISPLAY_NAMES: Record<ProviderId, string> = {
  codex: 'Codex 助手',
  agy: 'Antigravity 助手',
  gemini: 'Gemini 助手',
  mock: '離線練習助手',
};

function formatPromptForMemory(rawPrompt: string): string {
  const meeting = parseMeetingTurnPrompt(rawPrompt);
  if (!meeting) {
    return rawPrompt;
  }
  return `[雙 AI 會議 第 ${meeting.round}/${meeting.totalRounds} 輪・${meeting.stage}] 議題：${meeting.topic}`;
}

function compactWhitespace(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

function truncateText(text: string, maxChars: number): string {
  const cleaned = compactWhitespace(text);
  if (cleaned.length <= maxChars) {
    return cleaned;
  }
  return `${cleaned.slice(0, Math.max(0, maxChars - 18))}\n…（內容過長已截斷）`;
}

function singleLinePreview(text: string, maxChars: number): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  if (oneLine.length <= maxChars) {
    return oneLine;
  }
  return `${oneLine.slice(0, Math.max(0, maxChars - 1))}…`;
}

/**
 * 本機三層對話記憶組裝器（100% 源自本機 SQLite，不上傳網頁端）：
 * 1. 早期輪次滾動摘要（超過近期視窗的較早回合濃縮條列）
 * 2. 近期完整對話視窗（最近 N 輪使用者提問與助手回覆原文，嚴守總字數上限）
 * 3. 當下資料夾實況對齊（專案名稱、分身狀態、最新存檔點與目前改動檔案清單）
 */
export function buildLocalConversationMemory(params: BuildLocalMemoryParams): string | null {
  const recentTurnsLimit = Math.max(
    1,
    params.options?.recentTurnsLimit ?? DEFAULT_LOCAL_MEMORY_LIMITS.recentTurnsLimit,
  );
  const maxTotalChars = Math.max(
    1_200,
    params.options?.maxTotalChars ?? DEFAULT_LOCAL_MEMORY_LIMITS.maxTotalChars,
  );
  const maxMessageChars = Math.max(
    200,
    params.options?.maxMessageChars ?? DEFAULT_LOCAL_MEMORY_LIMITS.maxMessageChars,
  );

  const validTurns = params.previousTurns.filter(
    (turn) =>
      turn.status === 'completed' &&
      (turn.prompt.trim().length > 0 || turn.assistantText.trim().length > 0),
  );

  const changedFiles = params.changedFiles ?? [];
  if (validTurns.length === 0 && changedFiles.length === 0 && !params.latestCheckpoint) {
    return null;
  }

  const recentTurns = validTurns.slice(-recentTurnsLimit);
  const olderTurns =
    validTurns.length > recentTurnsLimit
      ? validTurns.slice(0, validTurns.length - recentTurnsLimit)
      : [];

  // --- Layer 3：當下資料夾實況對齊 ---
  const groundingLines: string[] = [
    `- 專案名稱：${params.project.name}`,
    `- 工作模式：${params.thread.worktreePath ? '安全分身（獨立 Worktree）' : '專案主資料夾'}`,
  ];
  if (params.latestCheckpoint) {
    groundingLines.push(
      `- 最新存檔點：第 ${params.latestCheckpoint.turnNumber} 輪（${params.latestCheckpoint.summary || '無摘要'}）`,
    );
  }
  if (changedFiles.length > 0) {
    const filePreview = changedFiles
      .slice(0, 20)
      .map((f) => `${f.filePath} (${f.status}, +${f.additions}/-${f.deletions})`)
      .join('、');
    const extraCount = changedFiles.length > 20 ? ` 等共 ${changedFiles.length} 個檔案` : '';
    groundingLines.push(`- 目前工作區已改動檔案：${filePreview}${extraCount}`);
  } else if (params.project.isGitRepo) {
    groundingLines.push('- 目前工作區已改動檔案：無未提交變更');
  }
  const groundingSection = `[目前工作區實況對齊]\n${groundingLines.join('\n')}`;

  // --- Layer 1：早期輪次滾動摘要 ---
  let olderSection = '';
  if (olderTurns.length > 0) {
    const summaryCap = Math.min(30, olderTurns.length);
    const selectedOlder = olderTurns.slice(-summaryCap);
    const omittedCount = olderTurns.length - selectedOlder.length;
    const summaryLines = selectedOlder.map((turn) => {
      const assistantName = PROVIDER_DISPLAY_NAMES[turn.provider];
      const promptShort = singleLinePreview(formatPromptForMemory(turn.prompt), 160);
      const replyShort = turn.assistantText.trim()
        ? singleLinePreview(turn.assistantText, 260)
        : '（無文字回覆）';
      return `- 第 ${turn.turnNumber} 輪（${assistantName}）｜提問：${promptShort}｜結果：${replyShort}`;
    });
    if (omittedCount > 0) {
      summaryLines.unshift(`- （更早另有 ${omittedCount} 輪已省略，僅保留近期重點）`);
    }
    olderSection = `[早期回合重點摘要（第 ${selectedOlder[0]!.turnNumber}～${selectedOlder[selectedOlder.length - 1]!.turnNumber} 輪）]\n${summaryLines.join('\n')}`;
  }

  // --- Layer 2：近期完整對話視窗（由新到舊配額，保證最新幾輪不被擠掉）---
  const fixedReserved = groundingSection.length + olderSection.length + 240;
  let remainingBudget = Math.max(800, maxTotalChars - fixedReserved);
  const recentBlocksReversed: string[] = [];

  for (let i = recentTurns.length - 1; i >= 0; i -= 1) {
    const turn = recentTurns[i]!;
    const assistantName = PROVIDER_DISPLAY_NAMES[turn.provider];
    const promptPart = truncateText(
      formatPromptForMemory(turn.prompt),
      Math.min(maxMessageChars, 2_400),
    );
    const replyPart = turn.assistantText.trim()
      ? truncateText(turn.assistantText, maxMessageChars)
      : '（該回合已完成，無文字輸出）';
    const block = `### 第 ${turn.turnNumber} 輪（${assistantName}）\n使用者：${promptPart}\n助手：${replyPart}`;

    if (block.length <= remainingBudget || recentBlocksReversed.length === 0) {
      recentBlocksReversed.push(
        block.length <= remainingBudget ? block : truncateText(block, remainingBudget),
      );
      remainingBudget = Math.max(0, remainingBudget - block.length);
    } else {
      break;
    }
  }

  const recentBlocks = recentBlocksReversed.reverse();
  const recentSection =
    recentBlocks.length > 0 ? `[近期完整對話]\n${recentBlocks.join('\n\n')}` : '';

  const parts = [olderSection, recentSection, groundingSection].filter((part) => part.length > 0);
  if (parts.length === 0) {
    return null;
  }

  parts.push(
    '（以上僅為本機保存的歷史對話記憶與工作區現況；請只針對下方「使用者本次新指令」進行回覆或處理，勿重複執行過去已完成的操作。）',
  );

  return parts.join('\n\n');
}
