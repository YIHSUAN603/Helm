# Helm 手機操作設計稿（Telegram）

> 狀態：第一階段已實作，待真機驗收；第二階段（對話模式）實作中 · 最後更新 2026-12-27

離開電腦時，用手機上的 Telegram 接收**指定 session** 的通知，並回應工具審批。不開發手機 App、不架伺服器，也不開放對外連接埠。

典型情境：在 Helm 把某個 session 設為「連到手機」後離開；agent 要執行指令時，手機收到完整指令與「核准一次／拒絕」按鈕，按下後 agent 繼續工作。

## 0. 範圍與不可違反的界線

| 項目 | 決定 |
|---|---|
| 使用者 | 個人使用，一個 Helm 只配對一個 Telegram 帳號 |
| 平台 | 只做 Telegram，不預先設計多平台外掛架構 |
| 對象 | 只有使用者手動開啟的 session，預設全部關閉 |
| 第一階段 | 配對、選擇 session、通知、核准／拒絕、`/status` |
| 第二階段 | 對話模式：從手機提出需求、查看簡短結果、回答提問、停止工作（§7） |

五條界線：

1. **只有使用者能在 Helm 介面開啟或提高權限。** `helm-ctl`、agent 和 Telegram 訊息都不行。
2. **每次收到操作都重新檢查權限與提示內容**，不能只在送出通知時檢查。
3. **看不到完整內容就不能核准。** 內容被截斷或擷取不完整時，只通知，不給按鈕。
4. **只提供「核准一次」與「拒絕」**，不提供「永遠允許」或「全部核准」。
5. **文字只送給執行中的 agent，不送給 shell**，否則等於開放遠端命令列。

## 1. 使用流程

### 1.1 配對（只做一次）

1. 使用者在 Telegram 的 BotFather 建立 bot，取得 token。
2. 在 Helm 的「設定 → 手機」貼上 token。Helm 以 `getMe` 驗證，並顯示 bot 名稱。
3. Helm 產生一次性配對碼，顯示 `https://t.me/<bot>?start=<配對碼>` 連結。
4. 使用者在手機開啟連結並按「開始」。
5. Helm 顯示對方的 Telegram 名稱與數字 ID，**使用者在電腦上按「確認」後才完成配對**。

配對碼以密碼學亂數產生，5 分鐘有效、只能使用一次，錯誤 5 次即作廢。重新配對不同帳號時，所有 session 的手機權限會關閉，需要重新選擇。同一帳號重新配對會保留權限。解除配對會停止連線、刪除憑證，並關閉所有 session 的手機權限。

### 1.2 選擇 session

入口是 session 選單與命令面板。第一階段不新增快捷鍵。

| 權限 | 效果 |
|---|---|
| 關閉（預設） | 不傳送任何內容 |
| 只通知 | 接收事件，不能操作 |
| 可操作 | 接收事件，並可核准／拒絕 |
| 對話 | 包含「可操作」，並可傳需求、回答提問與停止工作（只限 ACP，見 §7） |

- 側欄列與 pane 標題顯示手機圖示，各種權限以**形狀**區分，並提供報讀器文字。
- 首次設為「可操作」時，說明指令內容會經過 Telegram。
- 開啟時若 session 已在等待，立即補送目前的提示。
- 改為「只通知」或關閉時，舊按鈕立即失效。
- 開啟後一律推送，不看 Helm 是否有焦點，也不套用桌面通知的類型開關。

### 1.3 手機訊息

```text
🔐 等待核准 · api 重構
資料夾：my-project
Agent：Claude Code

Bash command
npm test -- --runInBand

[核准一次] [拒絕]
```

| 事件 | 內容 |
|---|---|
| `approval` | 完整操作內容；符合 §4.1 才有按鈕 |
| `question`、`plan` | 提示文字，註明需回電腦處理；第一階段沒有按鈕 |
| `done`、`error`、`interrupted`、`stalled` | session 名稱與狀態 |

- 資料夾只顯示最後一層名稱，不傳完整路徑。
- 任一端回答後，更新原訊息並移除按鈕。Helm 只知道提示已消失時顯示「已處理」，不猜測結果。
- `/status` 只列出已連線的 session，不透露其他 session 是否存在。

## 2. 架構

```text
手機 Telegram ⇄ Telegram Bot API ⇄ Rust telegram.rs ⇄ 前端 src/phone/ ⇄ session store
                                   憑證、連線、身分      權限、提示、執行
```

| 層 | 負責 | 不負責 |
|---|---|---|
| Rust | token、HTTPS、長輪詢、配對、驗證傳送者 | 判斷 session 狀態或審批 |
| 前端 | session 權限、訊息內容、按鈕、執行操作 | 接觸已儲存的 token、指定 chat ID |

連線放在 Rust：webview 的 CSP 不允許連外，token 也不該留在前端。session 狀態在前端，所以由前端判斷權限，這與 `helm-ctl` 的分工相同。

**不沿用 `helm-ctl` 的入口**：它的身分來自 PTY token，且界線是「只限 Helm 內的終端機」。手機是另一種呼叫者，只共用底層函式。

### 2.1 Rust 介面

| 指令 | 用途 |
|---|---|
| `telegram_connect(token)` | 驗證並儲存 token，開始輪詢 |
| `telegram_begin_pairing()` | 回傳配對連結與期限 |
| `telegram_confirm_pairing(userId)` | 使用者在電腦上確認配對 |
| `telegram_reject_pairing()` | 拒絕配對要求 |
| `telegram_confirm_operator(userId)` | 重啟後在電腦上核對可操作的帳號 |
| `telegram_status()` | 連線與配對狀態，不含 token |
| `telegram_disconnect()` | 停止輪詢並刪除憑證 |
| `telegram_send(expectedUserId, text, buttons)` | 送出、編輯與回應前，Rust 核對預期帳號與現有配對。收件人由 Rust 決定，送出後回傳 message ID |
| `telegram_edit(expectedUserId, messageId, text, buttons)` | 更新訊息或移除按鈕 |
| `telegram_answer(expectedUserId, callbackId, text)` | 回應按鈕點擊 |

| 事件 | 內容 |
|---|---|
| `telegram://update` | 已通過身分檢查的按鈕或文字 |
| `telegram://status` | 連線、配對或錯誤狀態改變 |

傳送對象固定為已配對的聊天，前端不能傳入 chat ID。新指令要在 `lib.rs` 註冊，並在 `src/ipc/telegram.ts` 包裝。

### 2.2 連線規則

- 使用現有的 `reqwest`，設定比照 `acp_registry.rs`：只允許 HTTPS、不跟隨重新導向、限制回應大小。
- `getUpdates` 使用長輪詢，`allowed_updates` 只收 `message` 與 `callback_query`。HTTP 逾時必須長於輪詢時間。
- 送出訊息依序排隊，每秒最多一則。收到 429 時依 `retry_after` 等待。
- 斷線時以 1 到 60 秒的間隔遞增重試。
- 401 表示 token 失效；409 表示另一個程式正在使用同一個 bot。兩者都停止輪詢並在設定頁說明，不持續重試。
- **錯誤訊息一律移除網址**：Bot API 的 token 就在網址裡，`reqwest` 的錯誤可能把它帶進 log。
- 訊息以純文字傳送，不設 `parse_mode`，避免內容被當成格式。
- **關閉連結預覽**，避免 Telegram 抓取指令中的網址。

## 3. 資料與保存

| 資料 | 位置 | 重啟後 |
|---|---|---|
| bot token、已配對的使用者與聊天 ID | app data 目錄的專用檔案，權限 0600（原因見 §9.1） | 保留 |
| session 權限 | `Session.phoneAccess?: "notify" \| "operate" \| "chat"` | 只保留 `notify`，其餘降為 `notify` |
| 按鈕代碼、message ID | 前端記憶體 | 清除，舊按鈕全部失效 |

- **0600 擋不住 Helm 裡的 agent**，因為它們以同一個使用者執行，可以讀取 token 或改寫配對對象。所以啟動時載入的配對只能「只通知」；要開啟「可操作」時，Helm 先顯示已配對的 Telegram 名稱與 ID 供使用者確認，之後只採用記憶體中的值，不重新讀檔。
- 快照只寫入 `notify`，讀到 `operate` 也降級。有通知權限時，快照以 `phoneAccessOwnerId` 保存配對帳號的數字 ID。還原時只要本機配對相符，離線也能保留通知。舊快照缺少 ID、無法查詢或帳號不同時關閉權限。因此修改 `sessions.json` 無法取得操作權限。
- 新欄位為選填，**不增加快照的 `version`**，否則舊快照會整份被丟棄。
- 封存紀錄不保存手機權限，接續後預設關閉。
- `helm-ctl new`／`split`、介面分割與複製出的 session 都不繼承權限。worker 需另外開啟。
- `toPublicSession` 不輸出 `phoneAccess`。

## 4. 審批

### 4.1 什麼情況才給按鈕

必須全部成立：

1. session 是「可操作」。
2. session 正在等待工具審批，不是提問或計畫確認。
3. 已從 hook（PTY）或 permission request（ACP）取得完整的操作內容，且整則訊息放得進 Telegram 的 4,096 字元上限。
4. 內容沒有會改變顯示順序的 Unicode 控制字元，避免看到的指令與實際不同。

**不能直接使用現有的提示文字或畫面內容。** 它們可能不完整（實測見 §9.1）：

| 來源 | 限制 | 手機的做法 |
|---|---|---|
| PTY 的 hook 提示 | Helm 截短為 200 字元（`PROMPT_MAX`） | 不能作為核准依據 |
| PTY 的 hook 原始內容 | Claude Code 與 Codex 都帶有完整的 `tool_input` | **核准依據**：另外保留未截短的內容 |
| PTY 的 `approvalDetails` | 來自畫面；Codex 會把長指令摺成 `[… 78 lines]`，解析結果卻看似完整 | 只用來確認審批選單仍在畫面上 |
| ACP 的 `summary` | 480 字元 | 不能作為核准依據 |
| ACP 的 `details` | 16,000 字元 | 僅供顯示，核准使用完整且未經清理改寫的原始輸入 |

PTY session 要設為「可操作」，必須先安裝 `PermissionRequest` hook。Codex 與 Claude Code 的整合都包含這項。舊版 Claude Code 整合可從「Agent 整合」補裝。沒有 hook 時只能選「只通知」。

第一階段的 PTY 按鈕限於能和審批畫面唯一比對的 shell 指令。檔案編輯、MCP、無法驗證的摺疊內容或多個相符操作都只發通知。ACP 必須全部符合才有按鈕（`src/phone/acpOffer.ts`）：

- 類型是 `execute`，或帶有完整修改內容的 `edit`。
- 剛好一個 `allow_once`，而且名稱沒有提到整個回合、工作階段或權限。執行時只選當初提供的那個選項。
- 不是權限或網路授權。
- 請求附帶的 diff 與文字都包含在原始輸入中。

計畫確認以 `plan` 訊息通知。Codex 的檔案變更沒有附原始輸入，所以只通知。Claude 覆寫既有檔案時，原始輸入不含被覆寫的內容，也只通知。

Claude Code 的對話框以兩條框線夾住指令，指令列可能全部以 `│` 開頭，也可能全部沒有。框線之後的文字是 Claude 對這個指令的提醒（例如「執行前無法檢查」），會以 `❗` 顯示在手機訊息的指令之前。指令或說明若夾帶框線，框線數量就會不符，因此不給按鈕。實際擷取的畫面在 `tests/fixtures/`。

以下情況只通知，要回電腦處理：

- 等待期間在電腦上按過任何鍵（包括方向鍵），或在 agent 開啟滑鼠回報時於終端畫面點擊、拖曳、滾動。滑鼠只是滑過不算（Claude Code 2.1.358 實測，滑過不會改變選取的選項）。
- 平行或接連的工具呼叫執行相同指令，分不出畫面是哪一次。平行呼叫的第二個審批也可能沒有按鈕。
- 指令含有零寬字元或 `\r`；Codex 的指令在任何位置含有對話框標題，或另有以 `$ ` 開頭的行。
- 終端太矮，Claude Code 只裁掉標題與說明，指令仍完整可見。
- Claude Code 沒有框線的舊版面，或 Codex 摺疊標記的文字與實測不同。

信任資料夾的對話框預設選項是結束程式，目前已由 profile 的 `states.ignore` 排除，手機沿用這項規則，不提供按鈕。

選單可能比通知晚出現。送出時若還沒有完整內容，先送沒有按鈕的訊息；之後取得完整內容，再更新同一則訊息加上按鈕。

### 4.2 按下按鈕後的檢查

`callback_data` 上限是 64 bytes，所以只放 `<隨機代碼>:a` 或 `<隨機代碼>:r`。前端以代碼找回 session、提示序號、顯示過的內容和 message ID，再依序檢查：

1. Rust 確認來自已配對的使用者，且是私人聊天。
2. 代碼存在、尚未使用，且 message ID 相符。
3. session 仍存在，權限仍是「可操作」。
4. 仍是同一個審批。
5. 送出回應，並**在送出前先讓代碼失效**，避免連按兩次。

| 種類 | 「同一個審批」的判斷 | 執行 |
|---|---|---|
| PTY | `promptSeqOf`、hook 內容與 `tool_use_id` 都相同，且即時審批畫面相符 | `respondApproval` 寫入前再驗證權限和審批內容 |
| ACP | permission 的 `promptId` 相同 | 送出提供按鈕當時的 `optionId`，不用陣列索引 |

內容和序號都要比對：只比內容，舊按鈕可能核准後來的相同指令；只比序號，可能漏掉畫面細節的改變。

手機回應不切換電腦上使用中的 session。電腦先回答時，Helm 會在寫入 PTY 前撤銷手機按鈕，避免畫面重繪前重複作答。

任何檢查失敗都不執行，並在手機顯示「提示已改變，請查看最新訊息」。成功時顯示「已送出核准」，不寫成「已執行」，因為 Helm 只能確定回應已送出。

### 4.3 為什麼不共用桌面通知的按鈕

`promptNotifications.ts` 每個 session 只保留一份選項，後送出的通知會讓前一份失效。手機使用獨立代碼並呼叫 `respondApproval`，兩邊就不會互相覆蓋，也不必修改桌面通知。先回答的一端生效。

## 5. 通知來源

在 `alertRoute.ts` 的 `routeAlert` 與 `sessions.ts` 的 `notifyPendingPrompt` 加上手機出口，位置在桌面通知的焦點判斷**之前**。

- `notifyPendingPrompt` 在視窗失焦時會再次執行，所以手機以 session＋提示序號去重。
- 傳送失敗不能影響通知中心或桌面通知。
- 斷線期間，等待類事件只保留仍有效的最新一則，其他事件每個 session 只保留最新一則，避免恢復後大量湧入。

手機操作寫入通知中心與 `events.jsonl`，例如「從手機核准了 api 重構」。新增 `NotifyKind` 的 `"phone"`，在 `NOTIFY_TOGGLE_KEYS` 設為 `null`，不發桌面通知。紀錄不含指令內容。

## 6. 風險與處理

| 風險 | 處理 | 剩餘風險 |
|---|---|---|
| 陌生人找到 bot | 只接受已配對的使用者與私人聊天，其他訊息不回應 | 無法阻止對方傳訊息 |
| token 外洩 | 檔案權限 0600、不進 log、可在 BotFather 撤銷 | 對方可冒充 bot 傳訊息或攔截更新，但不能偽造你的身分按下按鈕 |
| 手機遺失 | 可在 Helm 解除配對；建議開啟 Telegram 密碼鎖 | 解除前，拿到已解鎖手機的人可以操作 |
| 指令含有密鑰或公司程式碼 | 預設關閉、逐一開啟、首次提醒 | 內容會經過 Telegram，應視為沒有端對端加密 |
| 舊操作延遲送達 | 按鈕依 §4.2 檢查；文字超過 2 分鐘不執行 | 提示仍未改變時，延遲的按鈕仍有效，這符合使用者原意 |

使用條件：電腦要開機、連網、不能睡眠，且 Helm 必須執行中。每台電腦使用各自的 bot。

## 7. 第二階段：對話模式

在 Telegram 提出需求，由指定的 session 執行，手機只看到簡短結果。第一版只支援 ACP 終端，因為提示、回覆與提問都來自協定，不必辨識畫面。

### 7.1 權限

- `phoneAccess` 新增 `"chat"`（介面顯示「對話」），包含「可操作」的全部功能，只有 ACP 終端可選。重啟後同樣降為「只通知」。
- **不能和自動核准同時開啟**。開著自動核准時不能選「對話」，選了「對話」也不能開啟自動核准；`runtime.ts` 執行前會再檢查一次。
- 每次收到文字都重新檢查：來自已配對的帳號、本次執行已在電腦上確認帳號、session 仍是「對話」、訊息在 2 分鐘內送出。
- agent 自己的模式（例如略過權限確認）不受 Helm 控制，選「對話」前應自行確認。

### 7.2 送出需求

| 情況 | 行為 |
|---|---|
| 回覆某則訊息 | 送到該則訊息的 session；已不能對話時說明原因，不改送別處 |
| 只有一個「對話」session | 直接送出 |
| 有多個 | 列出按鈕選一次，之後沿用；`/use` 可切換 |
| agent 忙碌 | 排入既有的一格佇列並告知；佇列已有內容時拒絕，不覆蓋 |
| 尚未啟動或已結束 | 說明無法送出，不代為啟動 |

### 7.3 結果

- 送出後顯示「⏳ 處理中 · 名稱」，回合結束後把**同一則訊息**改成結果：agent 最後一段回覆、修改的檔案數與耗時。
- 手機不顯示思考、工具紀錄與 diff；電腦上的 Helm 仍顯示完整內容。
- 太長時截短並提供「看全文」，分成多則送出。不另外呼叫 AI 摘要。
- Telegram 編輯訊息不會發出提醒，所以執行超過 30 秒的回合另送一則簡短的完成通知。

### 7.4 提問、審批與停止

| 項目 | 手機的做法 |
|---|---|
| 單選、是非題 | 按鈕 |
| 文字與數字題 | 直接輸入，沿用電腦上的驗證 |
| 一次多題 | 逐題詢問，答完才一起送出 |
| 複選、密碼欄位、要開網頁的提問 | 請使用者回電腦處理 |
| 工具審批 | 同第一階段：「核准一次」與「拒絕」 |
| `/stop` | 顯示確認按鈕，再按一次才中斷 |

提問必須由使用者本人回答，自動核准、全部核准與 `helm-ctl` 都不能代答。電腦先回答時，手機的按鈕立即失效。

**仍不做**：一般終端的對話、即時終端畫面、每個 session 一個主題、從手機開新 session、查看 diff、群組聊天、多位使用者。

## 8. 程式結構（第一階段）

| 檔案 | 內容 |
|---|---|
| `src-tauri/src/telegram.rs`（新增） | API、輪詢、配對、憑證、傳送者檢查 |
| `src-tauri/src/lib.rs` | 註冊指令與狀態 |
| `src/ipc/telegram.ts`（新增） | 指令與事件包裝 |
| `src/phone/message.ts`（新增） | 組成訊息、判斷能否給按鈕（純函式） |
| `src/phone/authorize.ts`（新增） | §4.2 的檢查（純函式） |
| `src/phone/operations.ts`、`acpOffer.ts`、`outbox.ts` | 比對原始操作與畫面、判斷 ACP 能否給按鈕、管理待送與編輯中的訊息 |
| `src/phone/access.ts`、`status.ts` | 權限條件、配對帳號變更與連線狀態 |
| `src/phone/bridge.ts`（新增） | 接收事件、送出訊息、執行操作 |
| `src/store/sessions.ts`、`sessionSnapshotSchema.ts` | `phoneAccess` 與降級規則 |
| `src/agents/hookEvents.ts`、`src-tauri/src/integrations.rs` | 保留完整的 hook 內容、恢復 Claude Code 的 `PermissionRequest` |
| `src/store/alertRoute.ts`、`notificationCenter.ts` | 手機出口與 `"phone"` 紀錄 |
| `src/commands/actions.ts`、`src/acp/runtime.ts` | 執行前核對審批身分，確認 ACP 原始輸入完整 |
| `src/components/SettingsDialog/`、側欄、`PaneLabel` | 設定頁、選單與圖示 |
| `src/i18n/translations/` | 繁體中文與英文文字 |

不需新增相依套件。

## 9. 實作順序

### 9.1 先驗證三件事

| 驗證 | 方法 | 不通過時 |
|---|---|---|
| 視窗最小化或隱藏時，審批偵測是否及時 | 最小化 10 分鐘，再觸發 PTY 與 ACP 審批，記錄延遲 | 評估 Tauri 的背景節流設定；仍不行就把必要判斷移到 Rust |
| 更新版本後能否讀取系統憑證 | macOS 以 ad hoc 簽章的兩個版本測試，Windows 測一次升級 | 改用只有本人可讀的檔案，並在設定頁說明 agent 也可能讀到 |
| Claude Code 與 Codex 的長指令能否取得完整內容 | 用多行與超過一個畫面的指令測試 | 該情況只通知，不給按鈕 |

第一項不通過時，不應繼續做後面的工作，因為架構可能改變。

**結果（2026-12-27，macOS 26.6.2、Claude Code 2.1.358、Codex 0.180.0）**

| 驗證 | 結果 |
|---|---|
| 視窗最小化或隱藏 | **macOS 的 PTY 通過**。最小化並完全安靜約 9.7 分鐘後才出現審批，6 次都偵測到，畫面掃描最慢 175 ms、OSC 7501 最慢 17 ms；關閉背景節流的對照組結果相同，因此不需改架構，也不需調整節流設定。持續有輸出時也正常（最小化 5.4 分鐘 40 次、隱藏 9.8 分鐘 73 次）。限制：安靜後第一次輸出與審批相隔 5 秒，若恢復時有 5 秒內的延遲不會被量到；更長時間、關閉螢幕、ACP 與 Windows 未測 |
| 讀取系統憑證 | **不通過**。以相同識別碼、ad hoc 簽章的兩個小程式模擬升級，第二版無法靜默讀取第一版寫入的項目，因此改用 0600 檔案。Windows 未測 |
| 長指令內容 | **畫面不可靠，hook 可靠**。70 行指令在 Codex 畫面只剩 28 行；兩家的 `PermissionRequest` hook 都完整保留 70 行。Claude Code 的 OSC 7501 在約 1,000 字元的指令只送出 `permission prompt` |

### 9.2 工作單元

1. **共同前置**：Rust 與前端的介面型別、`phoneAccess`。
2. **並行實作**：Rust 連線與配對／前端訊息與審批／設定頁與 session 選單。
3. **整合**：接上通知出口，完成端對端測試。
4. **文件**：更新 README、`CLAUDE.md` 與本稿狀態。

## 10. 測試與驗收

**Rust 測試**：配對碼逾期、重用與錯誤次數；拒絕其他使用者與群組；401、409、429；錯誤訊息不含 token。

**前端純函式測試**：內容截斷、過長或含方向控制字元時沒有按鈕；權限被關閉、提示改變、代碼重用時拒絕；快照中的 `operate` 降為 `notify`；封存與 worker 不帶權限。

**E2E**：`tests/e2e/test_phone_settings.py` 與 `tests/e2e/test_phone_approval.py`，以假的 Telegram 後端涵蓋設定配對、開關 session、核准、拒絕、重複點擊、電腦先回答、斷線恢復與鍵盤操作。

**第一階段驗收**，以真實手機在 macOS 與 Windows 各執行一次：

- [ ] 沒有開啟的 session 不會傳送任何內容。
- [ ] Claude Code、Codex 與一個 ACP session 都能從手機核准一次與拒絕。
- [ ] Helm 最小化 30 分鐘以上（含關閉螢幕）仍能收到通知並完成操作，PTY 與 ACP 都要測。
- [ ] 電腦先回答後，手機的舊按鈕不會執行任何操作。
- [ ] 重啟 Helm 後，舊按鈕無效，「可操作」降為「只通知」。
- [ ] 解除配對後，手機不再收到通知，也無法操作。

## 11. 已決定事項（2026-12-27）

1. 個人使用，先做 Telegram；Google Chat 與 Slack 暫不實作。
2. 不開發手機 App，沿用現有聊天軟體。
3. 只操作使用者指定的 session，預設關閉。
4. 重啟後「可操作」降為「只通知」；worker 不繼承權限；開啟後不論 Helm 是否有焦點都推送。

## 12. 參考資料

- [Telegram Bot API](https://core.telegram.org/bots/api)、[Bots FAQ](https://core.telegram.org/bots/faq)：長輪詢、按鈕資料與傳送頻率。
- [Claude Code Channels](https://code.claude.com/docs/en/channels)：配對與遠端核准的互動方式。
- [ccgram](https://github.com/alexei-led/ccgram)：Telegram 與終端機 session 的對應方式。
- [`scripting-design.md`](./scripting-design.md)：`helm-ctl` 的授權與審批界線。
