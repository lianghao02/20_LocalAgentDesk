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
- **第 1～3 輪 MVP 已完成**：Phase 1～4（後端安全核心、SQLite、三引擎 Adapter 與 Mock、Git Worktree/Checkpoint/Diff、**通訊軟體對話風雙欄 Web UI＋右側滑出審查抽屜＋對話內互動確認卡片**、Windows 一鍵啟動器與 README）以及實機瀏覽器端對端測試均已完成。
- **尚未就緒項目**：本機預設 `PATH` 尚未偵測到 `codex`、`agy`、`gemini` 三個真實 CLI，後續安裝並完成各家登入後即可直接進入 Phase 0 真實 CLI 聯調。
- **Git 狀態**：已初始化為獨立 Git Repo（`main` 分支，第 1 輪基線 commit `5720415`），第 2 輪變更目前留於 Working Tree 待使用者確認後提交（未 `git push`）。

---

## 已確認決策

| 項目 | 決策內容 | 理由 |
| :--- | :--- | :--- |
| **專案名稱** | `20_LocalAgentDesk` | 依工作區編號慣例命名並已初始化 Git `main` 分支。 |
| **支援引擎** | `codex`、`agy`、`gemini`（外加測試用 `mock`） | 三者皆原生支援 `stdio` JSON-RPC 2.0（`codex app-server`、`agy acp`、`gemini --acp`），可統一抽象為 Provider Adapter。 |
| **使用場景** | 純本機桌機操作 | 最小化攻擊面，徹底排除遠端配對等同本機管理員的 RCE 風險。 |
| **後端技術** | TypeScript + Node.js v24（零原生編譯相依） | 原生非同步子程序與 JSON-RPC 雙向串流處理在 Windows 上穩定，且使用 Node 24 內建 `node:sqlite`，完全避開 `better-sqlite3` / `node-gyp` 編譯地雷。 |
| **前端技術** | Vite + React + TypeScript（系統字型優先、零外連） | 打包輸出至 `web/dist` 由本機後端直接伺服，搭配 `#token=` 讀入後立即 `history.replaceState` 清除網址列，Token 絕不寫入 `localStorage`。 |
| **Windows 啟動器** | `Run-LocalAgentDesk.bat` ＋ UTF-8 BOM `scripts/Launch-LocalAgentDesk.ps1` | 相容 PowerShell 5.1、零硬編碼路徑、優先以 Edge/Chrome `--app` 開啟獨立視窗並於關閉時清乾淨子程序行程樹。 |
| **模型更新策略** | 執行時動態探詢（Runtime Discovery） | 透過 `model/list`（Codex）與 `session/new` / `configOptions`（ACP）即時取得模型，CLI 更新後免改程式碼。 |
| **核准寫入單一來源** | `ApprovalGate` 負責持久化與稽核寫入，`local-server` 負責單次 WS 推播 | 避免 REST/WS 重複寫入 `audit_logs`、重複廣播 `approval_updated`，並精確保留 `expired`／`rejected`／`auto-blocked` 終態。 |

---

## 工作清單

### Phase 0：真實 CLI 環境與協議聯調（待本機安裝並登入三個 CLI）
- [ ] 安裝並確認本機 `codex`、`agy`、`gemini` 可執行檔路徑與登入狀態｜三個指令皆可回傳版本號且通過基本認證檢查
- [ ] 實測三引擎真實 CLI 協議握手與動態模型查詢（`codex app-server` `model/list`、`agy acp` `session/new`、`gemini --acp` `session/new`）｜透過 `GET /api/doctor` 與 `GET /api/models` 完成真實聯調

### Phase 1：安全核心與後端骨架（第 1 輪完成）
- [x] 初始化 Node.js + TypeScript monorepo 結構（`shared/`、`server/`、`web/`）與集中設定檔｜`npm run typecheck` 與 `npm run build` 通過（exit 0）
- [x] 實作本機安全伺服器（強制綁定 `127.0.0.1`、啟動隨機 Token、HTTP/WS `Origin` 驗證、零遙測）｜單元與 E2E 測試驗證非法 Origin（403）與無效 Token（401）全數攔截
- [x] 實作專案白名單（含 symlink 真實路徑檢查）、敏感路徑黑名單與危險指令攔截規則引擎｜單元與 E2E 測試覆蓋越界路徑、首 token 越界執行、`.env` 讀取、`git push --force`、`git reset --hard` 皆硬攔截
- [x] 建立本機 `node:sqlite` 資料層與 Provider Doctor 健康 API｜全量 CRUD 與稽核查詢通過

### Phase 2：Provider Adapter 與核准狀態機（第 1 輪完成）
- [x] 實作統一 Provider 介面與 `stdio` JSON-RPC 2.0 傳輸層（含 Windows 行程樹終止 `killProcessTree`）｜實測中斷真實父子行程樹無殘留
- [x] 實作 `CodexAdapter`、`BaseAcpAdapter`、`AgyAdapter`、`GeminiAdapter`（動態模型、缺路徑 fail-closed、排除 `allow_always` 與全放行旗標）｜雙向契約與回歸測試通過
- [x] 實作 `MockAdapter`、`ProviderManager`（TTL 快取與下架模型降級警語）、`ApprovalGate` 與 `HandoffService`｜單元與 E2E 測試通過

### Phase 3：Git Worktree、Checkpoint 與 Diff 模組（第 1 輪完成）
- [x] 實作專案 Git 狀態檢測（Dirty Tree 提醒、無初始 commit 與非 Git 降級模式）｜實測三種情境皆正確提示
- [x] 實作獨立 Git Worktree 管理與孤兒清理｜實測不影響主分支與外部 Worktree
- [x] 實作每回合隱藏 Git `refs` Checkpoint 快照、inline diff 與單檔／整輪還原｜實測不污染 `git log` 與 staging index，回滾精準

### Phase 4：桌面化 Web UI 與 Windows 啟動器（第 2 輪完成）
- [x] 建立三欄式主介面（左：Doctor 健康燈／白名單專案／Worktree／Thread；中：對話／引擎模型切換／附件貼圖／終端抽屜；右：Inline Diff／Checkpoint／稽核日誌／交接預覽與匯出）｜系統字型優先、深／淺主題切換、零外部 CDN/字型/遙測、`npm run build` 通過
- [x] 實作強制核准操作列（清晰顯示命令、目標路徑、風險等級、Diff 預覽與核准/拒絕動作）與一鍵中斷按鈕｜實機瀏覽器 E2E 驗證核准放行與 `policy-guard` 硬攔截皆生效
- [x] 實作串流終端機輸出抽屜、Token/耗時累計顯示與本機桌面通知開關｜瀏覽器實測正常渲染且終端即時顯示 stderr 攔截訊息
- [x] 建立 Windows 一鍵啟動器（UTF-8 BOM `scripts/Launch-LocalAgentDesk.ps1` ＋ `Run-LocalAgentDesk.bat`）與繁體中文 `README.md`｜`scripts/launcher.test.ts` 4/4 與實機 BAT 煙霧測試通過

### Phase 5：整合驗證與交付檢查（Mock 全鏈路已完成，待 Phase 0 真實 CLI 聯調）
- [x] 執行前端＋後端實機瀏覽器端對端測試（`127.0.0.1:4317`、`#token=` 自動登入與清除、Worktree 建立、寫檔核准、Inline Diff、Checkpoint、稽核日誌、交接預覽、危險指令阻擋與淺色主題檢查）｜全部流程通過，0 console errors
- [ ] 完成本機 `codex`、`agy`、`gemini` 真實 CLI 安裝後之最終三引擎實機聯調｜確認三個真實 CLI 皆可透過介面完成一輪對話與核准流程

---

## 風險與因應

| 風險項目 | 影響 | 因應做法 |
| :--- | :--- | :--- |
| **三家真實 CLI 的 JSON-RPC / ACP 欄位細節變動** | 欄位名稱或核准格式微調可能導致解析偏差 | 進入 Phase 0 時以真實 CLI 抓包驗證，並維持三支獨立 Adapter 隔離與未知目標路徑 fail-closed 強制人工核准。 |
| **跨執行緒待核准計數同步（P3 改善項）** | 切換執行緒時頂部全域待核准計數可能僅反映目前執行緒 | 不影響後端強制暫停安全防線；後續可將 `useDeskStore.ts` 改為依 `threadId` 合併 pending 清單並於 `refreshAll` 補查全域 pending。 |
| **本機惡意網頁嘗試連向 `127.0.0.1` WebSocket** | 跨站 WebSocket 劫持（CSWSH）風險 | 已強制校驗 `Origin` 白名單＋32-byte 隨機 Session Token，且前端 `#token=` 讀入後立即清除網址列、絕不存入 `localStorage`。 |

---

## 驗證紀錄

- `2026-11-25`（第 1 輪後端安全複驗）：`npm run typecheck`、`npm run build`、`npm test`（33/33）與 `server/src/index.ts` 啟動實測全數通過。
- `2026-11-25`（第 2 輪獨立安全稽核 `@verifier`）：
  - `web/index.html`、`web/src/**`、`web/dist/**`：零外連／零 CDN／零 Google Fonts／零遙測／零 `localStorage` Token 寫入、`#token=` 立即 `history.replaceState` 清除。
  - `server/dist/` 掃描：`0` 個測試檔；`package-lock.json` 零原生 C++ 編譯套件。
  - `scripts/Launch-LocalAgentDesk.ps1`：UTF-8 BOM（`EF BB BF`）與 PowerShell 5.1 語法驗證通過，零硬編碼路徑，結束時以 `taskkill /T /F` 清理行程樹。
  - `scripts/launcher.test.ts`：4/4 通過；`Run-LocalAgentDesk.bat -SkipBuild -NoBrowser -AutoExitSeconds 1` 實測通過（exit 0）。
- `2026-11-25`（第 2 輪實機瀏覽器 E2E 驗證 @ `http://127.0.0.1:4317`，1280×800）：
  - `#token=` 自動登入成功且 `page.url()` 確認已清除 hash（`http://127.0.0.1:4317/`）。
  - Doctor 四引擎顯示正確、新增白名單專案與隔離 Git Worktree 成功。
  - 送出 `write:demo.txt` ➜ 強制核准列攔截 ➜ 點擊「核准此次操作」完成寫檔 ➜ 右側 Diff 顯示 `+hello local agent desk browser e2e` ➜ Checkpoint 顯示 Turn #1 隱藏 Ref ➜ 稽核日誌與跨引擎交接 Markdown 預覽皆正常。
  - 送出 `git push --force origin main` ➜ 零核准按鈕出現、`policy-guard` 自動硬攔截並記錄至終端機抽屜與稽核日誌。
  - 切換淺色主題三欄版面零爆版、零重疊、`0` console errors。
- `2026-11-26`（本機 CLI 一鍵官方安裝、自動掃描綁定與安全 Windows 使用者級 PATH 管理）：
  - `npm run typecheck`、`npm run build` 通過（exit 0，74 modules）；`web/dist` 靜態掃描零外部 CDN／Google Fonts／`localStorage`／遙測。
  - `npm test`：**37 / 37 全數通過（0 fail）**，含新增 `server/src/cli-setup/cli-setup.test.ts`（4 項測試覆蓋系統受保護目錄攔截、非官方檔名擋寫、原 User PATH 自動備份、拒絕移除非本工具加入之路徑、以及固定官方白名單安裝／移除連動）。
  - `scripts/launcher.test.ts`：**4 / 4 通過**。
  - 實機瀏覽器驗證（`http://127.0.0.1:4318`，1280×800）：新版「AI 助手就緒狀態」彈窗正確自動掃描本機 `.codex` 候選執行檔並顯示 `直接套用`、`Gemini 助手` 點擊 `一鍵安裝並設定` 展開白話確認框（`npm install -g @google/gemini-cli`＋自動加入 Windows 使用者級 PATH 勾選），`進階管理` 手動指定路徑欄位正常，**0 console errors**。
- `2026-11-26`（三層本機 SQLite 對話記憶與單鍵 `Antigravity | Codex` 切換＋行內模型選單）：
  - 新增 `server/src/adapters/memory-context.ts`（`buildLocalConversationMemory`）：實作三層本機脈絡組裝（近期最多 6 輪完整對話＋更早輪次滾動摘要＋即時工作區／存檔點／變更檔案脈絡），預設總字數上限 `16,000` 字元並單則截斷 `2,400` 字元，於同一或跨助手新回合啟動時注入（不寫回外部網頁端）。
  - 改版 `web/src/components/chat/ChatControlBar.tsx` 與 `ChatWorkspace.tsx`：對話頂部改為單鍵分段切換鈕（`Antigravity` / `Codex`）搭配行內模型 `<select id="lad-chat-model-select">` 與重新探詢鈕 `↻`，並保留切換前後各自記住的模型選取與「記住本聊天室對話脈絡（預設開啟）」開關。
  - `npm run typecheck`、`npm run build` 與 `adapters.test.ts`＋`local-server.test.ts`（11/11）全數通過；實機瀏覽器（`http://127.0.0.1:4320`，1280×800）驗證 `Antigravity`／`Codex` 單鍵切換（0 確認彈窗）、行內模型下拉選單、設定開關預設勾選與 2 輪 Mock 對話完成，**0 console errors**。
- `2026-11-26`（本機記憶預算升級與雙 AI 唯讀釐清會議室）：
  - 調高 `DEFAULT_LOCAL_MEMORY_LIMITS`（`server/src/adapters/memory-context.ts`）：總字元預算由 `16,000` 升至 **`48,000`**、近期完整視窗由 `6` 輪升至 **`10` 輪**、單則上限由 `2,400` 升至 **`6,000`** 字元，並自動解析 `[[MEETING_TURN:...]]` 讓會後單人對話自然承接會議結論。
  - 新增 `server/src/adapters/meeting-orchestrator.ts`、`POST /api/threads/:id/meeting` 與前端 `web/src/components/chat/MeetingPanel.tsx`：支援 1～3 輪（預設 2 輪＝4 次發言）決定式輪流討論（提案 ➜ 批判審查 ➜ 修正收斂 ➜ 最終共識）、預設「**嚴禁輸出程式碼**」發言公約、「**強制唯讀**」`createReadOnlyMeetingApprovalGate`（後端硬攔截寫檔／刪檔／指令不跳核准卡）、一鍵中斷與會後一鍵切換至 `Antigravity`／`Codex` 落地執行。
  - `npm run typecheck`、`npm run build`（75 modules）與單元／整合測試全數通過；實機瀏覽器（`http://127.0.0.1:4322`）驗證 4 輪無程式碼會議流程（`1` 議題卡、`0` 重複使用者氣泡、`0` 程式碼區塊、`0` 誤報攔截、標題列零重疊、**0 console errors**）。
- `2026-11-26`（真實 `agy` ↔ `codex` 雙引擎會議室實測修復與唯讀加固）：
  - 根因修復：`cli-utils.ts` 改用 `\bgit\b` 避免 `GitHub` 路徑誤判為 `git_write`；`acp-adapter.ts` 修正 Windows `/D:/...` 與 `rawInput.Path` 路徑解析，並在唯讀會議模式安全放行白名單內非敏感檔之純讀檔（`allow_once`）；`codex-adapter.ts` 於會議模式改鎖底層 `sandbox: 'read-only'`。
  - 新增共用唯讀專案快照預讀（`buildMeetingProjectBrief`）、議題內白名單專案自動對齊（`resolveMeetingTargetProject`）、後端強制濾除程式碼區塊（`sanitizeMeetingNoCodeOutput`）、空白發言立即停會防推進，以及非 Git 資料夾 `GET /api/git/diff` 優雅回傳空清單（消除 500 雜訊）。
  - 真機實跑真實 `agy.exe` ↔ `codex.cmd` 雙引擎會議驗證通過（Turn 1 `agy` `1,915` 字元、`hasCodeFence=false`；Turn 2 `codex` `667` 字元、`hasCodeFence=false`；`status=idle`；非 Git `GET /api/git/diff` 回傳 `200`）。
- `2026-11-26`（會議白話結論、自動產出執行交辦單與一鍵預填／複製發包）：
  - 升級會議最後一席規範（`meeting-orchestrator.ts`）與共用解析器 `extractMeetingConclusionAndBrief`（`shared/src/api.ts`），固定以白話輸出「白話結論（我們決定怎麼做）」、「接下來要做什麼」與可直接交辦給執行 Agent 的行動指令。
  - 升級 `ChatTimeline.tsx`、`ChatWorkspace.tsx` 與 `PromptComposer.tsx`：會後顯示「會議白話結論與發包單」卡片，提供「帶入交辦單給 Antigravity」、「帶入交辦單給 Codex」（自動切助手、預填輸入框並聚焦）與「複製交辦指令」三顆快捷鈕；實機瀏覽器（`http://127.0.0.1:4323`，1280×800）全數通過，**0 console errors**。

---

## 剩餘問題

1. **真實 CLI 聯調（Phase 0）**：本機安裝並登入 `codex`、`agy`、`gemini` 後，開啟介面確認 Doctor 健康燈與真實模型探詢。
2. **P3 改善建議（不阻礙本輪交付）**：
   - `web/src/state/useDeskStore.ts`：改善多執行緒並行切換時的跨執行緒全域 pending approvals 合併顯示，以及 `turn_completed` 事件到達時即時同步最新 Turn 狀態卡片。
   - `scripts/Launch-LocalAgentDesk.ps1`：`-DevMode` 改以輪詢 `127.0.0.1:5173` 就緒取代固定延遲。
3. **第 2 輪 Git 提交**：第 2 輪所有新建與修改檔案待使用者確認後再 commit（禁止自動 `git push`）。
