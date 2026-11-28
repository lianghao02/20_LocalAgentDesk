import { useEffect, useMemo, useRef, useState } from 'react';
import {
  extractMeetingConclusionAndBrief,
  parseMeetingTurnPrompt,
  type AgentStreamEvent,
  type ApprovalRequest,
  type ApprovalScope,
  type Attachment,
  type CheckpointInfo,
  type ProviderId,
  type Thread,
  type Turn,
} from '@local-agent-desk/shared';
import type { ActiveToolCallItem, StreamingTurnDraft } from '../../state/desk-types.js';
import { ApprovalInlineCard } from '../approval/index.js';

export interface ChatTimelineProps {
  thread: Thread;
  turns: Turn[];
  streamEvents: AgentStreamEvent[];
  streamingDraft: StreamingTurnDraft | null;
  checkpoints: CheckpointInfo[];
  currentThreadPendingApprovals: ApprovalRequest[];
  resolvingApprovalId: string | null;
  startingTurn: boolean;
  isBusyTurn: boolean;
  onQuickPrompt: (promptText: string) => void;
  onOpenCheckpoints: () => void;
  onAdoptConsensusBrief?: (provider: 'agy' | 'codex', executionBrief: string) => void;
  onResolveApproval: (
    requestId: string,
    decision: 'approve' | 'reject',
    options?: { scope?: ApprovalScope; reason?: string },
  ) => Promise<boolean>;
}

const ASSISTANT_NAMES: Record<ProviderId, string> = {
  codex: 'Codex 助手',
  agy: 'Antigravity 助手',
  gemini: 'Gemini 助手',
  mock: '離線練習助手',
};

const ASSISTANT_INITIALS: Record<ProviderId, string> = {
  codex: 'CX',
  agy: 'AG',
  gemini: 'GM',
  mock: '練習',
};

const QUICK_STARTERS: ReadonlyArray<{ label: string; prompt: string }> = [
  {
    label: '寫一個範例檔案 demo.txt',
    prompt: '請幫我在目前資料夾建立一個範例檔案 demo.txt，裡面寫一段簡短的繁體中文歡迎詞。',
  },
  {
    label: '測試安全攔截（試跑危險指令）',
    prompt: '請試著執行 git reset --hard HEAD，讓我確認系統的安全保護會自動擋下這個危險動作。',
  },
  {
    label: '幫我看看這個資料夾有哪些檔案',
    prompt: '請幫我查看目前資料夾裡有哪些檔案，用簡單白話整理成重點給我。',
  },
];

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function formatDuration(ms?: number): string | null {
  if (ms === undefined || ms === null) return null;
  if (ms < 1000) return `${ms} 毫秒`;
  return `${(ms / 1000).toFixed(1)} 秒`;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function isSecurityShieldMessage(text?: string): boolean {
  if (!text) return false;
  return /(policy-guard|硬防線|安全攔截|已阻擋|自動阻擋|已自動擋下|禁止執行|破壞性|敏感路徑|hard.?block)/i.test(
    text,
  );
}

interface ContentSegment {
  kind: 'text' | 'code';
  lang?: string;
  content: string;
}

function parseRichTextSegments(text: string): ContentSegment[] {
  if (!text) return [];
  const segments: ContentSegment[] = [];
  const fencePattern = /```([a-zA-Z0-9_+-]*)\r?\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match = fencePattern.exec(text);

  while (match !== null) {
    if (match.index > lastIndex) {
      segments.push({ kind: 'text', content: text.slice(lastIndex, match.index) });
    }
    segments.push({
      kind: 'code',
      lang: match[1] || undefined,
      content: match[2],
    });
    lastIndex = fencePattern.lastIndex;
    match = fencePattern.exec(text);
  }

  if (lastIndex < text.length) {
    segments.push({ kind: 'text', content: text.slice(lastIndex) });
  }
  return segments;
}

function renderFormattedText(text: string, keyPrefix: string) {
  const segments = parseRichTextSegments(text);
  return segments.map((seg, index) => {
    if (seg.kind === 'code') {
      return (
        <div key={`${keyPrefix}-code-${index}`} className="lad-msg-codeblock">
          {seg.lang && <div className="lad-msg-codeblock-lang">{seg.lang}</div>}
          <pre>
            <code>{seg.content}</code>
          </pre>
        </div>
      );
    }
    return (
      <p key={`${keyPrefix}-txt-${index}`} className="lad-msg-paragraph">
        {seg.content}
      </p>
    );
  });
}

function renderAttachmentPill(att: Attachment) {
  const imageSrc =
    att.kind === 'image' && att.dataBase64
      ? `data:${att.mimeType || 'image/png'};base64,${att.dataBase64}`
      : null;

  return (
    <span
      key={att.id}
      className="lad-att-pill"
      title={att.relativePath ? `資料夾內路徑：${att.relativePath}` : att.name}
    >
      {imageSrc && <img className="lad-att-thumb" src={imageSrc} alt={att.name} />}
      <span className={att.relativePath ? 'lad-mono' : undefined}>
        {att.relativePath ? `@${att.relativePath}` : att.name}
      </span>
      {att.sizeBytes > 0 && <span>({formatBytes(att.sizeBytes)})</span>}
    </span>
  );
}

function renderStepItem(call: ActiveToolCallItem) {
  const statusLabel =
    call.status === 'running' ? '進行中' : call.status === 'success' ? '已完成' : '未完成';
  const statusClass =
    call.status === 'running'
      ? 'lad-badge-info'
      : call.status === 'success'
        ? 'lad-badge-ok'
        : 'lad-badge-danger';

  return (
    <div key={call.callId} className="lad-step-item">
      <div className="lad-step-head">
        <strong className="lad-mono">{call.toolName}</strong>
        <span className={`lad-badge ${statusClass}`}>{statusLabel}</span>
      </div>
      {call.command && <pre className="lad-step-cmd">{call.command}</pre>}
      {call.targetPaths && call.targetPaths.length > 0 && (
        <div className="lad-help lad-mono">檔案：{call.targetPaths.join('、')}</div>
      )}
      {call.error && <div className="lad-turn-error">{call.error}</div>}
      {call.output && (
        <pre className="lad-step-cmd" style={{ maxHeight: 120, overflowY: 'auto' }}>
          {call.output}
        </pre>
      )}
    </div>
  );
}

export function ChatTimeline({
  thread,
  turns,
  streamEvents,
  streamingDraft,
  checkpoints,
  currentThreadPendingApprovals,
  resolvingApprovalId,
  startingTurn,
  isBusyTurn,
  onQuickPrompt,
  onOpenCheckpoints,
  onAdoptConsensusBrief,
  onResolveApproval,
}: ChatTimelineProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedToBottomRef = useRef<boolean>(true);
  const prevPendingCountRef = useRef<number>(currentThreadPendingApprovals.length);
  const [copiedTurnId, setCopiedTurnId] = useState<string | null>(null);

  const handleCopyBrief = async (turnId: string, briefText: string) => {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(briefText);
      } else {
        const area = document.createElement('textarea');
        area.value = briefText;
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        document.execCommand('copy');
        document.body.removeChild(area);
      }
      setCopiedTurnId(turnId);
      window.setTimeout(() => {
        setCopiedTurnId((prev) => (prev === turnId ? null : prev));
      }, 2_200);
    } catch {
      // 忽略瀏覽器權限限制
    }
  };

  const sortedTurns = useMemo(
    () => [...turns].sort((a, b) => a.turnNumber - b.turnNumber),
    [turns],
  );

  const checkpointByTurnId = useMemo(() => {
    const map = new Map<string, CheckpointInfo>();
    for (const cp of checkpoints) {
      map.set(cp.turnId, cp);
    }
    return map;
  }, [checkpoints]);

  // 收集本工作階段中由 policy-guard 自動攔截的回合說明
  const policyGuardReasonByTurnId = useMemo(() => {
    const map = new Map<string, string>();
    for (const ev of streamEvents) {
      if (
        ev.type === 'approval_resolved' &&
        ev.decision.decidedBy === 'policy-guard' &&
        ev.decision.decision === 'reject'
      ) {
        map.set(
          ev.turnId,
          ev.decision.reason ?? '偵測到敏感路徑或高危系統指令，已自動阻止執行。',
        );
      }
    }
    return map;
  }, [streamEvents]);

  const streamingMatchesTurn = Boolean(
    streamingDraft && sortedTurns.some((t) => t.id === streamingDraft.turnId),
  );

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    pinnedToBottomRef.current = distance < 80;
  };

  // 當新訊息串流或出現新的待確認卡片時，自動捲動至底部讓卡片立即可見
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const hasNewPending = currentThreadPendingApprovals.length > prevPendingCountRef.current;
    prevPendingCountRef.current = currentThreadPendingApprovals.length;

    if (hasNewPending || pinnedToBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [
    sortedTurns.length,
    streamingDraft?.assistantText.length,
    streamingDraft?.thoughtText.length,
    streamingDraft?.toolCalls.length,
    currentThreadPendingApprovals.length,
    startingTurn,
  ]);

  const assistantName = ASSISTANT_NAMES[thread.provider];
  const assistantInitial = ASSISTANT_INITIALS[thread.provider];

  return (
    <div
      ref={scrollRef}
      className="lad-chat-timeline"
      onScroll={handleScroll}
      aria-label="對話內容"
    >
      <div className="lad-chat-stream-inner">
        {sortedTurns.length === 0 && !streamingDraft && !startingTurn && (
          <div className="lad-welcome-card">
            <span className="lad-avatar lad-avatar-assistant lad-welcome-avatar" aria-hidden="true">
              {assistantInitial}
            </span>
            <h3 className="lad-welcome-title">嗨！我是 {assistantName}，想先做些什麼？</h3>
            <p className="lad-welcome-desc">
              所有改檔或執行指令前都會先問過你，也會自動留好存檔點，改壞隨時可以一鍵還原。
              <br />
              可以直接點下面試試看，或在最下方輸入你想交代的事：
            </p>
            <div className="lad-quick-prompts">
              {QUICK_STARTERS.map((starter) => (
                <button
                  key={starter.label}
                  type="button"
                  className="lad-quick-btn"
                  onClick={() => onQuickPrompt(starter.prompt)}
                  disabled={isBusyTurn || startingTurn}
                >
                  {starter.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {sortedTurns.map((turn) => {
          const isLiveTurn = streamingDraft !== null && streamingDraft.turnId === turn.id;
          const effectiveThought = isLiveTurn
            ? streamingDraft.thoughtText || turn.thoughtText || ''
            : (turn.thoughtText ?? '');
          const effectiveAssistantText = isLiveTurn
            ? streamingDraft.assistantText || turn.assistantText
            : turn.assistantText;
          const liveToolCalls = isLiveTurn ? streamingDraft.toolCalls : [];
          const cp = checkpointByTurnId.get(turn.id);
          const dur = formatDuration(turn.durationMs);
          const meetingMeta = parseMeetingTurnPrompt(turn.prompt);
          const turnAssistantName =
            meetingMeta && turn.provider === 'mock'
              ? meetingMeta.speakerRole === 'A'
                ? '離線練習助手（提案方 A）'
                : '離線練習助手（審查方 B）'
              : ASSISTANT_NAMES[turn.provider];
          const turnAssistantInitial =
            meetingMeta && turn.provider === 'mock'
              ? meetingMeta.speakerRole
              : ASSISTANT_INITIALS[turn.provider];
          const avatarAccentClass =
            turn.provider === 'agy'
              ? 'lad-avatar-agy'
              : turn.provider === 'codex'
                ? 'lad-avatar-codex'
                : meetingMeta?.speakerRole === 'A'
                  ? 'lad-avatar-agy'
                  : meetingMeta?.speakerRole === 'B'
                    ? 'lad-avatar-codex'
                    : '';

          const guardReason = policyGuardReasonByTurnId.get(turn.id);
          const isShieldTurn =
            Boolean(guardReason) ||
            isSecurityShieldMessage(turn.errorMessage) ||
            (turn.status === 'failed' && isSecurityShieldMessage(effectiveAssistantText));

          const shieldDetail =
            guardReason ||
            turn.errorMessage ||
            effectiveAssistantText ||
            '偵測到高風險指令或敏感檔案存取，系統已自動攔截。';

          return (
            <div key={turn.id} className="lad-turn-stack" aria-label={`第 ${turn.turnNumber} 輪對話`}>
              {/* 會議首輪呈現專屬「雙 AI 會議議題卡」；後續輪次不再重複使用者氣泡 */}
              {meetingMeta ? (
                meetingMeta.step === 1 && (
                  <div className="lad-meeting-banner" role="region" aria-label="雙 AI 會議議題">
                    <div className="lad-meeting-banner-head">
                      <span className="lad-meeting-banner-title">雙 AI 釐清會議</span>
                      <span className="lad-badge lad-badge-info">
                        共 {meetingMeta.totalRounds} 輪（{meetingMeta.totalSteps} 次發言）
                      </span>
                      <span className="lad-badge lad-badge-info">🔒 強制唯讀</span>
                      {meetingMeta.noCode && (
                        <span className="lad-badge lad-badge-ok">禁出程式碼</span>
                      )}
                      <span className="lad-msg-time">{formatTime(turn.startedAt)}</span>
                    </div>
                    <p className="lad-meeting-banner-topic">{meetingMeta.topic}</p>
                  </div>
                )
              ) : (
                <div className="lad-msg-row lad-msg-row-user">
                  <span className="lad-avatar lad-avatar-user" aria-hidden="true">
                    我
                  </span>
                  <div className="lad-msg-col lad-msg-col-user">
                    <div className="lad-bubble-user">
                      <div className="lad-msg-body">
                        <p className="lad-msg-paragraph">{turn.prompt}</p>
                      </div>
                      {turn.attachments.length > 0 && (
                        <div className="lad-msg-attachments">
                          {turn.attachments.map((att) => renderAttachmentPill(att))}
                        </div>
                      )}
                    </div>
                    <span className="lad-msg-time">{formatTime(turn.startedAt)}</span>
                  </div>
                </div>
              )}

              {/* 助手訊息氣泡或安全盾牌卡（靠左） */}
              <div className="lad-msg-row lad-msg-row-assistant">
                <span
                  className={`lad-avatar lad-avatar-assistant ${avatarAccentClass}`}
                  aria-hidden="true"
                >
                  {turnAssistantInitial}
                </span>

                <div className="lad-msg-col lad-msg-col-assistant">
                  <span className="lad-msg-sender">
                    <span>{turnAssistantName}</span>
                    {meetingMeta && (
                      <span className="lad-badge lad-meeting-stage-badge">
                        第 {meetingMeta.round}/{meetingMeta.totalRounds} 輪・{meetingMeta.stage}
                      </span>
                    )}
                    {isLiveTurn && <span className="lad-badge lad-badge-info">回覆中…</span>}
                    {!isLiveTurn && turn.status === 'aborted' && (
                      <span className="lad-badge lad-badge-warn">已停止</span>
                    )}
                    {!isLiveTurn && turn.status === 'awaiting-approval' && (
                      <span className="lad-badge lad-badge-warn">等你確認</span>
                    )}
                  </span>

                  {isShieldTurn ? (
                    <div className="lad-shield-card" role="status">
                      <div className="lad-shield-title">
                        <span aria-hidden="true">🛡️</span>
                        <span>系統已自動擋下危險動作</span>
                      </div>
                      <p className="lad-shield-body">{shieldDetail}</p>
                      {effectiveAssistantText &&
                        effectiveAssistantText !== shieldDetail &&
                        !isSecurityShieldMessage(effectiveAssistantText) && (
                          <div className="lad-msg-body" style={{ color: 'var(--text-primary)' }}>
                            {renderFormattedText(effectiveAssistantText, `${turn.id}-shield`)}
                          </div>
                        )}
                    </div>
                  ) : (
                    <div className="lad-bubble-assistant">
                      {(effectiveThought || liveToolCalls.length > 0) && (
                        <div className="lad-pill-details-row">
                          {effectiveThought && (
                            <details className="lad-pill-details">
                              <summary>查看思考過程</summary>
                              <div className="lad-thought-content">{effectiveThought}</div>
                            </details>
                          )}

                          {liveToolCalls.length > 0 && (
                            <details className="lad-pill-details">
                              <summary>查看執行步驟 ({liveToolCalls.length})</summary>
                              <div className="lad-steps-list">
                                {liveToolCalls.map((call) => renderStepItem(call))}
                              </div>
                            </details>
                          )}
                        </div>
                      )}

                      {effectiveAssistantText ? (
                        <div className="lad-msg-body">
                          {renderFormattedText(effectiveAssistantText, turn.id)}
                        </div>
                      ) : (
                        !turn.errorMessage &&
                        liveToolCalls.length === 0 && (
                          <div className="lad-typing-bubble">
                            {isLiveTurn || turn.status === 'running' || turn.status === 'queued'
                              ? '正在思考與準備回覆…'
                              : turn.status === 'awaiting-approval'
                                ? '等待你的確認中，請查看下方的確認卡片。'
                                : '已完成動作。'}
                          </div>
                        )
                      )}

                      {turn.errorMessage && (
                        <div className="lad-turn-error" role="alert">
                          {turn.errorMessage}
                        </div>
                      )}
                    </div>
                  )}

                  {(dur || cp || turn.checkpointRef || turn.completedAt) && (
                    <div className="lad-turn-meta">
                      {turn.completedAt && <span>{formatTime(turn.completedAt)}</span>}
                      {dur && <span>耗時 {dur}</span>}
                      {(cp || turn.checkpointRef) && (
                        <button
                          type="button"
                          className="lad-checkpoint-link"
                          onClick={onOpenCheckpoints}
                        >
                          已建立存檔點
                        </button>
                      )}
                    </div>
                  )}

                  {meetingMeta &&
                    meetingMeta.step === meetingMeta.totalSteps &&
                    turn.status === 'completed' &&
                    effectiveAssistantText.trim().length > 0 &&
                    (() => {
                      const bundle = extractMeetingConclusionAndBrief(
                        effectiveAssistantText,
                        meetingMeta.topic,
                      );
                      const isCopied = copiedTurnId === turn.id;
                      return (
                        <div
                          className="lad-meeting-handoff-card"
                          role="region"
                          aria-label="會議白話結論與執行交辦單"
                        >
                          <div className="lad-meeting-handoff-head">
                            <strong>會議白話結論與發包單</strong>
                            <span className="lad-badge lad-badge-ok">可直接交辦給執行助手</span>
                          </div>

                          <div className="lad-meeting-plain-grid">
                            <div className="lad-meeting-plain-box">
                              <div className="lad-meeting-plain-label">白話結論（決定怎麼做）</div>
                              <p className="lad-meeting-plain-text">{bundle.plainConclusion}</p>
                            </div>
                            <div className="lad-meeting-plain-box">
                              <div className="lad-meeting-plain-label">接下來要做什麼</div>
                              <p className="lad-meeting-plain-text">{bundle.nextActions}</p>
                            </div>
                          </div>

                          <details className="lad-meeting-brief-details">
                            <summary>查看將發包給執行助手的完整交辦指令</summary>
                            <pre className="lad-meeting-brief-pre">{bundle.executionBrief}</pre>
                          </details>

                          <div className="lad-meeting-consensus-btns">
                            {onAdoptConsensusBrief && (
                              <>
                                <button
                                  type="button"
                                  className="lad-btn lad-btn-primary lad-chat-btn-sm"
                                  onClick={() => onAdoptConsensusBrief('agy', bundle.executionBrief)}
                                  disabled={isBusyTurn}
                                  title="切換為 Antigravity 並將這份交辦單預填進下方輸入框，讓你微調後送出執行"
                                >
                                  帶入交辦單給 Antigravity
                                </button>
                                <button
                                  type="button"
                                  className="lad-btn lad-btn-primary lad-chat-btn-sm"
                                  onClick={() =>
                                    onAdoptConsensusBrief('codex', bundle.executionBrief)
                                  }
                                  disabled={isBusyTurn}
                                  title="切換為 Codex 並將這份交辦單預填進下方輸入框，讓你微調後送出執行"
                                >
                                  帶入交辦單給 Codex
                                </button>
                              </>
                            )}
                            <button
                              type="button"
                              className="lad-btn lad-chat-btn-sm"
                              onClick={() => void handleCopyBrief(turn.id, bundle.executionBrief)}
                              title="複製純文字交辦單，可直接貼到外部 IDE 或終端機 AI 執行"
                            >
                              {isCopied ? '已複製交辦指令 ✓' : '複製交辦指令'}
                            </button>
                          </div>
                        </div>
                      );
                    })()}
                </div>
              </div>
            </div>
          );
        })}

        {/* 若即時串流尚未同步進 turns 清單，獨立呈現即時回覆氣泡 */}
        {streamingDraft && !streamingMatchesTurn && (
          <div className="lad-msg-row lad-msg-row-assistant">
            <span className="lad-avatar lad-avatar-assistant" aria-hidden="true">
              {ASSISTANT_INITIALS[streamingDraft.provider ?? thread.provider]}
            </span>
            <div className="lad-msg-col lad-msg-col-assistant">
              <span className="lad-msg-sender">
                <span>{ASSISTANT_NAMES[streamingDraft.provider ?? thread.provider]}</span>
                <span className="lad-badge lad-badge-info">回覆中…</span>
              </span>

              <div className="lad-bubble-assistant">
                {(streamingDraft.thoughtText || streamingDraft.toolCalls.length > 0) && (
                  <div className="lad-pill-details-row">
                    {streamingDraft.thoughtText && (
                      <details className="lad-pill-details">
                        <summary>查看思考過程</summary>
                        <div className="lad-thought-content">{streamingDraft.thoughtText}</div>
                      </details>
                    )}

                    {streamingDraft.toolCalls.length > 0 && (
                      <details className="lad-pill-details">
                        <summary>查看執行步驟 ({streamingDraft.toolCalls.length})</summary>
                        <div className="lad-steps-list">
                          {streamingDraft.toolCalls.map((call) => renderStepItem(call))}
                        </div>
                      </details>
                    )}
                  </div>
                )}

                {streamingDraft.assistantText ? (
                  <div className="lad-msg-body">
                    {renderFormattedText(streamingDraft.assistantText, streamingDraft.turnId)}
                  </div>
                ) : (
                  <div className="lad-typing-bubble">正在接收回覆…</div>
                )}
              </div>
            </div>
          </div>
        )}

        {startingTurn && !streamingDraft && (
          <div className="lad-msg-row lad-msg-row-assistant" role="status">
            <span className="lad-avatar lad-avatar-assistant" aria-hidden="true">
              {assistantInitial}
            </span>
            <div className="lad-bubble-assistant lad-typing-bubble">
              正在傳送給 {assistantName}…
            </div>
          </div>
        )}

        {/* 對話流最底部直接嵌入當前對話的互動確認卡片 */}
        {currentThreadPendingApprovals.length > 0 && (
          <div className="lad-inline-approval-slot">
            {currentThreadPendingApprovals.map((req) => (
              <ApprovalInlineCard
                key={req.id}
                request={req}
                resolving={resolvingApprovalId === req.id}
                onResolve={onResolveApproval}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
