import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type {
  AuditActor,
  AuditDecision,
  AuditEventCategory,
  AuditLogEntry,
  AuditQueryFilter,
  AuditSeverity,
  ProviderId,
} from '@local-agent-desk/shared';
import './audit.css';

export interface AuditLogPanelProps {
  /** 動作紀錄項目清單 */
  entries: AuditLogEntry[];
  /** 符合篩選條件的總筆數 */
  total: number;
  /** 目前套用的查詢條件 */
  filter: AuditQueryFilter;
  /** 目前選取的對話 ID（供「只看目前這個對話」篩選） */
  selectedThreadId: string | null;
  /** 是否正在讀取動作紀錄 */
  loading: boolean;
  /** 查詢或重新載入動作紀錄 */
  onLoadAuditLogs: (filter?: AuditQueryFilter) => Promise<void> | void;
}

const CATEGORY_OPTIONS: ReadonlyArray<{ value: '' | AuditEventCategory; label: string }> = [
  { value: '', label: '全部' },
  { value: 'security', label: '安全攔截' },
  { value: 'approval', label: '人工確認' },
  { value: 'turn', label: '對話' },
  { value: 'git', label: '檔案與還原' },
  { value: 'project', label: '資料夾' },
  { value: 'handoff', label: '換人接手' },
  { value: 'thread', label: '對話室' },
  { value: 'tool', label: '工具動作' },
  { value: 'system', label: '系統' },
];

const DECISION_OPTIONS: ReadonlyArray<{ value: '' | AuditDecision; label: string }> = [
  { value: '', label: '全部' },
  { value: 'approved', label: '已同意' },
  { value: 'rejected', label: '已拒絕' },
  { value: 'blocked', label: '已攔截' },
  { value: 'allowed', label: '已放行' },
];

const CATEGORY_LABELS: Record<AuditEventCategory, string> = {
  security: '安全攔截',
  approval: '人工確認',
  turn: '對話',
  git: '檔案與還原',
  project: '資料夾',
  thread: '對話室',
  handoff: '換人接手',
  tool: '工具動作',
  system: '系統',
};

const SEVERITY_META: Record<AuditSeverity, { label: string; badgeClass: string }> = {
  info: { label: '一般', badgeClass: 'lad-badge-info' },
  warn: { label: '提醒', badgeClass: 'lad-badge-warn' },
  error: { label: '異常', badgeClass: 'lad-badge-danger' },
  critical: { label: '高風險', badgeClass: 'lad-badge-danger' },
};

const DECISION_META: Record<AuditDecision, { label: string; badgeClass: string }> = {
  approved: { label: '已同意', badgeClass: 'lad-badge-ok' },
  rejected: { label: '已拒絕', badgeClass: 'lad-badge-warn' },
  blocked: { label: '已攔截', badgeClass: 'lad-badge-danger' },
  allowed: { label: '已放行', badgeClass: 'lad-badge-info' },
};

const ACTOR_LABELS: Record<AuditActor, string> = {
  user: '你',
  'policy-guard': '安全守護',
  system: '系統',
  agent: 'AI 助手',
};

const ASSISTANT_NAMES: Record<ProviderId, string> = {
  codex: 'Codex 助手',
  agy: 'Antigravity 助手',
  gemini: 'Gemini 助手',
  mock: '離線練習助手',
};

function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }
  return date.toLocaleString('zh-TW', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function hasEntryDetails(entry: AuditLogEntry): boolean {
  const hasMetadata = entry.metadata != null && Object.keys(entry.metadata).length > 0;
  return Boolean(
    entry.action ||
      entry.command ||
      (entry.targetPaths && entry.targetPaths.length > 0) ||
      hasMetadata ||
      entry.threadId ||
      entry.turnId ||
      entry.projectId,
  );
}

/**
 * 右側滑出抽屜「動作紀錄」面板。
 * 以白話標籤呈現所有本機安全與操作紀錄，指令原文與路徑細節按需展開。
 */
export function AuditLogPanel({
  entries,
  total,
  filter,
  selectedThreadId,
  loading,
  onLoadAuditLogs,
}: AuditLogPanelProps) {
  const [category, setCategory] = useState<'' | AuditEventCategory>(filter.category ?? '');
  const [decision, setDecision] = useState<'' | AuditDecision>(filter.decision ?? '');
  const [searchText, setSearchText] = useState<string>(filter.search ?? '');
  const [onlyCurrentThread, setOnlyCurrentThread] = useState<boolean>(
    Boolean(filter.threadId && selectedThreadId && filter.threadId === selectedThreadId),
  );
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});

  const searchDirtyRef = useRef<boolean>(false);
  const currentLimit = filter.limit ?? 100;

  const buildFilter = (overrides?: {
    category?: '' | AuditEventCategory;
    decision?: '' | AuditDecision;
    search?: string;
    onlyCurrentThread?: boolean;
    limit?: number;
  }): AuditQueryFilter => {
    const nextCategory = overrides?.category !== undefined ? overrides.category : category;
    const nextDecision = overrides?.decision !== undefined ? overrides.decision : decision;
    const nextSearch = (overrides?.search !== undefined ? overrides.search : searchText).trim();
    const nextOnlyThread =
      overrides?.onlyCurrentThread !== undefined ? overrides.onlyCurrentThread : onlyCurrentThread;
    const nextLimit = overrides?.limit ?? currentLimit;

    return {
      ...(nextCategory ? { category: nextCategory } : {}),
      ...(nextDecision ? { decision: nextDecision } : {}),
      ...(nextSearch ? { search: nextSearch } : {}),
      ...(nextOnlyThread && selectedThreadId ? { threadId: selectedThreadId } : {}),
      limit: nextLimit,
      offset: 0,
    };
  };

  // 當切換對話且已勾選「只看目前這個對話」時，自動依新對話重新篩選
  useEffect(() => {
    if (!onlyCurrentThread) {
      return;
    }
    if (!selectedThreadId) {
      setOnlyCurrentThread(false);
      void onLoadAuditLogs(buildFilter({ onlyCurrentThread: false }));
      return;
    }
    if (filter.threadId !== selectedThreadId) {
      void onLoadAuditLogs(buildFilter({ onlyCurrentThread: true }));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedThreadId]);

  // 關鍵字輸入防抖查詢
  useEffect(() => {
    if (!searchDirtyRef.current) {
      return;
    }
    const timer = window.setTimeout(() => {
      searchDirtyRef.current = false;
      void onLoadAuditLogs(buildFilter({ search: searchText }));
    }, 260);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchText]);

  const sortedEntries = useMemo(
    () =>
      [...entries].sort((a, b) => {
        const timeA = Date.parse(a.timestamp);
        const timeB = Date.parse(b.timestamp);
        if (!Number.isNaN(timeA) && !Number.isNaN(timeB)) {
          return timeB - timeA;
        }
        return b.timestamp.localeCompare(a.timestamp);
      }),
    [entries],
  );

  const handleCategoryChange = (next: '' | AuditEventCategory) => {
    setCategory(next);
    void onLoadAuditLogs(buildFilter({ category: next }));
  };

  const handleDecisionChange = (next: '' | AuditDecision) => {
    setDecision(next);
    void onLoadAuditLogs(buildFilter({ decision: next }));
  };

  const handleOnlyThreadChange = (checked: boolean) => {
    setOnlyCurrentThread(checked);
    void onLoadAuditLogs(buildFilter({ onlyCurrentThread: checked }));
  };

  const handleSearchSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    searchDirtyRef.current = false;
    void onLoadAuditLogs(buildFilter({ search: searchText }));
  };

  const handleReload = () => {
    searchDirtyRef.current = false;
    void onLoadAuditLogs(buildFilter());
  };

  const handleResetFilters = () => {
    searchDirtyRef.current = false;
    setCategory('');
    setDecision('');
    setSearchText('');
    setOnlyCurrentThread(false);
    void onLoadAuditLogs({ limit: 100, offset: 0 });
  };

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const hasActiveFilter = Boolean(category || decision || searchText.trim() || onlyCurrentThread);

  return (
    <div className="lad-audit-root">
      {/* 篩選控制列 */}
      <form className="lad-audit-controls" onSubmit={handleSearchSubmit} aria-label="動作紀錄篩選">
        <div className="lad-audit-grid">
          <div className="lad-audit-field">
            <label htmlFor="lad-audit-category" className="lad-audit-label">
              紀錄分類
            </label>
            <select
              id="lad-audit-category"
              className="lad-select lad-audit-select"
              value={category}
              onChange={(event) =>
                handleCategoryChange(event.target.value as '' | AuditEventCategory)
              }
            >
              {CATEGORY_OPTIONS.map((opt) => (
                <option key={opt.value || 'all'} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="lad-audit-field">
            <label htmlFor="lad-audit-decision" className="lad-audit-label">
              處理結果
            </label>
            <select
              id="lad-audit-decision"
              className="lad-select lad-audit-select"
              value={decision}
              onChange={(event) => handleDecisionChange(event.target.value as '' | AuditDecision)}
            >
              {DECISION_OPTIONS.map((opt) => (
                <option key={opt.value || 'all'} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="lad-audit-search-row">
          <input
            type="search"
            className="lad-input lad-audit-search-input"
            value={searchText}
            onChange={(event) => {
              searchDirtyRef.current = true;
              setSearchText(event.target.value);
            }}
            placeholder="搜尋摘要、檔名或指令關鍵字"
            aria-label="搜尋動作紀錄關鍵字"
          />
          <button type="submit" className="lad-btn lad-audit-btn-sm" disabled={loading}>
            搜尋
          </button>
        </div>

        <div className="lad-audit-footer-row">
          <label
            className={`lad-audit-checkbox ${!selectedThreadId ? 'lad-audit-checkbox-disabled' : ''}`}
          >
            <input
              type="checkbox"
              checked={onlyCurrentThread && Boolean(selectedThreadId)}
              onChange={(event) => handleOnlyThreadChange(event.target.checked)}
              disabled={!selectedThreadId}
            />
            <span>{selectedThreadId ? '只看目前這個對話' : '只看目前對話（尚未選取）'}</span>
          </label>

          <div className="lad-audit-actions">
            <span className="lad-badge" aria-live="polite">
              共 {total} 筆
            </span>
            {hasActiveFilter && (
              <button
                type="button"
                className="lad-btn lad-btn-ghost lad-audit-btn-sm"
                onClick={handleResetFilters}
                disabled={loading}
              >
                清除條件
              </button>
            )}
            <button
              type="button"
              className="lad-btn lad-audit-btn-sm"
              onClick={handleReload}
              disabled={loading}
            >
              {loading ? '載入中…' : '重新載入'}
            </button>
          </div>
        </div>
      </form>

      {/* 動作紀錄列表（時間倒序） */}
      {sortedEntries.length === 0 ? (
        <div className="lad-card lad-empty">
          {loading
            ? '正在讀取動作紀錄…'
            : hasActiveFilter
              ? '目前的篩選條件下沒有找到相關紀錄。'
              : '目前還沒有任何動作紀錄。'}
        </div>
      ) : (
        <div className="lad-audit-list" role="list" aria-label="動作紀錄清單">
          {sortedEntries.map((entry) => {
            const severityMeta = SEVERITY_META[entry.severity];
            const decisionMeta = entry.decision ? DECISION_META[entry.decision] : null;
            const expanded = Boolean(expandedIds[entry.id]);
            const canExpand = hasEntryDetails(entry);
            const itemBorderClass =
              entry.severity === 'critical' || entry.severity === 'error'
                ? 'lad-audit-item-critical'
                : entry.severity === 'warn'
                  ? 'lad-audit-item-warn'
                  : '';

            return (
              <article
                key={entry.id}
                role="listitem"
                className={`lad-audit-item ${itemBorderClass}`}
              >
                <div className="lad-audit-item-top">
                  <div className="lad-audit-badges">
                    <span className={`lad-badge ${severityMeta.badgeClass}`}>
                      {severityMeta.label}
                    </span>
                    <span className="lad-badge">{CATEGORY_LABELS[entry.category]}</span>
                    {decisionMeta && (
                      <span className={`lad-badge ${decisionMeta.badgeClass}`}>
                        {decisionMeta.label}
                      </span>
                    )}
                  </div>
                  <time className="lad-audit-time" dateTime={entry.timestamp}>
                    {formatDateTime(entry.timestamp)}
                  </time>
                </div>

                <div className="lad-audit-meta-line">
                  <span>執行者：{ACTOR_LABELS[entry.actor]}</span>
                  {entry.provider && <span>· {ASSISTANT_NAMES[entry.provider]}</span>}
                </div>

                <p className="lad-audit-summary">{entry.summary}</p>

                {canExpand && (
                  <>
                    <button
                      type="button"
                      className="lad-btn lad-btn-ghost lad-audit-detail-toggle"
                      onClick={() => toggleExpand(entry.id)}
                      aria-expanded={expanded}
                    >
                      {expanded ? '收合詳細內容 ▲' : '查看詳細內容 ▼'}
                    </button>

                    {expanded && (
                      <div className="lad-audit-detail-box">
                        <div className="lad-audit-detail-section">
                          <span className="lad-audit-detail-heading">事件代碼</span>
                          <div className="lad-audit-meta-inline">
                            <span>{entry.action}</span>
                          </div>
                        </div>

                        {entry.command && (
                          <div className="lad-audit-detail-section">
                            <span className="lad-audit-detail-heading">指令原文</span>
                            <pre className="lad-audit-code-block">{entry.command}</pre>
                          </div>
                        )}

                        {entry.targetPaths && entry.targetPaths.length > 0 && (
                          <div className="lad-audit-detail-section">
                            <span className="lad-audit-detail-heading">
                              涉及路徑（{entry.targetPaths.length}）
                            </span>
                            <ul className="lad-audit-path-list">
                              {entry.targetPaths.map((targetPath, index) => (
                                <li key={`${entry.id}-path-${index}`}>{targetPath}</li>
                              ))}
                            </ul>
                          </div>
                        )}

                        {(entry.projectId || entry.threadId || entry.turnId) && (
                          <div className="lad-audit-detail-section">
                            <span className="lad-audit-detail-heading">關聯編號</span>
                            <div className="lad-audit-meta-inline">
                              {entry.projectId && <span>資料夾：{entry.projectId}</span>}
                              {entry.threadId && <span>對話：{entry.threadId}</span>}
                              {entry.turnId && <span>回合：{entry.turnId}</span>}
                            </div>
                          </div>
                        )}

                        {entry.metadata && Object.keys(entry.metadata).length > 0 && (
                          <div className="lad-audit-detail-section">
                            <span className="lad-audit-detail-heading">附加中繼資料</span>
                            <pre className="lad-audit-code-block">
                              {JSON.stringify(entry.metadata, null, 2)}
                            </pre>
                          </div>
                        )}
                      </div>
                    )}
                  </>
                )}
              </article>
            );
          })}
        </div>
      )}

      {entries.length < total && (
        <div className="lad-audit-load-more">
          <button
            type="button"
            className="lad-btn lad-audit-btn-sm"
            onClick={() => void onLoadAuditLogs(buildFilter({ limit: currentLimit + 100 }))}
            disabled={loading}
          >
            {loading ? '載入中…' : `載入更多紀錄（已顯示 ${entries.length} / ${total} 筆）`}
          </button>
        </div>
      )}
    </div>
  );
}
