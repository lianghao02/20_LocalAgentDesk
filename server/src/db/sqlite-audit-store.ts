import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type {
  AgentStreamEvent,
  ApprovalDecision,
  ApprovalRequest,
  ApprovalStatus,
  Attachment,
  AuditActor,
  AuditDecision,
  AuditEventCategory,
  AuditLogEntry,
  AuditQueryFilter,
  AuditSeverity,
  CheckpointInfo,
  DangerCheckResult,
  ManageableProviderId,
  ManagedPathRecord,
  ProjectWhitelistEntry,
  ProviderId,
  Thread,
  ThreadStatus,
  TokenUsage,
  Turn,
} from '@local-agent-desk/shared';
import type {
  AuditQueryResult,
  IAuditStore,
  ICliConfigStore,
  ThreadUpdatePatch,
  TurnUpdatePatch,
} from '../contracts.js';

type SqlRow = Record<string, unknown>;

function normalizeProjectKey(rootPath: string): string {
  const resolved = path.resolve(rootPath).replace(/\\/g, '/').replace(/\/+/g, '/');
  const trimmed =
    resolved.length > 1 && !/^[a-zA-Z]:\/$/.test(resolved) && resolved.endsWith('/')
      ? resolved.slice(0, -1)
      : resolved;
  return process.platform === 'win32' || /^[a-zA-Z]:\//.test(trimmed)
    ? trimmed.toLowerCase()
    : trimmed;
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asNullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value === 'bigint') {
    return Number(value);
  }
  return fallback;
}

function asOptionalNumber(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value === 'bigint') {
    return Number(value);
  }
  return undefined;
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || value.length === 0) {
    return fallback;
  }
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function parseOptionalJson<T>(value: unknown): T | undefined {
  if (typeof value !== 'string' || value.length === 0) {
    return undefined;
  }
  try {
    return JSON.parse(value) as T;
  } catch {
    return undefined;
  }
}

const DEFAULT_USAGE: TokenUsage = {
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
};

/**
 * 基於 Node.js 24 內建 `node:sqlite`（DatabaseSync）之本機持久化與稽核日誌儲存實作。
 */
export class SqliteAuditStore implements IAuditStore, ICliConfigStore {
  private readonly dbPath: string;
  private db: DatabaseSync | null = null;
  private initialized = false;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
  }

  private getDb(): DatabaseSync {
    if (!this.db) {
      this.init();
    }
    return this.db!;
  }

  init(): void {
    if (this.initialized && this.db) {
      return;
    }

    if (this.dbPath !== ':memory:') {
      const parentDir = path.dirname(path.resolve(this.dbPath));
      fs.mkdirSync(parentDir, { recursive: true });
    }

    this.db = new DatabaseSync(this.dbPath);

    // 啟用外鍵約束與合理鎖定逾時；檔案模式啟用 WAL 提升並發讀寫穩定度
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    if (this.dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        root_path TEXT NOT NULL,
        normalized_root_path TEXT NOT NULL UNIQUE,
        is_git_repo INTEGER NOT NULL,
        default_branch TEXT,
        added_at TEXT NOT NULL,
        last_opened_at TEXT,
        notes TEXT
      );

      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        provider TEXT NOT NULL,
        model_id TEXT,
        model_fallback_warning TEXT,
        approval_mode TEXT NOT NULL,
        worktree_path TEXT,
        worktree_branch TEXT,
        status TEXT NOT NULL,
        total_usage_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_turn_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_threads_project_id ON threads(project_id);
      CREATE INDEX IF NOT EXISTS idx_threads_status ON threads(status);
      CREATE INDEX IF NOT EXISTS idx_threads_updated_at ON threads(updated_at DESC);

      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        turn_number INTEGER NOT NULL,
        provider TEXT NOT NULL,
        model_id TEXT,
        prompt TEXT NOT NULL,
        attachments_json TEXT NOT NULL,
        assistant_text TEXT NOT NULL,
        thought_text TEXT,
        status TEXT NOT NULL,
        usage_json TEXT,
        checkpoint_ref TEXT,
        error_message TEXT,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        duration_ms INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_turns_thread_number ON turns(thread_id, turn_number ASC);

      CREATE TABLE IF NOT EXISTS stream_events (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        type TEXT NOT NULL,
        seq INTEGER NOT NULL,
        timestamp TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        UNIQUE(thread_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_stream_events_thread_seq ON stream_events(thread_id, seq ASC);

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        action_type TEXT NOT NULL,
        risk_level TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        command TEXT,
        target_paths_json TEXT NOT NULL,
        diff_preview TEXT,
        danger_check_json TEXT NOT NULL,
        status TEXT NOT NULL,
        requested_at TEXT NOT NULL,
        resolved_at TEXT,
        raw_request_json TEXT,
        decision_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_approvals_thread_status ON approvals(thread_id, status);
      CREATE INDEX IF NOT EXISTS idx_approvals_requested_at ON approvals(requested_at DESC);

      CREATE TABLE IF NOT EXISTS checkpoints (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL,
        turn_number INTEGER NOT NULL,
        ref_name TEXT NOT NULL,
        commit_hash TEXT NOT NULL,
        parent_hash TEXT,
        worktree_path TEXT NOT NULL,
        changed_files_count INTEGER NOT NULL,
        summary TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_checkpoints_thread_turn ON checkpoints(thread_id, turn_number ASC);

      CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        timestamp TEXT NOT NULL,
        category TEXT NOT NULL,
        action TEXT NOT NULL,
        severity TEXT NOT NULL,
        project_id TEXT,
        thread_id TEXT,
        turn_id TEXT,
        provider TEXT,
        actor TEXT NOT NULL,
        summary TEXT NOT NULL,
        target_paths_json TEXT,
        command TEXT,
        decision TEXT,
        metadata_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_audit_logs_timestamp ON audit_logs(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_logs_category ON audit_logs(category);
      CREATE INDEX IF NOT EXISTS idx_audit_logs_project ON audit_logs(project_id);
      CREATE INDEX IF NOT EXISTS idx_audit_logs_thread ON audit_logs(thread_id);
      CREATE INDEX IF NOT EXISTS idx_audit_logs_severity ON audit_logs(severity);

      CREATE TABLE IF NOT EXISTS cli_bindings (
        provider TEXT PRIMARY KEY,
        executable_path TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS managed_path_entries (
        provider TEXT PRIMARY KEY,
        directory TEXT NOT NULL,
        added_at TEXT NOT NULL
      );
    `);

    this.initialized = true;
  }

  close(): void {
    if (this.db) {
      this.db.close();
      this.db = null;
      this.initialized = false;
    }
  }

  // ============================================================================
  // 專案白名單
  // ============================================================================

  listProjects(): ProjectWhitelistEntry[] {
    const db = this.getDb();
    const rows = db
      .prepare(
        `SELECT * FROM projects
         ORDER BY COALESCE(last_opened_at, added_at) DESC, added_at DESC`,
      )
      .all() as SqlRow[];
    return rows.map(mapProjectRow);
  }

  getProject(id: string): ProjectWhitelistEntry | null {
    const db = this.getDb();
    const row = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as SqlRow | undefined;
    return row ? mapProjectRow(row) : null;
  }

  getProjectByPath(rootPath: string): ProjectWhitelistEntry | null {
    const db = this.getDb();
    const key = normalizeProjectKey(rootPath);
    const row = db
      .prepare('SELECT * FROM projects WHERE normalized_root_path = ?')
      .get(key) as SqlRow | undefined;
    return row ? mapProjectRow(row) : null;
  }

  addProject(entry: ProjectWhitelistEntry): ProjectWhitelistEntry {
    const db = this.getDb();
    const normalizedRootPath = normalizeProjectKey(entry.rootPath);
    db.prepare(
      `INSERT INTO projects (
        id, name, root_path, normalized_root_path, is_git_repo,
        default_branch, added_at, last_opened_at, notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      entry.id,
      entry.name,
      entry.rootPath,
      normalizedRootPath,
      entry.isGitRepo ? 1 : 0,
      entry.defaultBranch,
      entry.addedAt,
      entry.lastOpenedAt,
      entry.notes ?? null,
    );
    return this.getProject(entry.id)!;
  }

  removeProject(id: string): boolean {
    const db = this.getDb();
    const result = db.prepare('DELETE FROM projects WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  touchProject(id: string, openedAt: string): void {
    const db = this.getDb();
    db.prepare('UPDATE projects SET last_opened_at = ? WHERE id = ?').run(openedAt, id);
  }

  // ============================================================================
  // Threads
  // ============================================================================

  listThreads(filter?: { projectId?: string; status?: ThreadStatus }): Thread[] {
    const db = this.getDb();
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];

    if (filter?.projectId) {
      conditions.push('project_id = ?');
      params.push(filter.projectId);
    }
    if (filter?.status) {
      conditions.push('status = ?');
      params.push(filter.status);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = db
      .prepare(`SELECT * FROM threads ${where} ORDER BY updated_at DESC, created_at DESC`)
      .all(...params) as SqlRow[];
    return rows.map(mapThreadRow);
  }

  getThread(id: string): Thread | null {
    const db = this.getDb();
    const row = db.prepare('SELECT * FROM threads WHERE id = ?').get(id) as SqlRow | undefined;
    return row ? mapThreadRow(row) : null;
  }

  createThread(thread: Thread): Thread {
    const db = this.getDb();
    db.prepare(
      `INSERT INTO threads (
        id, project_id, title, provider, model_id, model_fallback_warning,
        approval_mode, worktree_path, worktree_branch, status,
        total_usage_json, created_at, updated_at, last_turn_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      thread.id,
      thread.projectId,
      thread.title,
      thread.provider,
      thread.modelId,
      thread.modelFallbackWarning ?? null,
      thread.approvalMode,
      thread.worktreePath,
      thread.worktreeBranch,
      thread.status,
      JSON.stringify(thread.totalUsage),
      thread.createdAt,
      thread.updatedAt,
      thread.lastTurnAt,
    );
    return this.getThread(thread.id)!;
  }

  updateThread(id: string, patch: ThreadUpdatePatch): Thread | null {
    const existing = this.getThread(id);
    if (!existing) {
      return null;
    }

    const sets: string[] = [];
    const params: SQLInputValue[] = [];

    if (patch.title !== undefined) {
      sets.push('title = ?');
      params.push(patch.title);
    }
    if (patch.provider !== undefined) {
      sets.push('provider = ?');
      params.push(patch.provider);
    }
    if (patch.modelId !== undefined) {
      sets.push('model_id = ?');
      params.push(patch.modelId);
    }
    if ('modelFallbackWarning' in patch) {
      sets.push('model_fallback_warning = ?');
      params.push(patch.modelFallbackWarning ?? null);
    }
    if (patch.approvalMode !== undefined) {
      sets.push('approval_mode = ?');
      params.push(patch.approvalMode);
    }
    if (patch.worktreePath !== undefined) {
      sets.push('worktree_path = ?');
      params.push(patch.worktreePath);
    }
    if (patch.worktreeBranch !== undefined) {
      sets.push('worktree_branch = ?');
      params.push(patch.worktreeBranch);
    }
    if (patch.status !== undefined) {
      sets.push('status = ?');
      params.push(patch.status);
    }
    if (patch.totalUsage !== undefined) {
      sets.push('total_usage_json = ?');
      params.push(JSON.stringify(patch.totalUsage));
    }
    if (patch.lastTurnAt !== undefined) {
      sets.push('last_turn_at = ?');
      params.push(patch.lastTurnAt);
    }

    const updatedAt = patch.updatedAt ?? new Date().toISOString();
    sets.push('updated_at = ?');
    params.push(updatedAt);

    params.push(id);
    this.getDb()
      .prepare(`UPDATE threads SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params);

    return this.getThread(id);
  }

  deleteThread(id: string): boolean {
    const db = this.getDb();
    const result = db.prepare('DELETE FROM threads WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }

  // ============================================================================
  // Turns
  // ============================================================================

  listTurns(threadId: string): Turn[] {
    const db = this.getDb();
    const rows = db
      .prepare('SELECT * FROM turns WHERE thread_id = ? ORDER BY turn_number ASC, started_at ASC')
      .all(threadId) as SqlRow[];
    return rows.map(mapTurnRow);
  }

  getTurn(id: string): Turn | null {
    const db = this.getDb();
    const row = db.prepare('SELECT * FROM turns WHERE id = ?').get(id) as SqlRow | undefined;
    return row ? mapTurnRow(row) : null;
  }

  createTurn(turn: Turn): Turn {
    const db = this.getDb();
    db.prepare(
      `INSERT INTO turns (
        id, thread_id, turn_number, provider, model_id, prompt,
        attachments_json, assistant_text, thought_text, status,
        usage_json, checkpoint_ref, error_message, started_at,
        completed_at, duration_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      turn.id,
      turn.threadId,
      turn.turnNumber,
      turn.provider,
      turn.modelId,
      turn.prompt,
      JSON.stringify(turn.attachments),
      turn.assistantText,
      turn.thoughtText ?? null,
      turn.status,
      turn.usage ? JSON.stringify(turn.usage) : null,
      turn.checkpointRef ?? null,
      turn.errorMessage ?? null,
      turn.startedAt,
      turn.completedAt,
      turn.durationMs ?? null,
    );
    return this.getTurn(turn.id)!;
  }

  updateTurn(id: string, patch: TurnUpdatePatch): Turn | null {
    const existing = this.getTurn(id);
    if (!existing) {
      return null;
    }

    const sets: string[] = [];
    const params: SQLInputValue[] = [];

    if (patch.assistantText !== undefined) {
      sets.push('assistant_text = ?');
      params.push(patch.assistantText);
    }
    if ('thoughtText' in patch) {
      sets.push('thought_text = ?');
      params.push(patch.thoughtText ?? null);
    }
    if (patch.status !== undefined) {
      sets.push('status = ?');
      params.push(patch.status);
    }
    if ('usage' in patch) {
      sets.push('usage_json = ?');
      params.push(patch.usage ? JSON.stringify(patch.usage) : null);
    }
    if ('checkpointRef' in patch) {
      sets.push('checkpoint_ref = ?');
      params.push(patch.checkpointRef ?? null);
    }
    if ('errorMessage' in patch) {
      sets.push('error_message = ?');
      params.push(patch.errorMessage ?? null);
    }
    if (patch.completedAt !== undefined) {
      sets.push('completed_at = ?');
      params.push(patch.completedAt);
    }
    if ('durationMs' in patch) {
      sets.push('duration_ms = ?');
      params.push(patch.durationMs ?? null);
    }

    if (sets.length === 0) {
      return existing;
    }

    params.push(id);
    this.getDb()
      .prepare(`UPDATE turns SET ${sets.join(', ')} WHERE id = ?`)
      .run(...params);

    return this.getTurn(id);
  }

  // ============================================================================
  // Stream Events
  // ============================================================================

  appendStreamEvent(event: AgentStreamEvent): void {
    const db = this.getDb();
    db.prepare(
      `INSERT OR REPLACE INTO stream_events (
        id, thread_id, turn_id, provider, type, seq, timestamp, payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      event.id,
      event.threadId,
      event.turnId,
      event.provider,
      event.type,
      event.seq,
      event.timestamp,
      JSON.stringify(event),
    );
  }

  listStreamEvents(threadId: string, afterSeq?: number): AgentStreamEvent[] {
    const db = this.getDb();
    const rows =
      afterSeq !== undefined
        ? (db
            .prepare(
              'SELECT payload_json FROM stream_events WHERE thread_id = ? AND seq > ? ORDER BY seq ASC',
            )
            .all(threadId, afterSeq) as SqlRow[])
        : (db
            .prepare('SELECT payload_json FROM stream_events WHERE thread_id = ? ORDER BY seq ASC')
            .all(threadId) as SqlRow[]);

    const events: AgentStreamEvent[] = [];
    for (const row of rows) {
      const parsed = parseOptionalJson<AgentStreamEvent>(row.payload_json);
      if (parsed) {
        events.push(parsed);
      }
    }
    return events;
  }

  // ============================================================================
  // Approvals
  // ============================================================================

  listApprovals(filter?: { threadId?: string; status?: ApprovalStatus }): ApprovalRequest[] {
    const db = this.getDb();
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];

    if (filter?.threadId) {
      conditions.push('thread_id = ?');
      params.push(filter.threadId);
    }
    if (filter?.status) {
      conditions.push('status = ?');
      params.push(filter.status);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = db
      .prepare(`SELECT * FROM approvals ${where} ORDER BY requested_at DESC`)
      .all(...params) as SqlRow[];
    return rows.map(mapApprovalRow);
  }

  getApproval(id: string): ApprovalRequest | null {
    const db = this.getDb();
    const row = db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as SqlRow | undefined;
    return row ? mapApprovalRow(row) : null;
  }

  saveApprovalRequest(request: ApprovalRequest): void {
    const db = this.getDb();
    db.prepare(
      `INSERT INTO approvals (
        id, thread_id, turn_id, provider, action_type, risk_level,
        title, description, command, target_paths_json, diff_preview,
        danger_check_json, status, requested_at, resolved_at, raw_request_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        resolved_at = excluded.resolved_at,
        danger_check_json = excluded.danger_check_json,
        diff_preview = excluded.diff_preview`,
    ).run(
      request.id,
      request.threadId,
      request.turnId,
      request.provider,
      request.actionType,
      request.riskLevel,
      request.title,
      request.description,
      request.command ?? null,
      JSON.stringify(request.targetPaths),
      request.diffPreview ?? null,
      JSON.stringify(request.dangerCheck),
      request.status,
      request.requestedAt,
      request.resolvedAt,
      request.rawRequest ? JSON.stringify(request.rawRequest) : null,
    );
  }

  resolveApprovalRequest(decision: ApprovalDecision): ApprovalRequest | null {
    const existing = this.getApproval(decision.requestId);
    if (!existing) {
      return null;
    }

    let nextStatus: ApprovalStatus;
    if (decision.decision === 'approve') {
      nextStatus = 'approved';
    } else if (
      existing.status === 'expired' ||
      existing.status === 'rejected' ||
      existing.status === 'auto-blocked'
    ) {
      // 保留已由 ApprovalGate 決定的精確終態（避免 expired / rejected 被覆寫為 auto-blocked）
      nextStatus = existing.status;
    } else if (decision.decidedBy === 'policy-guard') {
      if (existing.dangerCheck.hardBlocked) {
        nextStatus = 'auto-blocked';
      } else if (/逾時|timeout|expired/i.test(decision.reason ?? '')) {
        nextStatus = 'expired';
      } else {
        nextStatus = 'rejected';
      }
    } else {
      nextStatus = 'rejected';
    }

    this.getDb()
      .prepare(
        `UPDATE approvals
         SET status = ?, resolved_at = ?, decision_json = ?
         WHERE id = ?`,
      )
      .run(nextStatus, decision.decidedAt, JSON.stringify(decision), decision.requestId);

    return this.getApproval(decision.requestId);
  }

  // ============================================================================
  // Checkpoints
  // ============================================================================

  listCheckpoints(threadId: string): CheckpointInfo[] {
    const db = this.getDb();
    const rows = db
      .prepare('SELECT * FROM checkpoints WHERE thread_id = ? ORDER BY turn_number ASC, created_at ASC')
      .all(threadId) as SqlRow[];
    return rows.map(mapCheckpointRow);
  }

  getCheckpoint(id: string): CheckpointInfo | null {
    const db = this.getDb();
    const row = db.prepare('SELECT * FROM checkpoints WHERE id = ?').get(id) as SqlRow | undefined;
    return row ? mapCheckpointRow(row) : null;
  }

  saveCheckpoint(checkpoint: CheckpointInfo): void {
    const db = this.getDb();
    db.prepare(
      `INSERT OR REPLACE INTO checkpoints (
        id, thread_id, turn_id, turn_number, ref_name, commit_hash,
        parent_hash, worktree_path, changed_files_count, summary, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      checkpoint.id,
      checkpoint.threadId,
      checkpoint.turnId,
      checkpoint.turnNumber,
      checkpoint.refName,
      checkpoint.commitHash,
      checkpoint.parentHash,
      checkpoint.worktreePath,
      checkpoint.changedFilesCount,
      checkpoint.summary,
      checkpoint.createdAt,
    );
  }

  // ============================================================================
  // Audit Logs
  // ============================================================================

  appendAuditLog(entry: AuditLogEntry): void {
    const db = this.getDb();
    db.prepare(
      `INSERT INTO audit_logs (
        id, timestamp, category, action, severity, project_id,
        thread_id, turn_id, provider, actor, summary,
        target_paths_json, command, decision, metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      entry.id,
      entry.timestamp,
      entry.category,
      entry.action,
      entry.severity,
      entry.projectId,
      entry.threadId,
      entry.turnId,
      entry.provider,
      entry.actor,
      entry.summary,
      entry.targetPaths ? JSON.stringify(entry.targetPaths) : null,
      entry.command ?? null,
      entry.decision ?? null,
      entry.metadata ? JSON.stringify(entry.metadata) : null,
    );
  }

  queryAuditLogs(filter: AuditQueryFilter): AuditQueryResult {
    const db = this.getDb();
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];

    if (filter.projectId) {
      conditions.push('project_id = ?');
      params.push(filter.projectId);
    }
    if (filter.threadId) {
      conditions.push('thread_id = ?');
      params.push(filter.threadId);
    }
    if (filter.provider) {
      conditions.push('provider = ?');
      params.push(filter.provider);
    }
    if (filter.category) {
      conditions.push('category = ?');
      params.push(filter.category);
    }
    if (filter.severity) {
      conditions.push('severity = ?');
      params.push(filter.severity);
    }
    if (filter.decision) {
      conditions.push('decision = ?');
      params.push(filter.decision);
    }
    if (filter.since) {
      conditions.push('timestamp >= ?');
      params.push(filter.since);
    }
    if (filter.until) {
      conditions.push('timestamp <= ?');
      params.push(filter.until);
    }
    if (filter.search && filter.search.trim().length > 0) {
      const pattern = `%${filter.search.trim()}%`;
      conditions.push(
        '(summary LIKE ? OR action LIKE ? OR COALESCE(command, \'\') LIKE ? OR COALESCE(target_paths_json, \'\') LIKE ? OR COALESCE(metadata_json, \'\') LIKE ?)',
      );
      params.push(pattern, pattern, pattern, pattern, pattern);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const countRow = db
      .prepare(`SELECT COUNT(*) AS total FROM audit_logs ${where}`)
      .get(...params) as SqlRow | undefined;
    const total = asNumber(countRow?.total, 0);

    const limit = Math.max(1, Math.min(filter.limit ?? 100, 1000));
    const offset = Math.max(0, filter.offset ?? 0);

    const rows = db
      .prepare(
        `SELECT * FROM audit_logs ${where}
         ORDER BY timestamp DESC, rowid DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as SqlRow[];

    return {
      entries: rows.map(mapAuditLogRow),
      total,
    };
  }

  // ============================================================================
  // CLI 綁定與本工具管理之使用者級 PATH 紀錄（ICliConfigStore）
  // ============================================================================

  getCliBinding(provider: ManageableProviderId): string | null {
    const db = this.getDb();
    const row = db
      .prepare('SELECT executable_path FROM cli_bindings WHERE provider = ?')
      .get(provider) as SqlRow | undefined;
    return row ? asNullableString(row.executable_path) : null;
  }

  listCliBindings(): Record<ManageableProviderId, string | null> {
    const db = this.getDb();
    const rows = db.prepare('SELECT provider, executable_path FROM cli_bindings').all() as SqlRow[];
    const result: Record<ManageableProviderId, string | null> = {
      codex: null,
      agy: null,
      gemini: null,
    };
    for (const row of rows) {
      const p = asString(row.provider);
      if (p === 'codex' || p === 'agy' || p === 'gemini') {
        result[p] = asNullableString(row.executable_path);
      }
    }
    return result;
  }

  setCliBinding(provider: ManageableProviderId, executablePath: string): void {
    const db = this.getDb();
    db.prepare(
      `INSERT INTO cli_bindings (provider, executable_path, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(provider) DO UPDATE SET
         executable_path = excluded.executable_path,
         updated_at = excluded.updated_at`,
    ).run(provider, executablePath, new Date().toISOString());
  }

  deleteCliBinding(provider: ManageableProviderId): boolean {
    const db = this.getDb();
    const res = db.prepare('DELETE FROM cli_bindings WHERE provider = ?').run(provider);
    return Number(res.changes) > 0;
  }

  getManagedPathEntry(provider: ManageableProviderId): ManagedPathRecord | null {
    const db = this.getDb();
    const row = db
      .prepare('SELECT provider, directory, added_at FROM managed_path_entries WHERE provider = ?')
      .get(provider) as SqlRow | undefined;
    if (!row) {
      return null;
    }
    return {
      provider,
      directory: asString(row.directory),
      addedAt: asString(row.added_at),
    };
  }

  listManagedPathEntries(): ManagedPathRecord[] {
    const db = this.getDb();
    const rows = db
      .prepare('SELECT provider, directory, added_at FROM managed_path_entries ORDER BY added_at ASC')
      .all() as SqlRow[];
    const records: ManagedPathRecord[] = [];
    for (const row of rows) {
      const p = asString(row.provider);
      if (p === 'codex' || p === 'agy' || p === 'gemini') {
        records.push({
          provider: p,
          directory: asString(row.directory),
          addedAt: asString(row.added_at),
        });
      }
    }
    return records;
  }

  saveManagedPathEntry(record: ManagedPathRecord): void {
    const db = this.getDb();
    db.prepare(
      `INSERT INTO managed_path_entries (provider, directory, added_at)
       VALUES (?, ?, ?)
       ON CONFLICT(provider) DO UPDATE SET
         directory = excluded.directory,
         added_at = excluded.added_at`,
    ).run(record.provider, record.directory, record.addedAt);
  }

  deleteManagedPathEntry(provider: ManageableProviderId): boolean {
    const db = this.getDb();
    const res = db.prepare('DELETE FROM managed_path_entries WHERE provider = ?').run(provider);
    return Number(res.changes) > 0;
  }
}

function mapProjectRow(row: SqlRow): ProjectWhitelistEntry {
  const entry: ProjectWhitelistEntry = {
    id: asString(row.id),
    name: asString(row.name),
    rootPath: asString(row.root_path),
    isGitRepo: asNumber(row.is_git_repo) === 1,
    defaultBranch: asNullableString(row.default_branch),
    addedAt: asString(row.added_at),
    lastOpenedAt: asNullableString(row.last_opened_at),
  };
  const notes = asOptionalString(row.notes);
  if (notes !== undefined) {
    entry.notes = notes;
  }
  return entry;
}

function mapThreadRow(row: SqlRow): Thread {
  const thread: Thread = {
    id: asString(row.id),
    projectId: asString(row.project_id),
    title: asString(row.title),
    provider: asString(row.provider) as ProviderId,
    modelId: asNullableString(row.model_id),
    approvalMode: asString(row.approval_mode) as Thread['approvalMode'],
    worktreePath: asNullableString(row.worktree_path),
    worktreeBranch: asNullableString(row.worktree_branch),
    status: asString(row.status) as ThreadStatus,
    totalUsage: parseJson<TokenUsage>(row.total_usage_json, DEFAULT_USAGE),
    createdAt: asString(row.created_at),
    updatedAt: asString(row.updated_at),
    lastTurnAt: asNullableString(row.last_turn_at),
  };
  const fallbackWarning = asOptionalString(row.model_fallback_warning);
  if (fallbackWarning !== undefined) {
    thread.modelFallbackWarning = fallbackWarning;
  }
  return thread;
}

function mapTurnRow(row: SqlRow): Turn {
  const turn: Turn = {
    id: asString(row.id),
    threadId: asString(row.thread_id),
    turnNumber: asNumber(row.turn_number),
    provider: asString(row.provider) as ProviderId,
    modelId: asNullableString(row.model_id),
    prompt: asString(row.prompt),
    attachments: parseJson<Attachment[]>(row.attachments_json, []),
    assistantText: asString(row.assistant_text),
    status: asString(row.status) as Turn['status'],
    startedAt: asString(row.started_at),
    completedAt: asNullableString(row.completed_at),
  };
  const thoughtText = asOptionalString(row.thought_text);
  if (thoughtText !== undefined) {
    turn.thoughtText = thoughtText;
  }
  const usage = parseOptionalJson<TokenUsage>(row.usage_json);
  if (usage !== undefined) {
    turn.usage = usage;
  }
  const checkpointRef = asOptionalString(row.checkpoint_ref);
  if (checkpointRef !== undefined) {
    turn.checkpointRef = checkpointRef;
  }
  const errorMessage = asOptionalString(row.error_message);
  if (errorMessage !== undefined) {
    turn.errorMessage = errorMessage;
  }
  const durationMs = asOptionalNumber(row.duration_ms);
  if (durationMs !== undefined) {
    turn.durationMs = durationMs;
  }
  return turn;
}

function mapApprovalRow(row: SqlRow): ApprovalRequest {
  const request: ApprovalRequest = {
    id: asString(row.id),
    threadId: asString(row.thread_id),
    turnId: asString(row.turn_id),
    provider: asString(row.provider) as ProviderId,
    actionType: asString(row.action_type) as ApprovalRequest['actionType'],
    riskLevel: asString(row.risk_level) as ApprovalRequest['riskLevel'],
    title: asString(row.title),
    description: asString(row.description),
    targetPaths: parseJson<string[]>(row.target_paths_json, []),
    dangerCheck: parseJson<DangerCheckResult>(row.danger_check_json, {
      allowed: false,
      hardBlocked: true,
      requiresApproval: false,
      riskLevel: 'critical',
      matchedRuleIds: [],
      categories: [],
      reasons: [],
    }),
    status: asString(row.status) as ApprovalStatus,
    requestedAt: asString(row.requested_at),
    resolvedAt: asNullableString(row.resolved_at),
  };
  const command = asOptionalString(row.command);
  if (command !== undefined) {
    request.command = command;
  }
  const diffPreview = asOptionalString(row.diff_preview);
  if (diffPreview !== undefined) {
    request.diffPreview = diffPreview;
  }
  const rawRequest = parseOptionalJson<Record<string, unknown>>(row.raw_request_json);
  if (rawRequest !== undefined) {
    request.rawRequest = rawRequest;
  }
  return request;
}

function mapCheckpointRow(row: SqlRow): CheckpointInfo {
  return {
    id: asString(row.id),
    threadId: asString(row.thread_id),
    turnId: asString(row.turn_id),
    turnNumber: asNumber(row.turn_number),
    refName: asString(row.ref_name),
    commitHash: asString(row.commit_hash),
    parentHash: asNullableString(row.parent_hash),
    worktreePath: asString(row.worktree_path),
    changedFilesCount: asNumber(row.changed_files_count),
    summary: asString(row.summary),
    createdAt: asString(row.created_at),
  };
}

function mapAuditLogRow(row: SqlRow): AuditLogEntry {
  const entry: AuditLogEntry = {
    id: asString(row.id),
    timestamp: asString(row.timestamp),
    category: asString(row.category) as AuditEventCategory,
    action: asString(row.action),
    severity: asString(row.severity) as AuditSeverity,
    projectId: asNullableString(row.project_id),
    threadId: asNullableString(row.thread_id),
    turnId: asNullableString(row.turn_id),
    provider: asNullableString(row.provider) as ProviderId | null,
    actor: asString(row.actor) as AuditActor,
    summary: asString(row.summary),
  };
  const targetPaths = parseOptionalJson<string[]>(row.target_paths_json);
  if (targetPaths !== undefined) {
    entry.targetPaths = targetPaths;
  }
  const command = asOptionalString(row.command);
  if (command !== undefined) {
    entry.command = command;
  }
  const decision = asOptionalString(row.decision) as AuditDecision | undefined;
  if (decision !== undefined) {
    entry.decision = decision;
  }
  const metadata = parseOptionalJson<Record<string, unknown>>(row.metadata_json);
  if (metadata !== undefined) {
    entry.metadata = metadata;
  }
  return entry;
}

export function createSqliteAuditStore(dbPath: string): SqliteAuditStore {
  const store = new SqliteAuditStore(dbPath);
  store.init();
  return store;
}
