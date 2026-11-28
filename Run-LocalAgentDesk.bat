@echo off
setlocal
chcp 65001 >nul

set "SCRIPT_PATH=%~dp0scripts\Launch-LocalAgentDesk.ps1"
if not exist "%SCRIPT_PATH%" (
    echo [LocalAgentDesk] 找不到啟動腳本：%SCRIPT_PATH%
    pause
    exit /b 1
)

powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_PATH%" %*
set "EXIT_CODE=%ERRORLEVEL%"

if not "%EXIT_CODE%"=="0" (
    echo.
    echo [LocalAgentDesk] 啟動器結束並回報錯誤（退出碼：%EXIT_CODE%）。
    pause
)

endlocal & exit /b %EXIT_CODE%
