import { useState } from 'react';
import type {
  ApprovalActionType,
  ApprovalRequest,
  ApprovalScope,
  RiskLevel,
} from '@local-agent-desk/shared';
import './approval.css';

export interface ApprovalInlineCardProps {
  request: ApprovalRequest;
  resolving: boolean;
  onResolve: (
    requestId: string,
    decision: 'approve' | 'reject',
    options?: { scope?: ApprovalScope; reason?: string },
  ) => Promise<boolean>;
}

const RISK_META: Record<RiskLevel, { label: string; badgeClass: string }> = {
  low: { label: '低風險', badgeClass: 'lad-badge-info' },
  medium: { label: '中等風險', badgeClass: 'lad-badge-warn' },
  high: { label: '高風險', badgeClass: 'lad-badge-danger' },
  critical: { label: '極高風險', badgeClass: 'lad-badge-danger' },
};

const ACTION_TYPE_LABELS: Record<ApprovalActionType, string> = {
  file_write: '修改檔案',
  file_delete: '刪除檔案',
  shell_exec: '執行系統指令',
  git_write: '變更版本紀錄',
  network_access: '連線外部網路',
  tool_exec: '執行工具動作',
};

function canAutoApproveTurnSafeEdits(request: ApprovalRequest): boolean {
  // 嚴格安全紅線：僅限低風險且非 Shell / 非 Git 寫入 / 非刪除之檔案修改，且未觸及硬防線
  return (
    !request.dangerCheck.hardBlocked &&
    request.actionType === 'file_write' &&
    request.riskLevel === 'low'
  );
}

function getShortFileName(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : filePath;
}

function buildPlainHeading(request: ApprovalRequest): string {
  const primaryPath = request.targetPaths[0];
  const shortTarget = primaryPath ? getShortFileName(primaryPath) : null;
  const extraCount = request.targetPaths.length > 1 ? ` 等 ${request.targetPaths.length} 個檔案` : '';

  switch (request.actionType) {
    case 'file_write':
      return shortTarget ? `助手想修改 ${shortTarget}${extraCount}` : '助手想修改檔案';
    case 'file_delete':
      return shortTarget ? `助手想刪除 ${shortTarget}${extraCount}` : '助手想刪除檔案';
    case 'shell_exec':
      return '助手想執行一段系統指令';
    case 'git_write':
      return '助手想變更版本紀錄（Git）';
    case 'network_access':
      return '助手想存取外部網路';
    case 'tool_exec':
    default:
      return request.title || '助手想執行一項操作';
  }
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString('zh-TW', { hour12: false });
}

function getDiffLineClass(line: string): string {
  if (line.startsWith('@@')) return 'lad-ap-diff-hunk';
  if (line.startsWith('+') && !line.startsWith('+++')) return 'lad-ap-diff-add';
  if (line.startsWith('-') && !line.startsWith('---')) return 'lad-ap-diff-del';
  return '';
}

/**
 * 嵌在對話氣泡流中的互動確認卡片（ApprovalInlineCard）。
 * 預設以清楚白話呈現意圖與「同意執行／先不要」大按鈕，技術指令與 Diff 細節按需展開。
 */
export function ApprovalInlineCard({ request, resolving, onResolve }: ApprovalInlineCardProps) {
  const [reason, setReason] = useState('');

  const heading = buildPlainHeading(request);
  const riskMeta = RISK_META[request.riskLevel];
  const allowTurnSafeEdits = canAutoApproveTurnSafeEdits(request);
  const diffLines = request.diffPreview ? request.diffPreview.split(/\r?\n/) : [];
  const isHardBlocked = request.dangerCheck.hardBlocked;

  const handleDecision = async (decision: 'approve' | 'reject', scope?: ApprovalScope) => {
    const trimmed = reason.trim();
    const ok = await onResolve(request.id, decision, {
      ...(scope ? { scope } : {}),
      ...(trimmed ? { reason: trimmed } : {}),
    });
    if (ok) {
      setReason('');
    }
  };

  const reassureText = isHardBlocked
    ? '這個動作觸發了安全保護防線，系統禁止直接放行，請點「先不要」取消這個步驟。'
    : request.actionType === 'shell_exec' || request.actionType === 'file_delete'
      ? '已先留好存檔點，改壞隨時能復原；執行指令或刪除前，建議先點下方查看細節。'
      : '已先留好存檔點，改壞隨時能復原。';

  return (
    <div
      className={isHardBlocked ? 'lad-shield-card' : 'lad-inline-approval-card'}
      role="region"
      aria-label="操作確認卡片"
    >
      <div className="lad-ap-inline-head">
        <div className="lad-ap-inline-title-wrap">
          <span
            className={`lad-ap-inline-kicker ${isHardBlocked ? 'lad-ap-inline-kicker-danger' : ''}`}
          >
            <span
              className={`lad-dot ${isHardBlocked ? 'lad-dot-danger' : 'lad-dot-warn'}`}
              aria-hidden="true"
            />
            {isHardBlocked ? '安全保護已攔截高危操作' : '需要你的確認才能繼續'}
          </span>
          <h3 className="lad-ap-inline-title">{heading}</h3>
          {request.description && <p className="lad-ap-inline-sub">{request.description}</p>}
        </div>
        <span className={`lad-badge ${riskMeta.badgeClass}`}>{riskMeta.label}</span>
      </div>

      <p className="lad-ap-reassure">{reassureText}</p>

      <div className="lad-ap-inline-actions">
        <button
          type="button"
          className="lad-btn lad-btn-primary lad-btn-lg"
          onClick={() => void handleDecision('approve', 'once')}
          disabled={resolving || isHardBlocked}
        >
          {resolving ? '處理中…' : '同意執行'}
        </button>

        <button
          type="button"
          className="lad-btn lad-btn-lg"
          onClick={() => void handleDecision('reject')}
          disabled={resolving}
        >
          先不要
        </button>

        {allowTurnSafeEdits && (
          <button
            type="button"
            className="lad-btn lad-btn-ok lad-btn-lg"
            onClick={() => void handleDecision('approve', 'turn-safe-edits')}
            disabled={resolving}
            title="僅限本回合修改普通檔案，跑指令或刪檔仍然會先問你"
          >
            這輪改檔都直接做
          </button>
        )}
      </div>

      <details className="lad-ap-details">
        <summary>查看修改內容與細節</summary>
        <div className="lad-ap-details-body">
          <div className="lad-ap-meta-pills">
            <span className="lad-badge">動作類型：{ACTION_TYPE_LABELS[request.actionType]}</span>
            <span className="lad-badge">請求時間：{formatTime(request.requestedAt)}</span>
            {request.title && request.title !== heading && (
              <span className="lad-badge">{request.title}</span>
            )}
          </div>

          {request.dangerCheck.reasons.length > 0 && (
            <div className="lad-ap-block">
              <span className="lad-ap-block-label">安全檢查說明</span>
              <ul className="lad-ap-reasons">
                {request.dangerCheck.reasons.map((item, idx) => (
                  <li key={`${request.id}-reason-${idx}`}>{item}</li>
                ))}
              </ul>
            </div>
          )}

          {request.command && (
            <div className="lad-ap-block">
              <span className="lad-ap-block-label">預計執行的指令原文</span>
              <pre className="lad-ap-command">{request.command}</pre>
            </div>
          )}

          {request.targetPaths.length > 0 && (
            <div className="lad-ap-block">
              <span className="lad-ap-block-label">
                會影響的檔案路徑（{request.targetPaths.length}）
              </span>
              <ul className="lad-ap-path-list">
                {request.targetPaths.map((p) => (
                  <li key={p} className="lad-ap-path-item">
                    {p}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {diffLines.length > 0 && (
            <div className="lad-ap-block">
              <span className="lad-ap-block-label">修改內容預覽（{diffLines.length} 行）</span>
              <pre className="lad-ap-diff-pre">
                {diffLines.map((line, index) => (
                  <div
                    key={`${request.id}-diff-${index}`}
                    className={`lad-ap-diff-line ${getDiffLineClass(line)}`}
                  >
                    {line || ' '}
                  </div>
                ))}
              </pre>
            </div>
          )}

          <div className="lad-field">
            <label htmlFor={`lad-ap-inline-note-${request.id}`}>
              給這次決定的備註（選填，會保存在動作紀錄）
            </label>
            <input
              id={`lad-ap-inline-note-${request.id}`}
              className="lad-input"
              type="text"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="例如：只需要改這一段，或先不要動這個檔案"
              disabled={resolving}
              autoComplete="off"
            />
          </div>
        </div>
      </details>
    </div>
  );
}
