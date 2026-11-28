import { useEffect, useRef, useState } from 'react';
import {
  APPROVAL_MODES,
  type ApprovalMode,
  type DynamicModelInfo,
  type HandoffPayload,
  type ProviderHealthStatus,
  type ProviderId,
  type Thread,
} from '@local-agent-desk/shared';
import type { ProviderModelCatalog, RightPanelTab } from '../../state/desk-types.js';

export interface ChatControlBarProps {
  thread: Thread;
  providers?: ProviderHealthStatus[];
  turnCount: number;
  diffCount: number;
  checkpointCount: number;
  isStreaming: boolean;
  meetingOpen: boolean;
  onToggleMeeting: () => void;
  rememberHistory: boolean;
  onRememberHistoryChange: (enabled: boolean) => void;
  modelsByProvider: Record<ProviderId, ProviderModelCatalog>;
  selectedModelId: string;
  onSelectedModelChange: (modelId: string) => void;
  onLoadModels: (provider: ProviderId, refresh?: boolean) => Promise<DynamicModelInfo[]>;
  onSwitchProvider: (
    threadId: string,
    provider: ProviderId,
    options?: { modelId?: string | null; injectHandoff?: boolean },
  ) => Promise<HandoffPayload | undefined>;
  onUpdateApprovalMode: (threadId: string, mode: ApprovalMode) => Promise<boolean>;
  onOpenRightDrawer: (tab: RightPanelTab) => void;
  onAbortThread: () => Promise<boolean>;
}

const APPROVAL_MODE_LABELS: Record<ApprovalMode, string> = {
  'approval-required': '每次動手前都先問我',
  'auto-accept-safe-edits': '改普通檔案直接做，跑指令先問我',
};

function formatNumber(n: number): string {
  return new Intl.NumberFormat('zh-TW').format(n);
}

export function ChatControlBar({
  thread,
  providers = [],
  turnCount,
  diffCount,
  checkpointCount,
  isStreaming,
  meetingOpen,
  onToggleMeeting,
  rememberHistory,
  onRememberHistoryChange,
  modelsByProvider,
  selectedModelId,
  onSelectedModelChange,
  onLoadModels,
  onSwitchProvider,
  onUpdateApprovalMode,
  onOpenRightDrawer,
  onAbortThread,
}: ChatControlBarProps) {
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const [switchingTo, setSwitchingTo] = useState<ProviderId | null>(null);
  const [updatingMode, setUpdatingMode] = useState<boolean>(false);
  const [aborting, setAborting] = useState<boolean>(false);
  const headerRef = useRef<HTMLElement | null>(null);

  // 點擊外部或按 Escape 收合設定選單
  useEffect(() => {
    if (!settingsOpen) return;
    const handleOutside = (event: MouseEvent) => {
      if (headerRef.current && !headerRef.current.contains(event.target as Node)) {
        setSettingsOpen(false);
      }
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setSettingsOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    window.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      window.removeEventListener('keydown', handleKey);
    };
  }, [settingsOpen]);

  const currentCatalog = modelsByProvider[thread.provider];

  useEffect(() => {
    if (!currentCatalog.fetchedAt && !currentCatalog.loading && currentCatalog.models.length === 0) {
      void onLoadModels(thread.provider, false);
    }
  }, [
    thread.provider,
    currentCatalog.fetchedAt,
    currentCatalog.loading,
    currentCatalog.models.length,
    onLoadModels,
  ]);

  const canAbort =
    thread.status === 'running' || thread.status === 'awaiting-approval' || isStreaming;
  const isSelectedModelMissing =
    selectedModelId.length > 0 &&
    !currentCatalog.models.some((item) => item.id === selectedModelId);
  const warningText = thread.modelFallbackWarning || currentCatalog.warning;

  const isProviderReady = (pid: ProviderId): boolean => {
    if (pid === 'mock') return true;
    const health = providers.find((item) => item.provider === pid);
    return !health || health.status === 'ready';
  };

  const handleQuickSwitchProvider = async (targetProvider: ProviderId) => {
    if (targetProvider === thread.provider || switchingTo !== null || canAbort) {
      return;
    }
    setSwitchingTo(targetProvider);
    try {
      await onSwitchProvider(thread.id, targetProvider, {
        modelId: null,
        injectHandoff: false,
      });
      void onLoadModels(targetProvider, false);
    } finally {
      setSwitchingTo(null);
    }
  };

  const handleApprovalModeChange = async (nextMode: ApprovalMode) => {
    if (nextMode === thread.approvalMode) return;
    setUpdatingMode(true);
    try {
      await onUpdateApprovalMode(thread.id, nextMode);
    } finally {
      setUpdatingMode(false);
    }
  };

  const handleAbort = async () => {
    setAborting(true);
    try {
      await onAbortThread();
    } finally {
      setAborting(false);
    }
  };

  const quickButtons: Array<{ id: 'agy' | 'codex'; label: string }> = [
    { id: 'agy', label: 'Antigravity' },
    { id: 'codex', label: 'Codex' },
  ];

  return (
    <header ref={headerRef} className="lad-chat-header" aria-label="對話頂部列">
      <div className="lad-chat-header-row">
        <div className="lad-chat-title-group">
          <h2 className="lad-chat-thread-title" title={thread.title}>
            {thread.title}
          </h2>

          {thread.worktreeBranch && (
            <span
              className="lad-badge lad-badge-info"
              title={thread.worktreePath ?? thread.worktreeBranch}
            >
              安全分身
            </span>
          )}

          {/* 一鍵切換助手分段按鈕（Antigravity ｜ Codex） */}
          <div className="lad-agent-switch" role="group" aria-label="一鍵切換 AI 助手">
            {quickButtons.map((btn) => {
              const active = thread.provider === btn.id;
              const ready = isProviderReady(btn.id);
              return (
                <button
                  key={btn.id}
                  type="button"
                  className={`lad-agent-btn ${active ? 'lad-agent-btn-active' : ''}`}
                  onClick={() => void handleQuickSwitchProvider(btn.id)}
                  disabled={switchingTo !== null || canAbort}
                  aria-pressed={active}
                  title={
                    active
                      ? `目前由 ${btn.label} 回覆`
                      : ready
                        ? `點一下立即改由 ${btn.label} 接續回答（自動帶入本機記憶）`
                        : `${btn.label} 尚未就緒，可先在「AI 助手狀態」檢查`
                  }
                >
                  {switchingTo === btn.id ? '切換中…' : btn.label}
                </button>
              );
            })}

            {(thread.provider === 'mock' || thread.provider === 'gemini') && (
              <span className="lad-agent-btn lad-agent-btn-active" aria-current="true">
                {thread.provider === 'mock' ? '離線練習' : 'Gemini'}
              </span>
            )}
          </div>

          {/* 緊鄰的模型下拉選單（每家模型差異大，保留獨立選擇） */}
          <div className="lad-model-inline">
            <label className="lad-sr-only" htmlFor="lad-chat-model-select">
              選擇使用模型
            </label>
            <select
              id="lad-chat-model-select"
              className="lad-select lad-model-select-sm"
              value={selectedModelId}
              onChange={(e) => onSelectedModelChange(e.target.value)}
              disabled={currentCatalog.loading || canAbort}
              aria-label="選擇使用模型"
              title="選擇目前助手要使用的模型"
            >
              <option value="">自動預設模型</option>
              {isSelectedModelMissing && (
                <option value={selectedModelId}>
                  {selectedModelId}（已停用或不在目前清單）
                </option>
              )}
              {currentCatalog.models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.displayName}
                  {m.isDefault ? '（預設）' : ''}
                  {m.deprecated ? '（即將停用）' : ''}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="lad-btn lad-btn-ghost lad-chat-btn-icon"
              onClick={() => void onLoadModels(thread.provider, true)}
              disabled={currentCatalog.loading}
              aria-label="重新偵測可用模型"
              title="重新偵測目前助手的可用模型"
            >
              {currentCatalog.loading ? '…' : '↻'}
            </button>
          </div>
        </div>

        <div className="lad-chat-header-actions">
          <button
            type="button"
            className={`lad-btn lad-chat-btn-sm ${meetingOpen ? 'lad-btn-primary' : 'lad-meeting-trigger-btn'}`}
            onClick={onToggleMeeting}
            aria-expanded={meetingOpen}
            title="開啟雙 AI 唯讀釐清會議室（Antigravity ↔ Codex 輪流討論、不輸出程式碼）"
          >
            雙 AI 會議
          </button>

          <button
            type="button"
            className="lad-btn lad-chat-btn-sm"
            onClick={() => onOpenRightDrawer('diff')}
          >
            看修改內容
            {diffCount > 0 && <span className="lad-count-pill">{diffCount}</span>}
          </button>

          <button
            type="button"
            className="lad-btn lad-chat-btn-sm"
            onClick={() => onOpenRightDrawer('checkpoints')}
          >
            時光機
            {checkpointCount > 0 && <span className="lad-count-pill">{checkpointCount}</span>}
          </button>

          {/* 對話記憶、權限與統計折疊選單 */}
          <div className="lad-chat-popover-anchor">
            <button
              type="button"
              className="lad-btn lad-btn-ghost lad-chat-btn-sm"
              onClick={() => setSettingsOpen((prev) => !prev)}
              aria-expanded={settingsOpen}
              title="調整本機記憶、確認權限與檢視對話用量"
            >
              設定
            </button>

            {settingsOpen && (
              <div className="lad-chat-popover" role="dialog" aria-label="對話設定與用量">
                <div className="lad-chat-popover-head">
                  <h3 className="lad-chat-popover-title">對話設定與用量</h3>
                  <button
                    type="button"
                    className="lad-btn lad-btn-ghost lad-chat-btn-sm"
                    onClick={() => setSettingsOpen(false)}
                  >
                    關閉
                  </button>
                </div>

                <label className="lad-chat-handoff-check" htmlFor="lad-chat-remember-history">
                  <input
                    id="lad-chat-remember-history"
                    type="checkbox"
                    checked={rememberHistory}
                    onChange={(e) => onRememberHistoryChange(e.target.checked)}
                  />
                  <span>
                    記住本聊天室對話脈絡（預設開啟，僅存於本機 SQLite、不回傳網頁端）
                  </span>
                </label>

                <div className="lad-field">
                  <label htmlFor="lad-chat-approval-mode">助手動手前的確認方式</label>
                  <select
                    id="lad-chat-approval-mode"
                    className="lad-select"
                    value={thread.approvalMode}
                    onChange={(e) => void handleApprovalModeChange(e.target.value as ApprovalMode)}
                    disabled={updatingMode}
                  >
                    {APPROVAL_MODES.map((mode) => (
                      <option key={mode} value={mode}>
                        {APPROVAL_MODE_LABELS[mode]}
                      </option>
                    ))}
                  </select>
                </div>

                {thread.provider !== 'mock' && (
                  <button
                    type="button"
                    className="lad-btn lad-chat-btn-sm"
                    onClick={() => {
                      setSettingsOpen(false);
                      void handleQuickSwitchProvider('mock');
                    }}
                    disabled={switchingTo !== null || canAbort}
                  >
                    改用離線練習助手
                  </button>
                )}

                <div className="lad-chat-stats-box">
                  <div>已完成回合：{turnCount} 輪</div>
                  <div>
                    累計用量：{formatNumber(thread.totalUsage.totalTokens)} Token（輸入{' '}
                    {formatNumber(thread.totalUsage.inputTokens)}／輸出{' '}
                    {formatNumber(thread.totalUsage.outputTokens)}）
                  </div>
                  {thread.totalUsage.costUsd !== undefined && (
                    <div>預估費用：約 USD ${thread.totalUsage.costUsd.toFixed(4)}</div>
                  )}
                </div>
              </div>
            )}
          </div>

          {canAbort && (
            <button
              type="button"
              className="lad-btn lad-btn-danger lad-chat-btn-sm"
              onClick={() => void handleAbort()}
              disabled={aborting}
            >
              {aborting ? '停止中…' : '停止'}
            </button>
          )}
        </div>
      </div>

      {warningText && (
        <div className="lad-chat-fallback-banner" role="status">
          <span>模型提醒：{warningText}</span>
          <button
            type="button"
            className="lad-btn lad-chat-btn-sm"
            onClick={() => void onLoadModels(thread.provider, true)}
            disabled={currentCatalog.loading}
          >
            重新檢查模型
          </button>
        </div>
      )}
    </header>
  );
}
