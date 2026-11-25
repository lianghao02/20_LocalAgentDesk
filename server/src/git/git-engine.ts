import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  CheckpointInfo,
  FileChangeStatus,
  FileDiffSummary,
  InlineDiffResult,
  RepoGitStatus,
  WorktreeInfo,
} from '@local-agent-desk/shared';
import type {
  CreateCheckpointOptions,
  CreateWorktreeOptions,
  IGitEngine,
} from '../contracts.js';
import {
  parseNameStatusZ,
  parseNumstatZ,
  parseUnifiedDiff,
} from './diff-parser.js';
import {
  assertSafeGitRef,
  assertSafeRelativeFilePath,
  EMPTY_TREE_HASH,
  GitEngineError,
  isDirectory,
  isPathStrictlyInside,
  isSameNormalizedPath,
  normalizePathForCompare,
  pathExists,
  resolveCanonicalPath,
  runGit,
  sanitizeIdentifierSegment,
} from './git-runner.js';

/** 隱藏 Checkpoint Ref 前綴（不污染 refs/heads 與 git log） */
export const CHECKPOINT_REF_PREFIX = 'refs/local-agent-desk/checkpoints';

/** 本工具建立之 Worktree 分支前綴 */
const MANAGED_BRANCH_PREFIX = 'lad/';

/** Worktree 中繼資料存放子目錄名稱（置於 worktreesDir/<projectId>/ 內，不寫入任何 repo） */
const WORKTREE_META_DIR_NAME = '.worktree-meta';

/** Checkpoint Commit 內嵌結構化 Metadata 前綴 */
const CHECKPOINT_META_MARKER = 'LAD-Checkpoint-Meta: ';

/** Checkpoint 專用預設作者資訊（防止乾淨環境未設定 user.name/email 導致失敗） */
const CHECKPOINT_GIT_IDENTITY = {
  GIT_AUTHOR_NAME: 'LocalAgentDesk Checkpoint',
  GIT_AUTHOR_EMAIL: 'checkpoint@local-agent-desk.local',
  GIT_COMMITTER_NAME: 'LocalAgentDesk Checkpoint',
  GIT_COMMITTER_EMAIL: 'checkpoint@local-agent-desk.local',
} as const;

export interface GitEngineOptions {
  /** 集中管理 Worktree 的根目錄（直接相容 ServerConfig.worktreesDir） */
  worktreesDir: string;
  /** 單檔 Inline Diff 最大位元組數（直接相容 ServerConfig.maxInlineDiffBytes，預設 512 KiB） */
  maxInlineDiffBytes?: number;
  /** Git 可執行檔名稱或路徑，預設 'git' */
  gitExecutable?: string;
  /** 單次 Git 指令逾時毫秒數，預設 30_000 */
  commandTimeoutMs?: number;
}

interface WorktreeMetadata {
  id: string;
  projectId: string;
  threadId: string | null;
  branch: string;
  baseCommit: string;
  dirName: string;
  createdAt: string;
}

interface ParsedPorcelainWorktree {
  path: string;
  head: string;
  branch: string | null;
  bare: boolean;
  prunable: boolean;
}

interface CheckpointMetaPayload {
  id: string;
  threadId: string;
  turnId: string;
  turnNumber: number;
  worktreePath: string;
  changedFilesCount: number;
  summary: string;
  createdAt: string;
}

interface PorcelainStatusCounts {
  stagedCount: number;
  modifiedCount: number;
  untrackedCount: number;
  conflictCount: number;
  untrackedFiles: Set<string>;
  conflictedFiles: Set<string>;
}

/**
 * Git 狀態檢測、Worktree 隔離管理、隱藏 Refs Checkpoint 與 Inline Diff 引擎。
 */
export class GitEngine implements IGitEngine {
  private readonly worktreesDir: string;
  private readonly maxInlineDiffBytes: number;
  private readonly gitExecutable: string;
  private readonly commandTimeoutMs: number;

  constructor(options: GitEngineOptions) {
    if (!options.worktreesDir || options.worktreesDir.trim().length === 0) {
      throw new GitEngineError('INVALID_ARGUMENT', 'worktreesDir 設定不得為空');
    }
    this.worktreesDir = path.resolve(options.worktreesDir);
    this.maxInlineDiffBytes = options.maxInlineDiffBytes ?? 512 * 1024;
    this.gitExecutable = options.gitExecutable ?? 'git';
    this.commandTimeoutMs = options.commandTimeoutMs ?? 30_000;
  }

  // ==========================================================================
  // 1. 儲存庫狀態檢測（支援非 Git 資料夾降級與 Dirty Tree 提醒）
  // ==========================================================================

  async getRepoStatus(repoPath: string): Promise<RepoGitStatus> {
    const resolvedInput = path.resolve(repoPath);

    if (!(await isDirectory(resolvedInput))) {
      return {
        rootPath: resolvedInput,
        isGitRepo: false,
        branch: null,
        headCommit: null,
        isDirty: false,
        stagedCount: 0,
        modifiedCount: 0,
        untrackedCount: 0,
        conflictCount: 0,
        warningMessage:
          '目標目錄不存在或非資料夾，已降級為非 Git 模式：無法使用 Worktree 隔離與 Checkpoint 快照還原功能。',
      };
    }

    const insideCheck = await this.execGit(
      ['rev-parse', '--is-inside-work-tree', '--show-toplevel'],
      resolvedInput,
      { allowFailure: true },
    );

    const revLines = insideCheck.stdoutText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (insideCheck.exitCode !== 0 || revLines[0] !== 'true' || !revLines[1]) {
      return {
        rootPath: await resolveCanonicalPath(resolvedInput),
        isGitRepo: false,
        branch: null,
        headCommit: null,
        isDirty: false,
        stagedCount: 0,
        modifiedCount: 0,
        untrackedCount: 0,
        conflictCount: 0,
        warningMessage:
          '此目錄不是 Git 儲存庫，已進入降級模式：無法建立隔離 Worktree 與隱藏 Checkpoint 快照。',
      };
    }

    const rootPath = await resolveCanonicalPath(path.resolve(revLines[1]));

    const [branchRes, headRes, statusCounts] = await Promise.all([
      this.execGit(['symbolic-ref', '--short', 'HEAD'], rootPath, { allowFailure: true }),
      this.execGit(['rev-parse', '--verify', 'HEAD'], rootPath, { allowFailure: true }),
      this.readPorcelainStatus(rootPath),
    ]);

    const branch = branchRes.exitCode === 0 ? branchRes.stdoutText.trim() || null : null;
    const headCommit = headRes.exitCode === 0 ? headRes.stdoutText.trim() || null : null;

    const isDirty =
      statusCounts.stagedCount > 0 ||
      statusCounts.modifiedCount > 0 ||
      statusCounts.untrackedCount > 0 ||
      statusCounts.conflictCount > 0;

    let warningMessage: string | undefined;
    if (isDirty) {
      const parts: string[] = [];
      if (statusCounts.stagedCount > 0) parts.push(`已暫存 ${statusCounts.stagedCount} 個`);
      if (statusCounts.modifiedCount > 0) parts.push(`未暫存修改 ${statusCounts.modifiedCount} 個`);
      if (statusCounts.untrackedCount > 0) parts.push(`未追蹤檔案 ${statusCounts.untrackedCount} 個`);
      if (statusCounts.conflictCount > 0) parts.push(`合併衝突 ${statusCounts.conflictCount} 個`);
      warningMessage = `偵測到工作目錄有未提交變更（${parts.join('、')}）。新建 Worktree 僅會從已提交基準分支建立，不會帶入這些未提交草稿。`;
    } else if (headCommit === null) {
      warningMessage =
        '目前 Git 儲存庫尚未建立初始提交（HEAD 不存在）；仍可建立 Checkpoint 快照，但建立 Worktree 前須至少有一筆提交。';
    }

    return {
      rootPath,
      isGitRepo: true,
      branch,
      headCommit,
      isDirty,
      stagedCount: statusCounts.stagedCount,
      modifiedCount: statusCounts.modifiedCount,
      untrackedCount: statusCounts.untrackedCount,
      conflictCount: statusCounts.conflictCount,
      ...(warningMessage ? { warningMessage } : {}),
    };
  }

  // ==========================================================================
  // 2. Worktree 管理（建立、清單、移除、孤兒清理）
  // ==========================================================================

  async listWorktrees(projectId: string, repoPath: string): Promise<WorktreeInfo[]> {
    const mainRoot = await this.tryResolveRepoTopLevel(repoPath);
    if (!mainRoot) {
      return [];
    }

    const managedProjectDir = await this.getManagedProjectDir(projectId);
    const metaByDir = await this.loadAllWorktreeMetadata(managedProjectDir);
    const entries = await this.parseWorktreeList(mainRoot);

    const results = await Promise.all(
      entries.map(async (entry, i): Promise<WorktreeInfo> => {
        const canonicalWtPath = await resolveCanonicalPath(entry.path);
        const isMain = i === 0 || isSameNormalizedPath(canonicalWtPath, mainRoot);
        const isManaged = !isMain && isPathStrictlyInside(canonicalWtPath, managedProjectDir);

        const dirName = path.basename(canonicalWtPath);
        const meta = isManaged ? metaByDir.get(dirName) : undefined;

        let threadId: string | null = null;
        if (meta) {
          threadId = meta.threadId;
        } else if (isManaged) {
          threadId = dirName;
        }

        const exists = await isDirectory(canonicalWtPath);
        let isDirty = false;
        if (exists && !entry.bare) {
          try {
            const status = await this.readPorcelainStatus(canonicalWtPath);
            isDirty =
              status.stagedCount > 0 ||
              status.modifiedCount > 0 ||
              status.untrackedCount > 0 ||
              status.conflictCount > 0;
          } catch {
            isDirty = false;
          }
        }

        const createdAt = await this.resolveWorktreeCreatedAt(canonicalWtPath, meta);
        const id =
          meta?.id ??
          (isMain ? `main-${sanitizeIdentifierSegment(projectId, 'project')}` : `wt-${dirName}`);
        const isOrphan = isManaged && (entry.prunable || !exists || threadId === null);

        return {
          id,
          projectId,
          threadId,
          path: canonicalWtPath,
          branch: entry.branch ?? (entry.head ? `detached:${entry.head.slice(0, 8)}` : 'detached'),
          baseCommit: meta?.baseCommit ?? entry.head,
          isMain,
          isDirty,
          isOrphan,
          createdAt,
        };
      }),
    );

    return results;
  }

  async createWorktree(options: CreateWorktreeOptions): Promise<WorktreeInfo> {
    const mainRoot = await this.assertGitRepoTopLevel(options.repoPath);

    const baseRefInput = options.baseBranch ? assertSafeGitRef(options.baseBranch, 'baseBranch') : 'HEAD';
    const baseCommitRes = await this.execGit(['rev-parse', '--verify', `${baseRefInput}^{commit}`], mainRoot, {
      allowFailure: true,
    });
    if (baseCommitRes.exitCode !== 0) {
      throw new GitEngineError(
        'WORKTREE_ERROR',
        `無法解析基準提交 "${baseRefInput}"，請確認儲存庫已至少有一筆提交且分支名稱正確`,
        { exitCode: baseCommitRes.exitCode, stderr: baseCommitRes.stderrText },
      );
    }
    const baseCommit = baseCommitRes.stdoutText.trim();

    const managedProjectDir = await this.getManagedProjectDir(options.projectId);
    await fs.mkdir(managedProjectDir, { recursive: true });

    const safeProjectSeg = sanitizeIdentifierSegment(options.projectId, 'project');
    const baseDirName = options.threadId
      ? sanitizeIdentifierSegment(options.threadId, 'thread')
      : `wt-${crypto.randomBytes(4).toString('hex')}`;

    let dirName = baseDirName;
    let targetWorktreePath = path.join(managedProjectDir, dirName);
    if (await pathExists(targetWorktreePath)) {
      dirName = `${baseDirName}-${crypto.randomBytes(3).toString('hex')}`;
      targetWorktreePath = path.join(managedProjectDir, dirName);
    }

    // 雙重確認目標路徑嚴格位於管理目錄內
    const canonicalManagedDir = await resolveCanonicalPath(managedProjectDir);
    const canonicalTarget = await resolveCanonicalPath(targetWorktreePath);
    if (!isPathStrictlyInside(canonicalTarget, canonicalManagedDir)) {
      throw new GitEngineError('PATH_TRAVERSAL', '新建 Worktree 路徑超出管理目錄邊界');
    }

    const branchName = await this.allocateWorktreeBranchName(
      mainRoot,
      safeProjectSeg,
      dirName,
      options.branchName,
    );

    await this.execGit(
      ['worktree', 'add', '-b', branchName, '--', canonicalTarget, baseCommit],
      mainRoot,
    );

    const finalWorktreePath = await resolveCanonicalPath(canonicalTarget);
    const createdAt = new Date().toISOString();
    const id = `wt-${crypto.randomUUID()}`;

    const metadata: WorktreeMetadata = {
      id,
      projectId: options.projectId,
      threadId: options.threadId ?? null,
      branch: branchName,
      baseCommit,
      dirName: path.basename(finalWorktreePath),
      createdAt,
    };
    await this.saveWorktreeMetadata(canonicalManagedDir, metadata);

    return {
      id,
      projectId: options.projectId,
      threadId: metadata.threadId,
      path: finalWorktreePath,
      branch: branchName,
      baseCommit,
      isMain: false,
      isDirty: false,
      isOrphan: false,
      createdAt,
    };
  }

  async removeWorktree(
    repoPath: string,
    worktreePath: string,
    options?: { force?: boolean },
  ): Promise<void> {
    const mainRoot = await this.assertGitRepoTopLevel(repoPath);
    const canonicalTarget = await resolveCanonicalPath(worktreePath);

    // 絕對禁止移除主工作目錄
    const entries = await this.parseWorktreeList(mainRoot);
    const mainEntryPath = entries[0] ? await resolveCanonicalPath(entries[0].path) : mainRoot;
    if (
      isSameNormalizedPath(canonicalTarget, mainRoot) ||
      isSameNormalizedPath(canonicalTarget, mainEntryPath)
    ) {
      throw new GitEngineError('WORKTREE_ERROR', '禁止移除 Git 主工作目錄（main worktree）');
    }

    let matchedBranch: string | null = null;
    for (const entry of entries) {
      const entryCanonical = await resolveCanonicalPath(entry.path);
      if (isSameNormalizedPath(entryCanonical, canonicalTarget)) {
        matchedBranch = entry.branch;
        break;
      }
    }

    const removeArgs = ['worktree', 'remove'];
    if (options?.force) {
      removeArgs.push('--force');
    }
    removeArgs.push('--', canonicalTarget);

    const removeRes = await this.execGit(removeArgs, mainRoot, { allowFailure: true });
    if (removeRes.exitCode !== 0) {
      // 若目錄已經遺失但仍在 Git worktree 清單內，透過 prune 清理；否則拋出明確錯誤
      if (!(await pathExists(canonicalTarget))) {
        await this.execGit(['worktree', 'prune'], mainRoot, { allowFailure: true });
      } else if (options?.force && (await this.isPathInsideManagedWorktreesRoot(canonicalTarget))) {
        // force 模式下若僅屬管理目錄內的殘留目錄（非註冊 worktree），強制移除並 prune
        await fs.rm(canonicalTarget, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        await this.execGit(['worktree', 'prune'], mainRoot, { allowFailure: true });
      } else {
        throw new GitEngineError(
          'WORKTREE_ERROR',
          `移除 Worktree 失敗：${removeRes.stderrText.trim() || canonicalTarget}`,
          { exitCode: removeRes.exitCode, stderr: removeRes.stderrText },
        );
      }
    }

    await this.execGit(['worktree', 'prune'], mainRoot, { allowFailure: true });

    // 若屬本工具管理目錄，順帶清理殘留目錄與中繼資料
    if (await this.isPathInsideManagedWorktreesRoot(canonicalTarget)) {
      if (await pathExists(canonicalTarget)) {
        await fs.rm(canonicalTarget, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      }
      const parentProjectDir = path.dirname(canonicalTarget);
      await this.deleteWorktreeMetadata(parentProjectDir, path.basename(canonicalTarget));
    }

    // 若為本工具建立的專屬分支且已不再掛載，清理分支避免殘留
    if (matchedBranch && matchedBranch.startsWith(MANAGED_BRANCH_PREFIX)) {
      await this.execGit(['branch', '-D', '--', matchedBranch], mainRoot, { allowFailure: true });
    }
  }

  async cleanupOrphanWorktrees(
    projectId: string,
    repoPath: string,
    activeThreadIds: ReadonlySet<string>,
  ): Promise<string[]> {
    const mainRoot = await this.tryResolveRepoTopLevel(repoPath);
    if (!mainRoot) {
      return [];
    }

    await this.execGit(['worktree', 'prune'], mainRoot, { allowFailure: true });

    const managedProjectDir = await this.getManagedProjectDir(projectId);
    const canonicalManagedDir = await resolveCanonicalPath(managedProjectDir);
    const worktrees = await this.listWorktrees(projectId, mainRoot);
    const removedPaths: string[] = [];
    const handledNormalized = new Set<string>();

    for (const wt of worktrees) {
      // 安全防線：絕不觸碰主工作目錄與任何管理目錄外的外部 Worktree
      if (wt.isMain) {
        continue;
      }
      if (!isPathStrictlyInside(wt.path, canonicalManagedDir)) {
        continue;
      }

      const isActive = wt.threadId !== null && activeThreadIds.has(wt.threadId);
      if (isActive) {
        handledNormalized.add(normalizePathForCompare(wt.path));
        continue;
      }

      await this.removeWorktree(mainRoot, wt.path, { force: true });
      removedPaths.push(wt.path);
      handledNormalized.add(normalizePathForCompare(wt.path));
    }

    // 補掃管理目錄內未註冊在 git worktree list 的殘留孤兒資料夾
    if (await isDirectory(canonicalManagedDir)) {
      const metaByDir = await this.loadAllWorktreeMetadata(canonicalManagedDir);
      const entries = await fs.readdir(canonicalManagedDir, { withFileTypes: true });
      for (const dirent of entries) {
        if (!dirent.isDirectory() || dirent.name === WORKTREE_META_DIR_NAME) {
          continue;
        }
        const dirPath = await resolveCanonicalPath(path.join(canonicalManagedDir, dirent.name));
        if (!isPathStrictlyInside(dirPath, canonicalManagedDir)) {
          continue;
        }
        if (handledNormalized.has(normalizePathForCompare(dirPath))) {
          continue;
        }
        const meta = metaByDir.get(dirent.name);
        const inferredThreadId = meta ? meta.threadId : dirent.name;
        if (inferredThreadId !== null && activeThreadIds.has(inferredThreadId)) {
          continue;
        }

        await fs.rm(dirPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        await this.deleteWorktreeMetadata(canonicalManagedDir, dirent.name);
        removedPaths.push(dirPath);
      }
    }

    return removedPaths;
  }

  // ==========================================================================
  // 3. 隱藏 Git Refs Checkpoint（不污染使用者 staging index 與 git log）
  // ==========================================================================

  async createCheckpoint(options: CreateCheckpointOptions): Promise<CheckpointInfo> {
    if (!Number.isInteger(options.turnNumber) || options.turnNumber < 0) {
      throw new GitEngineError('INVALID_ARGUMENT', `無效的 turnNumber：${String(options.turnNumber)}`);
    }

    const worktreeRoot = await this.assertGitRepoTopLevel(options.worktreePath);
    const safeThreadSeg = sanitizeIdentifierSegment(options.threadId, 'thread');
    const refName = `${CHECKPOINT_REF_PREFIX}/${safeThreadSeg}/turn-${options.turnNumber}`;

    // 以獨立暫存 GIT_INDEX_FILE 建置完整工作目錄快照樹（保留原始行尾位元組，完全不干擾使用者 .git/index）
    const treeHash = await this.snapshotWorkingTree(worktreeRoot, { preserveLineEndings: true });

    // 尋找上一個 Checkpoint 作為父提交；若無則退回 HEAD；若為無初始提交之空 repo 則為 null
    const existing = await this.listCheckpoints(worktreeRoot, options.threadId);
    const previousCheckpoint = [...existing]
      .filter((cp) => cp.turnNumber < options.turnNumber)
      .sort((a, b) => b.turnNumber - a.turnNumber)[0];

    let parentHash: string | null = previousCheckpoint?.commitHash ?? null;
    if (!parentHash) {
      const headRes = await this.execGit(['rev-parse', '--verify', 'HEAD'], worktreeRoot, {
        allowFailure: true,
      });
      if (headRes.exitCode === 0) {
        parentHash = headRes.stdoutText.trim() || null;
      }
    }

    const changedFilesCount = await this.countChangedFilesBetween(worktreeRoot, parentHash, treeHash);
    const createdAt = new Date().toISOString();
    const id = `cp-${crypto.randomUUID()}`;
    const summary = options.summary?.trim() || `Turn ${options.turnNumber} checkpoint`;

    const metaPayload: CheckpointMetaPayload = {
      id,
      threadId: options.threadId,
      turnId: options.turnId,
      turnNumber: options.turnNumber,
      worktreePath: worktreeRoot,
      changedFilesCount,
      summary,
      createdAt,
    };

    const commitMessage = `${summary}\n\n${CHECKPOINT_META_MARKER}${JSON.stringify(metaPayload)}\n`;
    const commitArgs = ['commit-tree', treeHash];
    if (parentHash) {
      commitArgs.push('-p', parentHash);
    }

    const commitRes = await this.execGit(commitArgs, worktreeRoot, {
      stdin: commitMessage,
      env: {
        ...CHECKPOINT_GIT_IDENTITY,
        GIT_AUTHOR_DATE: createdAt,
        GIT_COMMITTER_DATE: createdAt,
      },
    });
    const commitHash = commitRes.stdoutText.trim();

    await this.execGit(['update-ref', refName, commitHash], worktreeRoot);

    return {
      id,
      threadId: options.threadId,
      turnId: options.turnId,
      turnNumber: options.turnNumber,
      refName,
      commitHash,
      parentHash,
      worktreePath: worktreeRoot,
      changedFilesCount,
      summary,
      createdAt,
    };
  }

  async listCheckpoints(repoPath: string, threadId: string): Promise<CheckpointInfo[]> {
    const repoRoot = await this.tryResolveRepoTopLevel(repoPath);
    if (!repoRoot) {
      return [];
    }

    const safeThreadSeg = sanitizeIdentifierSegment(threadId, 'thread');
    // git for-each-ref 不可附帶尾端斜線，改於結果解析時精確比對前綴避免 thread-1 誤配 thread-10
    const namespaceRef = `${CHECKPOINT_REF_PREFIX}/${safeThreadSeg}`;
    const exactPrefix = `${namespaceRef}/`;

    // git for-each-ref 的十六進位字元語法為 %00 / %1e（不同於 git log 的 %x00）
    const format = '%(refname)%00%(objectname)%00%(parent)%00%(committerdate:iso-strict)%00%(contents)%1e';
    const res = await this.execGit(['for-each-ref', `--format=${format}`, namespaceRef], repoRoot, {
      allowFailure: true,
    });
    if (res.exitCode !== 0 || res.stdoutText.length === 0) {
      return [];
    }

    const records = res.stdoutText.split('\x1e');
    const checkpoints: CheckpointInfo[] = [];

    for (const rawRecord of records) {
      const trimmedRecord = rawRecord.replace(/^\r?\n/, '');
      if (!trimmedRecord) {
        continue;
      }

      const fields = trimmedRecord.split('\0');
      if (fields.length < 5) {
        continue;
      }

      const refName = fields[0].trim();
      if (!refName.startsWith(exactPrefix)) {
        continue;
      }
      const commitHash = fields[1].trim();
      const parentRaw = fields[2].trim();
      const committerDate = fields[3].trim();
      const contents = fields.slice(4).join('\0');

      const parentHash = parentRaw.length > 0 ? parentRaw.split(/\s+/)[0] : null;
      const parsedMeta = this.extractCheckpointMeta(contents);

      const turnMatch = /\/turn-(\d+)$/.exec(refName);
      const fallbackTurnNumber = turnMatch ? Number.parseInt(turnMatch[1], 10) : 0;
      const firstLine = contents.split(/\r?\n/)[0]?.trim() || `Turn ${fallbackTurnNumber} checkpoint`;

      checkpoints.push({
        id: parsedMeta?.id ?? commitHash,
        threadId: parsedMeta?.threadId ?? threadId,
        turnId: parsedMeta?.turnId ?? `turn-${fallbackTurnNumber}`,
        turnNumber: parsedMeta?.turnNumber ?? fallbackTurnNumber,
        refName,
        commitHash,
        parentHash,
        worktreePath: parsedMeta?.worktreePath ?? repoRoot,
        changedFilesCount: parsedMeta?.changedFilesCount ?? 0,
        summary: parsedMeta?.summary ?? firstLine,
        createdAt: parsedMeta?.createdAt ?? (committerDate || new Date().toISOString()),
      });
    }

    checkpoints.sort((a, b) => {
      if (a.turnNumber !== b.turnNumber) {
        return a.turnNumber - b.turnNumber;
      }
      return a.createdAt.localeCompare(b.createdAt);
    });

    return checkpoints;
  }

  // ==========================================================================
  // 4. Diff 計算與單檔／整輪還原
  // ==========================================================================

  async getDiffSummary(targetPath: string, baseRef?: string): Promise<FileDiffSummary[]> {
    const repoRoot = await this.assertGitRepoTopLevel(targetPath);
    const preserveLineEndings = this.isCheckpointRef(baseRef);
    const [resolvedBase, workingTreeHash, statusCounts] = await Promise.all([
      this.resolveBaseTreeOrCommit(repoRoot, baseRef),
      this.snapshotWorkingTree(repoRoot, { preserveLineEndings }),
      this.readPorcelainStatus(repoRoot),
    ]);

    const [nameStatusRes, numstatRes] = await Promise.all([
      this.execGit(['diff', '--name-status', '-M', '-z', resolvedBase, workingTreeHash], repoRoot),
      this.execGit(['diff', '--numstat', '-M', '-z', resolvedBase, workingTreeHash], repoRoot),
    ]);

    const nameStatusEntries = parseNameStatusZ(nameStatusRes.stdoutText);
    const numstatMap = parseNumstatZ(numstatRes.stdoutText);

    return nameStatusEntries.map((entry) => {
      const stat = numstatMap.get(entry.filePath);
      let status: FileChangeStatus = entry.status;

      if (statusCounts.conflictedFiles.has(entry.filePath)) {
        status = 'conflicted';
      } else if (status === 'added' && statusCounts.untrackedFiles.has(entry.filePath)) {
        status = 'untracked';
      }

      return {
        filePath: entry.filePath,
        ...(entry.oldPath ? { oldPath: entry.oldPath } : {}),
        status,
        additions: stat?.additions ?? 0,
        deletions: stat?.deletions ?? 0,
        isBinary: stat?.isBinary ?? false,
      };
    });
  }

  async getInlineDiff(
    targetPath: string,
    filePath: string,
    options?: { baseRef?: string; targetRef?: string; maxBytes?: number },
  ): Promise<InlineDiffResult> {
    const repoRoot = await this.assertGitRepoTopLevel(targetPath);
    const safeFile = await assertSafeRelativeFilePath(repoRoot, filePath);

    const maxBytes = options?.maxBytes ?? this.maxInlineDiffBytes;
    if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
      throw new GitEngineError('INVALID_ARGUMENT', `無效的 maxBytes 設定：${String(maxBytes)}`);
    }

    const resolvedBase = await this.resolveBaseTreeOrCommit(repoRoot, options?.baseRef);
    let resolvedTarget: string;
    let compareAgainstWorkingTree = false;

    if (options?.targetRef) {
      const safeTargetRef = assertSafeGitRef(options.targetRef, 'targetRef');
      resolvedTarget = await this.verifyCommitOrTree(repoRoot, safeTargetRef);
    } else {
      compareAgainstWorkingTree = true;
      resolvedTarget = await this.snapshotWorkingTree(repoRoot, {
        preserveLineEndings: this.isCheckpointRef(options?.baseRef),
      });
    }

    const [nameStatusRes, numstatRes, diffRes] = await Promise.all([
      this.execGit(
        ['diff', '--name-status', '-M', '-z', resolvedBase, resolvedTarget, '--', safeFile.gitRelativePath],
        repoRoot,
      ),
      this.execGit(
        ['diff', '--numstat', '-M', '-z', resolvedBase, resolvedTarget, '--', safeFile.gitRelativePath],
        repoRoot,
      ),
      this.execGit(
        ['diff', '--no-color', '-U3', '-M', resolvedBase, resolvedTarget, '--', safeFile.gitRelativePath],
        repoRoot,
      ),
    ]);

    const nameStatusEntries = parseNameStatusZ(nameStatusRes.stdoutText);
    const numstatMap = parseNumstatZ(numstatRes.stdoutText);

    const matchedEntry = nameStatusEntries[0];
    const stat = matchedEntry ? numstatMap.get(matchedEntry.filePath) : numstatMap.get(safeFile.gitRelativePath);

    let status: FileChangeStatus = matchedEntry?.status ?? 'modified';
    if (compareAgainstWorkingTree) {
      const statusCounts = await this.readPorcelainStatus(repoRoot);
      if (statusCounts.conflictedFiles.has(safeFile.gitRelativePath)) {
        status = 'conflicted';
      } else if (status === 'added' && statusCounts.untrackedFiles.has(safeFile.gitRelativePath)) {
        status = 'untracked';
      }
    }

    const parsed = parseUnifiedDiff(diffRes.stdoutText, Math.floor(maxBytes), stat?.isBinary ?? false);

    return {
      filePath: safeFile.gitRelativePath,
      ...(matchedEntry?.oldPath ? { oldPath: matchedEntry.oldPath } : {}),
      status,
      isBinary: parsed.isBinary,
      additions: parsed.isBinary ? 0 : (parsed.truncated ? parsed.additions : (stat?.additions ?? parsed.additions)),
      deletions: parsed.isBinary ? 0 : (parsed.truncated ? parsed.deletions : (stat?.deletions ?? parsed.deletions)),
      unifiedDiff: parsed.unifiedDiff,
      hunks: parsed.hunks,
      truncated: parsed.truncated,
    };
  }

  async restoreFile(
    targetPath: string,
    filePath: string,
    checkpointRef?: string,
  ): Promise<{ restoredFrom: string }> {
    const repoRoot = await this.assertGitRepoTopLevel(targetPath);
    const safeFile = await assertSafeRelativeFilePath(repoRoot, filePath);

    const requestedRef = checkpointRef ? assertSafeGitRef(checkpointRef, 'checkpointRef') : 'HEAD';
    let commitOrTreeHash: string | null = null;

    if (checkpointRef) {
      commitOrTreeHash = await this.verifyCommitOrTree(repoRoot, requestedRef);
    } else {
      const headRes = await this.execGit(['rev-parse', '--verify', 'HEAD^{commit}'], repoRoot, {
        allowFailure: true,
      });
      if (headRes.exitCode === 0) {
        commitOrTreeHash = headRes.stdoutText.trim();
      }
    }

    let existsInSnapshot = false;
    if (commitOrTreeHash) {
      const lsTreeRes = await this.execGit(
        ['ls-tree', '-z', commitOrTreeHash, '--', safeFile.gitRelativePath],
        repoRoot,
      );
      existsInSnapshot = lsTreeRes.stdoutText.trim().length > 0;
    }

    if (existsInSnapshot && commitOrTreeHash) {
      // 僅還原工作目錄檔案內容，不更動使用者原本的 staging index；還原自 Checkpoint 時保留原始行尾
      const restoreArgs = this.isCheckpointRef(checkpointRef)
        ? ['-c', 'core.autocrlf=false', 'restore', `--source=${commitOrTreeHash}`, '--worktree', '--', safeFile.gitRelativePath]
        : ['restore', `--source=${commitOrTreeHash}`, '--worktree', '--', safeFile.gitRelativePath];
      await this.execGit(restoreArgs, repoRoot);
      return { restoredFrom: requestedRef };
    }

    // 檔案在目標快照中不存在：若工作目錄有此新增檔則安全移除，否則明確報錯
    if (await pathExists(safeFile.absolutePath)) {
      await fs.rm(safeFile.absolutePath, { force: true, maxRetries: 3, retryDelay: 100 });
      await this.cleanupEmptyParentDirs(path.dirname(safeFile.absolutePath), repoRoot);
      return { restoredFrom: requestedRef };
    }

    throw new GitEngineError(
      'FILE_NOT_FOUND',
      `檔案 "${safeFile.gitRelativePath}" 在目標快照（${requestedRef}）與目前工作目錄中皆不存在`,
    );
  }

  async restoreCheckpoint(
    targetPath: string,
    checkpointRef: string,
  ): Promise<{ restoredFilesCount: number }> {
    const repoRoot = await this.assertGitRepoTopLevel(targetPath);
    const safeRef = assertSafeGitRef(checkpointRef, 'checkpointRef');
    const targetCommitHash = await this.verifyCommitOrTree(repoRoot, safeRef);

    // 取得目前完整工作目錄快照（保留原始行尾）與目標快照的差異清單
    const currentTreeHash = await this.snapshotWorkingTree(repoRoot, { preserveLineEndings: true });
    const diffNameStatus = await this.execGit(
      ['diff', '--name-status', '--no-renames', '-z', currentTreeHash, targetCommitHash],
      repoRoot,
    );
    const changes = parseNameStatusZ(diffNameStatus.stdoutText);

    // 1. 先移除所有在目標快照中不存在、但目前工作目錄存在的檔案（快照之後新增的檔案）
    const filesToDelete = changes.filter((entry) => entry.status === 'deleted').map((e) => e.filePath);
    for (const relPath of filesToDelete) {
      const safeFile = await assertSafeRelativeFilePath(repoRoot, relPath);
      if (await pathExists(safeFile.absolutePath)) {
        await fs.rm(safeFile.absolutePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        await this.cleanupEmptyParentDirs(path.dirname(safeFile.absolutePath), repoRoot);
      }
    }

    // 2. 利用獨立暫存 GIT_INDEX_FILE 還原目標快照樹中所有檔案（關閉 autocrlf 確保位元組無損，絕不觸碰 .git 與主 .git/index）
    const snapshotTreeList = await this.execGit(
      ['ls-tree', '-r', '--name-only', '-z', targetCommitHash],
      repoRoot,
    );
    const hasSnapshotFiles = snapshotTreeList.stdoutText.split('\0').some((item) => item.length > 0);

    if (hasSnapshotFiles) {
      await this.withTempIndexFile(async (tempIndexFile) => {
        const env = { GIT_INDEX_FILE: tempIndexFile };
        await this.execGit(['read-tree', targetCommitHash], repoRoot, { env });
        await this.execGit(['-c', 'core.autocrlf=false', 'checkout-index', '-a', '-f'], repoRoot, {
          env,
        });
      });
    }

    return { restoredFilesCount: changes.length };
  }

  // ==========================================================================
  // 內部輔助函式
  // ==========================================================================

  private async execGit(
    args: readonly string[],
    cwd: string,
    options?: {
      env?: NodeJS.ProcessEnv;
      stdin?: string | Buffer;
      allowFailure?: boolean;
    },
  ) {
    return await runGit(this.gitExecutable, args, {
      cwd,
      env: options?.env,
      stdin: options?.stdin,
      allowFailure: options?.allowFailure,
      timeoutMs: this.commandTimeoutMs,
    });
  }

  private async tryResolveRepoTopLevel(repoPath: string): Promise<string | null> {
    const resolved = path.resolve(repoPath);
    if (!(await isDirectory(resolved))) {
      return null;
    }
    const res = await this.execGit(['rev-parse', '--is-inside-work-tree', '--show-toplevel'], resolved, {
      allowFailure: true,
    });
    if (res.exitCode !== 0) {
      return null;
    }
    const lines = res.stdoutText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines[0] !== 'true' || !lines[1]) {
      return null;
    }
    return await resolveCanonicalPath(path.resolve(lines[1]));
  }

  private async assertGitRepoTopLevel(repoPath: string): Promise<string> {
    const topLevel = await this.tryResolveRepoTopLevel(repoPath);
    if (!topLevel) {
      throw new GitEngineError(
        'NOT_A_GIT_REPO',
        `目錄 "${repoPath}" 不是有效的 Git 儲存庫，無法執行此操作`,
      );
    }
    return topLevel;
  }

  private isCheckpointRef(ref?: string): boolean {
    return typeof ref === 'string' && ref.trim().startsWith(`${CHECKPOINT_REF_PREFIX}/`);
  }

  /**
   * 以獨立暫存 GIT_INDEX_FILE 掃描整個工作目錄（含未追蹤檔，尊重 .gitignore），
   * 回傳對應的 tree SHA，絕不修改使用者的 .git/index。
   */
  private async snapshotWorkingTree(
    repoRoot: string,
    options?: { preserveLineEndings?: boolean },
  ): Promise<string> {
    return await this.withTempIndexFile(async (tempIndexFile) => {
      const env = { GIT_INDEX_FILE: tempIndexFile };
      const addArgs = options?.preserveLineEndings
        ? ['-c', 'core.autocrlf=false', 'add', '-A']
        : ['add', '-A'];
      await this.execGit(addArgs, repoRoot, { env });
      const writeTreeRes = await this.execGit(['write-tree'], repoRoot, { env });
      return writeTreeRes.stdoutText.trim();
    });
  }

  /**
   * 建立一個獨立暫存目錄，傳入該目錄內「尚未建立的」index 檔案路徑，結束時自動清理。
   * 注意：不可事先建立 0-byte 檔案，否則 Git 會回報 index file smaller than expected。
   */
  private async withTempIndexFile<T>(fn: (tempIndexFile: string) => Promise<T>): Promise<T> {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lad-git-index-'));
    const tempIndexFile = path.join(tempDir, 'index');
    try {
      return await fn(tempIndexFile);
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  }

  private async resolveBaseTreeOrCommit(repoRoot: string, baseRef?: string): Promise<string> {
    if (baseRef && baseRef.trim().length > 0) {
      const safeRef = assertSafeGitRef(baseRef, 'baseRef');
      return await this.verifyCommitOrTree(repoRoot, safeRef);
    }
    const headRes = await this.execGit(['rev-parse', '--verify', 'HEAD^{commit}'], repoRoot, {
      allowFailure: true,
    });
    if (headRes.exitCode === 0) {
      return headRes.stdoutText.trim();
    }
    // 無初始 commit 時改以 Git 空樹作為基準
    return EMPTY_TREE_HASH;
  }

  private async verifyCommitOrTree(repoRoot: string, ref: string): Promise<string> {
    const commitRes = await this.execGit(['rev-parse', '--verify', `${ref}^{commit}`], repoRoot, {
      allowFailure: true,
    });
    if (commitRes.exitCode === 0) {
      return commitRes.stdoutText.trim();
    }
    const treeRes = await this.execGit(['rev-parse', '--verify', `${ref}^{tree}`], repoRoot, {
      allowFailure: true,
    });
    if (treeRes.exitCode === 0) {
      return treeRes.stdoutText.trim();
    }
    throw new GitEngineError('INVALID_REF', `找不到指定的 Git 參照或快照：${ref}`, {
      exitCode: commitRes.exitCode,
      stderr: commitRes.stderrText,
    });
  }

  private async countChangedFilesBetween(
    repoRoot: string,
    parentHash: string | null,
    treeHash: string,
  ): Promise<number> {
    if (parentHash) {
      const diffRes = await this.execGit(['diff', '--name-only', '-z', parentHash, treeHash], repoRoot);
      return diffRes.stdoutText.split('\0').filter((item) => item.length > 0).length;
    }
    const lsRes = await this.execGit(['ls-tree', '-r', '--name-only', '-z', treeHash], repoRoot);
    return lsRes.stdoutText.split('\0').filter((item) => item.length > 0).length;
  }

  private async readPorcelainStatus(repoRoot: string): Promise<PorcelainStatusCounts> {
    const res = await this.execGit(['status', '--porcelain=v1', '-uall', '-z'], repoRoot);
    const tokens = res.stdoutText.split('\0');

    let stagedCount = 0;
    let modifiedCount = 0;
    let untrackedCount = 0;
    let conflictCount = 0;
    const untrackedFiles = new Set<string>();
    const conflictedFiles = new Set<string>();

    let idx = 0;
    while (idx < tokens.length) {
      const entry = tokens[idx];
      idx += 1;
      if (!entry || entry.length < 3) {
        continue;
      }

      const x = entry.charAt(0);
      const y = entry.charAt(1);
      const filePath = entry.slice(3);

      // Rename / Copy 會有下一個 NUL token 代表原始路徑，需跳過
      if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
        idx += 1;
      }

      if (x === '?' && y === '?') {
        untrackedCount += 1;
        untrackedFiles.add(filePath);
        continue;
      }

      if (x === '!' && y === '!') {
        continue;
      }

      const isConflict =
        x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D');
      if (isConflict) {
        conflictCount += 1;
        conflictedFiles.add(filePath);
        continue;
      }

      if (x !== ' ' && x !== '?') {
        stagedCount += 1;
      }
      if (y !== ' ' && y !== '?') {
        modifiedCount += 1;
      }
    }

    return {
      stagedCount,
      modifiedCount,
      untrackedCount,
      conflictCount,
      untrackedFiles,
      conflictedFiles,
    };
  }

  private async parseWorktreeList(repoRoot: string): Promise<ParsedPorcelainWorktree[]> {
    const res = await this.execGit(['worktree', 'list', '--porcelain', '-z'], repoRoot);
    const tokens = res.stdoutText.split('\0');

    const worktrees: ParsedPorcelainWorktree[] = [];
    let current: ParsedPorcelainWorktree | null = null;

    const flush = (): void => {
      if (current && current.path) {
        worktrees.push(current);
      }
      current = null;
    };

    for (const token of tokens) {
      if (token === '') {
        flush();
        continue;
      }
      if (token.startsWith('worktree ')) {
        flush();
        current = {
          path: path.resolve(token.slice('worktree '.length)),
          head: '',
          branch: null,
          bare: false,
          prunable: false,
        };
      } else if (current) {
        if (token.startsWith('HEAD ')) {
          current.head = token.slice('HEAD '.length).trim();
        } else if (token.startsWith('branch ')) {
          const ref = token.slice('branch '.length).trim();
          current.branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
        } else if (token === 'bare') {
          current.bare = true;
        } else if (token === 'prunable' || token.startsWith('prunable ')) {
          current.prunable = true;
        }
      }
    }
    flush();

    return worktrees;
  }

  private async allocateWorktreeBranchName(
    mainRoot: string,
    safeProjectSeg: string,
    dirName: string,
    requestedBranch?: string,
  ): Promise<string> {
    if (requestedBranch && requestedBranch.trim().length > 0) {
      const safeBranch = assertSafeGitRef(requestedBranch, 'branchName');
      const exists = await this.branchExists(mainRoot, safeBranch);
      if (exists) {
        throw new GitEngineError('WORKTREE_ERROR', `分支 "${safeBranch}" 已存在，請改用其他分支名稱`);
      }
      return safeBranch;
    }

    const baseCandidate = `${MANAGED_BRANCH_PREFIX}${safeProjectSeg}/${dirName}`;
    if (!(await this.branchExists(mainRoot, baseCandidate))) {
      return baseCandidate;
    }
    return `${baseCandidate}-${crypto.randomBytes(3).toString('hex')}`;
  }

  private async branchExists(repoRoot: string, branchName: string): Promise<boolean> {
    const res = await this.execGit(['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], repoRoot, {
      allowFailure: true,
    });
    return res.exitCode === 0;
  }

  private async getManagedProjectDir(projectId: string): Promise<string> {
    const safeProjectSeg = sanitizeIdentifierSegment(projectId, 'project');
    return path.join(this.worktreesDir, safeProjectSeg);
  }

  private async isPathInsideManagedWorktreesRoot(targetPath: string): Promise<boolean> {
    const canonicalRoot = await resolveCanonicalPath(this.worktreesDir);
    const canonicalTarget = await resolveCanonicalPath(targetPath);
    return isPathStrictlyInside(canonicalTarget, canonicalRoot);
  }

  private async saveWorktreeMetadata(
    managedProjectDir: string,
    metadata: WorktreeMetadata,
  ): Promise<void> {
    const metaDir = path.join(managedProjectDir, WORKTREE_META_DIR_NAME);
    await fs.mkdir(metaDir, { recursive: true });
    const metaPath = path.join(metaDir, `${metadata.dirName}.json`);
    await fs.writeFile(metaPath, JSON.stringify(metadata, null, 2), 'utf8');
  }

  private async deleteWorktreeMetadata(managedProjectDir: string, dirName: string): Promise<void> {
    const metaPath = path.join(managedProjectDir, WORKTREE_META_DIR_NAME, `${dirName}.json`);
    await fs.rm(metaPath, { force: true });
  }

  private async loadAllWorktreeMetadata(
    managedProjectDir: string,
  ): Promise<Map<string, WorktreeMetadata>> {
    const map = new Map<string, WorktreeMetadata>();
    const metaDir = path.join(managedProjectDir, WORKTREE_META_DIR_NAME);
    if (!(await isDirectory(metaDir))) {
      return map;
    }
    const files = await fs.readdir(metaDir);
    for (const file of files) {
      if (!file.endsWith('.json')) {
        continue;
      }
      try {
        const raw = await fs.readFile(path.join(metaDir, file), 'utf8');
        const parsed = JSON.parse(raw) as WorktreeMetadata;
        if (parsed && typeof parsed.dirName === 'string') {
          map.set(parsed.dirName, parsed);
        }
      } catch {
        // 略過損毀的中繼資料檔，不中斷清單查詢
      }
    }
    return map;
  }

  private async resolveWorktreeCreatedAt(
    worktreePath: string,
    meta?: WorktreeMetadata,
  ): Promise<string> {
    if (meta?.createdAt) {
      return meta.createdAt;
    }
    try {
      const stat = await fs.stat(worktreePath);
      return stat.birthtime.toISOString();
    } catch {
      return new Date().toISOString();
    }
  }

  private extractCheckpointMeta(commitBody: string): CheckpointMetaPayload | null {
    const lines = commitBody.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (line.startsWith(CHECKPOINT_META_MARKER)) {
        try {
          const jsonText = line.slice(CHECKPOINT_META_MARKER.length);
          const parsed = JSON.parse(jsonText) as CheckpointMetaPayload;
          if (parsed && typeof parsed.threadId === 'string' && typeof parsed.turnNumber === 'number') {
            return parsed;
          }
        } catch {
          return null;
        }
      }
    }
    return null;
  }

  private async cleanupEmptyParentDirs(startDir: string, stopAtRoot: string): Promise<void> {
    let current = await resolveCanonicalPath(startDir);
    const canonicalRoot = await resolveCanonicalPath(stopAtRoot);

    while (isPathStrictlyInside(current, canonicalRoot)) {
      if (path.basename(current).toLowerCase() === '.git') {
        break;
      }
      try {
        const entries = await fs.readdir(current);
        if (entries.length > 0) {
          break;
        }
        await fs.rmdir(current);
        current = path.dirname(current);
      } catch {
        break;
      }
    }
  }
}

/** 建立 GitEngine 實例的工廠函式 */
export function createGitEngine(options: GitEngineOptions): GitEngine {
  return new GitEngine(options);
}
