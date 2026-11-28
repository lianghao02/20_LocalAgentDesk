import { useEffect, useMemo, useState } from 'react';
import type {
  CheckpointInfo,
  FileChangeStatus,
  FileDiffSummary,
  InlineDiffResult,
  ProjectWhitelistEntry,
  RepoGitStatus,
  Thread,
} from '@local-agent-desk/shared';
import './diff.css';

export interface DiffInspectorProps {
  /** 目前選取的白名單資料夾 */
  selectedProject: ProjectWhitelistEntry | null;
  /** 目前資料夾的 Git 狀態（一般資料夾時顯示明確降級提示） */
  gitStatus?: RepoGitStatus | null;
  /** 目前選取的對話 */
  selectedThread: Thread | null;
  /** 當前對話的所有時光機存檔點（供比較對象下拉選單使用） */
  checkpoints: CheckpointInfo[];
  /** 目前比較基準下的改動檔案清單 */
  diffFiles: FileDiffSummary[];
  /** 目前比較基準 Ref（HEAD 或隱藏存檔點 Ref） */
  diffBaseRef: string;
  /** 目前選中的檔案路徑 */
  selectedFilePath: string | null;
  /** 目前選中檔案的逐行差異內容 */
  selectedInlineDiff: InlineDiffResult | null;
  /** 是否正在讀取修改內容 */
  loadingDiff: boolean;
  /** 是否正在執行復原或回溯作業 */
  restoringGit: boolean;
  /** 重新整理變更清單或切換比較對象 */
  onRefreshDiff: (baseRef?: string) => Promise<void> | void;
  /** 點選檔案以讀取逐行差異 */
  onSelectFile: (filePath: string | null, baseRef?: string) => Promise<void> | void;
  /** 復原單一檔案 */
  onRestoreFile: (filePath: string, checkpointId?: string) => Promise<boolean> | void;
}

const FILE_STATUS_META: Record<FileChangeStatus, { label: string; className: string }> = {
  added: { label: '新增', className: 'lad-diff-status-added' },
  modified: { label: '修改', className: 'lad-diff-status-modified' },
  deleted: { label: '刪除', className: 'lad-diff-status-deleted' },
  renamed: { label: '改名', className: 'lad-diff-status-renamed' },
  untracked: { label: '新檔案', className: 'lad-diff-status-untracked' },
  conflicted: { label: '衝突', className: 'lad-diff-status-conflicted' },
};

function formatTimeHM(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return '';
  }
  return date.toLocaleTimeString('zh-TW', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

/**
 * 右側滑出抽屜「修改內容」面板。
 * 以白話方式呈現改動檔案清單、逐行紅綠差異與內嵌確認的單檔復原。
 */
export function DiffInspector({
  selectedProject,
  gitStatus,
  selectedThread,
  checkpoints,
  diffFiles,
  diffBaseRef,
  selectedFilePath,
  selectedInlineDiff,
  loadingDiff,
  restoringGit,
  onRefreshDiff,
  onSelectFile,
  onRestoreFile,
}: DiffInspectorProps) {
  const [confirmingRestorePath, setConfirmingRestorePath] = useState<string | null>(null);

  const sortedCheckpoints = useMemo(
    () => [...checkpoints].sort((a, b) => b.turnNumber - a.turnNumber),
    [checkpoints],
  );

  const activeCheckpoint = useMemo(
    () => sortedCheckpoints.find((cp) => cp.refName === diffBaseRef) ?? null,
    [sortedCheckpoints, diffBaseRef],
  );

  const totals = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const file of diffFiles) {
      additions += file.additions;
      deletions += file.deletions;
    }
    return { additions, deletions };
  }, [diffFiles]);

  // 切換檔案、比較對象或對話時收合確認條，防止誤操作
  useEffect(() => {
    setConfirmingRestorePath(null);
  }, [selectedFilePath, diffBaseRef, selectedThread?.id]);

  const isNotGitRepo =
    (gitStatus != null && !gitStatus.isGitRepo) ||
    (gitStatus == null && selectedProject != null && !selectedProject.isGitRepo);

  if (!selectedProject && !selectedThread) {
    return (
      <div className="lad-empty">
        還沒選擇資料夾或對話，請先從左邊挑一個就可以查看修改內容。
      </div>
    );
  }

  if (isNotGitRepo) {
    return (
      <div className="lad-diff-root">
        <div className="lad-git-degraded" role="status">
          <h3 className="lad-git-degraded-title">一般資料夾模式</h3>
          <p className="lad-git-degraded-desc">
            {gitStatus?.warningMessage ??
              '這個資料夾沒有開啟版本記錄功能，暫時沒辦法顯示逐行修改內容或復原單一檔案；聊天、人工確認與動作紀錄仍可正常使用。'}
          </p>
        </div>
      </div>
    );
  }

  const baseRefDisplayLabel = activeCheckpoint
    ? `第 ${activeCheckpoint.turnNumber} 輪存檔點`
    : '原本檔案';

  const hasCustomBaseRef =
    Boolean(diffBaseRef) &&
    diffBaseRef !== 'HEAD' &&
    !sortedCheckpoints.some((cp) => cp.refName === diffBaseRef);

  const handleBaseRefChange = (nextBaseRef: string) => {
    setConfirmingRestorePath(null);
    void onSelectFile(null);
    void onRefreshDiff(nextBaseRef);
  };

  const handleRefresh = () => {
    void onRefreshDiff(diffBaseRef);
    if (selectedFilePath) {
      void onSelectFile(selectedFilePath, diffBaseRef);
    }
  };

  const handleConfirmRestore = async (filePath: string) => {
    const result = await onRestoreFile(filePath, activeCheckpoint?.id);
    if (result !== false) {
      setConfirmingRestorePath(null);
    }
  };

  const selectedSummary =
    diffFiles.find((item) => item.filePath === selectedFilePath) ?? null;

  return (
    <div className="lad-diff-root">
      {/* 頂部白話摘要與比較對象工具列 */}
      <div className="lad-diff-toolbar">
        <div className="lad-diff-toolbar-top">
          <div className="lad-diff-summary-text">
            <span>共改動 {diffFiles.length} 個檔案</span>
            <span className="lad-help">
              （<span className="lad-diff-stat-add">+{totals.additions}</span> /{' '}
              <span className="lad-diff-stat-del">-{totals.deletions}</span>）
            </span>
          </div>
          <button
            type="button"
            className="lad-btn lad-diff-btn-sm"
            onClick={handleRefresh}
            disabled={loadingDiff || restoringGit}
          >
            {loadingDiff ? '整理中…' : '重新整理'}
          </button>
        </div>

        <div className="lad-diff-base-picker">
          <label htmlFor="lad-diff-base-select" className="lad-diff-base-label">
            比較對象
          </label>
          <select
            id="lad-diff-base-select"
            className="lad-select lad-diff-base-select"
            value={diffBaseRef || 'HEAD'}
            onChange={(event) => handleBaseRefChange(event.target.value)}
            disabled={loadingDiff || restoringGit}
          >
            <option value="HEAD">與原本檔案比較</option>
            {hasCustomBaseRef && <option value={diffBaseRef}>{`與指定存檔點比較（${diffBaseRef}）`}</option>}
            {sortedCheckpoints.map((cp) => {
              const timeStr = formatTimeHM(cp.createdAt);
              return (
                <option key={cp.id} value={cp.refName}>
                  {timeStr
                    ? `與第 ${cp.turnNumber} 輪存檔點比較（${timeStr}）`
                    : `與第 ${cp.turnNumber} 輪存檔點比較`}
                </option>
              );
            })}
          </select>
        </div>
      </div>

      {/* 改動檔案清單 */}
      <div className="lad-diff-section-title">
        <span>改動檔案清單</span>
        <span className="lad-help">點一下檔案看詳細差異</span>
      </div>

      {diffFiles.length === 0 ? (
        <div className="lad-card lad-empty">
          {loadingDiff
            ? '正在檢查檔案改動…'
            : `目前檔案和「${baseRefDisplayLabel}」完全一樣，沒有任何修改。`}
        </div>
      ) : (
        <div className="lad-diff-file-list" role="listbox" aria-label="改動檔案清單">
          {diffFiles.map((file) => {
            const meta = FILE_STATUS_META[file.status];
            const isSelected = file.filePath === selectedFilePath;
            const displayPath =
              file.status === 'renamed' && file.oldPath
                ? `${file.oldPath} → ${file.filePath}`
                : file.filePath;

            return (
              <button
                key={file.filePath}
                type="button"
                role="option"
                aria-selected={isSelected}
                className={`lad-diff-file-item ${isSelected ? 'lad-diff-file-item-active' : ''}`}
                onClick={() => void onSelectFile(file.filePath, diffBaseRef)}
                title={displayPath}
              >
                <span className="lad-diff-file-main">
                  <span className={`lad-diff-status-tag ${meta.className}`}>{meta.label}</span>
                  <span className="lad-diff-file-path">{displayPath}</span>
                </span>
                <span className="lad-diff-file-counts">
                  {file.isBinary ? (
                    <span className="lad-badge">非純文字</span>
                  ) : (
                    <>
                      <span className="lad-diff-stat-add">+{file.additions}</span>
                      <span className="lad-diff-stat-del">-{file.deletions}</span>
                    </>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* 逐行修改檢視器 */}
      {selectedFilePath && selectedInlineDiff && selectedInlineDiff.filePath === selectedFilePath ? (
        <div className="lad-diff-viewer">
          <div className="lad-diff-viewer-header">
            <div className="lad-diff-viewer-path">
              <span
                className={`lad-diff-status-tag ${FILE_STATUS_META[selectedInlineDiff.status].className}`}
              >
                {FILE_STATUS_META[selectedInlineDiff.status].label}
              </span>
              <span className="lad-diff-viewer-filename" title={selectedInlineDiff.filePath}>
                {selectedInlineDiff.status === 'renamed' && selectedInlineDiff.oldPath
                  ? `${selectedInlineDiff.oldPath} → ${selectedInlineDiff.filePath}`
                  : selectedInlineDiff.filePath}
              </span>
            </div>

            <div className="lad-diff-viewer-actions">
              {!selectedInlineDiff.isBinary && (
                <span className="lad-diff-file-counts">
                  <span className="lad-diff-stat-add">+{selectedInlineDiff.additions}</span>
                  <span className="lad-diff-stat-del">-{selectedInlineDiff.deletions}</span>
                </span>
              )}
              <button
                type="button"
                className="lad-btn lad-btn-danger lad-diff-btn-sm"
                onClick={() =>
                  setConfirmingRestorePath((prev) =>
                    prev === selectedInlineDiff.filePath ? null : selectedInlineDiff.filePath,
                  )
                }
                disabled={restoringGit || loadingDiff}
              >
                復原這個檔案
              </button>
            </div>
          </div>

          {/* 單檔復原內嵌白話二次確認 */}
          {confirmingRestorePath === selectedInlineDiff.filePath && (
            <div
              className="lad-inline-confirm lad-inline-confirm-embedded"
              role="alertdialog"
              aria-label="確認復原這個檔案"
            >
              <p className="lad-inline-confirm-title">確定要復原這個檔案嗎？</p>
              <p className="lad-inline-confirm-desc">
                會把這個檔案恢復成改動前的樣子（對照：{baseRefDisplayLabel}），目前的修改會被覆蓋。
                {selectedSummary?.status === 'untracked'
                  ? '（這是剛建立的新檔案，復原後將會依基準狀態移除。）'
                  : ''}
              </p>
              <div className="lad-inline-confirm-meta">檔案：{selectedInlineDiff.filePath}</div>
              <div className="lad-inline-confirm-actions">
                <button
                  type="button"
                  className="lad-btn lad-btn-danger lad-btn-lg"
                  onClick={() => void handleConfirmRestore(selectedInlineDiff.filePath)}
                  disabled={restoringGit}
                >
                  {restoringGit ? '正在復原…' : '確認復原這個檔案'}
                </button>
                <button
                  type="button"
                  className="lad-btn lad-btn-lg"
                  onClick={() => setConfirmingRestorePath(null)}
                  disabled={restoringGit}
                >
                  先不要
                </button>
              </div>
            </div>
          )}

          {selectedInlineDiff.truncated && (
            <div className="lad-diff-notice-warn" role="status">
              提醒：這個檔案改動內容較多，為維持畫面流暢，以下僅顯示部分內容。
            </div>
          )}

          {selectedInlineDiff.isBinary ? (
            <div className="lad-diff-binary-box">
              這個檔案不是純文字格式（例如圖片或壓縮檔），無法逐行顯示修改內容。
            </div>
          ) : selectedInlineDiff.hunks.length > 0 ? (
            <div className="lad-diff-table-wrap">
              <table className="lad-diff-table" aria-label={`${selectedInlineDiff.filePath} 逐行修改內容`}>
                <tbody>
                  {selectedInlineDiff.hunks.map((hunk, hunkIdx) => (
                    <DiffHunkRows
                      key={`${hunk.header}-${hunk.oldStart}-${hunk.newStart}-${hunkIdx}`}
                      hunkHeader={hunk.header}
                      lines={hunk.lines}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          ) : selectedInlineDiff.unifiedDiff.trim().length > 0 ? (
            <pre className="lad-diff-raw-pre">{selectedInlineDiff.unifiedDiff}</pre>
          ) : (
            <div className="lad-diff-binary-box">這個檔案目前沒有文字內容變動。</div>
          )}
        </div>
      ) : diffFiles.length > 0 ? (
        <div className="lad-card lad-empty">
          {loadingDiff && selectedFilePath
            ? `正在讀取 ${selectedFilePath} 的修改內容…`
            : '點一下上面的檔案名稱，就能在這裡查看修改前後的詳細差異。'}
        </div>
      ) : null}
    </div>
  );
}

interface DiffHunkRowsProps {
  hunkHeader: string;
  lines: InlineDiffResult['hunks'][number]['lines'];
}

function DiffHunkRows({ hunkHeader, lines }: DiffHunkRowsProps) {
  return (
    <>
      <tr className="lad-diff-hunk-row">
        <td colSpan={4}>{hunkHeader}</td>
      </tr>
      {lines.map((line, lineIdx) => {
        const sign =
          line.type === 'addition'
            ? '+'
            : line.type === 'deletion'
              ? '-'
              : line.type === 'header'
                ? '@'
                : ' ';
        return (
          <tr
            key={`${line.type}-${line.oldLineNumber ?? 'n'}-${line.newLineNumber ?? 'n'}-${lineIdx}`}
            className={`lad-diff-line-row lad-diff-line-${line.type}`}
          >
            <td className="lad-diff-line-num">{line.oldLineNumber ?? ''}</td>
            <td className="lad-diff-line-num">{line.newLineNumber ?? ''}</td>
            <td className="lad-diff-line-sign" aria-hidden="true">
              {sign}
            </td>
            <td className="lad-diff-line-code">{line.content}</td>
          </tr>
        );
      })}
    </>
  );
}
