import { useEffect, useState, type FormEvent } from 'react';
import {
  APPROVAL_MODES,
  DEFAULT_APPROVAL_MODE,
  PROVIDER_IDS,
  type ApprovalMode,
  type ApprovalRequest,
  type CreateThreadRequest,
  type DynamicModelInfo,
  type ProjectWhitelistEntry,
  type ProviderHealthStatus,
  type ProviderId,
  type RepoGitStatus,
  type Thread,
  type ThreadStatus,
} from '@local-agent-desk/shared';
import type { ProviderModelCatalog } from '../../state/desk-types.js';

export interface ThreadSectionProps {
  selectedProject: ProjectWhitelistEntry | null;
  selectedProjectGitStatus?: RepoGitStatus;
  threads: Thread[];
  selectedThreadId: string | null;
  pendingApprovals: ApprovalRequest[];
  providers: ProviderHealthStatus[];
  modelsByProvider: Record<ProviderId, ProviderModelCatalog>;
  creatingThread: boolean;
  onSelectThread: (threadId: string) => Promise<void>;
  onCreateThread: (req: CreateThreadRequest) => Promise<Thread | null>;
  onDeleteThread: (threadId: string) => Promise<boolean>;
  onLoadModels: (provider: ProviderId, refresh?: boolean) => Promise<DynamicModelInfo[]>;
}

const ASSISTANT_NAMES: Record<ProviderId, string> = {
  codex: 'Codex 助手',
  agy: 'Antigravity 助手',
  gemini: 'Gemini 助手',
  mock: '離線練習助手',
};

const APPROVAL_MODE_LABELS: Record<ApprovalMode, string> = {
  'approval-required': '每次動手前都先問我',
  'auto-accept-safe-edits': '改普通檔案直接做，跑指令先問我',
};

function getThreadStatusMeta(status: ThreadStatus): {
  label: string;
  dotClass: string;
  pillClass: string;
} {
  switch (status) {
    case 'running':
      return { label: '進行中', dotClass: 'lad-dot-ok', pillClass: 'lad-sb-pill-info' };
    case 'awaiting-approval':
      return { label: '等你確認', dotClass: 'lad-dot-warn', pillClass: 'lad-sb-pill-warn' };
    case 'error':
      return { label: '發生狀況', dotClass: 'lad-dot-danger', pillClass: 'lad-sb-pill-danger' };
    case 'archived':
      return { label: '已封存', dotClass: '', pillClass: '' };
    case 'idle':
    default:
      return { label: '待命', dotClass: '', pillClass: '' };
  }
}

function getProviderReadinessSuffix(
  providerId: ProviderId,
  providers: ProviderHealthStatus[],
): string {
  const health = providers.find((item) => item.provider === providerId);
  if (!health) return '';
  switch (health.status) {
    case 'ready':
      return '（已就緒）';
    case 'mock':
      return '（免安裝可直接試用）';
    case 'not-installed':
      return '（尚未安裝）';
    case 'not-authenticated':
      return '（尚未登入）';
    case 'error':
      return '（連線異常）';
  }
}

export function ThreadSection({
  selectedProject,
  selectedProjectGitStatus,
  threads,
  selectedThreadId,
  pendingApprovals,
  providers,
  modelsByProvider,
  creatingThread,
  onSelectThread,
  onCreateThread,
  onDeleteThread,
  onLoadModels,
}: ThreadSectionProps) {
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [title, setTitle] = useState('');
  const [provider, setProvider] = useState<ProviderId>('mock');
  const [modelId, setModelId] = useState<string>('');
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>(DEFAULT_APPROVAL_MODE);
  const [useWorktree, setUseWorktree] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [hasAutoPickedProvider, setHasAutoPickedProvider] = useState(false);

  // 初次載入助手健康狀態時，自動預設挑選第一位已就緒的正式助手，若無則使用離線練習助手
  useEffect(() => {
    if (hasAutoPickedProvider || providers.length === 0) return;
    const readyReal = providers.find((p) => p.status === 'ready');
    if (readyReal) {
      setProvider(readyReal.provider);
    } else {
      setProvider('mock');
    }
    setHasAutoPickedProvider(true);
  }, [hasAutoPickedProvider, providers]);

  const visibleThreads = selectedProject
    ? threads.filter((item) => item.projectId === selectedProject.id)
    : threads;

  const isGitRepo = selectedProjectGitStatus
    ? selectedProjectGitStatus.isGitRepo
    : (selectedProject?.isGitRepo ?? false);
  const isDirtyRepo = Boolean(selectedProjectGitStatus?.isGitRepo && selectedProjectGitStatus.isDirty);

  const currentCatalog = modelsByProvider[provider];

  useEffect(() => {
    if (!showCreateForm) return;
    if (!currentCatalog.fetchedAt && !currentCatalog.loading && currentCatalog.models.length === 0) {
      void onLoadModels(provider, false);
    }
  }, [
    showCreateForm,
    provider,
    currentCatalog.fetchedAt,
    currentCatalog.loading,
    currentCatalog.models.length,
    onLoadModels,
  ]);

  useEffect(() => {
    if (!isGitRepo && useWorktree) {
      setUseWorktree(false);
    }
  }, [isGitRepo, useWorktree]);

  const handleProviderChange = (nextProvider: ProviderId) => {
    setProvider(nextProvider);
    setModelId('');
  };

  const handleCreateSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selectedProject) return;

    const req: CreateThreadRequest = {
      projectId: selectedProject.id,
      provider,
      modelId: modelId.trim() ? modelId.trim() : null,
      approvalMode,
      useWorktree: isGitRepo ? useWorktree : false,
      ...(title.trim() ? { title: title.trim() } : {}),
    };

    const created = await onCreateThread(req);
    if (created) {
      setTitle('');
      setUseWorktree(false);
      setShowCreateForm(false);
    }
  };

  const handleConfirmDelete = async (threadId: string) => {
    const ok = await onDeleteThread(threadId);
    if (ok) {
      setConfirmDeleteId(null);
    }
  };

  return (
    <section className="lad-sb-section" aria-label="對話紀錄">
      <div className="lad-sb-section-head">
        <h2 className="lad-sb-section-title">對話紀錄</h2>
        <button
          type="button"
          className="lad-btn lad-btn-primary lad-sb-btn-sm"
          onClick={() => setShowCreateForm((prev) => !prev)}
          disabled={!selectedProject}
          aria-expanded={showCreateForm}
          title={selectedProject ? '建立一段新的助手對話' : '請先在上方選擇一個資料夾'}
        >
          {showCreateForm ? '收合' : '+ 開新對話'}
        </button>
      </div>

      {showCreateForm && selectedProject && (
        <form className="lad-sb-form" onSubmit={(e) => void handleCreateSubmit(e)}>
          <div className="lad-field">
            <label htmlFor="lad-new-thread-title">對話名稱（選填）</label>
            <input
              id="lad-new-thread-title"
              className="lad-input"
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="例如：整理首頁文案或修個小問題"
              autoComplete="off"
            />
          </div>

          <div className="lad-field">
            <label htmlFor="lad-new-thread-provider">選哪位助手</label>
            <select
              id="lad-new-thread-provider"
              className="lad-select"
              value={provider}
              onChange={(e) => handleProviderChange(e.target.value as ProviderId)}
            >
              {PROVIDER_IDS.filter((pid) => {
                if (pid !== 'gemini' || pid === provider) return true;
                const health = providers.find((item) => item.provider === pid);
                return health?.status === 'ready';
              }).map((pid) => (
                <option key={pid} value={pid}>
                  {ASSISTANT_NAMES[pid]}
                  {getProviderReadinessSuffix(pid, providers)}
                </option>
              ))}
            </select>
          </div>

          <div className="lad-field">
            <div className="lad-sb-section-head" style={{ padding: 0 }}>
              <label htmlFor="lad-new-thread-model">使用模型</label>
              <button
                type="button"
                className="lad-btn lad-btn-ghost lad-sb-btn-icon"
                onClick={() => void onLoadModels(provider, true)}
                disabled={currentCatalog.loading}
              >
                {currentCatalog.loading ? '檢查中…' : '重新檢查'}
              </button>
            </div>
            <select
              id="lad-new-thread-model"
              className="lad-select"
              value={modelId}
              onChange={(e) => setModelId(e.target.value)}
              disabled={currentCatalog.loading}
            >
              <option value="">交給助手自動選擇預設模型</option>
              {currentCatalog.models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.displayName}
                  {m.isDefault ? '（預設）' : ''}
                  {m.deprecated ? '（即將停用）' : ''}
                </option>
              ))}
            </select>
            {currentCatalog.warning && (
              <div className="lad-sb-warn-box">{currentCatalog.warning}</div>
            )}
          </div>

          <label
            className={`lad-sb-checkbox ${!isGitRepo ? 'lad-sb-checkbox-disabled' : ''}`}
            htmlFor="lad-new-thread-worktree"
          >
            <input
              id="lad-new-thread-worktree"
              type="checkbox"
              checked={useWorktree}
              onChange={(e) => setUseWorktree(e.target.checked)}
              disabled={!isGitRepo}
            />
            <span>開啟安全分身模式（不直接改動原本檔案）</span>
          </label>

          {!isGitRepo && (
            <div className="lad-help">一般資料夾無法開啟安全分身模式。</div>
          )}

          {isGitRepo && isDirtyRepo && useWorktree && (
            <div className="lad-sb-warn-box" role="status">
              資料夾目前有尚未存檔的修改，分身不會把草稿帶過去。
            </div>
          )}

          <details className="lad-sb-advanced">
            <summary>進階權限設定</summary>
            <div className="lad-sb-advanced-body">
              <div className="lad-field">
                <label htmlFor="lad-new-thread-approval">助手動手前的確認方式</label>
                <select
                  id="lad-new-thread-approval"
                  className="lad-select"
                  value={approvalMode}
                  onChange={(e) => setApprovalMode(e.target.value as ApprovalMode)}
                >
                  {APPROVAL_MODES.map((mode) => (
                    <option key={mode} value={mode}>
                      {APPROVAL_MODE_LABELS[mode]}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </details>

          <div className="lad-sb-form-actions">
            <button
              type="button"
              className="lad-btn lad-sb-btn-sm lad-btn-ghost"
              onClick={() => setShowCreateForm(false)}
              disabled={creatingThread}
            >
              取消
            </button>
            <button
              type="submit"
              className="lad-btn lad-btn-primary lad-sb-btn-sm"
              disabled={creatingThread}
            >
              {creatingThread
                ? '建立中…'
                : useWorktree
                  ? '用安全分身開始對話'
                  : '開始對話'}
            </button>
          </div>
        </form>
      )}

      {!selectedProject ? (
        <div className="lad-sb-empty">請先在上方選擇一個資料夾，就能開始跟助手對話。</div>
      ) : visibleThreads.length === 0 ? (
        <div className="lad-sb-empty">
          「{selectedProject.name}」還沒有對話紀錄。
          <br />
          點一下「+ 開新對話」就能立刻開始。
        </div>
      ) : (
        <ul className="lad-sb-list">
          {visibleThreads.map((thread) => {
            const isSelected = thread.id === selectedThreadId;
            const statusMeta = getThreadStatusMeta(thread.status);
            const threadPendingCount = pendingApprovals.filter(
              (item) => item.threadId === thread.id && item.status === 'pending',
            ).length;
            const isConfirmingDelete = confirmDeleteId === thread.id;

            return (
              <li
                key={thread.id}
                className={`lad-sb-item ${isSelected ? 'lad-sb-item-active' : ''}`}
              >
                <div className="lad-sb-item-row">
                  <button
                    type="button"
                    className="lad-sb-item-select"
                    onClick={() => void onSelectThread(thread.id)}
                    aria-current={isSelected ? 'true' : undefined}
                  >
                    <span className="lad-sb-item-title-row">
                      {statusMeta.dotClass && (
                        <span
                          className={`lad-dot ${statusMeta.dotClass}`}
                          title={statusMeta.label}
                          aria-hidden="true"
                        />
                      )}
                      <span className="lad-sb-item-title">{thread.title}</span>
                    </span>

                    <div className="lad-sb-pills">
                      <span className="lad-sb-pill">{ASSISTANT_NAMES[thread.provider]}</span>
                      {threadPendingCount > 0 ? (
                        <span className="lad-sb-pill lad-sb-pill-warn">
                          等你確認 ({threadPendingCount})
                        </span>
                      ) : (
                        <span className={`lad-sb-pill ${statusMeta.pillClass}`}>
                          {statusMeta.label}
                        </span>
                      )}
                      {thread.worktreeBranch && (
                        <span
                          className="lad-sb-pill lad-sb-pill-info"
                          title={thread.worktreePath ?? thread.worktreeBranch}
                        >
                          安全分身
                        </span>
                      )}
                    </div>
                  </button>

                  <button
                    type="button"
                    className="lad-btn lad-btn-ghost lad-sb-btn-icon"
                    onClick={() =>
                      setConfirmDeleteId(isConfirmingDelete ? null : thread.id)
                    }
                    title={`刪除對話「${thread.title}」`}
                    aria-label={`刪除對話 ${thread.title}`}
                  >
                    刪除
                  </button>
                </div>

                {thread.modelFallbackWarning && (
                  <div className="lad-sb-warn-box">{thread.modelFallbackWarning}</div>
                )}

                {isConfirmingDelete && (
                  <div className="lad-sb-confirm-bar" role="alert">
                    <span>確定要刪除這段對話紀錄嗎？</span>
                    <div className="lad-sb-confirm-actions">
                      <button
                        type="button"
                        className="lad-btn lad-sb-btn-sm"
                        onClick={() => setConfirmDeleteId(null)}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="lad-btn lad-btn-danger lad-sb-btn-sm"
                        onClick={() => void handleConfirmDelete(thread.id)}
                      >
                        確認刪除
                      </button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
