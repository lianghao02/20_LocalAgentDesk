import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  ApprovalDecision,
  ApprovalRequest,
  MeetingParticipantInput,
  ProjectWhitelistEntry,
  ProviderId,
} from '@local-agent-desk/shared';
import type { CreateApprovalRequestInput, IApprovalGate, ISecurityGuard } from '../contracts.js';

export interface MeetingStepPlan {
  round: number;
  totalRounds: number;
  step: number;
  totalSteps: number;
  speakerRole: 'A' | 'B';
  provider: ProviderId;
  modelId: string | null;
  stage: string;
  stageObjective: string;
}

export interface MeetingTranscriptEntry {
  round: number;
  step: number;
  stage: string;
  speakerRole: 'A' | 'B';
  provider: ProviderId;
  content: string;
}

const SPEAKER_DISPLAY_NAMES: Record<ProviderId, string> = {
  agy: 'Antigravity 助手',
  codex: 'Codex 助手',
  gemini: 'Gemini 助手',
  mock: '離線練習助手',
};

export function getMeetingSpeakerName(provider: ProviderId, role: 'A' | 'B'): string {
  if (provider === 'mock') {
    return role === 'A' ? '離線練習助手（提案方 A）' : '離線練習助手（審查方 B）';
  }
  return SPEAKER_DISPLAY_NAMES[provider];
}

/**
 * 依據討論輪數（1～3 輪）產生決定式雙人輪流討論腳本：
 * - 1 輪（2 次發言）：提案與需求釐清 -> 盲點審查與結論收斂
 * - 2 輪（4 次發言，預設）：提案與需求釐清 -> 批判審查與風險質疑 -> 回應修正與取捨收斂 -> 最終共識與行動清單
 * - 3 輪（6 次發言）：提案 -> 批判審查 -> 修正對齊 -> 進階壓力測試 -> 最後補充 -> 最終共識與行動清單
 */
export function buildMeetingSteps(params: {
  rounds: number;
  speakerA: MeetingParticipantInput;
  speakerB: MeetingParticipantInput;
}): MeetingStepPlan[] {
  const totalRounds = Math.min(3, Math.max(1, Math.floor(params.rounds)));
  const totalSteps = totalRounds * 2;
  const steps: MeetingStepPlan[] = [];

  for (let round = 1; round <= totalRounds; round += 1) {
    const isFirstRound = round === 1;
    const isLastRound = round === totalRounds;

    const stageA = isFirstRound
      ? '提案與需求釐清'
      : isLastRound
        ? '回應修正與取捨收斂'
        : '回應修正與邊界對齊';
    const objectiveA = isFirstRound
      ? '先拆解議題的核心目標、關鍵假設、可行方向與需要釐清的邊界問題，提出第一版精簡架構／流程方案。'
      : isLastRound
        ? '直接回應對方剛才提出的質疑與盲點：同意的立即吸收修正，不同意的說清楚取捨理由，收斂成明確方案。'
        : '針對對方質疑逐點回應並調整方案，補齊邊界條件與待釐清事項。';

    steps.push({
      round,
      totalRounds,
      step: (round - 1) * 2 + 1,
      totalSteps,
      speakerRole: 'A',
      provider: params.speakerA.provider,
      modelId: params.speakerA.modelId ?? null,
      stage: stageA,
      stageObjective: objectiveA,
    });

    const stageB = isLastRound
      ? totalRounds === 1
        ? '白話結論與執行交辦單'
        : '白話結論與執行交辦單'
      : isFirstRound
        ? '批判審查與風險質疑'
        : '進階挑戰與可行性檢核';
    const objectiveB = isLastRound
      ? '用大家看得懂的白話文整理最終結論，並直接產出一份「可交給施工 AI 助手執行的交辦單」（嚴禁輸出程式碼）。請務必嚴格使用以下三個標題分段輸出：\n' +
        '### 白話結論（我們決定怎麼做）\n（用 2～4 句白話說明這場會議討論出來的方向與原因，少用艱澀術語）\n' +
        '### 接下來要做什麼\n（用 1、2、3 條列白話寫出先做什麼、再做什麼、最後怎麼確認完成，若有需要使用者拍板的選擇一併簡短列出）\n' +
        '### 交辦給執行助手的指令\n（寫成一段可直接交給能控制電腦的 AI 助手立即動手的明確指示：寫清楚目標、相關檔案／模組名稱、不要碰的紅線、以及完成後的驗證標準）'
      : isFirstRound
        ? '扮演嚴謹審查者：不要客套附和，直接指出對方方案的盲點、遺漏邊界、潛在風險或更簡潔的替代思路，並提出最多 3 個關鍵待釐清問題。'
        : '針對修訂後方案進行壓力測試，檢查是否仍有過度設計、相容性風險或實務維護盲點。';

    steps.push({
      round,
      totalRounds,
      step: (round - 1) * 2 + 2,
      totalSteps,
      speakerRole: 'B',
      provider: params.speakerB.provider,
      modelId: params.speakerB.modelId ?? null,
      stage: stageB,
      stageObjective: objectiveB,
    });
  }

  return steps;
}

/**
 * 組裝給本輪會議發言者的完整脈絡與硬性發言公約（透過 memoryContext 注入，保持資料庫 Turn.prompt 精簡乾淨）。
 */
export function buildMeetingSpeakerContext(params: {
  topic: string;
  stepPlan: MeetingStepPlan;
  speakerA: MeetingParticipantInput;
  speakerB: MeetingParticipantInput;
  transcript: readonly MeetingTranscriptEntry[];
  noCode: boolean;
  baseMemoryContext?: string | null;
  projectBrief?: string | null;
}): {
  speakerPrompt: string;
  meetingMemoryContext: string;
} {
  const {
    topic,
    stepPlan,
    speakerA,
    speakerB,
    transcript,
    noCode,
    baseMemoryContext,
    projectBrief,
  } = params;
  const selfName = getMeetingSpeakerName(stepPlan.provider, stepPlan.speakerRole);
  const partnerRole: 'A' | 'B' = stepPlan.speakerRole === 'A' ? 'B' : 'A';
  const partnerProvider = partnerRole === 'A' ? speakerA.provider : speakerB.provider;
  const partnerName = getMeetingSpeakerName(partnerProvider, partnerRole);

  const rules: string[] = [
    '1. 【核心目的】這是一場「雙 AI 釐清會議」，唯一目的是釐清需求、架構邊界、風險與決策共識，不要直接進入實作。',
    '2. 【強制唯讀】本場會議禁止修改、建立或刪除任何檔案，也禁止執行任何終端／Git 寫入指令；系統安全閘門會自動攔截寫入與執行動作。',
    '3. 【白話且精簡】請用一般人一讀就懂的台灣繁體中文白話條列回覆，避免堆疊艱澀工程術語；單次建議控制在 400～800 字以內，直接講重點，禁止客套話與重複對方已說過的內容。',
  ];

  if (noCode) {
    rules.splice(
      1,
      0,
      '2. 【嚴禁輸出程式碼】絕對不要輸出任何程式碼片段、範例程式、設定檔全文或 ``` 程式碼區塊！若需指涉位置，只寫檔案名稱、模組名稱或函式名稱，把篇幅完整留給釐清與決策。',
    );
  }

  const normalizedRules = rules.map((line, index) => line.replace(/^\d+\./, `${index + 1}.`));

  const sections: string[] = [];
  if (projectBrief && projectBrief.trim().length > 0) {
    sections.push(projectBrief.trim());
  }
  if (baseMemoryContext && baseMemoryContext.trim().length > 0) {
    sections.push(`[會議前既有專案與聊天室脈絡]\n${baseMemoryContext.trim()}`);
  }

  sections.push(
    [
      '[雙 AI 釐清會議資訊與發言公約]',
      `- 本場會議議題：${topic.trim()}`,
      `- 你的身分：${selfName}（與 ${partnerName} 進行跨助手討論）`,
      `- 目前進度：第 ${stepPlan.round} / ${stepPlan.totalRounds} 輪（總發言第 ${stepPlan.step} / ${stepPlan.totalSteps} 次）`,
      `- 本次發言階段：${stepPlan.stage}`,
      `- 本次發言任務：${stepPlan.stageObjective}`,
      '- 會議強制公約：',
      ...normalizedRules.map((rule) => `  ${rule}`),
    ].join('\n'),
  );

  if (transcript.length > 0) {
    const transcriptBlocks = transcript.map((entry) => {
      const name = getMeetingSpeakerName(entry.provider, entry.speakerRole);
      const body =
        entry.content.length > 3_500
          ? `${entry.content.slice(0, 3_480)}\n…（前段發言過長已節錄）`
          : entry.content;
      return `### [第 ${entry.round} 輪・${entry.stage}] ${name}\n${body}`;
    });
    sections.push(`[本場會議目前為止的討論紀錄]\n${transcriptBlocks.join('\n\n')}`);
  }

  const speakerPrompt = [
    `【雙 AI 會議室｜第 ${stepPlan.round}/${stepPlan.totalRounds} 輪・${stepPlan.stage}】`,
    `請以「${selfName}」的視角，針對以下議題完成本階段任務（${stepPlan.stageObjective}）：`,
    topic.trim(),
    noCode ? '（提醒：本次會議嚴禁輸出任何程式碼片段或 ``` 程式碼區塊，且不得修改檔案或執行指令。）' : '（提醒：本次會議為強制唯讀討論，不得修改檔案或執行指令。）',
  ].join('\n');

  return {
    speakerPrompt,
    meetingMemoryContext: sections.join('\n\n'),
  };
}

/**
 * 建立雙 AI 會議室專用強制唯讀核准閘門包裝器：
 * 會議討論期間若任何 AI 嘗試請求寫檔、刪檔、執行終端或 Git 寫入，立即由 policy-guard 自動拒絕，
 * 絕不掛起等待前端，也不跳確認卡片打斷會議流程。
 */
export function createReadOnlyMeetingApprovalGate(
  baseGate: IApprovalGate,
  onReadOnlyBlocked?: (request: ApprovalRequest, decision: ApprovalDecision) => void,
): IApprovalGate {
  return {
    async requestApproval(input: CreateApprovalRequestInput): Promise<ApprovalDecision> {
      const nowIso = new Date().toISOString();
      const requestId = `apr_meeting_ro_${crypto.randomUUID()}`;
      const reason =
        '雙 AI 會議室目前為強制唯讀釐清模式，禁止寫入／刪除檔案或執行終端指令；請改以文字釐清需求與風險。';
      const decision: ApprovalDecision = {
        requestId,
        decision: 'reject',
        reason,
        decidedBy: 'policy-guard',
        decidedAt: nowIso,
      };
      if (onReadOnlyBlocked) {
        const blockedRequest: ApprovalRequest = {
          id: requestId,
          threadId: input.threadId,
          turnId: input.turnId,
          provider: input.provider,
          actionType: input.actionType,
          riskLevel: 'high',
          title: `[會議唯讀攔截] ${input.title}`,
          description: input.description,
          ...(input.command !== undefined ? { command: input.command } : {}),
          targetPaths: [...input.targetPaths],
          dangerCheck: {
            allowed: false,
            hardBlocked: true,
            requiresApproval: false,
            riskLevel: 'high',
            matchedRuleIds: ['meeting-read-only'],
            categories: [],
            reasons: [reason],
          },
          status: 'auto-blocked',
          requestedAt: nowIso,
          resolvedAt: nowIso,
        };
        onReadOnlyBlocked(blockedRequest, decision);
      }
      return decision;
    },
    resolveApproval: (decision) => baseGate.resolveApproval(decision),
    getPendingRequests: (threadId) => baseGate.getPendingRequests(threadId),
    cancelPendingForThread: (threadId, reason) => baseGate.cancelPendingForThread(threadId, reason),
    onRequestCreated: (listener) => baseGate.onRequestCreated(listener),
    onRequestResolved: (listener) => baseGate.onRequestResolved(listener),
  };
}

/**
 * 後端強制落實「禁出程式碼」規則：
 * 在會議發言寫入資料庫、推送終態與交給下一席之前，自動濾除任何 Markdown 程式碼區塊（```...```），
 * 避免模型忽略提示詞而佔用過多字元或污染後續輪次脈絡。
 */
export function sanitizeMeetingNoCodeOutput(text: string): {
  text: string;
  strippedCount: number;
} {
  if (!text) {
    return { text: '', strippedCount: 0 };
  }
  let strippedCount = 0;
  const sanitized = text.replace(/```[^\n]*\r?\n[\s\S]*?```/g, () => {
    strippedCount += 1;
    return '\n（已依會議「禁出程式碼」規則自動省略一段程式碼區塊）\n';
  });
  return {
    text: sanitized.replace(/\n{3,}/g, '\n\n').trim(),
    strippedCount,
  };
}

function normalizePathComparable(p: string): string {
  const resolved = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * 若使用者在會議議題中明確貼上另一個「已加入白名單」的專案路徑（例如在一般資料夾開會但議題指明某個已授權 Repo），
 * 自動將本場唯讀會議的專案對齊目標切換到該白名單專案；嚴禁跳脫白名單讀取未授權目錄。
 */
export function resolveMeetingTargetProject(
  topic: string,
  currentProject: ProjectWhitelistEntry,
  whitelistedProjects: readonly ProjectWhitelistEntry[],
): ProjectWhitelistEntry {
  const normalizedTopic = topic.replace(/\\/g, '/');
  const topicComparable = process.platform === 'win32' ? normalizedTopic.toLowerCase() : normalizedTopic;

  // 優先比對路徑較長（最具體）的白名單專案
  const sorted = [...whitelistedProjects].sort((a, b) => b.rootPath.length - a.rootPath.length);
  for (const candidate of sorted) {
    const comp = normalizePathComparable(candidate.rootPath);
    if (comp.length >= 3 && topicComparable.includes(comp)) {
      return candidate;
    }
  }
  return currentProject;
}

const BRIEF_IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  '.venv',
  'venv',
  '__pycache__',
  '.worktrees',
  'coverage',
]);

const BRIEF_KEY_FILES: ReadonlyArray<{ relPath: string; maxChars: number }> = [
  { relPath: 'AGENTS.md', maxChars: 1_100 },
  { relPath: 'README.md', maxChars: 1_300 },
  { relPath: 'HANDOFF.md', maxChars: 1_300 },
  { relPath: 'IMPLEMENTATION_PLAN.md', maxChars: 900 },
  { relPath: 'package.json', maxChars: 800 },
];

/**
 * 為雙 AI 會議室建立共用唯讀專案摘要（目錄結構＋關鍵說明文件節錄）：
 * 每一份檔案皆先經過 securityGuard.checkPathAccess(..., 'read') 驗證，確保絕不洩漏敏感檔案，
 * 同時讓 Antigravity 與 Codex 在第 1 輪起跑就擁有完全一致的真實專案依據。
 */
export async function buildMeetingProjectBrief(params: {
  targetRoot: string;
  projectName: string;
  securityGuard: ISecurityGuard;
  allowedWorktreeRoot?: string | null;
  maxTotalChars?: number;
}): Promise<string | null> {
  const { targetRoot, projectName, securityGuard, allowedWorktreeRoot } = params;
  const maxTotalChars = params.maxTotalChars ?? 5_800;

  let entries: Array<{ name: string; isDir: boolean }> = [];
  try {
    const dirents = await fs.readdir(targetRoot, { withFileTypes: true });
    entries = dirents
      .filter((d) => !BRIEF_IGNORED_DIRS.has(d.name))
      .map((d) => ({ name: d.name, isDir: d.isDirectory() }))
      .sort((a, b) => {
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return a.name.localeCompare(b.name);
      })
      .slice(0, 40);
  } catch {
    return null;
  }

  const lines: string[] = [
    '[本場會議共用唯讀專案快照（由本機中樞安全預讀，雙方起跑依據一致）]',
    `- 目標專案：${projectName}（${targetRoot}）`,
    `- 頂層目錄與檔案：${entries.map((e) => (e.isDir ? `${e.name}/` : e.name)).join('、') || '（空目錄）'}`,
  ];

  let usedChars = lines.join('\n').length;
  for (const spec of BRIEF_KEY_FILES) {
    if (usedChars >= maxTotalChars - 200) {
      break;
    }
    const fullPath = path.join(targetRoot, spec.relPath);
    const check = securityGuard.checkPathAccess(fullPath, targetRoot, 'read', allowedWorktreeRoot);
    if (!check.allowed || check.hardBlocked) {
      continue;
    }
    try {
      const stat = await fs.stat(fullPath);
      if (!stat.isFile() || stat.size === 0 || stat.size > 512 * 1024) {
        continue;
      }
      const raw = await fs.readFile(fullPath, 'utf8');
      const cleaned = raw.replace(/\r\n/g, '\n').trim();
      if (!cleaned) {
        continue;
      }
      const budget = Math.min(spec.maxChars, maxTotalChars - usedChars - 80);
      if (budget < 120) {
        break;
      }
      const excerpt =
        cleaned.length <= budget ? cleaned : `${cleaned.slice(0, budget - 16)}\n…（節錄至此）`;
      const block = `\n### ${spec.relPath}\n${excerpt}`;
      lines.push(block);
      usedChars += block.length;
    } catch {
      // 檔案不存在或不可讀時略過
    }
  }

  return lines.join('\n');
}
