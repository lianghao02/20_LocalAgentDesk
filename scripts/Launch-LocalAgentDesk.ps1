#Requires -Version 5.1
[CmdletBinding()]
param(
    [int]$Port = 0,
    [switch]$SkipBuild,
    [switch]$NoBrowser,
    [switch]$DevMode,
    [switch]$KeepOpen,
    [int]$AutoExitSeconds = 0
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# 確保終端機與子程序管線統一使用 UTF-8，避免繁體中文輸出亂碼
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
try {
    [Console]::InputEncoding = $utf8NoBom
    [Console]::OutputEncoding = $utf8NoBom
} catch {
    # 非互動式主控台環境可能不允許修改編碼，忽略即可
}
$OutputEncoding = $utf8NoBom

function Write-Info {
    param([string]$Message)
    Write-Host "[LocalAgentDesk] $Message" -ForegroundColor Cyan
}

function Write-Ok {
    param([string]$Message)
    Write-Host "[LocalAgentDesk] $Message" -ForegroundColor Green
}

function Write-WarnMsg {
    param([string]$Message)
    Write-Host "[LocalAgentDesk] $Message" -ForegroundColor Yellow
}

function Write-ErrMsg {
    param([string]$Message)
    Write-Host "[LocalAgentDesk] $Message" -ForegroundColor Red
}

function Get-NodeMajorVersion {
    $nodeCmd = Get-Command 'node' -ErrorAction SilentlyContinue
    if ($null -eq $nodeCmd) {
        throw '找不到 Node.js（node）。請先安裝 Node.js 24.0.0 以上版本並加入 PATH。'
    }

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $nodeCmd.Source
    $psi.Arguments = '-v'
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8

    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    try {
        [void]$proc.Start()
        $rawVersion = $proc.StandardOutput.ReadToEnd()
        if (-not $proc.WaitForExit(5000)) {
            try { $proc.Kill() } catch {}
            throw '取得 Node.js 版本資訊逾時，請確認本機 Node.js 安裝正常。'
        }
        $nodeExit = $proc.ExitCode
    } finally {
        $proc.Dispose()
    }

    if ($nodeExit -ne 0 -or [string]::IsNullOrWhiteSpace($rawVersion)) {
        throw '無法取得 Node.js 版本資訊，請確認本機 Node.js 安裝正常。'
    }

    $versionText = ($rawVersion -split "`r?`n" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -First 1).Trim()
    if ($versionText -notmatch '^v(\d+)\.(\d+)\.(\d+)') {
        throw "無法解析 Node.js 版本字串：$versionText"
    }

    $major = [int]$Matches[1]
    return [pscustomobject]@{
        Executable = $nodeCmd.Source
        Version    = $versionText
        Major      = $major
    }
}

function Resolve-BrowserExecutable {
    param(
        [Parameter(Mandatory = $true)]
        [ValidateSet('msedge.exe', 'chrome.exe')]
        [string]$ExeName
    )

    # 1. 檢查 PATH
    $fromPath = Get-Command $ExeName -ErrorAction SilentlyContinue
    if ($null -ne $fromPath -and (Test-Path -LiteralPath $fromPath.Source -PathType Leaf)) {
        return $fromPath.Source
    }

    # 2. 檢查 Windows 登錄檔 App Paths（不寫死磁碟代號）
    $regPaths = @(
        "HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\$ExeName",
        "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\$ExeName"
    )
    foreach ($regPath in $regPaths) {
        if (Test-Path -LiteralPath $regPath) {
            try {
                $item = Get-ItemProperty -LiteralPath $regPath -ErrorAction Stop
                $candidate = $item.'(default)'
                if (-not [string]::IsNullOrWhiteSpace($candidate) -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
                    return $candidate
                }
            } catch {
                # 忽略單筆登錄檔讀取例外
            }
        }
    }

    # 3. 檢查標準系統環境變數路徑（完全使用環境變數與 Join-Path）
    $roots = @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }
    $relativeSubPath = if ($ExeName -eq 'msedge.exe') {
        Join-Path 'Microsoft' (Join-Path 'Edge' (Join-Path 'Application' 'msedge.exe'))
    } else {
        Join-Path 'Google' (Join-Path 'Chrome' (Join-Path 'Application' 'chrome.exe'))
    }

    foreach ($root in $roots) {
        $candidate = Join-Path $root $relativeSubPath
        if (Test-Path -LiteralPath $candidate -PathType Leaf) {
            return $candidate
        }
    }

    return $null
}

function Stop-ProcessTreeSafe {
    param(
        [int]$ProcessId,
        [string]$Label = '子程序'
    )

    if ($ProcessId -le 0) {
        return
    }

    $existing = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    if ($null -eq $existing) {
        return
    }

    Write-Info "正在停止 $Label（PID: $ProcessId）及其子程序樹…"
    try {
        $taskkillCmd = Get-Command 'taskkill.exe' -ErrorAction SilentlyContinue
        if ($null -ne $taskkillCmd) {
            $killInfo = New-Object System.Diagnostics.ProcessStartInfo
            $killInfo.FileName = $taskkillCmd.Source
            $killInfo.Arguments = "/PID $ProcessId /T /F"
            $killInfo.UseShellExecute = $false
            $killInfo.CreateNoWindow = $true
            $killInfo.RedirectStandardOutput = $true
            $killInfo.RedirectStandardError = $true

            $killProc = New-Object System.Diagnostics.Process
            $killProc.StartInfo = $killInfo
            [void]$killProc.Start()
            [void]$killProc.WaitForExit(5000)
            $killProc.Dispose()
        }
    } catch {
        # 若 taskkill 失敗，改由 Stop-Process 備援
    }

    $stillAlive = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
    if ($null -ne $stillAlive) {
        try {
            Stop-Process -Id $ProcessId -Force -ErrorAction SilentlyContinue
        } catch {
            # 行程可能剛結束
        }
    }
}

function Invoke-ProjectBuild {
    param([string]$ProjectRoot)

    $npmCmd = Get-Command 'npm.cmd' -ErrorAction SilentlyContinue
    if ($null -eq $npmCmd) {
        $npmCmd = Get-Command 'npm' -ErrorAction SilentlyContinue
    }
    if ($null -eq $npmCmd) {
        throw '找不到 npm，無法自動執行建置（npm run build）。'
    }

    Write-Info '偵測到缺少建置產物，正在執行 npm run build…'
    Push-Location -LiteralPath $ProjectRoot
    $prevPref = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        & $npmCmd.Source run build
        $buildExit = $LASTEXITCODE
        if ($buildExit -ne 0) {
            throw "建置失敗（npm run build 退出碼：$buildExit）。"
        }
    } finally {
        $ErrorActionPreference = $prevPref
        Pop-Location
    }
    Write-Ok '專案建置完成。'
}

function Start-BackgroundProcess {
    param(
        [Parameter(Mandatory = $true)]
        [string]$FileName,
        [Parameter(Mandatory = $true)]
        [string]$Arguments,
        [Parameter(Mandatory = $true)]
        [string]$WorkingDirectory,
        [hashtable]$EnvironmentOverrides = @{}
    )

    $startInfo = New-Object System.Diagnostics.ProcessStartInfo
    $startInfo.FileName = $FileName
    $startInfo.Arguments = $Arguments
    $startInfo.WorkingDirectory = $WorkingDirectory
    $startInfo.UseShellExecute = $false
    $startInfo.CreateNoWindow = $true
    $startInfo.RedirectStandardOutput = $true
    $startInfo.RedirectStandardError = $true
    $startInfo.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $startInfo.StandardErrorEncoding = [System.Text.Encoding]::UTF8

    foreach ($key in $EnvironmentOverrides.Keys) {
        $startInfo.EnvironmentVariables[$key] = [string]$EnvironmentOverrides[$key]
    }

    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $startInfo
    [void]$proc.Start()
    return $proc
}

function Test-LoopbackBaseUrl {
    param([string]$Url)

    if ([string]::IsNullOrWhiteSpace($Url)) {
        return $false
    }
    if ($Url -notmatch '^http://127\.0\.0\.1:(\d{1,5})$') {
        return $false
    }
    $parsedPort = [int]$Matches[1]
    return ($parsedPort -ge 1 -and $parsedPort -le 65535)
}

$projectRoot = Split-Path -Parent $PSScriptRoot
$serverProc = $null
$viteProc = $null
$sessionToken = $null
$launchUrl = $null
$exitCode = 0

try {
    # 參數邊界檢查
    if ($Port -lt 0 -or $Port -gt 65535) {
        throw "無效的連接埠參數 -Port $Port（僅允許 0 至 65535，0 表示自動選擇可用本機埠）。"
    }
    if ($AutoExitSeconds -lt 0) {
        throw "無效的自動結束秒數參數 -AutoExitSeconds $AutoExitSeconds（不得為負數）。"
    }

    $packageJsonPath = Join-Path $projectRoot 'package.json'
    if (-not (Test-Path -LiteralPath $packageJsonPath -PathType Leaf)) {
        throw "找不到專案設定檔：$packageJsonPath"
    }

    # 1. 檢查 Node.js 版本（須 >= 24）
    $nodeInfo = Get-NodeMajorVersion
    if ($nodeInfo.Major -lt 24) {
        throw "Node.js 版本過舊（目前為 $($nodeInfo.Version)），本系統需要 Node.js 24.0.0 以上版本以支援內建 node:sqlite。"
    }
    Write-Info "Node.js 版本檢查通過：$($nodeInfo.Version)"

    # 2. 檢查必要建置產物
    $serverEntryDist = Join-Path $projectRoot (Join-Path 'server' (Join-Path 'dist' 'index.js'))
    $webIndexDist = Join-Path $projectRoot (Join-Path 'web' (Join-Path 'dist' 'index.html'))
    $sharedEntryDist = Join-Path $projectRoot (Join-Path 'shared' (Join-Path 'dist' 'index.js'))

    if ($DevMode) {
        if (-not (Test-Path -LiteralPath $sharedEntryDist -PathType Leaf)) {
            if ($SkipBuild) {
                throw "開發模式缺少共用模組產物（shared/dist/index.js），且已指定 -SkipBuild。請先執行 npm run build。"
            }
            Invoke-ProjectBuild -ProjectRoot $projectRoot
        }
    } else {
        $missingServer = -not (Test-Path -LiteralPath $serverEntryDist -PathType Leaf)
        $missingWeb = -not (Test-Path -LiteralPath $webIndexDist -PathType Leaf)
        if ($missingServer -or $missingWeb) {
            if ($SkipBuild) {
                $missingList = @()
                if ($missingServer) { $missingList += 'server/dist/index.js' }
                if ($missingWeb) { $missingList += 'web/dist/index.html' }
                throw "缺少必要建置產物（$($missingList -join ', ')），且已指定 -SkipBuild。請移除 -SkipBuild 或先執行 npm run build。"
            }
            Invoke-ProjectBuild -ProjectRoot $projectRoot
            if (-not (Test-Path -LiteralPath $serverEntryDist -PathType Leaf) -or -not (Test-Path -LiteralPath $webIndexDist -PathType Leaf)) {
                throw '建置完成後仍找不到 server/dist/index.js 或 web/dist/index.html，請檢查建置輸出。'
            }
        }
    }

    # 3. 準備後端伺服器啟動設定（強制本機 127.0.0.1 與零遙測）
    $effectivePort = if ($DevMode -and $Port -eq 0) { 4317 } else { $Port }
    $devFrontendOrigin = 'http://127.0.0.1:5173'
    $serverEnv = @{
        'LAD_HOST'      = '127.0.0.1'
        'LAD_PORT'      = [string]$effectivePort
        'LAD_TELEMETRY' = 'false'
    }
    if ($DevMode) {
        $serverEnv['LAD_DEV_FRONTEND_ORIGIN'] = $devFrontendOrigin
    }

    if ($DevMode) {
        $tsxCli = Join-Path $projectRoot (Join-Path 'node_modules' (Join-Path 'tsx' (Join-Path 'dist' 'cli.mjs')))
        $serverSrcEntry = Join-Path $projectRoot (Join-Path 'server' (Join-Path 'src' 'index.ts'))
        if (-not (Test-Path -LiteralPath $tsxCli -PathType Leaf)) {
            throw '開發模式找不到 tsx 執行器（node_modules/tsx/dist/cli.mjs），請先執行 npm install。'
        }
        Write-Info "正在以開發模式啟動本機控制中樞（127.0.0.1:$effectivePort）…"
        $serverArgs = "`"$tsxCli`" `"$serverSrcEntry`""
    } else {
        Write-Info '正在啟動 LocalAgentDesk 本機控制中樞（強制綁定 127.0.0.1）…'
        $serverArgs = "`"$serverEntryDist`""
    }

    $serverProc = Start-BackgroundProcess `
        -FileName $nodeInfo.Executable `
        -Arguments $serverArgs `
        -WorkingDirectory $projectRoot `
        -EnvironmentOverrides $serverEnv

    # 4. 即時解析後端 stdout 取得 baseUrl 與 64-hex Session Token（僅保存於記憶體）
    $baseUrl = $null
    $startupDeadline = (Get-Date).AddSeconds(30)
    $stdoutTask = $serverProc.StandardOutput.ReadLineAsync()
    $stderrTask = $serverProc.StandardError.ReadLineAsync()
    $recentErrors = New-Object System.Collections.Generic.List[string]

    while ($null -eq $baseUrl -or $null -eq $sessionToken) {
        if ($null -ne $stdoutTask -and $stdoutTask.IsCompleted) {
            $line = $stdoutTask.Result
            if ($null -eq $line) {
                $stdoutTask = $null
            } else {
                $stdoutTask = $serverProc.StandardOutput.ReadLineAsync()
                if ($line -match 'HTTP\)\s*:\s*(http://127\.0\.0\.1:\d{1,5})\s*$') {
                    $candidateUrl = $Matches[1].Trim()
                    if (-not (Test-LoopbackBaseUrl -Url $candidateUrl)) {
                        throw "安全驗證失敗：偵測到非本機迴路位址：$candidateUrl"
                    }
                    $baseUrl = $candidateUrl
                } elseif ($line -match 'Session Token\s*:\s*([0-9a-fA-F]{64})\s*$') {
                    # 僅存於記憶體變數，嚴禁寫入任何磁碟檔案或外傳
                    $sessionToken = $Matches[1].Trim()
                }
            }
        }

        if ($null -ne $stderrTask -and $stderrTask.IsCompleted) {
            $errLine = $stderrTask.Result
            if ($null -eq $errLine) {
                $stderrTask = $null
            } else {
                $stderrTask = $serverProc.StandardError.ReadLineAsync()
                if (-not [string]::IsNullOrWhiteSpace($errLine)) {
                    $recentErrors.Add($errLine)
                    Write-WarnMsg "[Server stderr] $errLine"
                }
            }
        }

        if ($serverProc.HasExited -and ($null -eq $baseUrl -or $null -eq $sessionToken)) {
            $errSummary = if ($recentErrors.Count -gt 0) { "；錯誤訊息：$($recentErrors -join ' | ')" } else { '' }
            throw "本機伺服器於就緒前意外結束（退出碼：$($serverProc.ExitCode)）$errSummary"
        }

        if ((Get-Date) -gt $startupDeadline) {
            throw '等待本機伺服器輸出連線位址與 Session Token 逾時（30 秒）。'
        }

        Start-Sleep -Milliseconds 40
    }

    # 雙重安全驗證
    if (-not (Test-LoopbackBaseUrl -Url $baseUrl)) {
        throw "安全防線阻擋：拒絕非本機位址 $baseUrl"
    }
    if ($sessionToken -notmatch '^[0-9a-fA-F]{64}$') {
        throw '安全防線阻擋：Session Token 格式不符 64-hex 規範。'
    }

    # 5. 若為開發模式且需開啟瀏覽器，啟動 Vite 開發伺服器
    if ($DevMode -and -not $NoBrowser) {
        $npmCmd = Get-Command 'npm.cmd' -ErrorAction SilentlyContinue
        if ($null -ne $npmCmd) {
            Write-Info "正在背景啟動 Vite 前端開發伺服器（$devFrontendOrigin）…"
            $viteProc = Start-BackgroundProcess `
                -FileName $npmCmd.Source `
                -Arguments 'run dev:web' `
                -WorkingDirectory $projectRoot
            Start-Sleep -Milliseconds 1200
        } else {
            Write-WarnMsg '找不到 npm.cmd，無法自動啟動 Vite 前端，請手動執行 npm run dev:web。'
        }
    }

    # 6. 組合僅存於記憶體的啟動網址並依設定開啟獨立桌面視窗
    $launchModeLabel = 'NoBrowser（略過開啟瀏覽器）'
    if ($DevMode) {
        $encodedBase = [Uri]::EscapeDataString($baseUrl)
        $launchUrl = "$devFrontendOrigin/#token=$sessionToken&baseUrl=$encodedBase"
    } else {
        $launchUrl = "$baseUrl/#token=$sessionToken"
    }

    if (-not $NoBrowser) {
        $edgePath = Resolve-BrowserExecutable -ExeName 'msedge.exe'
        $chromePath = if ($null -eq $edgePath) { Resolve-BrowserExecutable -ExeName 'chrome.exe' } else { $null }

        if ($null -ne $edgePath) {
            $launchModeLabel = 'Microsoft Edge 獨立視窗模式 (--app)'
            Start-Process -FilePath $edgePath -ArgumentList @("--app=$launchUrl") | Out-Null
        } elseif ($null -ne $chromePath) {
            $launchModeLabel = 'Google Chrome 獨立視窗模式 (--app)'
            Start-Process -FilePath $chromePath -ArgumentList @("--app=$launchUrl") | Out-Null
        } else {
            $launchModeLabel = '系統預設瀏覽器（降級模式）'
            Write-WarnMsg '未偵測到 Microsoft Edge 或 Google Chrome，改以系統預設瀏覽器開啟。'
            Start-Process -FilePath $launchUrl | Out-Null
        }
    }

    # 傳遞完成後立即清除記憶體中的暫存憑證字串
    $launchUrl = $null
    $sessionToken = $null

    Write-Host ''
    Write-Host '============================================================' -ForegroundColor DarkCyan
    Write-Ok   'LocalAgentDesk 本機控制中樞已就緒'
    Write-Host '============================================================' -ForegroundColor DarkCyan
    Write-Info "後端 PID      : $($serverProc.Id)"
    Write-Info "本機位址      : $baseUrl"
    Write-Info 'Session Token : 已解析並通過 64-hex 驗證（僅於記憶體傳遞，未寫入磁碟）'
    Write-Info "啟動模式      : $launchModeLabel"
    Write-Info '遙測狀態      : 已停用（Zero Telemetry）'
    Write-Host '------------------------------------------------------------' -ForegroundColor DarkCyan

    if ($AutoExitSeconds -gt 0) {
        Write-Info "已啟用自動結束計時（$AutoExitSeconds 秒後將優雅關閉後端伺服器）…"
    } else {
        Write-Info '按 Ctrl+C 可安全關閉 LocalAgentDesk 並清理所有後端子程序。'
    }

    # 7. 主等待迴圈：持續監控後端存活、轉發非敏感 stderr 並即時回應 Ctrl+C 或自動結束計時
    $autoExitAt = if ($AutoExitSeconds -gt 0) { (Get-Date).AddSeconds($AutoExitSeconds) } else { $null }
    while (-not $serverProc.HasExited) {
        if ($null -ne $stdoutTask -and $stdoutTask.IsCompleted) {
            $nextLine = $stdoutTask.Result
            if ($null -eq $nextLine) {
                $stdoutTask = $null
            } else {
                $stdoutTask = $serverProc.StandardOutput.ReadLineAsync()
                if ($nextLine -notmatch 'Session Token') {
                    Write-Host $nextLine
                }
            }
        }

        if ($null -ne $stderrTask -and $stderrTask.IsCompleted) {
            $nextErr = $stderrTask.Result
            if ($null -eq $nextErr) {
                $stderrTask = $null
            } else {
                $stderrTask = $serverProc.StandardError.ReadLineAsync()
                if (-not [string]::IsNullOrWhiteSpace($nextErr)) {
                    Write-WarnMsg "[Server stderr] $nextErr"
                }
            }
        }

        if ($null -ne $autoExitAt -and (Get-Date) -ge $autoExitAt) {
            Write-Info '自動結束計時到期，開始優雅關閉…'
            break
        }

        Start-Sleep -Milliseconds 100
    }

    if ($serverProc.HasExited -and $serverProc.ExitCode -ne 0) {
        $exitCode = $serverProc.ExitCode
        Write-ErrMsg "本機伺服器非正常結束（退出碼：$exitCode）。"
    }
} catch {
    $exitCode = 1
    Write-ErrMsg "啟動或執行失敗：$($_.Exception.Message)"
} finally {
    # 清除記憶體中的敏感字串參考
    $launchUrl = $null
    $sessionToken = $null

    if ($null -ne $viteProc) {
        Stop-ProcessTreeSafe -ProcessId $viteProc.Id -Label 'Vite 前端開發伺服器'
        try { $viteProc.Dispose() } catch {}
    }

    if ($null -ne $serverProc) {
        Stop-ProcessTreeSafe -ProcessId $serverProc.Id -Label 'LocalAgentDesk 後端伺服器'
        try { $serverProc.Dispose() } catch {}
    }

    Write-Ok '清理完成，已確保不殘留背景後端行程。'

    if ($KeepOpen -and [Environment]::UserInteractive) {
        try {
            if (-not [Console]::IsInputRedirected) {
                Read-Host '已啟用 -KeepOpen，請按 Enter 鍵關閉視窗' | Out-Null
            }
        } catch {
            # 非互動環境略過
        }
    }
}

exit $exitCode
