import { useEffect, useState } from 'react';
import {
  isManageableProviderId,
  type ManageableProviderId,
  type ProviderCliSetupInfo,
  type ProviderHealthStatus,
  type ProviderId,
} from '@local-agent-desk/shared';
import type { DeskActions, DeskState } from '../../state/desk-types.js';
import './assistant-setup.css';

export interface AssistantSetupModalProps {
  state: DeskState;
  actions: DeskActions;
}

type PendingConfirmAction =
  | { provider: ManageableProviderId; kind: 'install' }
  | { provider: ManageableProviderId; kind: 'uninstall' }
  | { provider: ManageableProviderId; kind: 'path-add'; directory?: string }
  | { provider: ManageableProviderId; kind: 'path-remove' };

const ASSISTANT_DISPLAY_NAMES: Record<ProviderId, string> = {
  codex: 'Codex 助手',
  agy: 'Antigravity 助手',
  gemini: 'Gemini 助手',
  mock: '離線練習助手',
};

function getProviderStatusBadge(provider: ProviderHealthStatus): {
  label: string;
  badgeClass: string;
  dotClass: string;
} {
  switch (provider.status) {
    case 'ready':
      return { label: '已就緒', badgeClass: 'lad-badge-ok', dotClass: 'lad-dot-ok' };
    case 'mock':
      return { label: '本機模擬可用', badgeClass: 'lad-badge-info', dotClass: 'lad-dot-ok' };
    case 'not-authenticated':
      return { label: '尚未登入', badgeClass: 'lad-badge-warn', dotClass: 'lad-dot-warn' };
    case 'not-installed':
      return { label: '尚未安裝', badgeClass: '', dotClass: '' };
    case 'error':
    default:
      return { label: '連線異常', badgeClass: 'lad-badge-danger', dotClass: 'lad-dot-danger' };
  }
}

export function AssistantSetupModal({ state, actions }: AssistantSetupModalProps) {
  const [confirmAction, setConfirmAction] = useState<PendingConfirmAction | null>(null);
  const [installAutoAddPath, setInstallAutoAddPath] = useState<boolean>(true);
  const [uninstallRemovePath, setUninstallRemovePath] = useState<boolean>(true);
  const [manualPaths, setManualPaths] = useState<Record<ManageableProviderId, string>>({
    codex: '',
    agy: '',
    gemini: '',
  });
  const [copiedProvider, setCopiedProvider] = useState<ManageableProviderId | null>(null);

  useEffect(() => {
    if (state.assistantModalOpen) {
      void actions.refreshCliSetup(false);
    }
  }, [state.assistantModalOpen, actions]);

  if (!state.assistantModalOpen) {
    return null;
  }

  const setupMap = new Map<ManageableProviderId, ProviderCliSetupInfo>();
  for (const entry of state.cliSetupProviders) {
    setupMap.set(entry.provider, entry);
  }

  const isGlobalBusy = state.busy.refreshingDoctor || state.busy.scanningCli;

  const geminiItem = state.providers.find((p) => p.provider === 'gemini') ?? null;
  const shouldFoldGemini = Boolean(geminiItem && geminiItem.status !== 'ready');
  const primaryProviders = shouldFoldGemini
    ? state.providers.filter((p) => p.provider !== 'gemini')
    : state.providers;

  const handleCopyLogin = async (provider: ManageableProviderId, command: string) => {
    try {
      await navigator.clipboard.writeText(command);
      setCopiedProvider(provider);
      window.setTimeout(() => {
        setCopiedProvider((prev) => (prev === provider ? null : prev));
      }, 2000);
    } catch {
      // 忽略瀏覽器剪貼簿限制
    }
  };

  const handleExecuteConfirm = async () => {
    if (!confirmAction) {
      return;
    }
    const target = confirmAction;
    setConfirmAction(null);

    if (target.kind === 'install') {
      await actions.installCli(target.provider, installAutoAddPath);
    } else if (target.kind === 'uninstall') {
      await actions.uninstallCli(target.provider, uninstallRemovePath);
    } else if (target.kind === 'path-add') {
      await actions.addCliToUserPath(target.provider, target.directory);
    } else if (target.kind === 'path-remove') {
      await actions.removeCliFromUserPath(target.provider);
    }
  };

  const renderProviderCard = (item: ProviderHealthStatus) => {
    const badge = getProviderStatusBadge(item);
    const dynamicModels = state.modelsByProvider[item.provider]?.models ?? item.models;

    if (!isManageableProviderId(item.provider)) {
      return (
        <div key={item.provider} className="lad-assistant-card">
          <div className="lad-assistant-card-top">
            <strong>{ASSISTANT_DISPLAY_NAMES[item.provider]}</strong>
            <span className={`lad-badge ${badge.badgeClass}`}>
              <span className={`lad-dot ${badge.dotClass}`} aria-hidden="true" />
              {badge.label}
            </span>
          </div>
          <div className="lad-help">
            版本：{item.version ?? '內建'} · 可用模型：{dynamicModels.length} 個 · 無需安裝即可離線體驗完整對話與安全確認流程
          </div>
        </div>
      );
    }

    const provider = item.provider;
    const setup = setupMap.get(provider) ?? null;
    const isProviderBusy = state.busy.cliActionProvider === provider;
    const anyActionBusy = state.busy.cliActionProvider !== null;
    const activeConfirm =
      confirmAction && confirmAction.provider === provider ? confirmAction : null;
    const actionLog = state.cliActionLogsByProvider[provider];
    const offPathCandidates =
      setup?.discoveredCandidates.filter(
        (c) =>
          !setup.detectedExecutablePath ||
          c.executablePath.toLowerCase() !== setup.detectedExecutablePath.toLowerCase(),
      ) ?? [];

    return (
      <div key={provider} className="lad-assistant-card">
        <div className="lad-assistant-card-top">
          <strong>{ASSISTANT_DISPLAY_NAMES[provider]}</strong>
          <span className={`lad-badge ${badge.badgeClass}`}>
            <span className={`lad-dot ${badge.dotClass}`} aria-hidden="true" />
            {badge.label}
          </span>
        </div>

        <div className="lad-help">
          版本：{item.version ?? '未偵測'} · 可用模型：{dynamicModels.length} 個
        </div>

        {setup?.detectedExecutablePath && (
          <div className="lad-assistant-path-line">
            目前執行檔：<code className="lad-mono">{setup.detectedExecutablePath}</code>
          </div>
        )}

        {/* 本機掃描到現成執行檔但尚未套用時，提供一鍵套用 */}
        {!setup?.detectedExecutablePath && offPathCandidates.length > 0 && (
          <div className="lad-assistant-candidates">
            <div className="lad-help" style={{ color: 'var(--text-primary)', fontWeight: 600 }}>
              在這台電腦找到現成檔案，可直接套用（免改系統設定）：
            </div>
            {offPathCandidates.slice(0, 3).map((candidate) => (
              <div key={candidate.executablePath} className="lad-assistant-candidate-row">
                <div className="lad-assistant-path-line">
                  <span>{candidate.source}：</span>
                  <code className="lad-mono">{candidate.executablePath}</code>
                </div>
                <button
                  type="button"
                  className="lad-btn lad-btn-primary"
                  disabled={anyActionBusy}
                  onClick={() => void actions.bindCliExecutable(provider, candidate.executablePath)}
                >
                  {isProviderBusy ? '套用中…' : '直接套用'}
                </button>
              </div>
            ))}
          </div>
        )}

        {/* 主要一鍵動作按鈕列 */}
        {setup && (
          <div className="lad-assistant-actions">
            {!setup.detectedExecutablePath && setup.installSupported && (
              <button
                type="button"
                className="lad-btn lad-btn-primary"
                disabled={anyActionBusy}
                onClick={() => {
                  setInstallAutoAddPath(true);
                  setConfirmAction({ provider, kind: 'install' });
                }}
              >
                {isProviderBusy ? '正在安裝中…' : '一鍵安裝並設定'}
              </button>
            )}

            {setup.detectedExecutablePath && state.userPathSupported && (
              <>
                {!setup.inUserPath ? (
                  <button
                    type="button"
                    className="lad-btn"
                    disabled={anyActionBusy}
                    onClick={() =>
                      setConfirmAction({
                        provider,
                        kind: 'path-add',
                        directory: setup.executableDir ?? undefined,
                      })
                    }
                  >
                    {isProviderBusy ? '處理中…' : '加入 Windows PATH'}
                  </button>
                ) : setup.managedByAppInPath ? (
                  <button
                    type="button"
                    className="lad-btn"
                    disabled={anyActionBusy}
                    onClick={() => setConfirmAction({ provider, kind: 'path-remove' })}
                  >
                    {isProviderBusy ? '移除中…' : '從 PATH 移除'}
                  </button>
                ) : (
                  <span className="lad-badge lad-badge-ok">已在系統 PATH 中</span>
                )}
              </>
            )}

            {setup.customExecutablePath && (
              <button
                type="button"
                className="lad-btn lad-btn-ghost"
                disabled={anyActionBusy}
                onClick={() => void actions.unbindCliExecutable(provider)}
              >
                取消自訂路徑
              </button>
            )}
          </div>
        )}

        {/* 內嵌白話二次確認區 */}
        {activeConfirm && setup && (
          <div
            className={`lad-assistant-confirm ${
              activeConfirm.kind === 'uninstall' || activeConfirm.kind === 'path-remove'
                ? 'lad-assistant-confirm-danger'
                : ''
            }`}
          >
            {activeConfirm.kind === 'install' && (
              <>
                <strong>確認透過官方來源安裝 {setup.displayName}？</strong>
                <div className="lad-help">系統只會執行下列固定官方指令，安裝過程可能需要 10～60 秒：</div>
                <code className="lad-assistant-confirm-cmd lad-mono">{setup.installCommandLabel}</code>
                {state.userPathSupported && (
                  <label className="lad-assistant-checkbox">
                    <input
                      type="checkbox"
                      checked={installAutoAddPath}
                      onChange={(e) => setInstallAutoAddPath(e.target.checked)}
                    />
                    安裝完成後自動加入 Windows 使用者級 PATH（可隨時一鍵移出）
                  </label>
                )}
              </>
            )}

            {activeConfirm.kind === 'path-add' && (
              <>
                <strong>確認加入 Windows 使用者級 PATH？</strong>
                <div className="lad-help">
                  只會將下列資料夾加入你的「使用者級 PATH」（不需管理員權限，絕不更動系統環境變數），並會先自動備份原設定至動作紀錄：
                </div>
                <code className="lad-assistant-confirm-cmd lad-mono">
                  {activeConfirm.directory ?? setup.executableDir}
                </code>
              </>
            )}

            {activeConfirm.kind === 'path-remove' && (
              <>
                <strong>確認從 Windows PATH 移除此路徑？</strong>
                <div className="lad-help">
                  只會移出本工具先前加入的下列資料夾，其他系統與個人 PATH 設定完全不受影響：
                </div>
                <code className="lad-assistant-confirm-cmd lad-mono">
                  {setup.managedPathDir ?? setup.executableDir}
                </code>
              </>
            )}

            {activeConfirm.kind === 'uninstall' && (
              <>
                <strong>確認移除安裝 {setup.displayName}？</strong>
                <div className="lad-help">將執行官方移除指令：</div>
                <code className="lad-assistant-confirm-cmd lad-mono">{setup.uninstallCommandLabel}</code>
                {setup.managedByAppInPath && (
                  <label className="lad-assistant-checkbox">
                    <input
                      type="checkbox"
                      checked={uninstallRemovePath}
                      onChange={(e) => setUninstallRemovePath(e.target.checked)}
                    />
                    一併移出本工具先前加入的 PATH 路徑
                  </label>
                )}
              </>
            )}

            <div className="lad-assistant-actions">
              <button
                type="button"
                className={`lad-btn ${
                  activeConfirm.kind === 'uninstall' || activeConfirm.kind === 'path-remove'
                    ? 'lad-btn-danger'
                    : 'lad-btn-primary'
                }`}
                disabled={anyActionBusy}
                onClick={() => void handleExecuteConfirm()}
              >
                {activeConfirm.kind === 'install'
                  ? '確認開始安裝'
                  : activeConfirm.kind === 'path-add'
                    ? '確認加入 PATH'
                    : activeConfirm.kind === 'path-remove'
                      ? '確認移出 PATH'
                      : '確認移除安裝'}
              </button>
              <button
                type="button"
                className="lad-btn lad-btn-ghost"
                onClick={() => setConfirmAction(null)}
              >
                先不要
              </button>
            </div>
          </div>
        )}

        {item.errorMessage && (
          <div
            className="lad-help"
            style={{
              color:
                item.status === 'not-authenticated'
                  ? 'var(--status-warn)'
                  : 'var(--status-danger)',
              wordBreak: 'break-word',
            }}
          >
            詳細原因：{item.errorMessage}
          </div>
        )}

        {/* 已安裝但尚未登入時，顯示白話終端登入提示（絕不代管憑證） */}
        {setup && (item.status === 'not-authenticated' || (item.status === 'error' && setup.detectedExecutablePath)) && (
          <div className="lad-assistant-login-tip">
            <span>{setup.loginHint}</span>
            <button
              type="button"
              className="lad-btn"
              onClick={() => void handleCopyLogin(provider, setup.loginCommand)}
            >
              {copiedProvider === provider ? '已複製指令' : `複製「${setup.loginCommand}」`}
            </button>
          </div>
        )}

        {item.status === 'not-installed' && !offPathCandidates.length && (
          <div className="lad-help" style={{ color: 'var(--status-warn)' }}>
            建議：點上方「一鍵安裝並設定」即可自動裝好官方工具，裝完後再用官方帳號登入。
          </div>
        )}

        {actionLog && (
          <details className="lad-assistant-details">
            <summary>查看最近一次安裝／移除輸出紀錄</summary>
            <pre className="lad-assistant-log lad-mono">{actionLog}</pre>
          </details>
        )}

        {/* 進階管理：手動指定路徑與移除安裝 */}
        {setup && (
          <details className="lad-assistant-details">
            <summary>進階管理（手動指定路徑 ／ 移除安裝）</summary>
            <div className="lad-assistant-advanced-body">
              <div className="lad-field">
                <label htmlFor={`lad-cli-path-${provider}`}>
                  手動指定 {setup.displayName} 執行檔完整路徑（僅接受官方檔名）
                </label>
                <div className="lad-assistant-bind-row">
                  <input
                    id={`lad-cli-path-${provider}`}
                    className="lad-input lad-mono"
                    type="text"
                    value={manualPaths[provider]}
                    onChange={(e) =>
                      setManualPaths((prev) => ({ ...prev, [provider]: e.target.value }))
                    }
                    placeholder={`例如 C:\\Users\\...\\${setup.loginCommand}.cmd`}
                  />
                  <button
                    type="button"
                    className="lad-btn"
                    disabled={anyActionBusy || manualPaths[provider].trim().length === 0}
                    onClick={() => {
                      const nextPath = manualPaths[provider].trim();
                      if (nextPath) {
                        void actions.bindCliExecutable(provider, nextPath);
                      }
                    }}
                  >
                    套用路徑
                  </button>
                </div>
              </div>

              {setup.uninstallSupported && setup.detectedExecutablePath && (
                <div>
                  <button
                    type="button"
                    className="lad-btn lad-btn-danger"
                    disabled={anyActionBusy}
                    onClick={() => {
                      setUninstallRemovePath(true);
                      setConfirmAction({ provider, kind: 'uninstall' });
                    }}
                  >
                    移除官方安裝（{setup.uninstallCommandLabel}）
                  </button>
                </div>
              )}
            </div>
          </details>
        )}
      </div>
    );
  };

  return (
    <div
      className="lad-modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          actions.setAssistantModalOpen(false);
        }
      }}
    >
      <div
        className="lad-modal lad-assistant-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="lad-assistant-modal-title"
      >
        <div className="lad-modal-header">
          <div>
            <h2 id="lad-assistant-modal-title" className="lad-drawer-title">
              AI 助手就緒狀態
            </h2>
            <p className="lad-help">
              可一鍵安裝官方助手、自動尋找這台電腦上的執行檔，或安全加入／移出 Windows 使用者級 PATH（絕不碰系統環境變數，也不代管帳號憑證）。
            </p>
          </div>
          <button
            type="button"
            className="lad-btn lad-btn-ghost"
            onClick={() => actions.setAssistantModalOpen(false)}
            aria-label="關閉 AI 助手狀態視窗"
          >
            關閉
          </button>
        </div>

        <div className="lad-modal-body">
          <div className="lad-assistant-toolbar">
            <span className="lad-help">
              {state.doctorCheckedAt
                ? `上次檢查時間：${new Date(state.doctorCheckedAt).toLocaleTimeString('zh-TW', { hour12: false })}`
                : '尚未檢查'}
            </span>
            <div className="lad-assistant-toolbar-actions">
              <button
                type="button"
                className="lad-btn"
                onClick={() => void actions.refreshCliSetup(true)}
                disabled={isGlobalBusy || state.busy.cliActionProvider !== null}
              >
                {state.busy.scanningCli ? '正在掃描本機…' : '自動掃描本機'}
              </button>
              <button
                type="button"
                className="lad-btn"
                onClick={() => {
                  void actions.refreshDoctor();
                  void actions.refreshCliSetup(false);
                }}
                disabled={isGlobalBusy || state.busy.cliActionProvider !== null}
              >
                {state.busy.refreshingDoctor ? '正在檢查…' : '重新檢查助手'}
              </button>
            </div>
          </div>

          {primaryProviders.map(renderProviderCard)}

          {shouldFoldGemini && geminiItem && (
            <details className="lad-assistant-details">
              <summary>
                進階／其他 CLI 助手（Gemini CLI · 需自備 API Key，與 Antigravity 模型重疊）
              </summary>
              <div style={{ marginTop: 10 }}>{renderProviderCard(geminiItem)}</div>
            </details>
          )}
        </div>
      </div>
    </div>
  );
}
