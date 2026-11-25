import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  CHECKPOINT_REF_PREFIX,
  createGitEngine,
  GitEngine,
  GitEngineError,
  isSameNormalizedPath,
  normalizePathForCompare,
} from './index.js';
import { runGit } from './git-runner.js';

async function git(cwd: string, args: string[]): Promise<string> {
  const res = await runGit('git', args, { cwd });
  return res.stdoutText.trim();
}

async function initCommittedRepo(repoDir: string): Promise<string> {
  await fs.mkdir(repoDir, { recursive: true });
  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.name', 'Test User']);
  await git(repoDir, ['config', 'user.email', 'test@example.com']);
  await fs.writeFile(path.join(repoDir, 'README.md'), '# 測試專案\n第一行\n', 'utf8');
  await fs.writeFile(path.join(repoDir, 'app.txt'), 'line 1\nline 2\nline 3\n', 'utf8');
  await fs.writeFile(path.join(repoDir, '.gitignore'), 'ignored.log\n', 'utf8');
  await git(repoDir, ['add', '-A']);
  await git(repoDir, ['commit', '-m', 'chore: initial commit']);
  return await git(repoDir, ['rev-parse', 'HEAD']);
}

describe('GitEngine 真實 Git 整合測試', () => {
  let sandboxRoot = '';
  let worktreesRoot = '';
  let engine: GitEngine;

  before(async () => {
    sandboxRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lad-git-engine-test-'));
    worktreesRoot = path.join(sandboxRoot, '.worktrees');
    engine = createGitEngine({
      worktreesDir: worktreesRoot,
      maxInlineDiffBytes: 512 * 1024,
    });
  });

  after(async () => {
    if (sandboxRoot) {
      await fs.rm(sandboxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    }
  });

  it('非 Git 資料夾與不存在目錄應優雅降級且不拋錯', async () => {
    const plainDir = path.join(sandboxRoot, 'non-git-folder');
    await fs.mkdir(plainDir, { recursive: true });
    await fs.writeFile(path.join(plainDir, 'notes.txt'), 'hello', 'utf8');

    const status = await engine.getRepoStatus(plainDir);
    assert.equal(status.isGitRepo, false);
    assert.equal(status.branch, null);
    assert.equal(status.headCommit, null);
    assert.equal(status.isDirty, false);
    assert.equal(status.stagedCount, 0);
    assert.equal(status.modifiedCount, 0);
    assert.equal(status.untrackedCount, 0);
    assert.match(status.warningMessage ?? '', /Worktree|Checkpoint/);

    const missingStatus = await engine.getRepoStatus(path.join(sandboxRoot, 'does-not-exist'));
    assert.equal(missingStatus.isGitRepo, false);
    assert.ok(missingStatus.warningMessage);

    // 非 Git 目錄下查詢清單應回傳空陣列而非拋錯
    assert.deepEqual(await engine.listWorktrees('proj-none', plainDir), []);
    assert.deepEqual(await engine.listCheckpoints(plainDir, 'thread-1'), []);
  });

  it('乾淨 Repo 與 Dirty Tree 狀態檢測應回報精確計數與繁體中文提醒', async () => {
    const repoDir = path.join(sandboxRoot, 'repo-status-test');
    const headSha = await initCommittedRepo(repoDir);

    const cleanStatus = await engine.getRepoStatus(repoDir);
    assert.equal(cleanStatus.isGitRepo, true);
    assert.equal(cleanStatus.branch, 'main');
    assert.equal(cleanStatus.headCommit, headSha);
    assert.equal(cleanStatus.isDirty, false);
    assert.equal(cleanStatus.stagedCount, 0);
    assert.equal(cleanStatus.modifiedCount, 0);
    assert.equal(cleanStatus.untrackedCount, 0);
    assert.equal(cleanStatus.warningMessage, undefined);

    // 製造 staged + unstaged modified + untracked 變更
    await fs.writeFile(path.join(repoDir, 'staged.txt'), 'staged content\n', 'utf8');
    await git(repoDir, ['add', 'staged.txt']);
    await fs.writeFile(path.join(repoDir, 'app.txt'), 'line 1\nline 2 modified\nline 3\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'draft-untracked.txt'), 'draft\n', 'utf8');

    const dirtyStatus = await engine.getRepoStatus(repoDir);
    assert.equal(dirtyStatus.isGitRepo, true);
    assert.equal(dirtyStatus.isDirty, true);
    assert.equal(dirtyStatus.stagedCount, 1);
    assert.equal(dirtyStatus.modifiedCount, 1);
    assert.equal(dirtyStatus.untrackedCount, 1);
    assert.match(dirtyStatus.warningMessage ?? '', /不會帶入.*未提交/);
  });

  it('Worktree 建立、清單、移除與孤兒 Worktree 清理（絕不誤刪主目錄或外部 Worktree）', async () => {
    const repoDir = path.join(sandboxRoot, 'repo-worktree-test');
    await initCommittedRepo(repoDir);

    // 在主工作目錄建立未提交草稿，確認新建 Worktree 不會帶入也不污染主目錄
    await fs.writeFile(path.join(repoDir, 'main-draft.txt'), 'unsaved draft\n', 'utf8');

    const projectId = 'proj-alpha';
    const wtActive = await engine.createWorktree({
      projectId,
      repoPath: repoDir,
      threadId: 'thread-active',
    });
    const wtOrphan = await engine.createWorktree({
      projectId,
      repoPath: repoDir,
      threadId: 'thread-orphan',
    });

    assert.equal(wtActive.isMain, false);
    assert.equal(wtActive.threadId, 'thread-active');
    assert.ok(wtActive.branch.startsWith('lad/'));
    // 確認未帶入主目錄未提交草稿
    await assert.rejects(() => fs.stat(path.join(wtActive.path, 'main-draft.txt')));

    // 手動建立一個外部 Worktree（位於 config.worktreesDir 之外）
    const externalWtPath = path.join(sandboxRoot, 'external-user-worktree');
    await git(repoDir, ['worktree', 'add', '-b', 'user/external-branch', '--', externalWtPath, 'HEAD']);

    const listBefore = await engine.listWorktrees(projectId, repoDir);
    assert.equal(listBefore.length, 4);
    assert.equal(listBefore.filter((w) => w.isMain).length, 1);
    assert.ok(listBefore.some((w) => w.threadId === 'thread-active'));
    assert.ok(listBefore.some((w) => w.threadId === 'thread-orphan'));
    assert.ok(listBefore.some((w) => isSameNormalizedPath(w.path, externalWtPath)));

    // 驗證 Windows 大小寫與斜線路徑正規化比對工具
    if (process.platform === 'win32') {
      const upperSwapped = wtActive.path.toUpperCase().replace(/\\/g, '/');
      assert.equal(normalizePathForCompare(upperSwapped), normalizePathForCompare(wtActive.path));
    }

    // 嚴禁移除主工作目錄
    await assert.rejects(
      () => engine.removeWorktree(repoDir, repoDir, { force: true }),
      (err: unknown) => err instanceof GitEngineError && err.code === 'WORKTREE_ERROR',
    );

    // 在孤兒 Worktree 中寫入未提交檔，驗證孤兒清理會強制清除並保留 active + 外部 + 主目錄
    await fs.writeFile(path.join(wtOrphan.path, 'orphan-dirty.txt'), 'dirty', 'utf8');
    const removed = await engine.cleanupOrphanWorktrees(
      projectId,
      repoDir,
      new Set(['thread-active']),
    );
    assert.equal(removed.length, 1);
    assert.ok(isSameNormalizedPath(removed[0], wtOrphan.path));

    // 確認主目錄、active Worktree 與外部 Worktree 全部安然無恙
    await fs.stat(path.join(repoDir, 'main-draft.txt'));
    await fs.stat(wtActive.path);
    await fs.stat(externalWtPath);

    // 確認孤兒目錄已不存在
    await assert.rejects(() => fs.stat(wtOrphan.path));

    // 手動移除 active Worktree 與外部 Worktree
    await engine.removeWorktree(repoDir, wtActive.path, { force: true });
    await engine.removeWorktree(repoDir, externalWtPath, { force: true });

    const listAfter = await engine.listWorktrees(projectId, repoDir);
    assert.equal(listAfter.length, 1);
    assert.equal(listAfter[0].isMain, true);
  });

  it('多輪隱藏 refs Checkpoint、不污染 git log 與 staging index、Diff、單檔還原與整輪精準回滾', async () => {
    const repoDir = path.join(sandboxRoot, 'repo-checkpoint-test');
    await initCommittedRepo(repoDir);

    const logBefore = await git(repoDir, ['log', '--oneline']);

    // 使用者事先在 staging index 暫存一個檔案，驗證 Checkpoint 絕不干擾它
    await fs.writeFile(path.join(repoDir, 'user-staged.txt'), 'staged v1\n', 'utf8');
    await git(repoDir, ['add', 'user-staged.txt']);
    await fs.writeFile(path.join(repoDir, 'user-staged.txt'), 'working tree v2\n', 'utf8');
    const cachedDiffBefore = await git(repoDir, ['diff', '--cached']);

    // 在工作目錄建立 .gitignore 忽略檔，確認回滾時不會誤刪忽略檔
    await fs.writeFile(path.join(repoDir, 'ignored.log'), 'keep this ignored log\n', 'utf8');

    // --- Turn 1：修改既有檔 + 新增未追蹤檔 ---
    await fs.writeFile(path.join(repoDir, 'app.txt'), 'line 1\nline 2 turn1\nline 3\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'turn1-new.txt'), 'created in turn 1\n', 'utf8');

    const cp1 = await engine.createCheckpoint({
      threadId: 'thread-cp-1',
      turnId: 'turn-id-1',
      turnNumber: 1,
      worktreePath: repoDir,
      summary: '第一輪：修改 app.txt 並新增 turn1-new.txt',
    });

    assert.equal(cp1.refName, `${CHECKPOINT_REF_PREFIX}/thread-cp-1/turn-1`);
    assert.equal(cp1.turnId, 'turn-id-1');
    assert.equal(cp1.turnNumber, 1);
    assert.ok(cp1.changedFilesCount >= 3); // user-staged.txt + app.txt + turn1-new.txt

    // 關鍵驗證 1：git log 完全未被污染
    assert.equal(await git(repoDir, ['log', '--oneline']), logBefore);
    // 關鍵驗證 2：使用者原本的 staging index 完全未被污染
    assert.equal(await git(repoDir, ['diff', '--cached']), cachedDiffBefore);

    // --- Turn 2：再修改 app.txt、刪除 README.md、新增 turn2-extra.txt ---
    await fs.writeFile(path.join(repoDir, 'app.txt'), 'line 1\nline 2 turn2\nline 3\nline 4\n', 'utf8');
    await fs.rm(path.join(repoDir, 'README.md'));
    await fs.mkdir(path.join(repoDir, 'nested', 'sub'), { recursive: true });
    await fs.writeFile(path.join(repoDir, 'nested', 'sub', 'turn2-extra.txt'), 'extra in turn 2\n', 'utf8');

    const cp2 = await engine.createCheckpoint({
      threadId: 'thread-cp-1',
      turnId: 'turn-id-2',
      turnNumber: 2,
      worktreePath: repoDir,
      summary: '第二輪：修改 app.txt、刪除 README、新增巢狀檔',
    });

    assert.equal(cp2.parentHash, cp1.commitHash);
    assert.equal(cp2.changedFilesCount, 3); // app.txt, README.md, nested/sub/turn2-extra.txt

    // 確認 listCheckpoints 完整列出兩輪且順序正確
    const checkpoints = await engine.listCheckpoints(repoDir, 'thread-cp-1');
    assert.equal(checkpoints.length, 2);
    assert.equal(checkpoints[0].turnNumber, 1);
    assert.equal(checkpoints[0].turnId, 'turn-id-1');
    assert.equal(checkpoints[0].summary, '第一輪：修改 app.txt 並新增 turn1-new.txt');
    assert.equal(checkpoints[1].turnNumber, 2);
    assert.equal(checkpoints[1].parentHash, cp1.commitHash);

    // 驗證 getDiffSummary（對比 HEAD 與對比 cp1）
    const summaryVsHead = await engine.getDiffSummary(repoDir);
    assert.ok(summaryVsHead.some((f) => f.filePath === 'app.txt' && f.status === 'modified'));
    assert.ok(summaryVsHead.some((f) => f.filePath === 'README.md' && f.status === 'deleted'));
    assert.ok(summaryVsHead.some((f) => f.filePath === 'nested/sub/turn2-extra.txt' && f.status === 'untracked'));

    const summaryVsCp1 = await engine.getDiffSummary(repoDir, cp1.refName);
    assert.equal(summaryVsCp1.length, 3);

    // 驗證 getInlineDiff（比對 cp1 與 cp2、以及 maxBytes 截斷保護）
    const inlineDiff = await engine.getInlineDiff(repoDir, 'app.txt', {
      baseRef: cp1.refName,
      targetRef: cp2.refName,
    });
    assert.equal(inlineDiff.filePath, 'app.txt');
    assert.equal(inlineDiff.isBinary, false);
    assert.equal(inlineDiff.truncated, false);
    assert.ok(inlineDiff.hunks.length >= 1);
    assert.ok(inlineDiff.hunks[0].lines.some((l) => l.type === 'deletion' && l.content === 'line 2 turn1'));
    assert.ok(inlineDiff.hunks[0].lines.some((l) => l.type === 'addition' && l.content === 'line 2 turn2'));

    const truncatedDiff = await engine.getInlineDiff(repoDir, 'app.txt', {
      baseRef: cp1.refName,
      targetRef: cp2.refName,
      maxBytes: 40,
    });
    assert.equal(truncatedDiff.truncated, true);
    assert.ok(Buffer.byteLength(truncatedDiff.unifiedDiff, 'utf8') <= 40);

    // 驗證 restoreFile：單檔還原至 cp1，且不影響其他檔案與 staging index
    const restoreSingle = await engine.restoreFile(repoDir, 'app.txt', cp1.refName);
    assert.equal(restoreSingle.restoredFrom, cp1.refName);
    assert.equal(
      await fs.readFile(path.join(repoDir, 'app.txt'), 'utf8'),
      'line 1\nline 2 turn1\nline 3\n',
    );
    // 單檔還原 snapshots 裡不存在的檔案（turn2-extra.txt 在 cp1 不存在）應妥善移除
    await engine.restoreFile(repoDir, 'nested/sub/turn2-extra.txt', cp1.refName);
    await assert.rejects(() => fs.stat(path.join(repoDir, 'nested', 'sub', 'turn2-extra.txt')));

    // 先再寫回一個 turn2 後續新增檔與再次改壞 app.txt，接著測試整輪 restoreCheckpoint 回滾至 cp1
    await fs.writeFile(path.join(repoDir, 'app.txt'), 'corrupted after turn 2\n', 'utf8');
    await fs.writeFile(path.join(repoDir, 'after-turn1.txt'), 'should be deleted by rollback\n', 'utf8');

    const rollbackRes = await engine.restoreCheckpoint(repoDir, cp1.refName);
    assert.ok(rollbackRes.restoredFilesCount >= 3); // app.txt, README.md, after-turn1.txt

    // 驗證整輪回滾結果精準無誤
    assert.equal(
      await fs.readFile(path.join(repoDir, 'app.txt'), 'utf8'),
      'line 1\nline 2 turn1\nline 3\n',
    );
    assert.equal(await fs.readFile(path.join(repoDir, 'README.md'), 'utf8'), '# 測試專案\n第一行\n');
    assert.equal(await fs.readFile(path.join(repoDir, 'turn1-new.txt'), 'utf8'), 'created in turn 1\n');
    await assert.rejects(() => fs.stat(path.join(repoDir, 'after-turn1.txt')));
    // 忽略檔與 .git 皆完好保留，git log 與原 staging index 未遭破壞
    assert.equal(await fs.readFile(path.join(repoDir, 'ignored.log'), 'utf8'), 'keep this ignored log\n');
    assert.equal(await git(repoDir, ['log', '--oneline']), logBefore);
    assert.equal(await git(repoDir, ['diff', '--cached']), cachedDiffBefore);
  });

  it('無初始 commit 的空 Repo 也應支援 Checkpoint、Diff 與還原', async () => {
    const emptyRepoDir = path.join(sandboxRoot, 'repo-unborn-head');
    await fs.mkdir(emptyRepoDir, { recursive: true });
    await git(emptyRepoDir, ['init', '-b', 'main']);

    const status = await engine.getRepoStatus(emptyRepoDir);
    assert.equal(status.isGitRepo, true);
    assert.equal(status.branch, 'main');
    assert.equal(status.headCommit, null);

    await fs.writeFile(path.join(emptyRepoDir, 'first.txt'), 'v1\n', 'utf8');
    const cp1 = await engine.createCheckpoint({
      threadId: 'thread-empty',
      turnId: 'turn-1',
      turnNumber: 1,
      worktreePath: emptyRepoDir,
      summary: '空 Repo 第一輪快照',
    });
    assert.equal(cp1.parentHash, null);
    assert.equal(cp1.changedFilesCount, 1);

    const diffSummary = await engine.getDiffSummary(emptyRepoDir);
    assert.equal(diffSummary.length, 1);
    assert.equal(diffSummary[0].filePath, 'first.txt');
    assert.equal(diffSummary[0].status, 'untracked');

    await fs.writeFile(path.join(emptyRepoDir, 'first.txt'), 'v2\n', 'utf8');
    await fs.writeFile(path.join(emptyRepoDir, 'second.txt'), 'extra\n', 'utf8');

    const rollback = await engine.restoreCheckpoint(emptyRepoDir, cp1.refName);
    assert.equal(rollback.restoredFilesCount, 2);
    assert.equal(await fs.readFile(path.join(emptyRepoDir, 'first.txt'), 'utf8'), 'v1\n');
    await assert.rejects(() => fs.stat(path.join(emptyRepoDir, 'second.txt')));
  });

  it('中文檔名處理（含多位元組 UTF-8 截斷）與路徑穿越／參數注入防禦', async () => {
    const repoDir = path.join(sandboxRoot, 'repo-cjk-security');
    await initCommittedRepo(repoDir);

    const chineseRelPath = '文件/測試報告.md';
    const chineseAbsPath = path.join(repoDir, '文件', '測試報告.md');
    await fs.mkdir(path.dirname(chineseAbsPath), { recursive: true });
    await fs.writeFile(chineseAbsPath, '# 繁體中文報告\n第一段內容\n第二段內容\n', 'utf8');

    const status = await engine.getRepoStatus(repoDir);
    assert.equal(status.untrackedCount, 1);

    const summary = await engine.getDiffSummary(repoDir);
    const chineseEntry = summary.find((item) => item.filePath === chineseRelPath);
    assert.ok(chineseEntry, '應以正確 UTF-8 中文路徑列出檔案，不得出現八進位跳脫');
    assert.equal(chineseEntry.status, 'untracked');
    assert.equal(chineseEntry.additions, 3);

    const cp1 = await engine.createCheckpoint({
      threadId: 'thread-cjk',
      turnId: 'turn-cjk-1',
      turnNumber: 1,
      worktreePath: repoDir,
      summary: '建立中文檔名快照',
    });

    await fs.writeFile(chineseAbsPath, '# 繁體中文報告\n第一段已修改\n第二段內容\n新增中文第三段\n', 'utf8');

    const inline = await engine.getInlineDiff(repoDir, chineseRelPath, { baseRef: cp1.refName });
    assert.equal(inline.filePath, chineseRelPath);
    assert.ok(inline.unifiedDiff.includes('第一段已修改'));
    assert.ok(inline.unifiedDiff.includes('新增中文第三段'));

    // 測試 UTF-8 截斷不會產生無效替換字元（U+FFFD）
    const tightTrunc = await engine.getInlineDiff(repoDir, chineseRelPath, {
      baseRef: cp1.refName,
      maxBytes: 125,
    });
    assert.equal(tightTrunc.truncated, true);
    assert.ok(Buffer.byteLength(tightTrunc.unifiedDiff, 'utf8') <= 125);
    assert.equal(tightTrunc.unifiedDiff.includes('\uFFFD'), false);

    // 還原中文檔名回 cp1
    await engine.restoreFile(repoDir, chineseRelPath, cp1.refName);
    assert.equal(
      await fs.readFile(chineseAbsPath, 'utf8'),
      '# 繁體中文報告\n第一段內容\n第二段內容\n',
    );

    // --- 路徑穿越防禦 ---
    const traversalPaths = [
      '../outside.txt',
      '文件/../../outside.txt',
      '..\\outside.txt',
      path.join(sandboxRoot, 'outside.txt'),
      '.git/config',
      '.git/HEAD',
    ];
    for (const badPath of traversalPaths) {
      await assert.rejects(
        () => engine.getInlineDiff(repoDir, badPath),
        (err: unknown) => err instanceof GitEngineError && err.code === 'PATH_TRAVERSAL',
        `getInlineDiff 應阻擋危險路徑：${badPath}`,
      );
      await assert.rejects(
        () => engine.restoreFile(repoDir, badPath),
        (err: unknown) => err instanceof GitEngineError && err.code === 'PATH_TRAVERSAL',
        `restoreFile 應阻擋危險路徑：${badPath}`,
      );
    }

    // --- Ref 參數注入防禦 ---
    await assert.rejects(
      () => engine.getDiffSummary(repoDir, '--output=/tmp/evil'),
      (err: unknown) => err instanceof GitEngineError && err.code === 'INVALID_REF',
    );
    await assert.rejects(
      () => engine.restoreCheckpoint(repoDir, '--worktree'),
      (err: unknown) => err instanceof GitEngineError && err.code === 'INVALID_REF',
    );
  });
});
