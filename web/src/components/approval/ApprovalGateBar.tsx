import { useMemo } from 'react';
import type { Thread } from '@local-agent-desk/shared';
import type { DeskActions, DeskState } from '../../state/desk-types.js';
import './approval.css';

export interface ApprovalGateBarProps {
  state: DeskState;
  actions: DeskActions;
  selectedThread?: Thread | null;
}

/**
 * 頂部「其他對話待確認」輕柔提示條（ApprovalGateBar）。
 * 當前對話的待確認項目已直接嵌在對話流底部的 ApprovalInlineCard 呈現，避免上下重複干擾；
 * 本元件僅在其他對話也有等待確認項目時顯示單行引導與「前往查看」按鈕。
 */
export function ApprovalGateBar({ state, actions, selectedThread }: ApprovalGateBarProps) {
  const activeThreadId =
    selectedThread !== undefined ? (selectedThread?.id ?? null) : state.selectedThreadId;

  const otherThreadPending = useMemo(
    () =>
      state.pendingApprovals.filter(
        (item) => item.status === 'pending' && item.threadId !== activeThreadId,
      ),
    [state.pendingApprovals, activeThreadId],
  );

  if (otherThreadPending.length === 0) {
    return null;
  }

  const firstOther = otherThreadPending[0];
  const otherThread = state.threads.find((t) => t.id === firstOther.threadId);

  return (
    <div className="lad-ap-other-bar" role="status" aria-live="polite">
      <span className="lad-ap-other-text">
        <span className="lad-dot lad-dot-warn" aria-hidden="true" />
        <span>
          另一個對話正在等你確認（共 {otherThreadPending.length} 項）
          {otherThread ? `：${otherThread.title}` : ''}
        </span>
      </span>

      <button
        type="button"
        className="lad-btn lad-btn-pill"
        onClick={() => void actions.selectThread(firstOther.threadId)}
      >
        前往查看
      </button>
    </div>
  );
}
