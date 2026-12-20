# Helm ACP 整合設計稿（Agent Client Protocol）

> 狀態：P0 實作中 · 最後更新 2026-12-20

讓 Helm 成為 [Agent Client Protocol](https://agentclientprotocol.com)（ACP）的 **client**：除了現有的「PTY + 被動掃描」session，再多一種「ACP session」——Helm 以子行程啟動支援 ACP 的 agent，透過 stdio 上的 JSON-RPC 直接收到結構化的訊息、工具呼叫、diff 與審批請求，不必從畫面猜狀態。

```
主控 agent ──helm-ctl──▶ Helm ──session/prompt──────────▶ ACP agent（子行程）
          ◀── 狀態／結果 ──     ◀── session/update、request_permission ──
```

## 0. 範圍與不可違反的界線

| 項目 | 決定 |
|---|---|
| Helm 的角色 | 只當 ACP **client**。不把 Helm 做成 ACP agent 給 Zed 等編輯器接 |
| 與 PTY session 的關係 | **並存，不取代**。profile／掃描／hook 那套繼續服務不支援 ACP 的 CLI |
| 協定版本 | 先做 **v1**（主線）；v2 於 2026-11-20 進入 Preview、尚未凍結，分派層預留切換點（§9） |
| 傳輸 | 只做本機 stdio。Remote transport（Streamable HTTP）在規格裡仍是 RFD，不做 |
| v1 不宣告的 client 能力 | `fs.*`、`terminal`（§2.3）——agent 自己讀寫檔、自己跑指令，Helm 不代為執行任何東西 |

三條界線，比照 `scripting-design.md` 寫成純函式並以測試鎖住：

1. **agent 送來的一切都是不受信任的輸入。** 每一行 JSON 都要驗證型別、長度與字元（同 `decodeOsc7501` 的作法）；無法解析的行只進日誌，不影響 session。顯示時去除控制序列，markdown 不得執行原始 HTML。
2. **審批一律經過 Helm。** `session/request_permission` 一定走 ApprovalPanel／helm-ctl 的既有規則（含 `self_influence`），不提供「自動全部允許」的捷徑；agent 自己的 permission mode（例如 `acceptEdits`）是使用者在啟動指令裡的選擇，不是 Helm 的。
3. **`RESERVED_ENV_KEYS` 照舊保留**，在 Rust spawn 時再擋一次（同 `pty.rs`）。

## 1. 為什麼值得做

現在 Helm 對 agent 的了解全靠推測，下面這些補丁都是為了彌補「看不到結構」而存在：

| 現況的補丁 | ACP 下的對應 |
|---|---|
| tool 燈號保留（`TOOL_HOLD_MS`，因為 `●` 會閃） | `tool_call.status` 直接給 `pending`／`in_progress`／`completed`／`failed` |
| `markApprovalAnswered` 防殘影、hook 的 2 秒 grace | 審批是一個 JSON-RPC request，回覆後就結束，沒有殘影 |
| 「trust this folder」要用 `states.ignore` 排除 | 不存在畫面對話框 |
| 以按鍵回應審批（`profile.approve`），選錯就選到別的選項 | 回覆 `optionId`，選項由 agent 明確列出 |
| Codex 沒有 OSC 7501，`new --prompt` 一律逾時 | `session/new` 回應即代表可以送 `session/prompt` |
| worker 結果只能寫進 `.fleet/REPORT.md` | `session/prompt` 回 `stopReason`，最後訊息就在 `agent_message_chunk` 裡（§7.3） |
| 變更檔案靠 hook 或畫面 regex，可能是截斷的檔名 | `tool_call` 的 `diff` 內容帶完整路徑與 `oldText`／`newText` |

## 2. 協定重點（v1，實作依據）

只列 Helm 會用到的部分；完整規格見文末來源。

### 2.1 傳輸

- JSON-RPC 2.0、UTF-8，**以 `\n` 分隔，訊息內不得有換行**。agent 從 stdin 讀、寫到 stdout；stdout 只能有 ACP 訊息。
- stderr 是 agent 的日誌，client 可以收集或忽略。

### 2.2 生命週期

| 方向 | 方法 | 用途 |
|---|---|---|
| C→A | `initialize` | `protocolVersion: 1`（整數）、`clientCapabilities`、`clientInfo { name, version }`；回 `agentCapabilities`、`agentInfo`、`authMethods` |
| C→A | `session/new` | `cwd`（絕對路徑）、`mcpServers: []`；回 `sessionId`，可能附 `modes`、`configOptions` |
| C→A | `session/load` | 需 `agentCapabilities.loadSession`；agent 先以 `session/update` **重播整段歷史**再回應 |
| C→A | `session/resume` | 需 `sessionCapabilities.resume`；不重播，回 `{}` |
| C→A | `session/prompt` | `prompt: ContentBlock[]`；回 `{ stopReason }`：`end_turn`／`max_tokens`／`max_turn_requests`／`refusal`／`cancelled` |
| C→A | `session/cancel` | notification；client **必須**把所有待處理的 `request_permission` 回成 `cancelled` |
| C→A | `session/set_config_option` | 切換 mode／model 等；回完整的 `configOptions` |
| C→A | `session/close` | 需 `sessionCapabilities.close` |
| A→C | `session/update` | notification，見 §2.4 |
| A→C | `session/request_permission` | 見 §2.5 |

### 2.3 Client 能力：v1 刻意全部不宣告

`fs.readTextFile`、`fs.writeTextFile`、`terminal` 宣告後，agent 會改由 Helm 代讀寫檔、代開終端機。不宣告的理由：

- **安全面最小**：Helm 不必替 agent 做路徑檢查、不必執行它要求的指令——規格明說 client 必須自己驗證路徑與指令，不能因為 agent 問過權限就跳過。不宣告就沒有這整塊攻擊面。
- **v2 已移除這些方法**（agent 自己處理 I/O，client 只負責顯示 `terminal_update`／`terminal_output_chunk`），現在投資等於之後要拆。
- 和使用者在 PTY 裡直接跑 CLI 的信任模型相同。

### 2.4 `session/update`（Helm 會處理的變體）

| `sessionUpdate` | 欄位 | Helm 的用途 |
|---|---|---|
| `user_message_chunk`／`agent_message_chunk`／`agent_thought_chunk` | `content` | 對話視圖；thought 預設收合 |
| `tool_call` | `toolCallId`、`title`、`kind`、`status`、`content`、`locations`、`rawInput` | 工具卡片、狀態燈、變更檔案 |
| `tool_call_update` | 除 `toolCallId` 外皆選填；`content` 整個取代 | 同上 |
| `plan` | `entries[] { content, priority, status }` | 提醒卡的「進度」（`Session.tasks`） |
| `available_commands_update` | `availableCommands[] { name, description, input? }` | 輸入框的 `/` 補全；執行方式是把 `/cmd args` 當一般 prompt 送出 |
| `current_mode_update`／`config_option_update` | | mode／model 選單 |
| `usage_update` | `used`、`size`、`cost?: { amount, currency }` | 工具列 context 與費用 |
| `session_info_update` | | 標題（受 `titleLocked` 約束） |

`kind` 列舉：`read`、`edit`、`delete`、`move`、`search`、`execute`、`think`、`fetch`、`switch_mode`、`other`。`content` 類型：`content`、`diff { path, oldText | null, newText }`、`terminal { terminalId }`。

### 2.5 `session/request_permission`

- params：`sessionId`、`toolCall`（ToolCallUpdate）、`options[] { optionId, name, kind }`，`kind` 為 `allow_once`／`allow_always`／`reject_once`／`reject_always`。
- result：`{ outcome: { outcome: "selected", optionId } }` 或 `{ outcome: { outcome: "cancelled" } }`。
- `*_always` 的範圍與有效期由 agent 決定，client 不必實作。

## 3. 可用的 agent（2026-12 查證）

| Agent | 啟動 | 備註 |
|---|---|---|
| Claude Code | `claude-agent-acp`（`@agentclientprotocol/claude-agent-acp`） | 以 Claude Agent SDK 實作；同時提供 v1 與 v2 Preview（`CLAUDE_AGENT_ACP_PROTOCOL=auto\|v1\|v2`）；可用 `CLAUDE_CODE_EXECUTABLE` 指向已安裝的 CLI（需 2.1.327 以上）。舊的 `@zed-industries/claude-code-acp` 已停止更新 |
| Codex | `codex-acp`（`@agentclientprotocol/codex-acp`） | 內含相容的 `@openai/codex`；支援 `session/load` 重播；`INITIAL_AGENT_MODE` 可設 `read-only`／`workspace-write` 等；有 token usage 事件 |
| Gemini CLI | `gemini --acp` | 原生支援，不需 adapter |
| 其他 | `opencode acp`、`cursor-agent acp`、`copilot --acp --stdio` 等 | 見官方 agents 列表 |

adapter 的版本號更新很快，**以 `initialize` 回傳的 capabilities 為準，不寫死任何 agent 的能力**——同 profile 系統「資料驅動」的原則。

## 4. 架構

### 4.1 分工：Rust 只管行程與分框，協定在前端

```
Rust acp.rs                         前端 src/acp/
─────────────                       ──────────────────────────────
spawn 子行程（piped stdio）          client.ts   JSON-RPC 收發、request id 對應
逐行讀 stdout → Channel<string>      decode.ts   每一行的驗證與型別化（純函式）
寫 stdin（一行一則）                 stateMap.ts update → AgentState（純函式）
收集 stderr（環狀緩衝，供診斷）       transcript.ts 對話紀錄的累加與 chunk 合併（純函式）
行程樹的終止、exit 事件              runtime.ts  pending permission、turn 狀態（module-level map）
```

理由：

- **session 狀態本來就在前端**（helm-ctl 也是 Rust 驗 token、前端處理），協定邏輯放前端才不會出現兩份狀態。
- 前端的協定邏輯能寫成純函式，用 `node --experimental-strip-types` 測試，不需要 Tauri。
- 不在 Rust 引入 `agent-client-protocol` crate：v1／v2 仍在變動，Rust 端只做「行」的搬運，協定升級只改前端。v2 若要 client 端提供 fs 才需要回頭評估（目前 v2 反而移除了它）。

### 4.2 Rust：`acp.rs`

比照 `pty.rs` 的模式：

- `acp_spawn(id, command, args, cwd, env, on_line: Channel<String>)`：以 piped stdio 啟動；`on_line` 每次傳一行（不含 `\n`）。**單行上限 16 MiB**，超過就丟棄該行並送一則診斷事件（避免惡意或失控的 agent 把記憶體吃光）。
- `acp_write(id, line)`：拒絕含 `\n` 的字串，再加上 `\n` 寫入。
- `acp_kill(id)`：終止**整個行程樹**——adapter 底下還有 `claude`／`codex` 子行程。Unix 以獨立的行程群組啟動（`process_group(0)`）再 `killpg`；Windows 以 `taskkill /T /F /PID`（§8 決定 11）。
- 結束時在**同一條 Channel** 送 `{type:"exit"}`（排在最後一行之後，前端不會在處理完輸出前看到結束），同樣以 **generation** 區分同一個 id 的前後兩代（StrictMode 重掛、重新啟動），理由同 `pty.rs` 的 `Registry`；generation 判斷與送出在同一次持鎖內完成。
- env：套用 recipe env → 擋 `RESERVED_ENV_KEYS` → 注入 `HELM_CTL_TOKEN` 與 `HELM_EVENT_PORT`（helm-ctl CLI 需要兩者才能連線），並把 `helm-ctl` 目錄加到 PATH 最前面（讓 ACP agent 也能當主控，§7）。**不注入** `HELM_SESSION_ID`／`HELM_EVENT_TOKEN`：ACP 已是權威來源，hook 再送一份只會重複；沒有 token 的 hook 轉發會被 hook server 丟棄（§8 決定 6）。
- 行程收尾：leader 自己結束（或崩潰）後，在送出 exit、結束這一代之前，把行程群組裡剩下的成員也收掉（探測群組 → `SIGTERM` → grace → `SIGKILL`），不留孤兒——registry 項目移除後 `acp_kill` 就找不到它們了。

**PATH 問題（macOS 必須處理）**：PTY session 透過 shell 啟動指令，所以找得到 `npm -g` 裝的執行檔；GUI app 直接 spawn 時 PATH 只有系統預設，`claude-agent-acp` 會找不到。作法：**PATH 探測**——以使用者的 shell 跑一次**互動式 login shell**（`-i -l -c`，同 VS Code 解析 shell 環境的作法：nvm 這類只寫在 `.zshrc`／`.bashrc` 的 PATH，非互動的 `-l` 讀不到，而 npm 全域安裝的 adapter 通常就在那裡），用 `printf` 把 `$PATH` 印在 `__HELM_PATH_BEGIN__`／`__HELM_PATH_END__` 兩個標記之間（stdin 為 null、stderr 丟棄、逾時 5 秒；以 `setsid` 開新的 session、不帶控制終端機，免得互動式 shell 在 Helm 從終端機啟動時為了搶前景而停住），只取標記之間的內容，rc／profile 印的其他東西全部丟掉；agent 本身則以這個 PATH **直接** spawn。不經 shell 執行 agent 有三個好處：profile 的輸出不會混進 ACP 的 stdout（例如沒有換行的提示會黏在第一則 JSON-RPC 回覆前面）；`helm-ctl` 目錄在 env 裡前置，`path_helper` 沒有機會重排；也沒有引號與 injection 的問題。探測結果在 app 生命週期內快取（啟動時在背景先跑一次），失敗時退回繼承的 PATH。Windows 的 GUI app 本來就繼承完整的使用者 PATH，不探測；npm 全域指令是 `.cmd` shim，要經 `cmd.exe /d /s /c` 啟動。PATH 標記的解析與 Windows 的命令解析都寫成純函式並以 cargo test 鎖住。

### 4.3 前端資料模型

`Session` 新增：

```ts
kind?: "pty" | "acp";          // 缺省為 "pty"：舊快照不必遷移
acp?: {
  launcherId: string;          // 哪一個 ACP launcher
  sessionId?: string;          // agent 端的 ACP sessionId（同時 append 到 agentSessionIds）
};
```

執行期資料（不持久化）放在 `src/acp/runtime.ts`：capabilities、pending permission（JSON-RPC request id ↔ options）、目前這一輪是否進行中、對話紀錄。對話紀錄**不進 Zustand store**：串流 chunk 的頻率和 PTY 輸出一樣高，不能每個 chunk 都觸發全域 store 更新；`AcpView` 以 subscribe + rAF 合併的方式讀取。

### 4.4 Launcher 設定

`AgentLauncher` 增加選填的 `acp`，與 `command` 互斥：

```jsonc
{
  "label": "Claude Code (ACP)",
  "command": "",
  "profileId": "claude-code",
  "acp": { "command": "claude-agent-acp", "args": [], "env": {} }
}
```

`profileId` 照舊用來顯示名稱、組 resume 指令與 OSC 7501 以外的身分判斷。內建三個 ACP launcher（Claude Code、Codex、Gemini），使用者可在 `agents.json` 加入其他 agent，不需改程式——同 `registry.ts` 的合併規則。

## 5. 接上既有管線

這是本設計的核心：ACP 只是**另一個訊號來源**，最後都匯流到既有的 `setAgentState`、通知、ApprovalPanel 與 changedFiles，不另做一套 UI 邏輯。

### 5.1 狀態（`stateMap.ts`，純函式）

| 事件 | `AgentState` |
|---|---|
| 送出 `session/prompt` | `thinking` |
| `agent_thought_chunk`／`agent_message_chunk` | `thinking` |
| 有任何 `tool_call` 為 `pending`／`in_progress` | `tool` |
| 有待回覆的 `request_permission` | `waiting`（kind `approval`） |
| `stopReason: end_turn` | `done` |
| `stopReason: cancelled` | 清除狀態（使用者自己取消，不發完成通知） |
| `refusal`／`max_tokens`／`max_turn_requests`、JSON-RPC error | `error` |
| 行程結束且這一輪仍在進行 | `markInterrupted`（同 PTY 的 `onExit`） |

`waiting` 優先於其他狀態；權限請求回覆後依剩下的 tool call 重新推導。不需要 `TOOL_HOLD_MS`、`programScanVerdict` 等掃描補丁，也不執行 `onScan`／`onTitle`。通知走 `detectAgentEvent` 的邊緣判斷，所以 `done`／`error`／`stalled`／`interrupted` 與 PTY session 行為一致。

### 5.2 審批

- 收到 `request_permission`：`pendingApproval` = `toolCall.title`，`approvalDetails` = `rawInput` 的摘要（截斷、去控制字元）。
- `respondApproval` 新增 ACP 分支：`approve` → 第一個 `kind: allow_once` 的選項；`reject` → 第一個 `reject_once`。找不到對應的 kind 時**不猜**，改為聚焦該 pane 讓使用者自己選（同 `shownDetails` 不一致時的處理）。
- ApprovalPanel 對 ACP session 另外列出 agent 提供的所有選項（含 `allow_always`），因為選項是明確的，不會有「按錯鍵選到別的」問題。
- `session/cancel` 時把所有待處理的權限請求回成 `cancelled`（規格要求）。
- helm-ctl 的 `approve`／`reject --seq` 不用改：它們走的就是 `respondApproval`，`self_influence` 規則照樣適用。

### 5.3 變更檔案與 diff

- `tool_call`／`tool_call_update` 的 `diff` 內容 → `addChangedFile({ op, path, source: "acp" })`。`ChangedFile.source` 增加 `"acp"`，在 `mergeChangedFile` 裡與 `"hook"` 同級（絕對路徑、權威來源）。
- `kind: delete`／`move` 對應 `op`；`locations` 只用來補路徑，不單獨產生變更紀錄（`read` 也有 locations）。
- 點開 diff：仍以 git 為主（`git_diff_file`）。不在 git repo 裡時，可以改用 `oldText`／`newText` 產生 diff 給 `parseUnifiedDiff` 顯示（P1）。

### 5.4 用量、提醒卡、標題

| 來源 | 對應 |
|---|---|
| `usage_update.used`／`size` | `contextLeftPercent = 100 × (1 − used / size)` |
| `usage_update.cost`（`currency` 為 `USD`） | `cost`；其他單位（如 `credits`）只顯示，不進美元加總 |
| 送出的 prompt | `goal` |
| 這一輪 `agent_message_chunk` 的累積 | `lastReply` |
| `plan.entries` | `tasks` |
| `session_info_update` 的標題 | `setTitle`（受 `titleLocked` 約束，同 OSC 標題） |

帳號層級的方案用量（statusline 的 `rate_limits`）ACP 沒有對應，ACP session 不更新 `accountPlanUsage`。

### 5.5 對話視圖 `AcpView`

`Pane` 依 `session.kind` 渲染 `Terminal` 或 `AcpView`；版面樹只算幾何，不受影響，ACP pane 可以和 PTY pane 放在同一個分割群組。

- 對話紀錄：使用者訊息、agent 訊息（P0 為純文字加程式碼區塊，§8 決定 7）、可收合的 thought、工具卡片（標題、kind 圖示、狀態、diff 預覽、終端輸出以純文字顯示並去除控制序列）。
- 輸入框：Enter 送出、Shift+Enter 換行、`/` 補全 `availableCommands`、拖放檔案插入 `resource_link`（取代 PTY 的「貼上路徑」）。這一輪進行中時輸入框停用（v1 沒有 prompt 佇列）。
- 取消：`Esc`（輸入框為空時）或 `Ctrl+C` → `session/cancel`。
- 頂端選單：`configOptions` 裡 `category` 為 `mode`／`model` 的項目；agent 只提供舊式 `modes` 時退回 `session/set_mode`。
- **鍵盤分層**：輸入框是真正的 textarea，`isTextEntry` 會讓 `Ctrl+A` 前綴失效——但 ACP pane 的輸入框等同終端機，前綴必須能用。作法比照 xterm helper textarea：在 `KeyTargetLike` 增加 `inAgentInput`（`closest("[data-agent-input]")`），`isTextEntry` 遇到它回 `false`。這條規則要寫進 CLAUDE.md 的鍵盤分層說明。

## 6. 持久化與重啟

- 快照新增 `kind`、`acp.launcherId`、`acp.sessionId`，都是**選填欄位**，缺省視為 PTY session，所以**不必提高 `SNAPSHOT_VERSION`**（版本不符會丟掉整個檔案，代價太高）。
- 對話紀錄不由 Helm 保存——agent 的 session 才是真相，Helm 存一份會變成「看起來還原了但其實沒有」，正是 CLAUDE.md 持久化原則要避免的。
- 重啟：快照的 `agentRunning` 為真時，重新 spawn 同一個 launcher → `initialize` → 依 capabilities 選擇：
  1. `loadSession` → `session/load`，agent 重播歷史，對話視圖完整恢復；
  2. 只有 `resume` → `session/resume`，對話視圖顯示「已接續，先前內容未重播」；
  3. 都沒有 → 開新 session，並在視圖頂端說明無法接續。
- `agentRunning` 為假時只顯示空的 ACP pane，不自動啟動 agent（同 `lastLaunchCommand` 不自動重跑的原則）。
- 重播期間收到的 `session/update` 不觸發通知（避免重啟就噴一堆「完成」）：`runtime.ts` 以「`session/load` 回應之前」為重播期。

## 7. helm-ctl

### 7.1 既有指令的行為

| 指令 | ACP session 的行為 |
|---|---|
| `new --launcher <acp launcher>` | 建立 ACP session |
| `new --prompt` | `session/new` 回應後直接送 `session/prompt`，**不必等 OSC 7501 的 idle**——Codex 也能用了 |
| `send` | 改送 `session/prompt`；`--paste`／`--enter` 忽略。這一輪進行中回 `invalid_state`（v1 沒有佇列，不能像 PTY 一樣把字打進去排隊） |
| `send` 到 `waiting` 的 target | 同樣回 `invalid_state`——ACP 的審批只能走 `approve`／`reject`，不存在「用 Enter 選中預設選項」的繞道 |
| `wait`、`approve`、`reject`、`close --tree` | 不變（都建立在 store 的狀態上） |

`PublicSession` 增加 `kind`。`toPublicSession` 的白名單其餘不變。

### 7.2 新增 `cancel <target>`（控制類）

送 `session/cancel`。PTY session 回 `bad_request`（PTY 的取消要靠具名按鍵 `keys`，屬 §12.4 ⑤）。

### 7.3 結構化回傳（P2，沿用 §12.4 ⑥ 的界線）

`send --wait --reply`：等這一輪結束，回傳 `{ stopReason, reply }`，`reply` 是最後的 agent 訊息純文字。這就是 worker 的「回傳值」，可以取代 `.fleet/REPORT.md`。

但它等於「讀取另一個 session 的內容」，所以**完全套用 §12.4 ⑥ 的規則**：只能對呼叫者的子孫（沿 `spawnedBy`）使用、需要 `ctlAllowRead`（預設關閉）、每次記進稽核（只記長度）。不在子孫裡回 `not_descendant`。

## 8. 決定事項與待決定事項

已決定（2026-12-20）：

1. 只做 client、只做 stdio、先做 v1。
2. v1 不宣告 `fs`／`terminal` client 能力。
3. Rust 只做行程與分框，協定在前端。
4. 快照以選填欄位擴充，不提高版本。
5. **型別來源**：自己寫最小的 decoder（與 `decodeOsc7501` 同風格，不新增依賴）。官方 `schema.json` 不放進 repo；測試以依規格手寫的固定樣本鎖住欄位名稱。
6. **不注入 hook 環境變數**（`HELM_SESSION_ID`／`HELM_EVENT_TOKEN`）：ACP 已涵蓋，hook 再送一份只會重複；agent 的 hook 轉發因為沒有 token 而被 hook server 丟棄，這是刻意的。實測發現有 ACP 沒給、hook 才有的資料時再議。`HELM_EVENT_PORT` 是例外：helm-ctl CLI 以 `HELM_EVENT_PORT` + `HELM_CTL_TOKEN` 連線，所以**只在注入 `HELM_CTL_TOKEN` 時一起注入**。Helm 自己若是從 Helm 終端機啟動（開發時），繼承來的這四個變數（含 `HELM_CTL_TOKEN`）一律先在 spawn 時移除。
7. **markdown**：P0 不引入 markdown 套件。agent 訊息以純文字顯示（保留換行、等寬的程式碼區塊以 ``` 偵測後用 `<pre>` 呈現），React 預設跳脫，不可能執行 HTML。是否引入套件等 P0 實際使用後再評估。
8. **ACP pane 不附帶終端機**：需要時用分割開一個 PTY pane。
9. **認證**：P0 只顯示指引（例如「請先在終端機執行 `claude /login`」）；`authenticate` 與 `auth.terminal` 等 P1 實測各 adapter 後再決定。
10. **v2**：凍結後再評估。v2 的 `session/prompt` 只回 `messageId`，turn 結束改由 `state_update` 表示，`stateMap.ts` 要多一個輸入來源；因為 v1 已不宣告 fs／terminal，v2 的移除對 Helm 幾乎沒有影響。
11. **Windows 的行程樹終止**：P0 以 `taskkill /T /F /PID` 實作，不新增 Job Object 依賴；代價是 Helm 異常結束時子行程可能殘留，P1 再評估。

## 9. 分階段

| 階段 | 內容 | 完成時能驗證的事 |
|---|---|---|
| P0 POC | `acp.rs`（spawn、分框、行程樹終止、generation）、前端 client／decode／stateMap、Claude Code launcher、最小的 `AcpView`（訊息、工具卡片、輸入框、取消）、審批接 ApprovalPanel | 在 Helm 裡用 ACP 跑 Claude Code 完成一個需要審批的任務；狀態燈、通知、ApprovalPanel 正確 |
| P1 | Codex／Gemini launcher、`configOptions`（mode／model）、`usage_update`、變更檔案與 diff、`plan` → 提醒卡、快照與 `session/load` 接續、helm-ctl 的 `new`／`send`／`cancel` | helm-fleet 能以 ACP 開 Codex 實作者且 `new --prompt` 成功；重啟後對話可接續 |
| P2 | `send --wait --reply`（§7.3）、子 agent 顯示（`subagent_update`）、ApprovalPanel 的完整選項、v2 opt-in | 主控不靠 REPORT.md 就能拿到 worker 的結果 |

測試策略：

- 協定層全部是純函式，以 node test 覆蓋：decode 的拒收案例（過長、控制字元、未知變體）、stateMap 的每條轉換、transcript 的 chunk 合併、PATH／shim 解析（cargo test）。
- 端到端比照 `tests/e2e/test_program_status.py`：寫一個**假的 ACP agent**（Python，依腳本回放 `session/update` 與 `request_permission`），驗證從 spawn 到 ApprovalPanel、核准後回覆 `optionId` 的整條接線，不需要真的 adapter 與帳號。

## 10. 不做的事

- Helm 當 ACP agent（讓 Zed 等編輯器接 Helm）。
- agent 對 agent 的協定（A2A）。理由見 2026-12-20 的討論：Helm 是本機的中心轉發點，agent 之間經 Helm 與 helm-ctl 溝通即可，開網路端點會打破 `scripting-design.md` §0「只限 Helm 內」的界線。若日後真的需要，做成獨立行程把 helm-ctl 包成 A2A server，不動核心。
- 為 PTY session 偽造 ACP 介面、或把既有 PTY session 轉成 ACP session。

## 11. 介面契約（P0 實作依據）

改協定時 Rust、前端與本節要一起改。

### 11.1 Rust commands（`src-tauri/src/acp.rs`，於 `lib.rs` 註冊）

| command | 參數 | 回傳 |
|---|---|---|
| `acp_spawn` | `options: AcpSpawnOptions`、`onMessage: Channel<AcpMessage>` | `Result<(), String>` |
| `acp_write` | `id: String`、`line: String`（含 `\n` 或 `\r` 時拒絕） | `Result<(), String>`：只排進該行程的寫入佇列、不阻塞（實際寫入在每個行程自己的寫入執行緒，保持順序）；尚未寫入的資料超過 32 MiB、或 stdin 已關閉時回錯誤 |
| `acp_kill` | `id: String`（不存在時視為成功） | `Result<(), String>` |
| `acp_stderr` | `id: String` | `Result<String, String>`：最近 ≤64 KiB 的 stderr（lossy UTF-8），不存在時為空字串。行程結束後仍可讀，直到 `acp_kill` 或同一個 id 重新 spawn（所以關閉 pane 時要呼叫 `acp_kill`） |

```ts
interface AcpSpawnOptions {
  id: string;                    // Helm session id，同 PTY 的 id 空間
  command: string;               // 例如 "claude-agent-acp"
  args: string[];
  cwd?: string;                  // 缺省為 home
  env?: Record<string, string>;  // recipe env；保留 key 與不合法 key 由 Rust 濾掉
  ctl?: boolean;                 // 缺省 true，語意同 SpawnOptions.ctl
}
type AcpMessage =
  | { type: "line"; line: string }      // stdout 的一行，不含行尾的 \n（\r\n 的 \r 也去掉）
  | { type: "overflow"; bytes: number } // 單行超過 16 MiB 被丟棄
  | { type: "exit"; code: number | null } // 行程結束（被 signal 終止時為 null）
```

- **exit 走同一條 Channel**（不另發 event）：`{type:"exit"}` 一定排在最後一行之後，前端處理完最後的輸出才會看到結束。只有仍是最新 generation 的行程結束時才送；generation 判斷與送出在同一次持鎖內完成，同一個 id 重新 spawn 不會和舊一代的 exit 交錯。
- cwd：`cwd` 缺省為 home；相對路徑先以 Helm 的工作目錄轉成絕對路徑，解析命令與 `current_dir` 用同一個值。
- spawn：agent 一律**直接** spawn（不經 shell）。Unix 的 PATH 來自互動式 login shell 探測（§4.2）：`<shell> -i -l -c "printf '__HELM_PATH_BEGIN__%s__HELM_PATH_END__' \"$PATH\""`，shell 取 `$SHELL`，不是 sh／bash／zsh／dash／ksh 家族時退回 `/bin/zsh`（macOS）或 `/bin/sh`；stdin 為 null、stderr 丟棄、在新的 session 執行（`setsid`，沒有控制終端機）、逾時 5 秒，只取標記之間的內容，結果在 app 生命週期內快取，失敗時用繼承的 PATH。Windows 解析到 `.cmd`／`.bat` 時經 `cmd.exe /d /s /c`，且參數含 `& | < > ^ % "` 或換行時拒絕啟動；帶路徑的相對命令與 PATH 裡的相對項目以有效 cwd 為基準解析。標記解析與 Windows 解析都是純函式並有 cargo test。
- env 順序：移除繼承來的 `HELM_SESSION_ID`／`HELM_EVENT_PORT`／`HELM_EVENT_TOKEN`／`HELM_CTL_TOKEN` → PATH 換成探測到的 login shell PATH（Unix，探測成功時）→ 套用 recipe env（濾掉保留 key）→ `ctl` 為真且 hook server 有 port 時注入新的 `HELM_CTL_TOKEN` **與 `HELM_EVENT_PORT`**，並把 `helm-ctl` 目錄加到最後的 PATH 最前面。**不注入** `HELM_SESSION_ID`／`HELM_EVENT_TOKEN`（§8 決定 6）。新 token **在子行程成功啟動之後才登記**——同一個 id 重新 spawn 失敗時，舊 agent 的 token 仍然有效；行程結束時以 `unregister_if` 註銷。
- kill：終止整個行程樹。Unix 先 `SIGTERM` 行程群組，grace（2 秒）內探測群組（`killpg(pgid, 0)`），屆時仍有成員就 `SIGKILL`——看群組而不是 leader，因為 leader 退出後，忽略 `SIGTERM` 的 helper 仍可能留在群組裡。leader 自己結束時，同樣的收尾在送出 exit 之前執行（所以 exit 最多晚 grace 送出）。Windows 以 `taskkill /T /F /PID`；leader 自己結束後子孫可能殘留（§8 決定 11）。

### 11.2 前端 IPC（`src/ipc/acp.ts`）

```ts
acpSpawn(options: AcpSpawnOptions, onMessage: (msg: AcpMessage) => void): Promise<void>
acpWrite(id: string, line: string): Promise<void>
acpKill(id: string): Promise<void>
acpStderr(id: string): Promise<string>
```

行程結束不另外訂閱：`onMessage` 會收到 `{ type: "exit", code }`，而且它一定是該行程的最後一則訊息。

### 11.3 前端協定核心（`src/acp/`，純函式，node-tested）

| 檔案 | 內容 |
|---|---|
| `types.ts` | v1 協定型別的子集（§2） |
| `decode.ts` | 一行文字 → 型別化的 JSON-RPC 訊息或拒收原因；`session/update` 各變體的驗證 |
| `client.ts` | `AcpClient`：與傳輸無關（建構時給 `send(line)`），`receive(line)` 餵入收到的行；提供 `initialize`／`newSession`／`prompt`／`cancel`，以 handler 回報 `session/update` 與 `session/request_permission`；`dispose()` 讓所有等待中的 request 失敗 |
| `stateMap.ts` | turn 狀態的 reducer 與 → `AgentState` 的推導（§5.1） |
| `transcript.ts` | 對話紀錄的 reducer（chunk 合併、tool call upsert）、最後回覆、plan → `BriefTask[]`、diff → `ChangedFile[]` |

## 來源

- [ACP 官方網站](https://agentclientprotocol.com)、[v2 Preview 公告](https://agentclientprotocol.com/announcements/acp-v2-preview)、[v2 migration](https://agentclientprotocol.com/protocol/v2/migration)
- v1 規格：[overview](https://agentclientprotocol.com/protocol/v1/overview)、[initialization](https://agentclientprotocol.com/protocol/v1/initialization)、[transports](https://agentclientprotocol.com/protocol/v1/transports)、[session setup](https://agentclientprotocol.com/protocol/v1/session-setup)、[prompt turn](https://agentclientprotocol.com/protocol/v1/prompt-turn)、[tool calls](https://agentclientprotocol.com/protocol/v1/tool-calls)、[file system](https://agentclientprotocol.com/protocol/v1/file-system)、[terminals](https://agentclientprotocol.com/protocol/v1/terminals)、[session config options](https://agentclientprotocol.com/protocol/v1/session-config-options)、[slash commands](https://agentclientprotocol.com/protocol/v1/slash-commands)
- [v2 subagents](https://agentclientprotocol.com/protocol/v2/subagents)、[v2 prompt lifecycle](https://agentclientprotocol.com/protocol/v2/prompt-lifecycle)
- Adapter：[claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp)、[codex-acp](https://github.com/agentclientprotocol/codex-acp)、[Gemini CLI ACP mode](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/acp-mode.md)、[官方 agents 列表](https://agentclientprotocol.com/get-started/agents)
- 版本與生態佐證（第三方，未獨立驗證）：[Linkly AI](https://linkly.ai/blog/agent-client-protocol)、[AgentRQ](https://agentrq.com/blog/which-coding-agents-support-acp-agent-client-protocol)
