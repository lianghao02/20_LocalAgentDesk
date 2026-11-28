import { useEffect, useMemo, useRef } from 'react';
import type { TerminalLogLine } from '../../state/desk-types.js';

export interface TerminalDrawerProps {
  lines: TerminalLogLine[];
  selectedThreadId: string | null;
  open: boolean;
  onClose: () => void;
  onClear: () => void;
}

function formatTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString('zh-TW', { hour12: false });
}

/**
 * 按需展開的終端畫面抽屜。
 * 平時完全收合不佔空間，僅在使用者點選輸入框工具列「終端畫面」時顯示。
 */
export function TerminalDrawer({
  lines,
  selectedThreadId,
  open,
  onClose,
  onClear,
}: TerminalDrawerProps) {
  const bodyRef = useRef<HTMLDivElement | null>(null);

  const visibleLines = useMemo(
    () =>
      selectedThreadId
        ? lines.filter((line) => line.threadId === selectedThreadId)
        : lines,
    [lines, selectedThreadId],
  );

  useEffect(() => {
    if (!open || !bodyRef.current) return;
    bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
  }, [open, visibleLines.length]);

  if (!open) {
    return null;
  }

  return (
    <section className="lad-term-drawer" aria-label="終端畫面輸出">
      <div className="lad-term-bar">
        <div className="lad-term-bar-left">
          <span>終端畫面</span>
          <span className="lad-badge">{visibleLines.length} 筆輸出</span>
        </div>

        <div className="lad-term-bar-actions">
          <button
            type="button"
            className="lad-btn lad-btn-ghost lad-chat-btn-sm"
            onClick={onClear}
            disabled={visibleLines.length === 0}
          >
            清空
          </button>
          <button
            type="button"
            className="lad-btn lad-btn-ghost lad-chat-btn-sm"
            onClick={onClose}
          >
            收合
          </button>
        </div>
      </div>

      <div ref={bodyRef} className="lad-term-body" role="log" aria-live="polite">
        {visibleLines.length === 0 ? (
          <div className="lad-help">
            目前還沒有指令輸出。當你同意助手執行指令後，執行畫面會即時顯示在這裡。
          </div>
        ) : (
          visibleLines.map((line) => (
            <div key={line.id} className="lad-term-line">
              <div className="lad-term-line-meta">
                <span>{formatTime(line.timestamp)}</span>
                <span
                  className={
                    line.stream === 'stderr'
                      ? 'lad-term-stream-stderr'
                      : 'lad-term-stream-stdout'
                  }
                >
                  {line.stream === 'stderr' ? '錯誤輸出' : '標準輸出'}
                </span>
                {line.command && <span>$ {line.command}</span>}
                {line.exitCode !== undefined && line.exitCode !== null && (
                  <span
                    className={`lad-badge ${
                      line.exitCode === 0 ? 'lad-badge-ok' : 'lad-badge-danger'
                    }`}
                  >
                    結束碼 {line.exitCode}
                  </span>
                )}
              </div>
              <pre
                className={`lad-term-chunk ${
                  line.stream === 'stderr' ? 'lad-term-chunk-stderr' : ''
                }`}
              >
                {line.chunk}
              </pre>
            </div>
          ))
        )}
      </div>
    </section>
  );
}
