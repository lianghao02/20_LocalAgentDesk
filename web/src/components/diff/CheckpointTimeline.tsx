import { useEffect, useMemo, useState } from 'react';
import type {
  CheckpointInfo,
  ProjectWhitelistEntry,
  RepoGitStatus,
  Thread,
} from '@local-agent-desk/shared';
import './diff.css';

export interface CheckpointTimelineProps {
  /** 目前選取的白名單資料夾 */
  selectedProject: ProjectWhitelistEntry | null;
  /** 目前資料夾的 Git 狀態（一般資料夾時顯示降級說明） */
  gitStatus?: RepoGitStatus | null;
  /** 目前選取的對話 */
  selectedThread: Thread | null;
  /** 當前對話的所有時光機存檔點 */
  checkpoints: CheckpointInfo[];
  /** 目前「修改內容」分頁正在比較的存檔點 Ref */
  activeDiffBaseRef?: string;
  /** 是否正在執行復原／回溯作業 */
  restoringGit: boolean;
  /** 查看這個存檔點改了什麼（切換到修改內容分頁並對照該存檔點） */
  onInspectCheckpointDiff: (checkpoint: CheckpointInfo) => Promise<void> | void;
  /** 將工作區檔案恢復到指定存檔點 */
  onRestoreCheckpoint: (checkpointId: string) => Promise<boolean> | void;
}

function formatTimeHM(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toLocaleTimeString('zh-TW', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function formatFullDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toLocaleString('zh-TW', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

/**
 * 右側滑出抽屜「時光機」面板。
 * 以白話方式列出每輪自動留下的存檔點，支援查看改動與一鍵安全回到過去狀態。
 */
export function CheckpointTimeline({
  selectedProject,
  gitStatus,
  selectedThread,
  checkpoints,
  activeDiffBaseRef,
  restoringGit,
  onInspectCheckpointDiff,
  onRestoreCheckpoint,
}: CheckpointTimelineProps) {
  const [confirmingCheckpointId, setConfirmingCheckpointId] = useState<string | null>(null);
  const [expandedTechIds, setExpandedTechIds] = useState<Record<string, boolean>>({});

  const sortedCheckpoints = useMemo(
    () => [...checkpoints].sort((a, b) => b.turnNumber - a.turnNumber),
    [checkpoints],
  );

  // 切換對話時收合確認條與展開狀態
  useEffect(() => {
    setConfirmingCheckpointId(null);
    setExpandedTechIds({});
  }, [selectedThread?.id]);

  const isNotGitRepo =
    (gitStatus != null && !gitStatus.isGitRepo) ||
    (gitStatus == null && selectedProject != null && !selectedProject.isGitRepo);

  if (!selectedThread) {
    return (
      <div className="lad-empty">
        還沒選擇對話，請先從左邊開啟或挑一個對話就能使用時光機。
      </div>
    );
  }

  if (isNotGitRepo) {
    return (
      <div className="lad-cp-root">
        <div className="lad-git-degraded" role="status">
          <h3 className="lad-git-degraded-title">一般資料夾模式</h3>
          <p className="lad-git-degraded-desc">
            {gitStatus?.warningMessage ??
              '這個資料夾沒有開啟版本記錄功能，暫時無法自動建立時光機存檔點與一鍵回溯；對話與安全防護功能不受影響。'}
          </p>
        </div>
      </div>
    );
  }

  const handleConfirmRestore = async (checkpointId: string) => {
    const ok = await onRestoreCheckpoint(checkpointId);
    if (ok !== false) {
      setConfirmingCheckpointId(null);
    }
  };

  const toggleTechInfo = (id: string) => {
    setExpandedTechIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <div className="lad-cp-root">
      <div className="lad-cp-header-card">
        <div className="lad-cp-header-top">
          <strong style={{ fontSize: 13 }}>時光機存檔點</strong>
          <span className="lad-badge">共 {sortedCheckpoints.length} 個存檔點</span>
        </div>
        <p className="lad-help">
          助手每完成一輪工作都會自動留存一個存檔點，改壞隨時可以安心回到前面這一步，不會影響原本的專案歷史紀錄。
        </p>
      </div>

      {sortedCheckpoints.length === 0 ? (
        <div className="lad-card lad-empty">
          這段對話目前還沒有存檔點。等助手完成第一輪修改後，系統就會自動幫你記下。
        </div>
      ) : (
        <div className="lad-cp-list" role="list" aria-label="時光機存檔點清單">
          {sortedCheckpoints.map((cp) => {
            const isActiveBase = activeDiffBaseRef === cp.refName;
            const isConfirming = confirmingCheckpointId === cp.id;
            const showTech = Boolean(expandedTechIds[cp.id]);

            return (
              <article
                key={cp.id}
                role="listitem"
                className={`lad-cp-card ${isActiveBase ? 'lad-cp-card-active' : ''}`}
              >
                <div className="lad-cp-headline">
                  <span className="lad-cp-title" title={formatFullDateTime(cp.createdAt)}>
                    第 {cp.turnNumber} 輪存檔點 · {formatTimeHM(cp.createdAt)} · 改動{' '}
                    {cp.changedFilesCount} 個檔案
                  </span>
                  {isActiveBase && <span className="lad-badge lad-badge-ok">比較中</span>}
                </div>

                <p className="lad-cp-summary">{cp.summary || '（這一步沒有附帶摘要說明）'}</p>

                <div className="lad-cp-actions">
                  <button
                    type="button"
                    className="lad-btn lad-diff-btn-sm"
                    onClick={() => void onInspectCheckpointDiff(cp)}
                    disabled={restoringGit}
                  >
                    看這一步改了什麼
                  </button>
                  <button
                    type="button"
                    className="lad-btn lad-btn-danger lad-diff-btn-sm"
                    onClick={() =>
                      setConfirmingCheckpointId((prev) => (prev === cp.id ? null : cp.id))
                    }
                    disabled={restoringGit}
                  >
                    回到這一步
                  </button>
                </div>

                {/* 技術編號預設折疊，不干擾一般閱讀 */}
                <button
                  type="button"
                  className="lad-btn lad-btn-ghost lad-cp-tech-toggle"
                  onClick={() => toggleTechInfo(cp.id)}
                  aria-expanded={showTech}
                >
                  {showTech ? '收合技術編號 ▲' : '技術編號 ▼'}
                </button>

                {showTech && (
                  <div className="lad-cp-ref-box">
                    <span>建立時間：{formatFullDateTime(cp.createdAt)}</span>
                    <span>隱藏 Ref：{cp.refName}</span>
                    <span>快照雜湊：{cp.commitHash.slice(0, 12)}</span>
                  </div>
                )}

                {/* 內嵌白話二次確認條 */}
                {isConfirming && (
                  <div
                    className="lad-inline-confirm"
                    role="alertdialog"
                    aria-label={`確認回到第 ${cp.turnNumber} 輪存檔點`}
                  >
                    <p className="lad-inline-confirm-title">
                      確定要回到第 {cp.turnNumber} 輪存檔點嗎？
                    </p>
                    <p className="lad-inline-confirm-desc">
                      會把目前工作區的檔案恢復成這一步的狀態（之後尚未保存的修改會被覆蓋），原本的主專案紀錄不會受影響。
                    </p>
                    <div className="lad-inline-confirm-actions">
                      <button
                        type="button"
                        className="lad-btn lad-btn-danger lad-btn-lg"
                        onClick={() => void handleConfirmRestore(cp.id)}
                        disabled={restoringGit}
                      >
                        {restoringGit ? '正在恢復中…' : '確認回到這一步'}
                      </button>
                      <button
                        type="button"
                        className="lad-btn lad-btn-lg"
                        onClick={() => setConfirmingCheckpointId(null)}
                        disabled={restoringGit}
                      >
                        先不要
                      </button>
                    </div>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
