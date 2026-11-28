import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(SCRIPT_DIR, '..');
const PS1_PATH = path.join(SCRIPT_DIR, 'Launch-LocalAgentDesk.ps1');
const BAT_PATH = path.join(PROJECT_ROOT, 'Run-LocalAgentDesk.bat');

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

test('Launch-LocalAgentDesk.ps1 必須以 UTF-8 BOM (EF BB BF) 儲存且 Run-LocalAgentDesk.bat 不含 BOM', async () => {
  const ps1Bytes = await fs.readFile(PS1_PATH);
  assert.ok(ps1Bytes.length >= 3, 'Launch-LocalAgentDesk.ps1 內容不得為空');
  assert.equal(ps1Bytes[0], 0xef, '第 1 個位元組應為 0xEF');
  assert.equal(ps1Bytes[1], 0xbb, '第 2 個位元組應為 0xBB');
  assert.equal(ps1Bytes[2], 0xbf, '第 3 個位元組應為 0xBF');

  const batBytes = await fs.readFile(BAT_PATH);
  assert.ok(batBytes.length >= 3, 'Run-LocalAgentDesk.bat 內容不得為空');
  const batHasBom = batBytes[0] === 0xef && batBytes[1] === 0xbb && batBytes[2] === 0xbf;
  assert.equal(batHasBom, false, 'Windows .bat 不得含 UTF-8 BOM，避免 cmd.exe 解析第一行失敗');
});

test('PowerShell Parser 驗證 Launch-LocalAgentDesk.ps1 零語法錯誤並具備完整參數定義', async () => {
  const psCommand = [
    "$ErrorActionPreference = 'Stop'",
    "$tokens = $null",
    "$errors = $null",
    "$ast = [System.Management.Automation.Language.Parser]::ParseFile($env:LAD_TEST_PS1_PATH, [ref]$tokens, [ref]$errors)",
    '$paramNames = @()',
    'if ($null -ne $ast.ParamBlock) { $paramNames = @($ast.ParamBlock.Parameters | ForEach-Object { $_.Name.VariablePath.UserPath }) }',
    '$result = [pscustomobject]@{ ErrorCount = $errors.Count; Errors = @($errors | ForEach-Object { $_.Message }); Params = $paramNames }',
    '$result | ConvertTo-Json -Compress',
  ].join('; ');

  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCommand],
    {
      env: { ...process.env, LAD_TEST_PS1_PATH: PS1_PATH },
      windowsHide: true,
    },
  );

  const parsed = JSON.parse(stdout.trim()) as {
    ErrorCount: number;
    Errors: string[];
    Params: string[];
  };

  assert.equal(parsed.ErrorCount, 0, `PowerShell 語法錯誤：${parsed.Errors.join('; ')}`);
  for (const requiredParam of ['Port', 'SkipBuild', 'NoBrowser', 'DevMode', 'KeepOpen']) {
    assert.ok(
      parsed.Params.includes(requiredParam),
      `缺少必要參數 -${requiredParam}（目前參數：${parsed.Params.join(', ')}）`,
    );
  }
});

test('靜態安全掃描：無硬編碼路徑、無 0.0.0.0、無將 Token 寫入磁碟檔案', async () => {
  const [ps1Text, batText] = await Promise.all([
    fs.readFile(PS1_PATH, 'utf8'),
    fs.readFile(BAT_PATH, 'utf8'),
  ]);

  const files = [
    { name: 'scripts/Launch-LocalAgentDesk.ps1', content: ps1Text },
    { name: 'Run-LocalAgentDesk.bat', content: batText },
  ];

  for (const file of files) {
    assert.doesNotMatch(
      file.content,
      /(?:^|[^A-Za-z0-9_])[A-Za-z]:[\\/]/m,
      `${file.name} 不得硬編碼磁碟代號絕對路徑`,
    );
    assert.doesNotMatch(
      file.content,
      /\\Users\\|\/Users\/|Development\\GitHub/i,
      `${file.name} 不得硬編碼個人使用者或本機開發目錄`,
    );
    assert.doesNotMatch(
      file.content,
      /0\.0\.0\.0/,
      `${file.name} 不得包含 0.0.0.0 監聽位址`,
    );
  }

  // 確認 Launch-LocalAgentDesk.ps1 採用可攜路徑解析與強制本機綁定
  assert.match(ps1Text, /\$PSScriptRoot/, 'Launch-LocalAgentDesk.ps1 應使用 $PSScriptRoot');
  assert.match(ps1Text, /Join-Path/, 'Launch-LocalAgentDesk.ps1 應使用 Join-Path');
  assert.match(ps1Text, /'LAD_HOST'\s*=\s*'127\.0\.0\.1'/, '應強制設定 LAD_HOST 為 127.0.0.1');

  // 確認不出現寫檔指令將 Token 落盤
  assert.doesNotMatch(
    ps1Text,
    /\b(Out-File|Set-Content|Add-Content|Tee-Object|Start-Transcript|WriteAllText|WriteAllLines)\b/i,
    'Launch-LocalAgentDesk.ps1 不得將輸出或 Token 寫入磁碟檔案',
  );

  // 確認 Run-LocalAgentDesk.bat 僅為薄啟動器
  assert.match(batText, /chcp\s+65001/i, 'Run-LocalAgentDesk.bat 應設定 UTF-8 (chcp 65001)');
  assert.match(
    batText,
    /%~dp0scripts\\Launch-LocalAgentDesk\.ps1/i,
    'Run-LocalAgentDesk.bat 應透過 %~dp0 轉交至 scripts\\Launch-LocalAgentDesk.ps1',
  );
});

test('煙霧實測：-SkipBuild -NoBrowser 能啟動 127.0.0.1 伺服器、解析 Token 並於退出時乾淨結束後端行程', async () => {
  const child = spawn(
    'powershell.exe',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      PS1_PATH,
      '-SkipBuild',
      '-NoBrowser',
      '-AutoExitSeconds',
      '2',
    ],
    {
      cwd: PROJECT_ROOT,
      env: {
        ...process.env,
        // 使用記憶體資料庫避免煙霧測試於專案目錄產生或更動 SQLite 檔
        LAD_DB_PATH: ':memory:',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );

  let stdout = '';
  let stderr = '';
  let detectedBaseUrl: string | null = null;
  let detectedBackendPid: number | null = null;
  let probeStatus: number | null = null;
  let probeAttempted = false;

  const maybeProbeServer = async (baseUrl: string) => {
    if (probeAttempted) {
      return;
    }
    probeAttempted = true;
    try {
      const response = await fetch(`${baseUrl}/api/info`);
      probeStatus = response.status;
    } catch {
      probeStatus = -1;
    }
  };

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');

  child.stdout.on('data', (chunk: string) => {
    stdout += chunk;
    if (!detectedBaseUrl) {
      const urlMatch = stdout.match(/本機位址\s*:\s*(http:\/\/127\.0\.0\.1:(\d{1,5}))/);
      if (urlMatch) {
        detectedBaseUrl = urlMatch[1];
        void maybeProbeServer(detectedBaseUrl);
      }
    }
    if (!detectedBackendPid) {
      const pidMatch = stdout.match(/後端 PID\s*:\s*(\d+)/);
      if (pidMatch) {
        detectedBackendPid = Number(pidMatch[1]);
      }
    }
  });

  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });

  const exitCode = await new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      reject(new Error(`啟動器煙霧實測逾時（20 秒）。stdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 20_000);

    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });

  assert.equal(exitCode, 0, `啟動器退出碼應為 0，實際為 ${String(exitCode)}。\nstdout:\n${stdout}\nstderr:\n${stderr}`);
  assert.ok(detectedBaseUrl, `未從 stdout 解析到 127.0.0.1 本機位址。\nstdout:\n${stdout}`);
  assert.match(detectedBaseUrl, /^http:\/\/127\.0\.0\.1:\d{1,5}$/);
  assert.ok(
    stdout.includes('Session Token : 已解析並通過 64-hex 驗證'),
    `未確認 64-hex Session Token 驗證訊息。\nstdout:\n${stdout}`,
  );
  assert.doesNotMatch(
    stdout,
    /[0-9a-f]{64}/i,
    '啟動器不應將完整 64-hex Session Token 明文印出於摘要輸出',
  );
  assert.equal(
    probeStatus,
    401,
    `未帶 Token 呼叫 /api/info 應回傳 401（確認本機伺服器已啟動且認證閘門生效），實際為 ${String(probeStatus)}`,
  );

  assert.ok(
    detectedBackendPid !== null && Number.isInteger(detectedBackendPid) && detectedBackendPid > 0,
    `未解析到有效後端 PID。\nstdout:\n${stdout}`,
  );

  // 等待短暫時間讓 OS 回收結束中的行程並驗證不殘留殭屍行程
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(
    isProcessAlive(detectedBackendPid),
    false,
    `啟動器結束後，後端 Node 子程序（PID: ${detectedBackendPid}）仍存活，疑似殘留殭屍行程`,
  );
});
