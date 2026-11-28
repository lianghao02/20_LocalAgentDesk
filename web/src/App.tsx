import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { CheckpointInfo } from '@local-agent-desk/shared';
import { ApprovalGateBar } from './components/approval/index.js';
import { AssistantSetupModal } from './components/assistants/index.js';
import { AuditLogPanel } from './components/audit/index.js';
import { ChatWorkspace } from './components/chat/index.js';
import { CheckpointTimeline, DiffInspector } from './components/diff/index.js';
import { HandoffPanel } from './components/handoff/index.js';
import { SidebarPanel } from './components/sidebar/index.js';
import { useDeskStore, type RightPanelTab } from './state/index.js';

/**
 * LocalAgentDesk 主應用程式（通訊軟體對話風：雙欄對話＋右側滑出式審查抽屜＋助手狀態彈窗）。
 */
export function App() {
  const { state, actions, selectedProject, selectedThread } = useDeskStore();
  const [inputBaseUrl, setInputBaseUrl] = useState<string>(state.baseUrl);
  const [inputToken, setInputToken] = useState<string>('');

  const isConnected = state.connectionStatus === 'connected';
  const selectedProjectGitStatus = selectedProject
    ? (state.projectGitStatusById[selectedProject.id] ?? null)
    : null;

  useEffect(() => {
    setInputBaseUrl(state.baseUrl);
  }, [state.baseUrl]);

  // Escape 鍵可隨時關閉右側抽屜或 AI 助手狀態彈窗
  useEffect(() => {
    if (!state.rightDrawerOpen && !state.assistantModalOpen) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return;
      }
      if (state.assistantModalOpen) {
        actions.setAssistantModalOpen(false);
      } else if (state.rightDrawerOpen) {
        actions.setRightDrawerOpen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [state.assistantModalOpen, state.rightDrawerOpen, actions]);

  // 僅在右側抽屜打開且位於「動作紀錄」分頁時自動同步最新紀錄
  useEffect(() => {
    if (!isConnected || !state.rightDrawerOpen || state.rightPanelTab !== 'audit') {
      return;
    }
    void actions.loadAuditLogs();
  }, [
    isConnected,
    state.rightDrawerOpen,
    state.rightPanelTab,
    state.turns.length,
    state.pendingApprovals.length,
    state.checkpoints.length,
    actions.loadAuditLogs,
  ]);

  const handleConnectSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void actions.connect(inputBaseUrl, inputToken);
  };

  const handleSelectRightTab = useCallback(
    (tab: RightPanelTab) => {
      actions.setRightPanelTab(tab);
      if (!isConnected) {
        return;
      }
      if (tab === 'diff') {
        void actions.refreshDiffSummary(state.diffBaseRef);
      } else if (tab === 'audit') {
        void actions.loadAuditLogs();
      }
    },
    [actions, isConnected, state.diffBaseRef],
  );

  const handleToggleDrawer = useCallback(() => {
    if (!state.rightDrawerOpen) {
      actions.openRightDrawer(state.rightPanelTab);
    } else {
      actions.setRightDrawerOpen(false);
    }
  }, [actions, state.rightDrawerOpen, state.rightPanelTab]);

  const handleInspectCheckpointDiff = useCallback(
    async (checkpoint: CheckpointInfo) => {
      actions.openRightDrawer('diff');
      await actions.refreshDiffSummary(checkpoint.refName);
    },
    [actions],
  );

  const handleJumpToPendingApproval = useCallback(() => {
    const firstPending = state.pendingApprovals[0];
    if (firstPending && firstPending.threadId !== state.selectedThreadId) {
      void actions.selectThread(firstPending.threadId);
    }
  }, [actions, state.pendingApprovals, state.selectedThreadId]);

  const readyAssistantsCount = state.providers.filter(
    (p) => p.status === 'ready' || p.status === 'mock',
  ).length;
  const drawerBadgeCount = state.diffFiles.length + state.checkpoints.length;

  return (
    <div className="lad-shell">
      <header className="lad-topbar">
        <div className="lad-topbar-group">
          <div className="lad-brand">
            <span className="lad-brand-mark" aria-hidden="true">
              LA
            </span>
            <span>LocalAgentDesk</span>
          </div>
          <span
            className="lad-badge lad-badge-ok"
            title="127.0.0.1 · 零遙測 · 預設先問再做"
          >
            <span className="lad-dot lad-dot-ok" aria-hidden="true" />
            本機安全保護中
          </span>
        </div>

        <div className="lad-topbar-group">
          {isConnected && state.pendingApprovals.length > 0 && (
            <button
              type="button"
              className="lad-btn lad-btn-pill lad-badge-warn"
              onClick={handleJumpToPendingApproval}
              title="點此前往等待你確認的操作"
            >
              有 {state.pendingApprovals.length} 項動作等你確認
            </button>
          )}

          {isConnected && (
            <>
              <button
                type="button"
                className="lad-btn"
                onClick={() => actions.setAssistantModalOpen(!state.assistantModalOpen)}
                aria-expanded={state.assistantModalOpen}
              >
                <span
                  className={`lad-dot ${readyAssistantsCount > 0 ? 'lad-dot-ok' : 'lad-dot-warn'}`}
                  aria-hidden="true"
                />
                AI 助手狀態
              </button>

              <button
                type="button"
                className={`lad-btn ${state.rightDrawerOpen ? 'lad-btn-primary' : ''}`}
                onClick={handleToggleDrawer}
                aria-expanded={state.rightDrawerOpen}
              >
                變更與紀錄
                {drawerBadgeCount > 0 && (
                  <span className="lad-count-pill" aria-label={`共 ${drawerBadgeCount} 項變更或存檔點`}>
                    {drawerBadgeCount}
                  </span>
                )}
              </button>
            </>
          )}

          <button
            type="button"
            className="lad-btn"
            onClick={() => void actions.toggleDesktopNotifications()}
            aria-pressed={state.desktopNotificationsEnabled}
          >
            {state.desktopNotificationsEnabled ? '提醒：開' : '提醒：關'}
          </button>

          <button type="button" className="lad-btn" onClick={actions.toggleTheme}>
            {state.theme === 'dark' ? '淺色模式' : '深色模式'}
          </button>

          {isConnected && (
            <button type="button" className="lad-btn lad-btn-ghost" onClick={actions.disconnect}>
              中斷連線
            </button>
          )}
        </div>
      </header>

      {state.errorMessage && (
        <div className="lad-banner-error" role="alert">
          <span>{state.errorMessage}</span>
          <button type="button" className="lad-btn lad-btn-ghost" onClick={actions.clearError}>
            知道了
          </button>
        </div>
      )}

      {!isConnected ? (
        <main className="lad-auth-screen">
          <form className="lad-auth-card" onSubmit={handleConnectSubmit}>
            <div>
              <h1 style={{ margin: '0 0 8px', fontSize: 20 }}>連線到你的本機助手空間</h1>
              <p className="lad-help">
                所有對話與檔案都在這台電腦上完成，不會傳到任何外部伺服器。
                驗證碼只保留在這個視窗記憶體中，關閉後即自動清除。
              </p>
            </div>

            <div className="lad-field">
              <label htmlFor="lad-base-url">本機服務位址</label>
              <input
                id="lad-base-url"
                className="lad-input lad-mono"
                type="url"
                value={inputBaseUrl}
                onChange={(e) => setInputBaseUrl(e.target.value)}
                placeholder="http://127.0.0.1:4317"
                required
              />
            </div>

            <div className="lad-field">
              <label htmlFor="lad-session-token">一次性登入驗證碼</label>
              <input
                id="lad-session-token"
                className="lad-input lad-mono"
                type="password"
                value={inputToken}
                onChange={(e) => setInputToken(e.target.value)}
                placeholder="貼上啟動視窗顯示的驗證碼"
                autoComplete="off"
                required
              />
              <p className="lad-help">
                提示：使用 Windows 一鍵啟動器開啟時會自動完成驗證，不需要手動貼上。
              </p>
            </div>

            <button
              type="submit"
              className="lad-btn lad-btn-primary lad-btn-lg"
              disabled={state.busy.connecting}
            >
              {state.busy.connecting ? '正在連線…' : '進入對話空間'}
            </button>
          </form>
        </main>
      ) : (
        <div className="lad-workspace">
          <aside className="lad-sidebar" aria-label="資料夾與對話清單">
            <SidebarPanel
              state={state}
              actions={actions}
              selectedProject={selectedProject}
              selectedThread={selectedThread}
            />
          </aside>

          <main className="lad-main" aria-label="主要對話區">
            <ApprovalGateBar
              state={state}
              actions={actions}
              selectedThread={selectedThread}
            />
            <ChatWorkspace
              state={state}
              actions={actions}
              selectedProject={selectedProject}
              selectedThread={selectedThread}
            />
          </main>
        </div>
      )}

      {/* 右側滑出式審查抽屜（平時收合不擠壓對話畫面） */}
      {isConnected && state.rightDrawerOpen && (
        <div
          className="lad-drawer-backdrop"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              actions.setRightDrawerOpen(false);
            }
          }}
        >
          <aside className="lad-drawer" aria-label="變更與紀錄抽屜">
            <div className="lad-drawer-header">
              <h2 className="lad-drawer-title">變更與紀錄</h2>
              <button
                type="button"
                className="lad-btn lad-btn-ghost"
                onClick={() => actions.setRightDrawerOpen(false)}
                aria-label="收合變更與紀錄抽屜"
              >
                收合
              </button>
            </div>

            <div className="lad-tabs" role="tablist" aria-label="審查與紀錄分頁">
              <button
                type="button"
                role="tab"
                aria-selected={state.rightPanelTab === 'diff'}
                className={`lad-tab ${state.rightPanelTab === 'diff' ? 'lad-tab-active' : ''}`}
                onClick={() => handleSelectRightTab('diff')}
              >
                修改內容{state.diffFiles.length > 0 ? ` (${state.diffFiles.length})` : ''}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={state.rightPanelTab === 'checkpoints'}
                className={`lad-tab ${state.rightPanelTab === 'checkpoints' ? 'lad-tab-active' : ''}`}
                onClick={() => handleSelectRightTab('checkpoints')}
              >
                時光機{state.checkpoints.length > 0 ? ` (${state.checkpoints.length})` : ''}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={state.rightPanelTab === 'audit'}
                className={`lad-tab ${state.rightPanelTab === 'audit' ? 'lad-tab-active' : ''}`}
                onClick={() => handleSelectRightTab('audit')}
              >
                動作紀錄
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={state.rightPanelTab === 'handoff'}
                className={`lad-tab ${state.rightPanelTab === 'handoff' ? 'lad-tab-active' : ''}`}
                onClick={() => handleSelectRightTab('handoff')}
              >
                換人接手
              </button>
            </div>

            <div className="lad-scroll" style={{ padding: 14 }}>
              {state.rightPanelTab === 'diff' && (
                <DiffInspector
                  selectedProject={selectedProject}
                  gitStatus={selectedProjectGitStatus}
                  selectedThread={selectedThread}
                  checkpoints={state.checkpoints}
                  diffFiles={state.diffFiles}
                  diffBaseRef={state.diffBaseRef}
                  selectedFilePath={state.selectedDiffFilePath}
                  selectedInlineDiff={state.selectedInlineDiff}
                  loadingDiff={state.busy.loadingDiff}
                  restoringGit={state.busy.restoringGit}
                  onRefreshDiff={actions.refreshDiffSummary}
                  onSelectFile={actions.selectDiffFile}
                  onRestoreFile={actions.restoreFile}
                />
              )}

              {state.rightPanelTab === 'checkpoints' && (
                <CheckpointTimeline
                  selectedProject={selectedProject}
                  gitStatus={selectedProjectGitStatus}
                  selectedThread={selectedThread}
                  checkpoints={state.checkpoints}
                  activeDiffBaseRef={state.diffBaseRef}
                  restoringGit={state.busy.restoringGit}
                  onInspectCheckpointDiff={handleInspectCheckpointDiff}
                  onRestoreCheckpoint={actions.restoreCheckpoint}
                />
              )}

              {state.rightPanelTab === 'audit' && (
                <AuditLogPanel
                  entries={state.auditLogs}
                  total={state.auditTotal}
                  filter={state.auditFilter}
                  selectedThreadId={state.selectedThreadId}
                  loading={state.busy.loadingAudit}
                  onLoadAuditLogs={actions.loadAuditLogs}
                />
              )}

              {state.rightPanelTab === 'handoff' && (
                <HandoffPanel
                  selectedThread={selectedThread}
                  selectedProject={selectedProject}
                  providers={state.providers}
                  lastHandoff={state.lastHandoff}
                  lastWrittenPath={state.lastHandoffWrittenPath}
                  creatingHandoff={state.busy.creatingHandoff}
                  onCreateHandoff={actions.createHandoff}
                />
              )}
            </div>
          </aside>
        </div>
      )}

      {/* AI 助手狀態、一鍵官方安裝與安全 PATH 管理彈窗 */}
      {isConnected && <AssistantSetupModal state={state} actions={actions} />}

      {state.toasts.length > 0 && (
        <div className="lad-toast-stack" aria-live="polite">
          {state.toasts.map((toast) => (
            <div key={toast.id} className="lad-toast">
              <div>
                <strong>{toast.title}</strong>
                {toast.detail && <div className="lad-help">{toast.detail}</div>}
              </div>
              <button
                type="button"
                className="lad-btn lad-btn-ghost"
                onClick={() => actions.dismissToast(toast.id)}
                aria-label="關閉提醒"
              >
                ×
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
