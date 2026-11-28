import { useState, type FormEvent } from 'react';
import type { ProjectWhitelistEntry, RepoGitStatus, WorktreeInfo } from '@local-agent-desk/shared';

export interface ProjectSectionProps {
  projects: ProjectWhitelistEntry[];
  selectedProjectId: string | null;
  projectGitStatusById: Record<string, RepoGitStatus>;
  worktreesByProjectId: Record<string, WorktreeInfo[]>;
  addingProject: boolean;
  onSelectProject: (projectId: string) => void;
  onAddProject: (rootPath: string, name?: string, notes?: string) => Promise<ProjectWhitelistEntry | null>;
  onRemoveProject: (projectId: string) => Promise<boolean>;
  onRefreshProjectGitStatus: (projectId: string) => Promise<RepoGitStatus | null>;
  onCreateWorktree: (projectId: string) => Promise<WorktreeInfo | null>;
  onRemoveWorktree: (projectId: string, worktreeId: string, force?: boolean) => Promise<boolean>;
  onCleanupOrphanWorktrees: (projectId: string) => Promise<string[]>;
}

function getDirtyTotal(status: RepoGitStatus): number {
  return status.stagedCount + status.modifiedCount + status.untrackedCount + status.conflictCount;
}

function renderFolderStatusPill(status: RepoGitStatus | undefined, isGitFallback: boolean) {
  if (!status) {
    return (
      <span className="lad-sb-pill">
        {isGitFallback ? '檢查狀態中' : '一般資料夾'}
      </span>
    );
  }
  if (!status.isGitRepo) {
    return (
      <span
        className="lad-sb-pill"
        title="一般資料夾模式：沒有版本紀錄，未啟用時光機與安全分身"
      >
        一般資料夾
      </span>
    );
  }
  if (status.isDirty) {
    const count = getDirtyTotal(status);
    return (
      <span
        className="lad-sb-pill lad-sb-pill-warn"
        title={`已暫存 ${status.stagedCount}、已修改 ${status.modifiedCount}、未追蹤 ${status.untrackedCount}`}
      >
        有 {count} 個未存改動
      </span>
    );
  }
  return <span className="lad-sb-pill lad-sb-pill-ok">檔案乾淨</span>;
}

export function ProjectSection({
  projects,
  selectedProjectId,
  projectGitStatusById,
  worktreesByProjectId,
  addingProject,
  onSelectProject,
  onAddProject,
  onRemoveProject,
  onRefreshProjectGitStatus,
  onCreateWorktree,
  onRemoveWorktree,
  onCleanupOrphanWorktrees,
}: ProjectSectionProps) {
  const [showAddForm, setShowAddForm] = useState(false);
  const [rootPath, setRootPath] = useState('');
  const [projectName, setProjectName] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [confirmRemoveProjectId, setConfirmRemoveProjectId] = useState<string | null>(null);
  const [confirmRemoveWorktreeId, setConfirmRemoveWorktreeId] = useState<string | null>(null);
  const [workingWorktreeOp, setWorkingWorktreeOp] = useState(false);

  const selectedProject = projects.find((item) => item.id === selectedProjectId) ?? null;
  const selectedGitStatus = selectedProject ? projectGitStatusById[selectedProject.id] : undefined;
  const selectedWorktrees = selectedProject ? (worktreesByProjectId[selectedProject.id] ?? []) : [];
  const nonMainWorktrees = selectedWorktrees.filter((wt) => !wt.isMain);
  const orphanCount = selectedWorktrees.filter((wt) => wt.isOrphan).length;

  const handleAddSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedPath = rootPath.trim();
    if (!trimmedPath) {
      setFormError('請輸入電腦裡的資料夾完整路徑。');
      return;
    }
    setFormError(null);
    const created = await onAddProject(
      trimmedPath,
      projectName.trim() ? projectName.trim() : undefined,
    );
    if (created) {
      setRootPath('');
      setProjectName('');
      setShowAddForm(false);
    }
  };

  const handleConfirmRemoveProject = async (projectId: string) => {
    const ok = await onRemoveProject(projectId);
    if (ok) {
      setConfirmRemoveProjectId(null);
    }
  };

  const handleCreateWorktree = async () => {
    if (!selectedProject) return;
    setWorkingWorktreeOp(true);
    try {
      await onCreateWorktree(selectedProject.id);
    } finally {
      setWorkingWorktreeOp(false);
    }
  };

  const handleCleanupOrphans = async () => {
    if (!selectedProject) return;
    setWorkingWorktreeOp(true);
    try {
      await onCleanupOrphanWorktrees(selectedProject.id);
    } finally {
      setWorkingWorktreeOp(false);
    }
  };

  const handleConfirmRemoveWorktree = async (worktree: WorktreeInfo) => {
    if (!selectedProject) return;
    setWorkingWorktreeOp(true);
    try {
      const ok = await onRemoveWorktree(selectedProject.id, worktree.id, worktree.isDirty);
      if (ok) {
        setConfirmRemoveWorktreeId(null);
      }
    } finally {
      setWorkingWorktreeOp(false);
    }
  };

  return (
    <section className="lad-sb-section" aria-label="我的資料夾">
      <div className="lad-sb-section-head">
        <h2 className="lad-sb-section-title">我的資料夾</h2>
        <button
          type="button"
          className="lad-btn lad-sb-btn-sm"
          onClick={() => {
            setShowAddForm((prev) => !prev);
            setFormError(null);
          }}
          aria-expanded={showAddForm}
        >
          {showAddForm ? '收合' : '+ 新增資料夾'}
        </button>
      </div>

      {showAddForm && (
        <form className="lad-sb-form" onSubmit={(e) => void handleAddSubmit(e)}>
          <div className="lad-field">
            <label htmlFor="lad-project-root-path">資料夾路徑（必填）</label>
            <input
              id="lad-project-root-path"
              className="lad-input lad-mono"
              type="text"
              value={rootPath}
              onChange={(e) => setRootPath(e.target.value)}
              placeholder="例如 D:\Work\MyApp"
              autoComplete="off"
              required
            />
          </div>

          <div className="lad-field">
            <label htmlFor="lad-project-display-name">資料夾名稱（選填）</label>
            <input
              id="lad-project-display-name"
              className="lad-input"
              type="text"
              value={projectName}
              onChange={(e) => setProjectName(e.target.value)}
              placeholder="留空會直接用資料夾原名"
              autoComplete="off"
            />
          </div>

          {formError && (
            <div className="lad-sb-error-inline" role="alert">
              {formError}
            </div>
          )}

          <div className="lad-sb-form-actions">
            <button
              type="button"
              className="lad-btn lad-sb-btn-sm lad-btn-ghost"
              onClick={() => setShowAddForm(false)}
              disabled={addingProject}
            >
              取消
            </button>
            <button
              type="submit"
              className="lad-btn lad-btn-primary lad-sb-btn-sm"
              disabled={addingProject}
            >
              {addingProject ? '正在加入…' : '加入資料夾'}
            </button>
          </div>
        </form>
      )}

      {projects.length === 0 ? (
        <div className="lad-sb-empty">
          還沒有加入任何資料夾。
          <br />
          點上方「+ 新增資料夾」，只讓助手存取你允許的範圍。
        </div>
      ) : (
        <ul className="lad-sb-list">
          {projects.map((project) => {
            const isSelected = project.id === selectedProjectId;
            const gitStatus = projectGitStatusById[project.id];
            const isConfirmingRemove = confirmRemoveProjectId === project.id;

            return (
              <li
                key={project.id}
                className={`lad-sb-item ${isSelected ? 'lad-sb-item-active' : ''}`}
              >
                <div className="lad-sb-item-row">
                  <button
                    type="button"
                    className="lad-sb-item-select"
                    onClick={() => onSelectProject(project.id)}
                    aria-current={isSelected ? 'true' : undefined}
                    title={project.rootPath}
                  >
                    <span className="lad-sb-item-title">{project.name}</span>
                    <div className="lad-sb-pills">
                      {renderFolderStatusPill(gitStatus, project.isGitRepo)}
                    </div>
                  </button>

                  <button
                    type="button"
                    className="lad-btn lad-btn-ghost lad-sb-btn-icon"
                    onClick={() =>
                      setConfirmRemoveProjectId(isConfirmingRemove ? null : project.id)
                    }
                    title={`從清單移除「${project.name}」`}
                    aria-label={`從清單移除 ${project.name}`}
                  >
                    移除
                  </button>
                </div>

                {gitStatus && !gitStatus.isGitRepo && isSelected && (
                  <div className="lad-help">
                    一般資料夾模式：可正常對話與改檔，但無法開啟安全分身或時光機還原。
                  </div>
                )}

                {isConfirmingRemove && (
                  <div className="lad-sb-confirm-bar" role="alert">
                    <span>確定要從清單移除「{project.name}」？（不會刪除電腦裡的檔案）</span>
                    <div className="lad-sb-confirm-actions">
                      <button
                        type="button"
                        className="lad-btn lad-sb-btn-sm"
                        onClick={() => setConfirmRemoveProjectId(null)}
                      >
                        保留
                      </button>
                      <button
                        type="button"
                        className="lad-btn lad-btn-danger lad-sb-btn-sm"
                        onClick={() => void handleConfirmRemoveProject(project.id)}
                      >
                        確認移除
                      </button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {selectedProject && (selectedGitStatus?.isGitRepo ?? selectedProject.isGitRepo) && (
        <details className="lad-sb-advanced">
          <summary>
            進階：安全分身管理{nonMainWorktrees.length > 0 ? `（${nonMainWorktrees.length}）` : ''}
          </summary>
          <div className="lad-sb-advanced-body">
            <p className="lad-help">
              安全分身會獨立出一份工作複本，讓助手安心實驗而不直接改動你的原本檔案。
            </p>
            <div className="lad-wt-actions">
              <button
                type="button"
                className="lad-btn lad-sb-btn-sm"
                onClick={() => void handleCreateWorktree()}
                disabled={workingWorktreeOp}
              >
                建立安全分身
              </button>
              <button
                type="button"
                className="lad-btn lad-sb-btn-sm"
                onClick={() => void handleCleanupOrphans()}
                disabled={workingWorktreeOp}
              >
                清理閒置分身{orphanCount > 0 ? `（${orphanCount}）` : ''}
              </button>
              <button
                type="button"
                className="lad-btn lad-btn-ghost lad-sb-btn-sm"
                onClick={() => void onRefreshProjectGitStatus(selectedProject.id)}
              >
                更新狀態
              </button>
            </div>

            {selectedWorktrees.length === 0 ? (
              <div className="lad-help">目前沒有額外建立的安全分身。</div>
            ) : (
              <ul className="lad-sb-list">
                {selectedWorktrees.map((wt, idx) => {
                  const isConfirmingWt = confirmRemoveWorktreeId === wt.id;
                  return (
                    <li key={wt.id} className="lad-wt-item">
                      <div className="lad-wt-item-top">
                        <span className="lad-wt-name" title={`${wt.branch}\n${wt.path}`}>
                          {wt.isMain ? '原始資料夾' : `安全分身 #${idx}`}
                        </span>
                        {!wt.isMain && (
                          <button
                            type="button"
                            className="lad-btn lad-btn-ghost lad-sb-btn-icon"
                            onClick={() =>
                              setConfirmRemoveWorktreeId(isConfirmingWt ? null : wt.id)
                            }
                            disabled={workingWorktreeOp}
                          >
                            移除
                          </button>
                        )}
                      </div>
                      <div className="lad-sb-pills">
                        {wt.isMain && <span className="lad-sb-pill lad-sb-pill-info">主要</span>}
                        {wt.isOrphan && <span className="lad-sb-pill lad-sb-pill-warn">已閒置</span>}
                        {wt.isDirty && (
                          <span className="lad-sb-pill lad-sb-pill-warn">有未存改動</span>
                        )}
                      </div>
                      {isConfirmingWt && (
                        <div className="lad-sb-confirm-bar" role="alert">
                          <span>
                            確定移除這個安全分身？
                            {wt.isDirty ? '（裡面尚未保存的實驗改動將一併清除）' : ''}
                          </span>
                          <div className="lad-sb-confirm-actions">
                            <button
                              type="button"
                              className="lad-btn lad-sb-btn-sm"
                              onClick={() => setConfirmRemoveWorktreeId(null)}
                            >
                              取消
                            </button>
                            <button
                              type="button"
                              className="lad-btn lad-btn-danger lad-sb-btn-sm"
                              onClick={() => void handleConfirmRemoveWorktree(wt)}
                              disabled={workingWorktreeOp}
                            >
                              確認移除分身
                            </button>
                          </div>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </details>
      )}
    </section>
  );
}
