import { execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface KillProcessTreeResult {
  killed: boolean;
  pids: number[];
}

/**
 * 檢查指定 PID 行程是否仍存活。
 */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    // EPERM 代表行程存在但目前使用者無訊號權限；ESRCH 代表行程不存在
    return code === 'EPERM';
  }
}

async function waitForExit(pid: number, maxWaitMs: number): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, maxWaitMs);
  while (isProcessAlive(pid)) {
    if (Date.now() >= deadline) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return true;
}

/**
 * 嘗試列舉 Windows 上指定 PID 行程樹內的所有子 PID（僅用於回報與稽核，失敗不影響終止）。
 */
async function collectWindowsDescendantPids(rootPid: number): Promise<number[]> {
  if (process.platform !== 'win32') {
    return [rootPid];
  }
  try {
    const script = [
      `$root = ${rootPid};`,
      '$procs = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId;',
      '$map = @{};',
      'foreach ($p in $procs) {',
      '  $ppid = [int]$p.ParentProcessId;',
      '  if (-not $map.ContainsKey($ppid)) { $map[$ppid] = New-Object System.Collections.Generic.List[int] }',
      '  $map[$ppid].Add([int]$p.ProcessId);',
      '}',
      '$seen = New-Object System.Collections.Generic.HashSet[int];',
      '$queue = New-Object System.Collections.Generic.Queue[int];',
      '$queue.Enqueue($root);',
      'while ($queue.Count -gt 0) {',
      '  $cur = $queue.Dequeue();',
      '  if ($seen.Add($cur) -and $map.ContainsKey($cur)) {',
      '    foreach ($c in $map[$cur]) { $queue.Enqueue($c) }',
      '  }',
      '}',
      '$seen -join ","',
    ].join(' ');

    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 1_500 },
    );
    const parsed = stdout
      .trim()
      .split(',')
      .map((item) => Number(item.trim()))
      .filter((num) => Number.isInteger(num) && num > 0);
    return parsed.length > 0 ? parsed : [rootPid];
  } catch {
    return [rootPid];
  }
}

function isTaskkillProcessNotFound(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const e = err as { code?: number | string; stderr?: string; stdout?: string; message?: string };
  if (e.code === 128) {
    return true;
  }
  const text = `${e.stderr ?? ''}\n${e.stdout ?? ''}\n${e.message ?? ''}`.toLowerCase();
  return (
    text.includes('not found') ||
    text.includes('no running instance') ||
    text.includes('找不到處理程序') ||
    text.includes('沒有找到')
  );
}

/**
 * 跨平台強制清理完整子程序行程樹。
 * - Windows：優先執行 `taskkill /PID <pid> /T /F`，妥善處理行程已結束的 exit code（如 128）。
 * - POSIX：優先對 process group 送出 SIGTERM，逾時後升級 SIGKILL。
 */
export async function killProcessTree(
  pid: number,
  timeoutMs = 5_000,
): Promise<KillProcessTreeResult> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { killed: true, pids: [] };
  }

  if (!isProcessAlive(pid)) {
    return { killed: true, pids: [pid] };
  }

  if (process.platform === 'win32') {
    const knownPids = await collectWindowsDescendantPids(pid);
    try {
      await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        timeout: Math.max(1_000, timeoutMs),
      });
    } catch (err) {
      if (!isTaskkillProcessNotFound(err) && isProcessAlive(pid)) {
        // taskkill 失敗時嘗試直接終止主行程作為最後防線
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // 忽略已結束錯誤
        }
      }
    }

    const exited = await waitForExit(pid, Math.min(timeoutMs, 2_000));
    const allDead = exited && knownPids.every((p) => !isProcessAlive(p));
    return {
      killed: allDead,
      pids: knownPids,
    };
  }

  // POSIX 分支
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      return { killed: true, pids: [pid] };
    }
  }

  const exitedGracefully = await waitForExit(pid, Math.min(timeoutMs, 2_000));
  if (!exitedGracefully) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // 忽略已結束錯誤
      }
    }
    await waitForExit(pid, 1_000);
  }

  return {
    killed: !isProcessAlive(pid),
    pids: [pid],
  };
}

/**
 * 終止 Node ChildProcess 對應的完整行程樹。
 */
export async function killChildProcessTree(
  child: ChildProcess | null | undefined,
  timeoutMs = 5_000,
): Promise<KillProcessTreeResult> {
  if (!child || typeof child.pid !== 'number') {
    return { killed: true, pids: [] };
  }
  return killProcessTree(child.pid, timeoutMs);
}
