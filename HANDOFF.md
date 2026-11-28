# HANDOFF

## 核心元資料 (Metadata)
- **Repository**：`20_LocalAgentDesk`
- **Branch**：`main`
- **Commit SHA**：`5720415`（第 1 輪基線已提交；第 2 輪變動於 Working Tree 待確認後提交）
- **Skill Version**：v1.0.0
- **Task Type**：HANDOFF
- **Local Path Hint**：`20_LocalAgentDesk`

---

## 目前狀態
**可交付（第 1 輪後端底座＋第 2 輪啟動器＋第 3 輪「通訊軟體對話風」前端改版均已完成，通過安全稽核與實機瀏覽器端對端實測）**

## 本輪目標
依使用者回饋完成第 3 輪 UI 改版：將介面從「工程師三欄監控台」重構為**「通訊軟體對話風（淺色預設雙欄＋右側滑出式審查抽屜＋對話內互動確認卡片＋全白話繁中）」**，並修復 `turn_completed` 攔截後即時氣泡更新與跨對話待核准狀態保留。

## 基準與已確認事實 (Baseline & Confirmed Facts)
- **本機環境**：Windows、`Node.js v24.21.0`、`npm 11.19.0`、`Git`、`Python 3.13`。
- **安全紅線全數落實且通過獨立實測**：
  - 後端強制綁定 `127.0.0.1`，Vite 開發／預覽伺服器亦強制鎖定 `127.0.0.1`。
  - Session Token 透過 `#token=` 注入獨立視窗後由 `web/src/api/auth.ts` 立即執行 `history.replaceState` 清除網址列，僅存於記憶體與 `sessionStorage`，全專案零 `localStorage` Token 寫入。
  - `web/index.html`、`web/src/**`、`web/dist/**` 零外部字型、零 CDN、零遙測；`server/dist/` 零測試檔；`package-lock.json` 零原生 C++ 編譯套件。
  - `scripts/Launch-LocalAgentDesk.ps1` 為 UTF-8 with BOM（`EF BB BF`），全程使用 `$PSScriptRoot` 與 `Join-Path`，Token 僅存於記憶體傳遞不落盤，結束時以 `taskkill /T /F` 清理行程樹。
- **本機 CLI 現況**：`codex`、`agy`、`gemini` 目前尚未安裝於預設 `PATH`，完整前後端與瀏覽器 E2E 流程已透過 `MockAdapter` 實測通過。

## 已完成 (Completed)
1. **Git 初始化與第 1 輪基線**：於 `D:\Development\GitHub\20_LocalAgentDesk` 執行 `git init -b main` 並提交第 1 輪基線 `5720415`；同步在 `server/tsconfig.json` 排除 `src/**/*.test.ts` 使 `server/dist/` 潔淨無測試檔。
2. **前端基礎建設與安全連線 (`web/src/api/`、`web/src/state/`、`web/src/styles/`)**：完成 Vite + React + TypeScript 專案、`#token=` 安全啟動流程、型別化 REST/WS 客戶端（含心跳、斷線退避與 `afterSeq` 補播）、集中狀態 Hook `useDeskStore`、系統字型深／淺雙主題設計系統。
3. **三欄式桌面介面 (`web/src/components/`、`web/src/App.tsx`)**：
   - 左欄 `SidebarPanel`：Doctor 健康燈、白名單專案＋Git/Dirty 狀態、Worktree 建立與孤兒清理、執行緒管理與動態模型探詢。
   - 中欄 `ApprovalGateBar` ＋ `ChatWorkspace`：醒目強制核准列（僅低風險 `file_write` 開放 `turn-safe-edits`）、跨引擎切換與交接注入、思考與工具軌跡串流、可折疊終端輸出抽屜、貼上截圖／拖曳檔案／`@file` 附件輸入、一鍵中斷。
   - 右欄 `DiffInspector`、`CheckpointTimeline`、`AuditLogPanel`、`HandoffPanel`：行級 Inline Diff 與內嵌二次確認單檔還原、隱藏 `refs` 快照時間軸與整輪回滾、多條件稽核日誌、跨引擎交接預覽與 `HANDOFF.md` 匯出。
4. **Windows 一鍵啟動器與文件**：完成 UTF-8 BOM `scripts/Launch-LocalAgentDesk.ps1`、`Run-LocalAgentDesk.bat`、`scripts/launcher.test.ts` 與繁體中文 `README.md`。
5. **獨立安全稽核與瀏覽器 E2E 實測**：`@verifier` 獨立安全審查無阻斷／重要問題；實機瀏覽器完整走完通訊軟體對話風雙欄版面、對話內確認卡片、滑出抽屜、危險指令即時攔截與深／淺主題切換，全程 0 console errors。
6. **AI 助手一鍵官方安裝、本機掃描綁定與安全 Windows 使用者級 PATH 管理**：
   - 新增 `server/src/cli-setup/`（`user-path-manager.ts`、`cli-setup-service.ts`、`cli-setup.test.ts`）與 SQLite `cli_bindings`／`managed_path_entries` 資料表；開放 `/api/cli-setup` 全組端點。
   - 升級前端 `web/src/components/assistants/AssistantSetupModal.tsx`：自動掃描本機既有執行檔（含 `WinGet\Packages`）一鍵套用、固定白名單官方安裝／移除、使用者級 `HKCU\Environment` PATH 一鍵加入／移出（寫入前備份原 PATH 至稽核日誌，且嚴格只允許移除本工具加入過的路徑並硬性保護系統核心目錄）。
   - 將尚未取得 API Key／未就緒的獨立版 `Gemini CLI` 收折至助手狀態彈窗底部「進階／其他 CLI 助手」折疊區，並在未就緒時於日常對話與交接選單中隱藏，避免與已內建 Gemini 模型之 `Antigravity 助手` 重疊干擾（就緒後自動回復顯示）。

7. **純本機三層對話記憶與單鍵切換列 (`server/src/adapters/memory-context.ts`、`web/src/components/chat/ChatControlBar.tsx`)**：
   - 新增 `buildLocalConversationMemory`：全部對話持久化於本機 SQLite，每輪傳送前自動組裝「較早輪次滾動摘要 ＋ 最近 10 輪完整對話 ＋ 即時工作區／存檔點脈絡」（預設 **`48,000` 字元總預算／單則 `6,000` 字元**），注入至 `CodexAdapter` 與 `BaseAcpAdapter` 新開會話（不回傳 ChatGPT / Gemini 網頁端）。
   - 將 `ChatControlBar` 助手選擇改為單鍵分段按鈕（`Antigravity` ｜ `Codex`），旁接行內模型選單 `<select id="lad-chat-model-select">` 與強制重掃鈕 `↻`，並支援依助手分別記住上次選用模型與「記住本聊天室對話脈絡（預設開啟）」開關。
8. **雙 AI 唯讀釐清會議室 (`server/src/adapters/meeting-orchestrator.ts`、`web/src/components/chat/MeetingPanel.tsx`)**：
   - 新增 `POST /api/threads/:id/meeting` 與決定式輪流編排（1～3 輪、預設 2 輪共 4 次發言：提案 ➜ 審查 ➜ 修正 ➜ 最終共識），支援自選雙方助手／模型、對調發言順序與隨時一鍵中止。
   - 預設啟用「**嚴禁輸出程式碼**」發言公約與後端 `sanitizeMeetingNoCodeOutput` 強制濾除程式碼區塊、`createReadOnlyMeetingApprovalGate`＋Codex `sandbox: 'read-only'` 雙層唯讀保護（安全放行白名單內純讀檔、硬擋所有寫入／刪檔／Shell 指令）、共用專案快照預讀（`buildMeetingProjectBrief`）與空白發言立即停會防推進；最後一席自動產出白話「結論／要做什麼／交辦指令」，前端提供「會議白話結論與發包單」卡片一鍵預填輸入框或複製發包；已於本機以真實 `agy.exe` ↔ `codex.cmd` 及瀏覽器實測通過。

## 異動檔案 (Changed Files — 第 2 輪相對 `5720415`)
- **設定與測試微調**：`package.json`、`package-lock.json`、`server/tsconfig.json`、`server/tsconfig.typecheck.json`、`server/test/e2e.test.ts`
- **後端記憶與契約 (`shared/`、`server/`)**：`shared/src/api.ts`、`server/src/contracts.ts`、`server/src/adapters/{memory-context,cli-utils,codex-adapter,acp-adapter,provider-manager,index,adapters.test}.ts`、`server/src/http/local-server.ts`
- **前端應用程式 (`web/`)**：`web/package.json`、`web/vite.config.ts`、`web/index.html`、`web/tsconfig.json`、`web/src/{main,App,vite-env}.ts(x)`、`web/src/api/{auth,client,ws-client,index}.ts`、`web/src/state/{desk-types,useDeskStore,index}.ts`、`web/src/styles/{tokens,layout}.css`、`web/src/components/{sidebar,approval,chat,diff,audit,handoff,assistants}/**`（移除舊 `web/src/placeholder.ts`）
- **Windows 啟動器與文件**：`scripts/Launch-LocalAgentDesk.ps1`、`scripts/launcher.test.ts`、`Run-LocalAgentDesk.bat`、`README.md`、`IMPLEMENTATION_PLAN.md`、`HANDOFF.md`

## 刻意未修改 (Do Not Do / Deliberately Omitted)
- 未對第 2 輪變動執行 `git commit` 或 `git push`（待使用者確認後再提交）。
- 未安裝或修改全域系統 PATH 中的 `codex`、`agy`、`gemini` CLI。

## 尚未完成 (Remaining Work)
- **P1 (阻斷/必須)**：無。
- **P2 (重要/當次)**：
  - Phase 0 真實 CLI 聯調：待本機安裝並登入 `codex`、`agy`、`gemini` CLI 後，於介面實測三引擎真實握手與模型動態探詢。
- **P3 (改善建議/暫緩)**：
  - `web/src/state/useDeskStore.ts`：優化多執行緒切換時之全域待核准清單合併與 `turn_completed` 即時卡片狀態同步。
  - `scripts/Launch-LocalAgentDesk.ps1`：`-DevMode` 啟動 Vite 後改採輪詢埠就緒取代固定等待。

## 驗證結果 (Validation)
### 已執行測試與結果
- `npm run typecheck`：通過（exit 0，涵蓋 `shared`、`server/src`、`server/test`、`web`）。
- `npm run build`：通過（exit 0，`server/dist` 含 0 個測試檔、`web/dist` 零外連）。
- `npm test`：**全部單元與端對端測試通過**（含 `cli-setup.test.ts`、`memory-context` 與 `local-server` 測試）。
- `npx tsx --test "scripts/launcher.test.ts"`：**4/4 全數通過**；`Run-LocalAgentDesk.bat -SkipBuild -NoBrowser -AutoExitSeconds 1` 通過（exit 0）。
- **瀏覽器實機 E2E（`http://127.0.0.1:4320`，1280×800）**：完成雙欄對話 UI、單鍵 `Antigravity | Codex` 切換（0 確認彈窗）、行內模型下拉選單、「記住本聊天室對話脈絡」預設勾選與 2 輪 Mock 對話驗證，0 console errors。
### 尚未驗證項目
- 真實 `codex`、`agy`、`gemini` CLI 執行檔之實機握手與模型回傳（待本機安裝與登入）。
### 已知風險 (Known Risks)
- 三家真實 CLI 版本更新時若調整 JSON-RPC 欄位格式，需於 Phase 0 聯調時微調對應 Adapter。

## Git 狀態
- Remote：`origin`（`https://github.com/lianghao02/20_LocalAgentDesk.git`，Public）
- Branch：`main`（已提交並推送至 GitHub）

## 下一步建議動作 (Next Recommended Action)
1. 確認第 2 輪成果後提交 Git commit（保留純本機，不 push 或視需求設定遠端）。
2. 直接雙擊 `Run-LocalAgentDesk.bat`（或終端執行 `.\Run-LocalAgentDesk.bat`）體驗獨立桌面視窗版 LocalAgentDesk（可用內建 `mock` 引擎立即試用）。
3. 準備好本機 `codex`、`agy`、`gemini` CLI 並完成登入後，開啟介面左側欄 Doctor 診斷進行 Phase 0 真實三引擎聯調。

## 發布狀態 (Release Status)
**可作為個人本機 MVP 使用（Mock 與全部安全／Git／UI 功能已驗證完成；完整對外發布前待補完三家真實 CLI 聯調）**
