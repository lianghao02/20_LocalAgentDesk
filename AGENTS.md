# LocalAgentDesk 專案邊界與安全規範

本專案為純本機桌機端的多 AI 編碼代理人控制中樞（整合 `codex`、`agy`、`gemini`），核心目標為「零外網暴露、零遙測、預設高防禦」。

## 1. 不可觸碰的安全紅線
- **強制本機綁定**：後端伺服器僅允許監聽 `127.0.0.1`，禁止監聽 `0.0.0.0` 或開啟未授權的遠端連線介面。
- **連線驗證必備**：所有 HTTP API 與 WebSocket 皆須驗證每次啟動動態產生的 Session Token 與 `Origin` 標頭，防止跨站 WebSocket 劫持（CSWSH）。
- **禁止預設全放行**：嚴禁將底層 CLI 的 `full-access`、`bypassPermissions`、`danger-full-access` 設為預設模式；寫檔、刪除、執行 Shell 指令與 Git 寫入預設必經人工核准。
- **憑證與隱私隔離**：不得集中複製、解析或外傳 `~/.claude.json`、`~/.codex/auth.json` 等憑證檔案；嚴禁加入任何第三方分析或遙測回傳（Zero Telemetry）。
- **危險操作硬防線**：在 Adapter 執行層維持敏感路徑（如 `.env`、憑證目錄、專案白名單外路徑）與破壞性 Git 指令（`git push --force`、`git reset --hard`）攔截規則。

## 2. 架構與維護邊界
- **不寫死模型清單**：所有引擎可用模型皆須透過執行時動態探詢（Codex `model/list`、ACP `session/new` / `configOptions`）取得，並對已下架模型做優雅降級。
- **Provider 隔離**：`codex`、`agy`、`gemini` 的協議適配必須拆分為獨立 Adapter 模組，避免單一 CLI 升級破壞整體介面。
- **Windows 子程序清理**：中斷執行緒或關閉伺服器時，必須清理完整子程序行程樹，不得遺留背景殭屍行程鎖住 Worktree。
- **可攜與無硬編碼**：不得寫死使用者個人目錄或固定磁碟代號；本機 SQLite、稽核日誌與暫存 Worktree 路徑一律透過集中設定與相對路徑管理，且不納入 Git 追蹤。
