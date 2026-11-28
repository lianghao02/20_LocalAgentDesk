import { useEffect, useRef, useState } from 'react';
import {
  PROVIDER_IDS,
  type HandoffPayload,
  type ProjectWhitelistEntry,
  type ProviderHealthStatus,
  type ProviderId,
  type Thread,
} from '@local-agent-desk/shared';
import './handoff.css';

export interface HandoffPanelProps {
  /** 目前選取的對話 */
  selectedThread: Thread | null;
  /** 目前選取的白名單資料夾（供確認框顯示存檔位置） */
  selectedProject: ProjectWhitelistEntry | null;
  /** 助手健康狀態清單（用來收折未就緒的獨立 Gemini CLI） */
  providers?: ProviderHealthStatus[];
  /** 最近一次整理出的交接重點內容 */
  lastHandoff: HandoffPayload | null;
  /** 最近一次實際存檔的 HANDOFF.md 路徑 */
  lastWrittenPath: string | null;
  /** 是否正在整理或存檔中 */
  creatingHandoff: boolean;
  /** 產生進度摘要（writeToFile=false）或存成 HANDOFF.md（writeToFile=true） */
  onCreateHandoff: (
    toProvider: ProviderId,
    writeToFile: boolean,
  ) => Promise<HandoffPayload | null> | void;
}

const ASSISTANT_LABELS: Record<ProviderId, string> = {
  codex: 'Codex 助手',
  agy: 'Antigravity 助手',
  gemini: 'Gemini 助手',
  mock: '離線練習助手',
};

function isHandoffTargetVisible(
  providerId: ProviderId,
  providers: readonly ProviderHealthStatus[],
): boolean {
  if (providerId !== 'gemini') {
    return true;
  }
  const health = providers.find((item) => item.provider === providerId);
  return health?.status === 'ready';
}

function pickSuggestedTarget(
  fromProvider: ProviderId | undefined,
  providers: readonly ProviderHealthStatus[] = [],
): ProviderId {
  if (!fromProvider) {
    return 'codex';
  }
  const readyCandidate = PROVIDER_IDS.find(
    (id) =>
      id !== fromProvider &&
      id !== 'mock' &&
      providers.find((p) => p.provider === id)?.status === 'ready',
  );
  if (readyCandidate) {
    return readyCandidate;
  }
  const fallback = PROVIDER_IDS.find(
    (id) => id !== fromProvider && id !== 'mock' && isHandoffTargetVisible(id, providers),
  );
  return fallback ?? (fromProvider === 'codex' ? 'agy' : 'codex');
}

function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toLocaleString('zh-TW', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 降級改用隱藏 textarea 複製
    }
  }
  if (typeof document === 'undefined') {
    return false;
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}

/**
 * 右側滑出抽屜「換人接手」面板。
 * 協助使用者一鍵把對話進度與改動檔案整理成重點摘要，並可選擇存成 HANDOFF.md 或複製內容。
 */
export function HandoffPanel({
  selectedThread,
  selectedProject,
  providers = [],
  lastHandoff,
  lastWrittenPath,
  creatingHandoff,
  onCreateHandoff,
}: HandoffPanelProps) {
  const [toProvider, setToProvider] = useState<ProviderId>(() =>
    pickSuggestedTarget(selectedThread?.provider, providers),
  );
  const [confirmingExport, setConfirmingExport] = useState<boolean>(false);
  const [copyFeedback, setCopyFeedback] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copyTimerRef = useRef<number | null>(null);

  // 切換對話時重設確認狀態並建議另一位助手
  useEffect(() => {
    setConfirmingExport(false);
    setCopyFeedback('idle');
    if (selectedThread) {
      setToProvider((current) =>
        current === selectedThread.provider || !isHandoffTargetVisible(current, providers)
          ? pickSuggestedTarget(selectedThread.provider, providers)
          : current,
      );
    }
  }, [selectedThread?.id, selectedThread?.provider, providers]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  if (!selectedThread) {
    return (
      <div className="lad-empty">
        還沒選擇對話，請先從左邊挑一個對話，就能把進度整理給下一位 AI 助手接手。
      </div>
    );
  }

  const handlePreview = () => {
    setConfirmingExport(false);
    void onCreateHandoff(toProvider, false);
  };

  const handleConfirmExport = async () => {
    const result = await onCreateHandoff(toProvider, true);
    if (result !== null) {
      setConfirmingExport(false);
    }
  };

  const handleCopyMarkdown = async () => {
    if (!lastHandoff?.markdown) {
      return;
    }
    const ok = await copyTextToClipboard(lastHandoff.markdown);
    setCopyFeedback(ok ? 'copied' : 'failed');
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopyFeedback('idle');
      copyTimerRef.current = null;
    }, 2500);
  };

  const isStaleThreadPreview = Boolean(lastHandoff && lastHandoff.threadId !== selectedThread.id);
  const targetDirPreview = selectedThread.worktreePath ?? selectedProject?.rootPath ?? null;

  return (
    <div className="lad-handoff-root">
      {/* 白話引導與交接操作 */}
      <div className="lad-handoff-controls">
        <p className="lad-handoff-intro">
          想換另一位 AI 助手繼續做？點一下就能把目前對話進度與改過的檔案整理成重點摘要。
        </p>

        <div className="lad-handoff-header-row">
          <span className="lad-badge">目前助手：{ASSISTANT_LABELS[selectedThread.provider]}</span>
        </div>

        <div className="lad-field">
          <label htmlFor="lad-handoff-target-provider">要交給哪位助手接手</label>
          <select
            id="lad-handoff-target-provider"
            className="lad-select"
            value={toProvider}
            onChange={(event) => setToProvider(event.target.value as ProviderId)}
            disabled={creatingHandoff}
          >
            {PROVIDER_IDS.filter((pid) => pid === toProvider || isHandoffTargetVisible(pid, providers)).map(
              (providerId) => (
                <option key={providerId} value={providerId}>
                  {ASSISTANT_LABELS[providerId]}
                </option>
              ),
            )}
          </select>
        </div>

        <div className="lad-handoff-actions">
          <button
            type="button"
            className="lad-btn lad-btn-primary"
            onClick={handlePreview}
            disabled={creatingHandoff}
          >
            {creatingHandoff ? '正在整理重點…' : '產生進度摘要'}
          </button>
          <button
            type="button"
            className="lad-btn"
            onClick={() => setConfirmingExport((prev) => !prev)}
            disabled={creatingHandoff}
          >
            存成 HANDOFF.md
          </button>
        </div>

        {/* 存成 HANDOFF.md 內嵌白話二次確認 */}
        {confirmingExport && (
          <div
            className="lad-handoff-confirm"
            role="alertdialog"
            aria-label="確認存成 HANDOFF.md"
          >
            <p className="lad-handoff-confirm-title">確定要存成 HANDOFF.md 嗎？</p>
            <p className="lad-handoff-confirm-desc">
              會在資料夾中建立或更新 <code className="lad-mono">HANDOFF.md</code>（交接給：
              {ASSISTANT_LABELS[toProvider]}）；如果裡面原本已經有舊的{' '}
              <code className="lad-mono">HANDOFF.md</code>，內容會被新的進度覆蓋。
            </p>
            {targetDirPreview && (
              <div className="lad-handoff-confirm-path">存檔位置：{targetDirPreview}</div>
            )}
            <div className="lad-handoff-confirm-actions">
              <button
                type="button"
                className="lad-btn lad-btn-ok lad-btn-lg"
                onClick={() => void handleConfirmExport()}
                disabled={creatingHandoff}
              >
                {creatingHandoff ? '正在存檔…' : '確認存成 HANDOFF.md'}
              </button>
              <button
                type="button"
                className="lad-btn lad-btn-lg"
                onClick={() => setConfirmingExport(false)}
                disabled={creatingHandoff}
              >
                先不要
              </button>
            </div>
          </div>
        )}
      </div>

      {/* 實際存檔路徑成功提示 */}
      {lastWrittenPath && (
        <div className="lad-handoff-written" role="status" aria-live="polite">
          <p className="lad-handoff-written-title">已成功存成 HANDOFF.md</p>
          <div className="lad-handoff-written-path">存檔路徑：{lastWrittenPath}</div>
        </div>
      )}

      {/* 預覽區 */}
      {!lastHandoff ? (
        <div className="lad-card lad-empty">
          點一下上面的「產生進度摘要」，就能先在這裡預覽整理好的重點內容（不會修改電腦裡的檔案）。
        </div>
      ) : (
        <div className="lad-handoff-preview">
          {isStaleThreadPreview && (
            <div className="lad-handoff-stale-note" role="status">
              提醒：下面這份摘要是前一個對話產生的，可以再點一次「產生進度摘要」取得這個對話的最新內容。
            </div>
          )}

          <div className="lad-handoff-summary-card">
            <div className="lad-handoff-badges">
              <span className="lad-badge lad-badge-info">
                {ASSISTANT_LABELS[lastHandoff.fromProvider]} →{' '}
                {ASSISTANT_LABELS[lastHandoff.toProvider]}
              </span>
              <span className="lad-badge">資料夾：{lastHandoff.projectName}</span>
              <span className="lad-badge">改動 {lastHandoff.changedFiles.length} 個檔案</span>
            </div>

            <div className="lad-help">整理時間：{formatDateTime(lastHandoff.generatedAt)}</div>

            <div>
              <div className="lad-handoff-section-label">目前目標與進度摘要</div>
              <p className="lad-handoff-goal">
                {lastHandoff.goalSummary || '（尚無目標摘要內容）'}
              </p>
            </div>

            {lastHandoff.completedSteps.length > 0 && (
              <div>
                <div className="lad-handoff-section-label">
                  已經完成（{lastHandoff.completedSteps.length} 項）
                </div>
                <ul className="lad-handoff-list">
                  {lastHandoff.completedSteps.map((step, index) => (
                    <li key={`done-${index}`}>{step}</li>
                  ))}
                </ul>
              </div>
            )}

            {lastHandoff.pendingSteps.length > 0 && (
              <div>
                <div className="lad-handoff-section-label">
                  接下來要繼續做（{lastHandoff.pendingSteps.length} 項）
                </div>
                <ul className="lad-handoff-list">
                  {lastHandoff.pendingSteps.map((step, index) => (
                    <li key={`pending-${index}`}>{step}</li>
                  ))}
                </ul>
              </div>
            )}

            {lastHandoff.recentDecisions.length > 0 && (
              <div>
                <div className="lad-handoff-section-label">
                  近期確認紀錄（{lastHandoff.recentDecisions.length} 筆）
                </div>
                <ul className="lad-handoff-list">
                  {lastHandoff.recentDecisions.map((item, index) => (
                    <li key={`decision-${index}`}>{item}</li>
                  ))}
                </ul>
              </div>
            )}

            {lastHandoff.changedFiles.length > 0 && (
              <div>
                <div className="lad-handoff-section-label">
                  改動過的檔案（{lastHandoff.changedFiles.length} 個）
                </div>
                <div className="lad-handoff-file-chips">
                  {lastHandoff.changedFiles.map((file) => (
                    <span key={file.filePath} className="lad-handoff-file-chip">
                      {file.filePath} (+{file.additions}/-{file.deletions})
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="lad-handoff-markdown-box">
            <div className="lad-handoff-markdown-header">
              <span className="lad-handoff-markdown-title">完整交接內容（Markdown）</span>
              <button
                type="button"
                className={`lad-btn lad-handoff-btn-sm ${
                  copyFeedback === 'copied' ? 'lad-btn-ok' : ''
                }`}
                onClick={() => void handleCopyMarkdown()}
              >
                {copyFeedback === 'copied'
                  ? '已複製內容'
                  : copyFeedback === 'failed'
                    ? '複製失敗，請手動選取'
                    : '複製內容'}
              </button>
            </div>
            <pre className="lad-handoff-markdown-pre">{lastHandoff.markdown}</pre>
          </div>
        </div>
      )}
    </div>
  );
}
