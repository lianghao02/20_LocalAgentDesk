# LocalAgentDesk

**純本機桌機端多 AI 編碼代理人安全控制中樞**，以統一介面整合 `codex`（OpenAI Codex CLI）、`agy`（Antigravity CLI）與 `gemini`（Google Gemini CLI），核心設計為 **零外網暴露、零遙測、預設高防禦**。

---

## 核心定位與架構

- **本機單一控制中樞**：由 Node.js 24 本機 HTTP + WebSocket 伺服器提供 REST API、即時事件串流與靜態前端介面（`web/dist`），透過瀏覽器獨立應用程式視窗模式（`--app`）提供類桌面體驗。
- **零原生編譯相依**：稽核與執行緒狀態持久化直接採用 Node.js 24 內建 `node:sqlite`（`DatabaseSync`），不需安裝 `better-sqlite3` 或 C++ 編譯工具鏈。
- **動態模型探詢與 Provider 隔離**：不寫死模型清單，執行時動態查詢各引擎可用模型；三家 CLI 拆分為獨立 Adapter，互不牽連，並內建 `mock` 離線模擬引擎供無外部 CLI 時完整驗證流程。
- **Git 隔離與安全回滾**：支援獨立 Worktree、隱藏 `refs/local-agent-desk/checkpoints/...` 快照（不污染 `git log` 與暫存區）、單檔 Inline Diff 檢視與單檔／整輪還原。

---

## 五大安全紅線

1. **強制本機綁定**：後端伺服器僅允許監聽 `127.0.0.1`，傳入對外介面或非迴路位址時直接拒絕啟動。
2. **連線驗證必備（防 CSWSH）**：每次啟動動態產生 64-hex 一次性 Session Token（`timingSafeEqual` 比對），所有 `/api/*` 與 `/ws` Upgrade 皆強制驗證 Token 與 `Origin` 標頭；啟動器僅於記憶體中傳遞 Token，不寫入磁碟日誌，前端讀入 `#token=...` 後立即清除網址列。
3. **禁止預設全放行**：預設核准模式鎖定為 `approval-required`，寫檔、刪除、執行 Shell 指令與 Git 寫入操作必經人工核准，絕不預設開啟 `full-access` 或 `bypassPermissions`。
4. **憑證隔離與零遙測（Zero Telemetry）**：不複製、解析或外傳 `~/.codex/auth.json`、`~/.claude.json`、`~/.gemini/` 等本機登入憑證；禁止任何遙測或第三方外連（`LAD_TELEMETRY=true` 將拒絕啟動）。
5. **危險操作硬防線**：於 Adapter 與政策層硬攔截敏感路徑（`.env`、`.ssh`、私鑰、AI CLI 憑證、`.git/hooks` 等）與破壞性指令（`git push --force`、`git reset --hard`、`git clean -fdx`、`rm -rf` 等）。

---

## 環境需求

| 項目 | 需求版本／說明 |
| :--- | :--- |
| 作業系統 | Windows 10 / Windows 11（含內建 Windows PowerShell 5.1） |
| Node.js | **24.0.0 以上**（必須具備內建 `node:sqlite`） |
| Git | 建議最新版（供 Worktree 隔離、Diff 與 Checkpoint 快照使用） |
| 瀏覽器 | 建議安裝 Microsoft Edge 或 Google Chrome（支援 `--app` 獨立桌面視窗模式；若皆未安裝則自動降級以系統預設瀏覽器開啟） |

初次取得專案後，請於專案根目錄安裝相依套件：

```powershell
npm install
```

---

## 一鍵啟動方式

### 1. 正式本機一鍵啟動（推薦）

直接雙擊專案根目錄的 **`Run-LocalAgentDesk.bat`**，或在終端機執行：

```powershell
.\Run-LocalAgentDesk.bat
```

啟動器會自動完成以下步驟：
1. 檢查本機 Node.js 版本（須 `>= 24`）。
2. 檢查 `server/dist/index.js` 與 `web/dist/index.html` 是否齊全；若缺少則自動執行 `npm run build`。
3. 以強制 `LAD_HOST=127.0.0.1` 啟動本機伺服器，即時從標準輸出解析本機位址與 64-hex 一次性 Session Token（僅保存於記憶體）。
4. 優先以 Microsoft Edge 或 Google Chrome 的獨立視窗模式（`--app`）開啟介面並自動完成登入握手。
5. 於主控台按 `Ctrl+C` 時觸發優雅關閉，自動清理後端 Node 子程序樹不留殭屍行程。

### 2. PowerShell 啟動腳本進階參數

可直接呼叫 `scripts\Launch-LocalAgentDesk.ps1` 或透過 `Run-LocalAgentDesk.bat` 透傳參數：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\scripts\Launch-LocalAgentDesk.ps1 [參數]
```

| 參數 | 預設值 | 說明 |
| :--- | :--- | :--- |
| `-Port <int>` | `0` | 指定本機監聽埠（`0` 為自動選擇安全可用埠，範圍 `0..65535`） |
| `-SkipBuild` | 關閉 | 略過自動 `npm run build` 檢查（若缺少產物將直接回報錯誤） |
| `-NoBrowser` | 關閉 | 僅啟動並驗證本機伺服器與 Token 解析，不自動開啟瀏覽器（適合自動化驗證） |
| `-DevMode` | 關閉 | 以開發模式啟動後端（預設埠 `4317`，允許 `http://127.0.0.1:5173`）並搭配 Vite 前端開發伺服器 |
| `-KeepOpen` | 關閉 | 腳本結束時停留視窗等待按 Enter（方便檢視除錯訊息） |
| `-AutoExitSeconds <int>` | `0` | 自動計時退出秒數（`0` 表示持續運行直到按 `Ctrl+C`） |

### 3. 開發模式手動啟動指令

若需分別觀察後端與前端 Vite 熱重載輸出，可開啟兩個終端機視窗：

**終端機 1（本機後端）**：

```powershell
$env:LAD_PORT = '4317'
$env:LAD_DEV_FRONTEND_ORIGIN = 'http://127.0.0.1:5173'
npm run start:server
```

**終端機 2（前端 Vite 開發伺服器，綁定 `127.0.0.1:5173`）**：

```powershell
npm run dev:web
```

開啟 `http://127.0.0.1:5173`，填入終端機 1 顯示的本機位址與一次性 `Session Token` 即可連線。

---

## 三引擎（`codex` / `agy` / `gemini`）安裝與登入前置說明

LocalAgentDesk 不集中儲存任何帳號密碼或 API Key，各引擎皆直接呼叫您本機已安裝並完成登入的官方 CLI：

| 引擎識別 | 對應工具 | 預設指令 | 自訂路徑環境變數 | 認證與登入說明 |
| :--- | :--- | :--- | :--- | :--- |
| `codex` | OpenAI Codex CLI | `codex` | `LAD_CLI_CODEX` | 請先安裝官方 Codex CLI 並執行其本機登入流程（憑證由官方 CLI 自行管理） |
| `agy` | Antigravity CLI | `agy` | `LAD_CLI_AGY` | 請先安裝官方 Antigravity CLI 並完成本機授權登入 |
| `gemini` | Google Gemini CLI | `gemini` | `LAD_CLI_GEMINI` | 請先安裝官方 Gemini CLI 並完成本機 Google 帳號登入或環境設定 |
| `mock` | 內建模擬引擎 | 內建 | — | 無需安裝外部 CLI，離線即可測試對話、核准閘門、Diff 與 Checkpoint 完整流程 |

> 啟動後可於介面左側欄頂部或透過 `GET /api/doctor` 檢視各引擎健康狀態燈與可執行檔偵測結果。若 CLI 未加入系統 `PATH`，可透過對應環境變數指定可執行檔路徑。

---

## 常用環境變數

所有路徑變數皆相對於專案根目錄解析，不需寫死磁碟代號或個人目錄：

| 環境變數 | 預設值 | 說明 |
| :--- | :--- | :--- |
| `LAD_HOST` | `127.0.0.1` | 僅允許 `127.0.0.1`（傳入其他值將觸發安全錯誤） |
| `LAD_PORT` | `0` | 本機監聽連接埠（`0` 為系統自動指派） |
| `LAD_DEV_FRONTEND_ORIGIN` | 未設定 | 開發期額外允許的本機前端 Origin（僅限 `http://127.0.0.1:<port>` 或 `http://localhost:<port>`） |
| `LAD_DATA_DIR` | `data` | 本機資料目錄（不納入 Git 追蹤） |
| `LAD_DB_PATH` | `local-agent-desk.sqlite` | SQLite 資料庫檔名（設為 `:memory:` 可啟用純記憶體模式） |
| `LAD_WORKTREES_DIR` | `.worktrees` | 隔離 Git Worktree 存放目錄 |
| `LAD_WEB_DIST_DIR` | `web/dist` | 靜態前端建置產物目錄 |

---

## 建置與測試指令

```powershell
# 全工作區型別檢查（shared / server / web）
npm run typecheck

# 建置共用型別、後端與前端靜態產物
npm run build

# 執行後端單元與端對端整合測試
npm test

# 執行 Windows 啟動器編碼、語法、安全掃描與煙霧實測
npx tsx --test "scripts/launcher.test.ts"

# 清除建置產物與暫存快取
npm run clean
```

---

## 專案目錄結構

```text
20_LocalAgentDesk/
├── shared/                    # 前後端共用型別契約（API / WS / 核准 / Git / 稽核）
├── server/                    # 本機安全核心、SQLite 稽核庫、HTTP/WS 伺服器、Adapter 與 Git 引擎
├── web/                       # React + Vite 三欄式桌面化前端介面（系統字型、零外連）
├── scripts/
│   ├── Launch-LocalAgentDesk.ps1  # Windows 本機一鍵啟動器（UTF-8 with BOM）
│   └── launcher.test.ts           # 啟動器編碼、語法、安全與煙霧測試
├── Run-LocalAgentDesk.bat     # Windows 薄啟動器（雙擊一鍵啟動）
└── AGENTS.md                  # 專案不可觸碰安全紅線與維護邊界
```
