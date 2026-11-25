# 實作計畫 — LocalAgentDesk（本機多 Agent 安全控制中樞）

## 目標與驗收條件

建立一套**純本機桌機操作、零遙測、預設高防禦**的多 AI 編碼代理人控制中樞，在單一視窗內統一調度本機已登入的 **Codex CLI**、**Antigravity CLI (`agy`)** 與 **Gemini CLI (`gemini`)**。

### MVP 驗收條件
1. **三引擎打通與動態模型偵測**：後端能以 `stdio` JSON-RPC 2.0 啟動並管理 `codex app-server`、`agy acp`、`gemini --acp` 三種 Provider，並動態取得各引擎可用模型清單（不寫死模型名稱）。
2. **純本機安全邊界生效**：後端強制只綁定 `127.0.0.1`，具備每次啟動隨機 Session Token 與 WebSocket `Origin` 驗證；專案僅限手動加入的白名單目錄；無任何外部遙測回傳。
3. **強制核准閘門與危險攔截**：預設採 `approval-required` 模式，寫檔、刪除、Shell 指令與 Git 寫入必須在前端經人工核准才放行；敏感路徑（如 `.env`、`~/.ssh`）與破壞性 Git 指令（`git push --force`、`git reset --hard`）預設攔截。
4. **Git Worktree 隔離與 Diff 審查**：支援為單一 Thread 建立獨立 Git Worktree、在每輪結束建立隱藏 Git `refs` Checkpoint、於右側面板檢視 inline diff 與單檔／單輪還原。
5. **跨引擎上下文交接與稽核**：支援在同一 Thread 中切換不同引擎並帶入結構化交接摘要（可匯出 `HANDOFF.md`）；所有核准動作與執行指令完整寫入本機 SQLite 稽核日誌。
6. **Windows 穩定運作**：正確處理子程序行程樹終止（不遺留殭屍行程）、UTF-8 編碼與獨立瀏覽器視窗啟動腳本。

---

## 不做範圍（MVP 階段刻意排除）

- **不支援手機 App、雲端中繼與外網／Tailscale 遠端配對**（維持純本機零外網攻擊面）。
- **不代管、不集中複製或解析各家 OAuth Token／API Key**（完全採 BYOS，由各 CLI 自行維持登入狀態）。
- **不預設提供 `full-access`／`bypassPermissions` 全放行開關**。
- **不使用 Electron 打包**（MVP 以本機 Node.js Server ＋ Vite React 靜態介面 ＋ Edge/Chrome `--app` 視窗啟動，後續有系統匣需求再評估 Tauri）。
- **不內建完整程式碼編輯器（不做第二個 VS Code）**，審查聚焦於 Diff 檢視、單檔還原與開啟外部編輯器。

---

## 現況與限制

- **本機已確認環境**：Windows，`Python 3.13`、`Node.js v24.21.0`、`npm 11.19.0`、`Git` 已安裝於預設 `PATH`。
- **第 1 輪後端底座已完成**：Phase 1～3 所有後端安全核心、SQLite（`node:sqlite`）、三家 CLI Adapter 骨架與完整 MockAdapter、核准狀態機、Git Worktree／隱藏 `refs` Checkpoint／Diff 引擎、以及 HTTP + WebSocket 伺服器均已完成並通過 33/33 自動化測試與獨立安全紅線複驗。
- **尚未就緒項目**：本機預設 `PATH` 尚未偵測到 `codex`、`agy`、`gemini` 三個 CLI，進入真實 CLI 聯調前須完成安裝、登入與協議握手實測（Phase 0）；前端 UI（Phase 4）預定於第 2 輪開發。
- **Git 初始化狀態**：`D:\Development\GitHub\20_LocalAgentDesk` 目前尚未執行 `git init` 與提交（待使用者確認後再操作）。

---

## 已確認決策

| 項目 | 決策內容 | 理由 |
| :--- | :--- | :--- |
| **支援引擎** | `codex`、`agy`、`gemini`（外加測試用 `mock`） | 三者皆原生支援 `stdio` JSON-RPC 2.0（`codex app-server`、`agy acp`、`gemini --acp`），可統一抽象為 Provider Adapter。 |
| **使用場景** | 純本機桌機操作 | 最小化攻擊面，徹底排除遠端配對等同本機管理員的 RCE 風險。 |
| **後端技術** | TypeScript + Node.js v24（零原生編譯相依） | 原生非同步子程序與 JSON-RPC 雙向串流處理在 Windows 上穩定，且使用 Node 24 內建 `node:sqlite`，完全避開 `better-sqlite3` / `node-gyp` 編譯地雷。 |
| **前端技術** | Vite + React + TypeScript（系統字型優先，第 2 輪實作） | 輕量、無外部字型依賴，打包後由本地後端直接 serve，並以瀏覽器 `--app` 模式提供桌面視窗體驗。 |
| **模型更新策略** | 執行時動態探詢（Runtime Discovery） | 透過 `model/list`（Codex）與 `session/new` / `configOptions`（ACP）即時取得模型，CLI 更新後免改程式碼。 |
| **核准寫入單一來源** | `ApprovalGate` 負責持久化與稽核寫入，`local-server` 負責單次 WS 推播 | 避免 REST/WS 重複寫入 `audit_logs`、重複廣播 `approval_updated`，並精確保留 `expired`／`rejected`／`auto-blocked` 終態。 |
| **UI 案例比較** | 參考 `pingdotgg/t3code`（三欄流與 Worktree）、GitHub Desktop/VS Code（獨立 Diff 審查區）、Antigravity Desktop（對話與背景狀態/核准分離） | 吸收高資訊密度開發工作流，同時移除遠端管理與過度裝飾，維持工具型深/淺色清晰階層。 |
| **本機資料保存** | 本機 SQLite（`node:sqlite` `DatabaseSync`） | 單檔可攜、離線可用，且透過 `.gitignore` 排除於 Git 版本控制外。 |

---

## 工作清單

### Phase 0：環境與協議驗證（待本機 CLI 就緒後實測）
- [ ] 安裝並確認本機 `codex`、`agy`、`gemini` 可執行檔路徑與登入狀態｜三個指令皆可回傳版本號且通過基本認證檢查
- [ ] 實測三引擎真實 CLI 協議握手與動態模型查詢（`codex app-server` `model/list`、`agy acp` `session/new`、`gemini --acp` `session/new`）｜留存實際 JSON-RPC 請求／回應樣本並補跑真實 CLI 契約聯調

### Phase 1：安全核心與後端骨架（第 1 輪完成）
- [x] 初始化 Node.js + TypeScript monorepo 結構（`shared/`、`server/`、`web/` 預留骨架）與集中設定檔｜`npm run typecheck` 與 `npm run build` 通過（exit 0）
- [x] 實作本機安全伺服器（強制綁定 `127.0.0.1`、啟動隨機 Token、HTTP/WS `Origin` 驗證、零遙測）｜`security-guard.test.ts`、`local-server.test.ts` 與 `e2e.test.ts` 驗證非法 Origin（403）與無效 Token（401）全數攔截
- [x] 實作專案白名單（含 symlink 真實路徑檢查）、敏感路徑黑名單與危險指令攔截規則引擎｜單元與 E2E 測試覆蓋越界路徑、首 token 越界執行、`.env` 讀取、`git push --force`、`git reset --hard` 皆硬攔截
- [x] 建立本機 `node:sqlite` 資料層（專案、Thread、Turn、Stream Events、Approvals、Checkpoints、Audit Logs）與 Provider Doctor 健康 API｜`sqlite-audit-store.test.ts` 與 `e2e.test.ts` 驗證全量 CRUD 與稽核查詢通過

### Phase 2：Provider Adapter 與核准狀態機（第 1 輪完成）
- [x] 實作統一 Provider 介面與 `stdio` JSON-RPC 2.0 傳輸層（含 Windows 行程樹終止 `killProcessTree`）｜`adapters.test.ts` 實測中斷真實父子行程樹無殘留
- [x] 實作 `CodexAdapter`（`codex app-server`：動態模型、多輪 Thread、核准回呼、缺路徑 fail-closed、禁用全放行旗標）｜雙向 JSON-RPC 契約測試通過
- [x] 實作共用 `BaseAcpAdapter` 並派生 `AgyAdapter`（`agy acp`）與 `GeminiAdapter`（`gemini --acp`）（含排除 `allow_always` 與缺路徑 fail-closed）｜雙向 ACP 契約測試與回歸測試通過
- [x] 實作 `MockAdapter`、`ProviderManager`（TTL 快取與下架模型降級警語）與統一核准狀態機 `ApprovalGate`（單一持久化／稽核來源與精確終態保留）｜`approval-gate.test.ts`、`adapters.test.ts` 與 `e2e.test.ts` 驗證通過
- [x] 實作跨引擎上下文交接（摘要＋目前 Diff 注入）與 `HANDOFF.md` 匯出器｜實測可跨引擎切換並匯出 `HANDOFF.md`，越界寫入遭擋

### Phase 3：Git Worktree、Checkpoint 與 Diff 模組（第 1 輪完成）
- [x] 實作專案 Git 狀態檢測（支援 Dirty Tree 提醒、無初始 commit 與非 Git 資料夾降級模式）｜`git-engine.test.ts` 實測三種情境皆正確提示
- [x] 實作獨立 Git Worktree 建立、清單管理、移除與孤兒 Worktree 清理（不誤刪主目錄或外部 Worktree）｜`git-engine.test.ts` 與 `e2e.test.ts` 實測通過
- [x] 實作每回合隱藏 Git `refs` Checkpoint 快照（不污染 `git log` 與 staging index）、inline diff 計算與單檔／整輪還原｜實測改檔、diff、中文檔名、路徑穿越防禦與精準回滾皆通過

### Phase 4：桌面化 Web UI 與互動防呆（第 2 輪待實作）
- [ ] 建立三欄式主介面（左：專案/Thread/健康燈；中：對話/引擎模型切換/附件貼圖；右：Diff/Checkpoint/稽核日誌）｜符合系統字型優先、無外部資源相依與核心狀態完整顯示
- [ ] 實作強制核准操作列（清晰顯示命令、目標路徑、風險等級與核准/拒絕動作）與一鍵中斷按鈕｜實測核准、拒絕與中斷流程皆即時反應
- [ ] 實作串流終端機輸出抽屜、Token/耗時累計顯示與本機桌面通知（等待核准／任務完成提醒）｜背景分頁時能觸發通知且輸出不卡頓
- [ ] 建立 Windows 一鍵啟動器（啟動本機後端並以 Edge/Chrome `--app` 獨立視窗開啟，結束時收尾清理）｜跨目錄執行啟動器可正常開窗與關閉

### Phase 5：整合驗證與交付檢查（第 2 輪待實作）
- [ ] 執行前端＋後端完整端對端瀏覽器實測（含三大引擎真實 CLI 聯調、Worktree 隔離、Checkpoint 回滾、危險指令阻擋與 UI 互動）｜全數核心情境有實際驗證紀錄且無阻斷性缺陷

---

## 風險與因應

| 風險項目 | 影響 | 因應做法 |
| :--- | :--- | :--- |
| **三家真實 CLI 的 JSON-RPC / ACP 欄位細節變動** | 欄位名稱或核准格式微調可能導致解析偏差 | 進入 Phase 0 時以真實 CLI 抓包驗證，並維持三支獨立 Adapter 隔離與未知目標路徑 fail-closed 強制人工核准。 |
| **Windows 子程序殭屍行程與檔案鎖定** | 強制停止後仍佔用 Port 或無法刪除 Worktree | 已實作 `killProcessTree`（`taskkill /PID <pid> /T /F`）並經實測驗證；Worktree 刪除前須先中斷關聯 Thread。 |
| **舊 Thread 綁定的模型已下架** | 歷史對話無法繼續執行 | 已於 `ProviderManager.resolveModelForThread` 實作優雅降級警語與預設可用模型建議。 |
| **本機惡意網頁嘗試連向 `127.0.0.1` WebSocket** | 跨站 WebSocket 劫持（CSWSH）風險 | 已強制校驗 `Origin` 白名單＋每次啟動 32 bytes 隨機 Session Token（`timingSafeEqual`）並通過 403/401 實測。 |
| **Worktree 導致重複安裝大型相依套件（`node_modules` / `.venv`）** | 磁碟空間快速膨脹 | 後端已提供孤兒 Worktree 清理 API（`POST /api/git/worktrees/cleanup`），第 2 輪前端須補上用量提示與清理按鈕。 |

---

## 驗證紀錄

- `2026-11-25`（環境基線）：確認本機具備 `Python 3.13`、`Node.js v24.21.0`、`npm 11.19.0`、`Git`；`codex`、`agy`、`gemini` 尚未在預設 `PATH` 中。
- `2026-11-25`（第 1 輪 Swarm 實作與獨立安全複驗 `@verifier`）：
  - `npm run typecheck`：通過（exit 0，已透過 `server/tsconfig.typecheck.json` 涵蓋 `shared`、`server/src`、`server/test`、`web`）。
  - `npm run build`：通過（exit 0，`server/dist` 僅輸出 `src/` 編譯產物）。
  - `npm test`：**33/33 全數通過（pass 33, fail 0, cancelled 0, skipped 0）**，涵蓋 `security-guard`、`sqlite-audit-store`、`local-server`、`approval-gate`、`adapters`、`git-engine` 與全鏈路 `e2e.test.ts`（含單次核准去重斷言、Worktree 隔離、隱藏 `refs` Checkpoint 回滾與 `HANDOFF.md` 匯出）。
  - `server/src/index.ts` 啟動實測：綁定 `127.0.0.1`、印出 64-hex 一次性 Token、`/api/info` 回 `200`、無 Token 回 `401`、非法 Origin 回 `403`、`SIGTERM` 優雅關閉無殘留行程。
  - 安全紅線複驗：零阻斷性、零重要問題；確認無 `0.0.0.0`、無遙測、無預設 `full-access` / `allow_always`、無寫死正式模型清單、無原生 C++ 編譯套件。

---

## 剩餘問題

1. **CLI 安裝與路徑來源（Phase 0）**：需確認本機 `codex`、`agy`、`gemini` 的安裝路徑或安裝步驟，並進行真實 CLI 握手聯調。
2. **第 2 輪前端開發（Phase 4～5）**：對接已就緒的本機 REST/WS API（詳見 `HANDOFF.md`），完成三欄式桌面 Web UI 與 Windows 一鍵啟動器。
3. **打包微調（P3 改善建議）**：後續發布打包前可在 `server/tsconfig.json` 加入 `exclude: ["src/**/*.test.ts"]`，避免單元測試檔案編入 `server/dist/`。
4. **Git 儲存庫初始化**：尚未對 `20_LocalAgentDesk` 執行 `git init`／初始 commit，待使用者確認資料夾名稱與授權後處理。
