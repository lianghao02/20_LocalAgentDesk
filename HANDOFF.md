# HANDOFF

## 核心元資料 (Metadata)
- **Repository**：`20_LocalAgentDesk`（尚未執行 `git init`）
- **Branch**：尚未初始化 Git
- **Commit SHA**：未提交
- **Skill Version**：v1.0.0
- **Task Type**：HANDOFF
- **Local Path Hint**：`20_LocalAgentDesk`

---

## 目前狀態
**可交付（第 1 輪後端底座完成並通過獨立安全複驗，準備進入第 2 輪前端 UI 與真實 CLI 聯調）**

## 本輪目標
依 `AGENTS.md` 與 `IMPLEMENTATION_PLAN.md` 完成 LocalAgentDesk MVP 第 1 輪（Phase 1～3 後端與核心底座，不含前端 UI），並通過安全紅線稽核與完整端對端整合測試。

## 基準與已確認事實 (Baseline & Confirmed Facts)
- **本機環境**：Windows、`Node.js v24.21.0`、`npm 11.19.0`、`Git`、`Python 3.13`。
- **零原生相依**：SQLite 完全採用 Node.js 24 內建 `node:sqlite`（`DatabaseSync`），`package-lock.json` 不含 `better-sqlite3`、`sqlite3`、`node-gyp` 等原生編譯套件；執行期外部依賴僅 `ws`。
- **安全紅線已實測落地**：
  - 強制綁定 `127.0.0.1`（傳入 `0.0.0.0` 或其他 host 直接拋出 `SecurityConfigError`）。
  - 每次啟動以 `node:crypto` `randomBytes(32)` 產生 64-hex 一次性 Session Token（`timingSafeEqual` 比對）。
  - 所有 `/api/*` 與 `/ws` Upgrade 強制驗證 `Origin`（防 CSWSH）與 Token；零遙測（`LAD_TELEMETRY=true` 直接拒絕啟動）。
  - 預設核准模式鎖定為 `approval-required`（不提供 `full-access`），缺失寫檔目標路徑採 fail-closed 強制人工核准，ACP 權限回呼明確排除 `allow_always`。
  - 正式 CLI Adapter（`codex`、`agy`、`gemini`）無寫死模型清單，皆採執行時動態探詢。
- **本機 CLI 現況**：`codex`、`agy`、`gemini` 目前尚未於預設 `PATH` 偵測到，本輪透過完整 `MockAdapter` 與協議契約測試完成驗證。

## 已完成 (Completed)
1. **Monorepo 與共用契約（`shared/`、`server/src/config.ts`、`server/src/contracts.ts`）**：建立 `shared`、`server`、`web` workspaces、集中設定、完整 REST/WS/事件/核准/Git/稽核型別與模組介面。
2. **安全核心與持久化（`server/src/security/`、`server/src/db/`）**：實作 `SecurityGuard`、`SqliteAuditStore`（7 張資料表與索引、WAL、外鍵約束、分頁稽核查詢）。
3. **本機 HTTP + WebSocket 伺服器（`server/src/http/`、`server/src/app.ts`、`server/src/index.ts`）**：完成全部 REST API、`WsHub`（`afterSeq` 斷線補播、單次 `approval_updated` 廣播）、靜態資源伺服（對應 `web/dist`）與 `SIGINT`/`SIGTERM` 優雅關閉。
4. **Provider Adapter、核准閘門與交接（`server/src/adapters/`、`server/src/approval/`）**：實作 `ApprovalGate`（單一持久化與稽核寫入來源）、`killProcessTree`（Windows `taskkill /T /F`）、`StdioJsonRpcClient`、`CodexAdapter`、`BaseAcpAdapter`、`AgyAdapter`、`GeminiAdapter`、`MockAdapter`、`ProviderManager`（TTL 快取與下架模型降級警語）與 `HandoffService`。
5. **Git 隔離與快照引擎（`server/src/git/`）**：實作 `GitEngine`（Dirty Tree 與非 Git 降級檢測、獨立 Worktree 建立／移除／孤兒清理、不污染 `git log` 與 staging index 的隱藏 `refs/local-agent-desk/checkpoints/...` 快照、inline diff、單檔與整輪還原）。
6. **獨立安全稽核與複驗**：修正第 1 次稽核指出的 2 項重要問題（缺路徑 fail-closed、核准單一寫入與精確終態保留）及 6 項安全／型別加固，通過第 2 輪複驗。

## 異動檔案 (Changed Files)
- **根目錄與規劃**：`package.json`、`package-lock.json`、`tsconfig.base.json`、`AGENTS.md`、`IMPLEMENTATION_PLAN.md`、`HANDOFF.md`、`.gitignore`
- **共用型別 (`shared/`)**：`shared/package.json`、`shared/tsconfig.json`、`shared/src/{index,api,approval,audit,events,git,providers,ws}.ts`
- **後端主程式 (`server/`)**：
  - 設定與入口：`server/package.json`、`server/tsconfig.json`、`server/tsconfig.typecheck.json`、`server/src/{config,contracts,app,index}.ts`
  - 安全／DB／HTTP：`server/src/security/{security-guard,index,security-guard.test}.ts`、`server/src/db/{sqlite-audit-store,index,sqlite-audit-store.test}.ts`、`server/src/http/{http-helpers,ws-hub,local-server,index,local-server.test}.ts`
  - Adapter／核准：`server/src/approval/{approval-gate,index,approval-gate.test}.ts`、`server/src/adapters/{process-tree,cli-utils,stdio-jsonrpc,codex-adapter,acp-adapter,agy-adapter,gemini-adapter,mock-adapter,provider-manager,handoff-service,index,adapters.test}.ts`
  - Git 引擎：`server/src/git/{git-runner,diff-parser,git-engine,index,git-engine.test}.ts`
  - 端對端測試：`server/test/e2e.test.ts`
- **前端預留骨架 (`web/`)**：`web/package.json`、`web/tsconfig.json`、`web/src/placeholder.ts`

## 刻意未修改 (Do Not Do / Deliberately Omitted)
- 未實作前端 UI（`web/` 僅保留預留骨架，留待第 2 輪開發）。
- 未執行 `git init`、未 commit、未 `git push`（待使用者確認）。
- 未修改本機全域環境或安裝外部 CLI。

---

## 第 2 輪前端接手指南（啟動方式與 API 規格）

### 1. 後端啟動方式與環境變數
在 `D:\Development\GitHub\20_LocalAgentDesk` 執行：
```powershell
npm run start:server
```
啟動後會在終端機印出本機位址（`http://127.0.0.1:<port>`）、WebSocket 位址（`ws://127.0.0.1:<port>/ws`）與本次啟動隨機產生的 64-hex `Session Token`。

開發期常用環境變數（皆有嚴格安全驗證，定義於 `server/src/config.ts`）：
- `LAD_PORT`：指定監聽埠（預設 `0` 自動避開不安全埠；開發期可設如 `4317`）
- `LAD_DEV_FRONTEND_ORIGIN`：開發期允許的 Vite 前端 Origin（僅接受 `http://127.0.0.1:<port>` 或 `http://localhost:<port>`，例如 `http://127.0.0.1:5173`）
- `LAD_DATA_DIR` / `LAD_DB_PATH` / `LAD_WORKTREES_DIR` / `LAD_WEB_DIST_DIR`：自訂相對路徑（`LAD_DB_PATH=:memory:` 可啟用記憶體模式）
- `LAD_CLI_CODEX` / `LAD_CLI_AGY` / `LAD_CLI_GEMINI`：覆寫三家 CLI 可執行檔路徑
- （`LAD_HOST` 僅允許 `127.0.0.1`、`LAD_TELEMETRY` 強制禁止為 `true`）

### 2. 認證與安全標頭
- **HTTP `/api/*`**：必帶 `x-local-agent-token: <token>`（或 `Authorization: Bearer <token>`），瀏覽器請求的 `Origin` 須為同源或符合 `LAD_DEV_FRONTEND_ORIGIN`。
- **WebSocket `/ws`**：連線至 `ws://127.0.0.1:<port>/ws?token=<token>`，Upgrade 階段強制校驗 `Origin` 與 `token`。
- **靜態前端伺服**：前端建置輸出至 `web/dist/` 後，由同一台本機伺服器於 `/` 直接伺服，無需額外 CORS 設定。

### 3. HTTP REST API 端點總覽（完整型別見 `@local-agent-desk/shared`）
| 類別 | 方法與路徑 | 說明 |
| :--- | :--- | :--- |
| **系統與診斷** | `GET /api/info` | 伺服器版本、綁定位址、預設核准模式、零遙測旗標 |
| | `GET /api/doctor` | 四引擎（`codex`/`agy`/`gemini`/`mock`）健康狀態燈與版本診斷 |
| | `GET /api/models?provider=<id>&refresh=true` | 動態探詢指定引擎可用模型（支援強制重新偵測） |
| **白名單專案** | `GET /api/projects`、`POST /api/projects` | 列出／新增白名單專案（自動偵測 Git/Dirty 狀態與 symlink 敏感路徑攔截） |
| | `GET /api/projects/:id`、`DELETE /api/projects/:id` | 讀取專案詳情／移除白名單 |
| **對話執行緒** | `GET /api/threads?projectId=&status=`、`POST /api/threads` | 列出／建立執行緒（支援 `useWorktree: true` 建立隔離 Worktree） |
| | `GET /api/threads/:id`、`DELETE /api/threads/:id` | 讀取執行緒詳情（含 turns、pendingApprovals、checkpoints）／刪除 |
| | `PATCH /api/threads/:id/provider` | 跨引擎切換（`injectHandoff: true` 自動產生交接上下文供下輪注入） |
| | `PATCH /api/threads/:id/approval-mode` | 切換 `approval-required` 或 `auto-accept-safe-edits` |
| **回合與中斷** | `POST /api/threads/:id/turns` | 送出提示與附件，回傳 `202` 並於背景串流執行（完成後自動拍 Checkpoint） |
| | `POST /api/threads/:id/abort` | 立即取消待決核准並終止 Windows 子程序行程樹 |
| **核准閘門** | `GET /api/approvals?threadId=&status=` | 查詢核准請求清單 |
| | `POST /api/approvals/:id/decision`（亦相容 `/resolve`） | 提交人工決議（`decision: 'approve' \| 'reject'`、`scope?: 'once' \| 'turn-safe-edits'`） |
| **Git 與快照** | `GET /api/git/status?projectId=`（或 `/api/git/projects/:id/status`） | 查詢 Repo Git 狀態、Dirty 統計與非 Git 降級警語 |
| | `GET /api/git/worktrees?projectId=`、`POST /api/git/worktrees` | 列出／建立 Worktree |
| | `DELETE /api/git/worktrees/:worktreeId`、`POST /api/git/worktrees/cleanup` | 移除單一 Worktree／清理孤兒 Worktree |
| | `GET /api/git/checkpoints?threadId=` | 列出執行緒隱藏 `refs` Checkpoint 清單 |
| | `GET /api/git/diff?threadId=&baseRef=` | 取得變更檔案清單摘要 |
| | `GET /api/git/diff/inline?threadId=&filePath=&baseRef=&targetRef=` | 取得單檔完整 Inline Diff（含 `hunks` 與 `maxBytes` 保護） |
| | `POST /api/git/restore-file`、`POST /api/git/restore-checkpoint` | 單檔還原／整輪工作目錄回滾至指定 Checkpoint |
| **稽核與交接** | `GET /api/audit?projectId=&threadId=&category=&decision=&limit=&offset=` | 分頁查詢本機 SQLite 稽核日誌 |
| | `POST /api/handoff` | 建置交接摘要並可選擇 `writeToFile: true` 匯出 `HANDOFF.md` |

### 4. WebSocket 雙向訊息（定義於 `shared/src/ws.ts`）
- **Client → Server**：`ping`、`subscribe_thread`（支援 `afterSeq` 補播）、`unsubscribe_thread`、`submit_approval`、`abort_turn`
- **Server → Client**：`connected`、`pong`、`subscribed`、`unsubscribed`、`stream_event`、`approval_updated`、`thread_updated`、`doctor_updated`、`error`

---

## 尚未完成 (Remaining Work)
- **P1 (阻斷/必須)**：無（第 1 輪後端底座已完成）。
- **P2 (重要/當次)**：
  - Phase 4：實作 `web/` 三欄式桌面化前端介面（Vite + React + TypeScript、系統字型優先、強制核准列、Diff/Checkpoint 面板、終端輸出抽屜與桌面通知）與 Windows 一鍵啟動器。
  - Phase 0 / Phase 5：本機安裝並登入 `codex`、`agy`、`gemini` 後，完成真實 CLI 協議聯調與瀏覽器端對端實測。
- **P3 (改善建議/暫緩)**：
  - 於 `server/tsconfig.json` 加入 `exclude: ["src/**/*.test.ts"]`，避免日後打包時將單元測試編進 `server/dist/`。

## 驗證結果 (Validation)
### 已執行測試與結果
- `npm run typecheck`：通過（exit 0，涵蓋 `shared`、`server/src`、`server/test`、`web`）。
- `npm run build`：通過（exit 0）。
- `npm test`：**33/33 全數通過（pass 33, fail 0, cancelled 0, skipped 0）**。
- `server/src/index.ts` 啟動實測：綁定 `127.0.0.1`、回傳 64-hex Token、`/api/info` 回 `200`、缺 Token 回 `401`、非法 Origin 回 `403`、`SIGTERM` 優雅退出無殘留行程。
### 尚未驗證項目
- 真實 `codex`、`agy`、`gemini` CLI 執行檔之本機握手與模型回傳（待本機安裝並完成登入）。
- 第 2 輪前端介面與瀏覽器端對端互動測試。
### 已知風險 (Known Risks)
- 三家 CLI 實作版本升級時 JSON-RPC 欄位可能微調，Phase 0 真實抓包聯調時須逐一對照 `codex-adapter.ts` 與 `acp-adapter.ts`。

## Git 狀態
- Commit：尚未初始化 Git（待使用者確認是否於 `20_LocalAgentDesk` 執行 `git init` 與初始提交）
- Push：否（依指示禁止 `git push`）
- Working Tree：未初始化 Git
- Branch：N/A

## 下一步建議動作 (Next Recommended Action)
1. 確認資料夾名稱 `20_LocalAgentDesk` 後執行 `git init` 並建立第 1 輪基線 commit。
2. 開啟第 2 輪開發（Phase 4～5）：以 `LAD_PORT=4317 LAD_DEV_FRONTEND_ORIGIN=http://127.0.0.1:5173 npm run start:server` 啟動真實本機後端，在 `web/` 實作三欄式前端並以 `MockAdapter` 跑完瀏覽器端對端實測。
3. 確認或安裝本機 `codex`、`agy`、`gemini` CLI，透過 `GET /api/doctor` 與 `GET /api/models` 完成 Phase 0 真實協議聯調。

## 發布狀態 (Release Status)
**不可發布（第 1 輪後端核心可交付；尚待第 2 輪前端 UI 與真實 CLI 聯調後始具完整發布條件）**
