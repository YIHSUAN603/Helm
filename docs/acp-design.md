# Helm ACP 整合設計稿（Agent Client Protocol）

> 狀態：已支援 ACP Registry、對話內切換 agent、預覽任務交接、接續原工作階段、斜線補全及選取檔案。檔案拖放和 `helm-ctl cancel` 仍在規劃中。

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
| C→A | `session/new` | `cwd`（絕對路徑）、`mcpServers`（工作區未設定時為空陣列）；回 `sessionId`，可能附 `modes`、`configOptions` |
| C→A | `session/load` | 需 `agentCapabilities.loadSession`；agent 先以 `session/update` **重播整段歷史**再回應 |
| C→A | `session/resume` | 需 `sessionCapabilities.resume`；不重播，回 `{}` |
| C→A | `session/list` | 需 `sessionCapabilities.list`；可帶 `cwd` 篩選與 `cursor`，回 `sessions` 與選填的 `nextCursor`，見 §6 |
| C→A | `session/prompt` | `prompt: ContentBlock[]`；回 `{ stopReason }`：`end_turn`／`max_tokens`／`max_turn_requests`／`refusal`／`cancelled` |
| C→A | `session/cancel` | notification；client **必須**把所有待處理的 `request_permission` 回成 `cancelled` |
| C→A | `session/set_config_option` | 切換 mode／model 等；回完整的 `configOptions` |
| C→A | `session/close` | 需 `sessionCapabilities.close` |
| A→C | `session/update` | notification，見 §2.4 |
| A→C | `session/request_permission` | 見 §2.5 |
| A→C | `elicitation/create`、`elicitation/complete` | 向使用者提問，見 §2.6 |
| A→C | `$/cancel_request` | `elicitation/create` 回 `-32800` 並收掉表單；`session/request_permission` 回 `cancelled` 並收掉審批 |

### 2.3 Client 能力：v1 刻意不宣告代理操作

（例外：`session.configOptions.boolean: {}` 只表示能顯示布林開關，不開放任何代理操作，所以有宣告。設定布林值時送 `{ sessionId, configId, type: "boolean", value }`。`session.compaction`、`session.notices` 也只關係到顯示，所以有宣告，見 §2.7。`subagents` 刻意不宣告，理由也在 §2.7。）

`fs.readTextFile`、`fs.writeTextFile`、`terminal` 宣告後，agent 會改由 Helm 代讀寫檔、代開終端機。不宣告的理由：

- **安全面最小**：Helm 不必替 agent 做路徑檢查、不必執行它要求的指令——規格明說 client 必須自己驗證路徑與指令，不能因為 agent 問過權限就跳過。不宣告就沒有這整塊攻擊面。
- **v2 已移除這些方法**（agent 自己處理 I/O，client 只負責顯示 `terminal_update`／`terminal_output_chunk`），現在投資等於之後要拆。
- 和使用者在 PTY 裡直接跑 CLI 的信任模型相同。

**顯示用終端機（已實作）**：`terminal: false` 不變，但在 `clientCapabilities._meta` 宣告 `terminal_output: true`、`terminal_output_delta: true`。轉接器因此把指令輸出放在 tool_call 的 `_meta.terminal_output`（整段取代）／`terminal_output_delta`（附加）／`terminal_exit { exit_code, signal }`，content 只剩 `{ type: "terminal" }`。兩家轉接器欄位一致。背景指令在工具呼叫完成後仍可能續送。輸出控制碼與上限處理見 `src/acp/terminalOutput.ts`。

唯一選擇性宣告的是 ACP 的不穩定（unstable）能力 `clientCapabilities.session.promptSuggestions: {}`，只在「建議下一步提示」設定開啟時（預設開啟）送出；`{}` 在協定上代表 `text` 與 `resource_link` 區塊，但 Helm 只採用純文字的建議（§5.5）。它不讓 agent 代為執行任何東西，但 adapter 每回合會多用一次模型請求。Helm 不偽裝成其他 client，也不讀取 `_meta.promptSuggestions`。

### 2.4 `session/update`（Helm 會處理的變體）

| `sessionUpdate` | 欄位 | Helm 的用途 |
|---|---|---|
| `user_message_chunk`／`agent_message_chunk`／`agent_thought_chunk` | `content` | 對話視圖；thought 預設收合 |
| `tool_call` | `toolCallId`、`title`、`kind`、`status`、`content`、`locations`、`rawInput` | 工具卡片、狀態燈、變更檔案 |
| `tool_call_update` | 除 `toolCallId` 外皆選填；`content` 整個取代 | 同上 |
| `plan` | `entries[] { content, priority, status }` | 提醒卡的「進度」（`Session.tasks`） |
| `available_commands_update` | `availableCommands[] { name, description, input? }` | 對話輸入框的 `/` 補全 |
| `current_mode_update`／`config_option_update` | | 代理程式設定選單的模型、推理強度與權限模式 |
| `usage_update` | `used`、`size`、`cost?: { amount, currency }` | 工具列 context 與費用 |
| `session_info_update` | | 標題（受 `titleLocked` 約束） |
| `subagent_update`、`session_message(_chunk)`、`compaction_update`、`compaction_summary_chunk`、`notice` | | 見 §2.7 |
| `prompt_suggestions_update`（unstable） | `suggestions[] { prompt: ContentBlock[] }` | 輸入框的建議提示（§5.5）。整份取代，`[]` 代表撤回 |

`kind` 列舉：`read`、`edit`、`delete`、`move`、`search`、`execute`、`think`、`fetch`、`switch_mode`、`other`。`content` 類型：`content`、`diff { path, oldText | null, newText }`、`terminal { terminalId }`、`session { sessionId }`（只連到子 agent 的卡片，不代表它的狀態）。

### 2.5 `session/request_permission`

- params：`sessionId`、`toolCall`（ToolCallUpdate）、`options[] { optionId, name, kind }`，`kind` 為 `allow_once`／`allow_always`／`reject_once`／`reject_always`。
- result：`{ outcome: { outcome: "selected", optionId } }` 或 `{ outcome: { outcome: "cancelled" } }`。
- `*_always` 的範圍與有效期由 agent 決定，client 不必實作。

### 2.6 `elicitation/create`（agent 向使用者提問）

宣告 `elicitation: { form: {}, url: {} }`。回覆 `{ action: "accept", content? }`、`decline` 或 `cancel`；無效請求回 `-32602`。

- **範圍**：綁在 `sessionId`，或綁在尚未完成的 `requestId`（例如登入、建立 session 期間）；後者在那個請求有結果時一併取消。啟動期間等使用者回答時不計入啟動逾時。
- **form**：支援 schema 的全部欄位型別。數量與長度有上限（64 欄、每欄 512 個選項、同時 16 個請求）。`pattern` 只顯示、不執行：它是不可信的正規表示式，JS 引擎可能因回溯卡住 UI，由 agent 自己再驗。表單裡的網址不可點。
- **url**：只收 http／https。顯示正規化後的完整網址並突顯網域，對非 HTTPS、punycode 與 `帳號@網域` 警示；按下「在瀏覽器開啟」才回 `accept` 並開啟，不預先載入。
- **阻塞與非同步**：預設視為阻塞型，session 進入 `waiting`（kind `question`）。Codex 的 `_meta.codex.delivery: "async"` 不阻塞：只發一次提醒，回合結束或取消後仍可作答，回答後可能在沒有 `session/prompt` 的情況下繼續串流。
- **收尾**：`session/cancel` 與回合結束取消該回合的阻塞型提問；`/clear` 取消舊工作階段的全部提問；行程結束、切換 agent、關閉時直接丟棄。閒置時收到的阻塞型提問照常顯示。
- **不是審批**：自動核准、全部核准、ApprovalPanel 與 helm-ctl 的 `approve`／`reject` 都不會代答，`send` 回 `invalid_state`。唯一入口是 `respondAcpElicitation`。

### 2.7 子 agent、context 壓縮與即時通知

**子 agent**（`subagents.ts` 的 `SubagentTracker`）。Helm 刻意不宣告 `subagents` 能力：Claude 轉接器因此會讓回合開著直到背景子代理結束，`busy` 與審批才正確；子代理改以工具呼叫的 `_meta.claudeCode` 辨識，顯示在 Worker 狀態列與工具呼叫內。以下規則適用於仍主動送來 child session 的轉接器。

- **登記**：`subagent_update` 外層的 `sessionId` 是親代。只有主 session 或已登記的 child 能宣告新的 child；換親代、成環、深度超過 16 都拒收。沒登記的 session，更新丟棄、權限請求回 `cancelled`、提問拒絕。
- **狀態**：`session/load` 回應之前的 state 與 capabilities 是歷史，不當成現況。行程結束後，沒結束的 child 顯示「狀態不明」，不推測結果。
- **不影響主 session**：child 的 usage、plan、標題只留在它自己的紀錄；燈號仍依主回合。例外：變更檔案計入 session（相對路徑以 child 的 cwd 解析，重播不計）、任何更新都算停滯偵測的心跳、審批與提問會讓 session 進入 `waiting`。
- **審批**：和主 session 同一套規則，標題帶來源（動作在前、來源在後）。child 的請求不隨主回合結束而取消；child 回報 `idle` + `cancelled` 時才收掉。主 session 在回合外的權限請求，在回合正常結束後或有 child 時也會受理（它可能自己接著處理背景工作的結果）；沒有 child 時，取消或出錯後的請求一律回「已取消」。
- **取消**：`session/cancel` 只送給宣告了 `capabilities.cancel` 的 child。`/clear` 會取消能取消的 child。
- **上限**：256 個 child、每個 100 筆與約 8 MB、全部約 32 MB。超量先清最久沒動靜的已停止者；全部都在執行時拒收新的。
- **不寫進歷史**：重新載入時由 `session/load` 的重播，依相鄰訊息把卡片放回原位（`placeReplayedSubagents`）。

**context 壓縮**：以 `compactionId` 更新同一列，位置是第一次出現的地方；summary 可展開。行程結束時還沒完成的顯示狀態不明。

**即時通知**（`notices.ts`）：顯示在輸入框上方，不進對話、通知中心與桌面通知，也不改變狀態。最多 4 則，相同內容合併計數；`info` 在看得見時 12 秒後收起，其他由使用者關閉。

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
  command: string;            // 建立 pane 時的啟動規格快照
  args: string[];
  env?: Record<string, string>;
  sessionId?: string;          // agent 端的 ACP sessionId（同時 append 到 agentSessionIds）
};
```

執行期資料放在 `src/acp/runtime.ts`：capabilities、pending permission（JSON-RPC request id ↔ options）、目前這一輪是否進行中、串流紀錄。`AcpView` 以 subscribe + rAF 合併方式讀取串流 chunk。Helm 在回合邊界將有長度上限的使用者和 agent 文字、各 launcher 的 session ID 與交接位置寫進 Zustand 的 `Session.acpConversation`，讓重啟後仍可讀取。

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

`profileId` 用來識別與顯示 agent。P0 內建 Claude Code 與 Codex ACP launcher，使用者也可透過 `agents.json` 加入 Gemini 等 adapter。啟動時合併 recipe 與 launcher 的環境變數，同名欄位以 launcher 為準。

## 5. 接上既有管線

這是本設計的核心：ACP 只是**另一個訊號來源**，最後都匯流到既有的 `setAgentState`、通知、ApprovalPanel 與 changedFiles，不另做一套 UI 邏輯。

### 5.1 狀態（`stateMap.ts`，純函式）

| 事件 | `AgentState` |
|---|---|
| 送出 `session/prompt` | `thinking` |
| `agent_thought_chunk`／`agent_message_chunk` | `thinking` |
| 有任何 `tool_call` 為 `pending`／`in_progress` | `tool` |
| 有待回覆的 `request_permission` | `waiting`（kind `approval`） |
| 有待回答的阻塞型 `elicitation/create`（不限回合中） | `waiting`（kind `question`）；同時有審批時審批優先 |
| `stopReason: end_turn` | `done`；agent 還在工作時維持 `thinking`（見下） |
| `stopReason: cancelled` | 清除狀態（使用者自己取消，不發完成通知） |
| `refusal`／`max_tokens`／`max_turn_requests`、JSON-RPC error | `error` |
| 行程結束且這一輪仍在進行 | `markInterrupted`（同 PTY 的 `onExit`） |

**回合結束後仍在工作**（`runtime.ts` 的 `isWorking`）：這個 pane 有進行中的 `helm-ctl wait`，或 agent 在回合外自己接著輸出或執行工具（背景等待結束後常見），就維持 `thinking`，安靜 15 秒後才算 `done`。ACP v1 沒有 session 狀態，也不通知自主回合的結束，所以只能看安靜多久。不宣告轉接器的 `_meta.jetbrains.air` `asyncTasks`：只要有這個物件，轉接器就把 client 當成 JetBrains AIR，不再送 `rawInput`、`toolName` 與 `parentToolUseId`，審批內容與 Worker 狀態列都會壞。取消與錯誤照實顯示；一般背景指令（例如 dev server）不算工作中。`busy` 不變，使用者仍可直接送出。

`waiting` 優先於其他狀態；權限請求回覆後依剩下的 tool call 重新推導。不需要 `TOOL_HOLD_MS`、`programScanVerdict` 等掃描補丁，也不執行 `onScan`／`onTitle`。通知走 `detectAgentEvent` 的邊緣判斷，所以 `done`／`error`／`stalled`／`interrupted` 與 PTY session 行為一致。`stalled` 的心跳由 ACP runtime 自己記（送出 prompt、`session/update`、權限請求與回覆後）；等待審批期間停止倒數，避免把使用者的沉默當成 agent 卡住。

### 5.2 審批

- 收到 `request_permission`：`pendingApproval` = `toolCall.title`，`approvalDetails` = `rawInput` 的摘要（截斷、去控制字元）。
- `respondApproval` 新增 ACP 分支：`approve` → 第一個 `kind: allow_once` 的選項；`reject` → 第一個 `reject_once`。找不到對應的 kind 時**不猜**，改為聚焦該 pane 讓使用者自己選（同 `shownDetails` 不一致時的處理）。
- ApprovalPanel 提供一次性核准與拒絕。ACP pane 列出 adapter 提供的所有選項，包括 `allow_always`，並使用該選項的 `optionId` 回覆。
- 支援操作按鈕的桌面通知顯示一次性選項。通知的提示 ID 對應單一請求，逾期按鈕會回到 pane。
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

帳號層級的方案用量來自 ACP unstable 的 `quota/status` 與 `quota/status_update`（`src/acp/quota.ts`）：agent 宣告 `agentCapabilities.quota` 時，Helm 在 session 就緒後查詢一次，之後由 agent 在回合中推送完整快照。只取方案池的 5 小時與每週視窗（Claude 是 `plan` 池的 `five_hour`／`seven_day`，Codex 是 `codex` 池中 `window` 為 `PT5H`／`P7D` 的項目）。`claude-code` 的 session 更新 `accountPlanUsage`（與 statusline 的 `rate_limits` 共用，後到的覆蓋先到的）；快照沒有方案額度時保留上一次的值。`codex` 的 session 更新 `codexPlanUsage`，與工具列每 30 秒讀取的本機 rollout 共用；兩者依 `observedAt` 比新舊，較舊的不寫入，因為額度用盡後 rollout 不再更新，舊值不能蓋掉 ACP 回報的現況。

### 5.5 對話視圖 `AcpView`

`Pane` 依 `session.kind` 渲染 `Terminal` 或 `AcpView`；版面樹只算幾何，不受影響，ACP pane 可以和 PTY pane 放在同一個分割群組。

- 對話紀錄包含使用者訊息、支援 Markdown 的 agent 回覆、可收合的思考內容，以及可展開檢視輸出或 diff 的工具卡片。
- 輸入框以 Enter 送出、Shift+Enter 換行；IME 組字中（`isComposing` 或 keyCode 229）的 Enter 不送出。一輪進行中時停用輸入框。窗格切成 active 時，若焦點沒有停在窗格內的控制項、側欄或對話框，就聚焦輸入框（連線中先聚焦狀態提示，就緒後再移到輸入框）。
- 輸入 `/` 或按輸入框下方的 `/` 按鈕會開啟指令清單，列出 agent 宣告的全部指令（不再限制數量，完全相符的排第一）。↑↓ 選擇、Tab 或 Enter 補全、Esc 關閉；從按鈕開啟時，原本的輸入會保留成指令參數。比對規則是純函式 `matchAcpCommands`／`isAcpCommandPrefix`（`src/acp/promptInput.ts`）。`@` 開啟原生檔案選擇器，所選檔案以 `resource_link` 送出。
- 處理中的一輪可用 `Esc`（輸入框為空時）或 `Ctrl+C`（沒有選取文字時）送出 `session/cancel`。
- 點選輸入框下方的模型按鈕或輸入 `/model`，依序選擇模型與推理強度（清單以 ↑↓ 選擇、Enter 確認、Esc 關閉）。選定模型後重新讀取 adapter 回報的推理強度選項，有選項才進入第二步。adapter 沒有提供模型設定、但宣告了自己的 `/model` 指令時，`/model` 照常送給 adapter（`opensAcpModelPicker`）。
- 權限模式是輸入框下方獨立的下拉選單；只支援舊版 `modes` 的 adapter 使用 `session/set_mode`。工作目錄與剩餘 context 顯示在標頭。
- **提示歷史**：游標在第一行時按 `↑` 叫回較早的提示，在最後一行時按 `↓` 往回走，走過最新一筆後還原原本的草稿與附件。來源是對話紀錄的使用者訊息（含封存與還原的紀錄），不另外保存；連續重複的合併，內容被截斷的略過。本機送出的附件會一起叫回；還原與重播的紀錄只叫回文字。
- **取消後放回輸入框**：使用者取消且 `stopReason` 為 `cancelled` 時，剛送出的文字與附件放回空的輸入框（已有內容則不覆蓋），只放回一次。controller 保留送出時的原文，不從清理、截短過的對話紀錄取回。
- **建議提示**：`suggestions` 缺少或不是陣列時整則更新無效；單一建議格式錯誤、含文字以外的區塊、合併後的文字只有空白或超過 4096 字時只丟該筆（絕不截斷），文字會清除控制序列，最多保留 8 筆。**不接受 agent 提供的附件**：`resource_link` 的名稱由 agent 決定，可能和實際指向的檔案不符，使用者送出前看不出來；叫回重播的歷史時也因此只還原文字。這條連線在 `initialize` 時未開啟設定的話，一律忽略此更新。輸入框與附件皆空時，第一筆以提示文字（placeholder）顯示，按 `Tab`、`→` 或「填入」放進輸入框，絕不自動送出。更新可能早於或晚於 `session/prompt` 的回應，所以回合結束時不清除；送出提示與行程結束時清除。不持久化、不進對話紀錄，重播時忽略。
- **鍵盤分層**：`isTextEntry` 將帶有 `data-agent-input` 的 ACP 輸入框視為終端輸入區，保留 `Ctrl+A` 前綴。一般文字欄位維持原生編輯快捷鍵。
- **對話操作**：複製訊息、匯出 Markdown、對話內搜尋與程式碼上色都只在前端處理既有的對話紀錄，不新增任何 ACP 訊息；匯出的寫檔走 `save_text_file`（儲存對話框與寫入都在 Rust）。行為細節見 CLAUDE.md「ACP 對話操作」。
- **圖片與拖放**：把 OS 檔案拖到 ACP pane 會加成 `resource_link` 附件。輸入框可貼上 PNG、JPEG、WebP、GIF（需 adapter 宣告 `promptCapabilities.image`），以 `image` content block 送出；單張上限 5 MB、每則最多 5 張。對話紀錄以 data URL 顯示使用者與 agent 的圖片，不載入遠端 URI；記憶體預算每個 pane 48 MiB，超出時清掉最舊的；歷史快照只留標籤。

## 6. 對話切換、持久化與重啟

- 新增工作階段的選單以 **ACP → 選擇 agent** 分組。Registry 可搜尋官方目錄並從 `npx` 或 `uvx` 啟動固定版本的套件。安裝前會顯示完整指令，包含項目要設定的環境變數。環境變數只接受開關旗標（例如關閉自動更新，值限 0／1／true／false 等）；值是其他內容、會改變 `npx`／`uvx` 載入方式、下載來源或 TLS 驗證的變數（例如 `NODE_OPTIONS`、`UV_INDEX_URL`、proxy），以及 Helm 保留的變數、版本無法固定的項目，一律改列為手動設定。Helm 保存使用者選定的版本，可從 Registry 對話框移除啟動器。原生套件可依代理程式的文件安裝，再加入自訂 launcher。既有的終端工作階段與 `helm-ctl --launcher "Claude Code (ACP)"` 等標籤沿用原本的查找行為。
- 對話標頭的「切換代理程式」沿用目前的 Helm pane ID、工作目錄、歷史與工作區。在回合與審批完成後切換；工作中的 agent 可先用 Esc 取消。前一個行程會先退出，再啟動選定的 agent。若目標 adapter 無法啟動，可在原 pane 重試，或直接按「切回原代理程式」重新接續。
- Helm 記住各 launcher 對應的 ACP session ID。切換後，輸入區顯示是接續原工作階段或開啟新的工作階段。使用者可在送出前預覽缺少的近期對話、上一個目標和任務。選擇「只送出這則訊息」或執行 agent 宣告的斜線指令時，交接會保留到下一則訊息。切換本身不會傳送 prompt。
- 切回原 agent 或重啟後選擇啟動時，Helm 依 `initialize` 回報的能力呼叫 `session/load` 或 `session/resume`。原 session 不存在或未提供接續能力時，Helm 在建立新的 ACP session 時顯示提示，讓使用者下次送出訊息時交接。登入或傳輸失敗會保留原 ID，供使用者處理後重試。
- 「歷史」按鈕或命令面板可列出 agent 端既有的對話（包含直接在 CLI 開始的），預設只列目前資料夾。選擇後在新的 Helm 工作階段以 `session/load`（優先，會重播）或 `session/resume` 接續，不影響目前窗格；已開啟的對話直接切過去。工作目錄不存在時不開啟。從這裡開啟的對話若接不上，啟動會失敗並說明原因，不會改開新對話。清單不持久化；`session/delete` 不支援。
- 快照在本機應用程式資料目錄以明文保存有長度上限的使用者和 agent 文字、附件檔名、發言 agent、交接位置及各 launcher 的 session ID。文字跟著 Helm 工作階段保存，即使切換 adapter 帳號，畫面仍會顯示同一份歷史，下一則訊息也可能攜帶交接內容。需要隔開帳號或敏感內容時，請建立新的 Helm 工作階段。重啟時可先閱讀保存的文字。附件 URI、工具細節和審批是即時資料。舊快照沒有新增欄位時仍可開啟。回放時 Helm 以原 agent 的已保存訊息辨識重複內容，不回放先前的審批與通知。
- 內建 launcher 有固定 ID。自訂 ACP launcher 可以在 `acp.id` 設定一個唯一 ID，改顯示名稱時仍能找到相同 launcher 的 ACP session。舊設定則沿用原本的標籤、profile 和啟動指令識別。

### 6.1 共用專案規則與 Skills

每個 ACP agent 都從這個 pane 的工作目錄啟動。把共用指令放在 repo 的 `AGENTS.md`，讓 Codex 依原生規則按目錄層級載入。Claude Code 的版本或專案設定需要使用 `CLAUDE.md` 時，在同層放置 `CLAUDE.md`，以 `@AGENTS.md` 匯入。Codex 從 `.agents/skills/` 探索 repo Skills，Claude Code 專案 Skills 使用 `.claude/skills/`。共用 Skill 可以維護一份 `SKILL.md`，並依 repo 的分發方式把它放到兩邊可探索的位置。

驗證時從同一個 Helm 工作區啟動兩個 adapter，讓兩家各自讀取一條可辨識的專案指令並使用同一個 Skill。原生探索行為取決於實際執行的 adapter 與其 CLI／SDK 版本。
[Codex 專案指令](https://learn.chatgpt.com/docs/agent-configuration/agents-md) · [Codex Skills](https://learn.chatgpt.com/docs/build-skills) · [Claude Code 專案指令](https://code.claude.com/docs/en/memory) · [Claude Code Skills](https://code.claude.com/docs/en/skills)

### 6.2 共用工作區 MCP

在 Helm 應用程式設定目錄的 `agents.json` 加入 `acpWorkspaceMcp`，鍵為 `helm-ctl workspaces --json` 回傳的工作區 ID。重新啟動 Helm 載入設定。

```json
{
  "acpWorkspaceMcp": {
    "<workspace-id>": [
      { "name": "local-tools", "command": "/absolute/path/to/trusted-mcp", "args": ["--stdio"] },
      { "name": "remote-tools", "type": "http", "url": "https://example.com/mcp" }
    ]
  }
}
```

只為所需工作區設定清單。Agent 會啟動其中的 stdio 命令，或連線到指定的 `http` / `sse` URL。Helm 在 ACP session 建立與接續時傳送清單；若 agent 未宣告某種遠端傳輸能力，會略過該伺服器並列出名稱。清單與憑證不寫進 session 快照。需要自訂認證的 MCP 伺服器可由各 agent 的原生設定與授權流程處理。

驗證時在 Claude Code 呼叫一個共用 MCP 工具，再切換到 Codex 執行相同操作。之後切回 Claude Code，確認工具可用且原對話只顯示一份。 [ACP MCP session setup](https://agentclientprotocol.com/protocol/v1/session-setup)

**在新的 git worktree 中開啟**：ACP launcher 也可以選。session 的 `cwd` 就是新建立的 worktree，adapter 的 `session/new` 因此只在那個工作樹裡讀寫；是全新對話，不接續原目錄的歷史（詳見 CLAUDE.md 同名段落）。

## 7. helm-ctl

### 7.1 既有指令的行為

| 指令 | ACP session 的行為 |
|---|---|
| `new --launcher <acp launcher>` | 建立 ACP session |
| `new --prompt` | adapter 完成 `session/new` 且窗格就緒後送出 `session/prompt`。Codex ACP 適用這條路徑，Codex 的 PTY 模式仍需要 OSC 7501 的就緒訊號。 |
| `send` | 改送 `session/prompt`；`--paste`／`--enter` 忽略。這一輪進行中回 `invalid_state`（v1 沒有佇列，不能像 PTY 一樣把字打進去排隊） |
| `send` 到 `waiting` 的 target | 同樣回 `invalid_state`——ACP 的審批只能走 `approve`／`reject`，不存在「用 Enter 選中預設選項」的繞道 |
| `wait`、`approve`、`reject`、`close --tree` | 不變（都建立在 store 的狀態上） |

`PublicSession` 增加 `kind`。`toPublicSession` 的白名單其餘不變。

### 7.2 規劃中的 `cancel <target>`（P1）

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
7. **Markdown**：原始 P0 採純文字。現行介面透過 `react-markdown` 顯示 agent 回覆，原始 HTML 保留為文字，圖片連結只呈現替代文字。
8. **ACP pane 不附帶終端機**：需要時用分割開一個 PTY pane。
9. **認證**：Helm 依 `auth_required` 和 `authMethods` 顯示登入方式。使用者選擇 agent 提供的 ACP 登入方式後，Helm 呼叫 `authenticate` 並重試啟動或接續。Claude Code 與 Codex 也提供 CLI 登入指引。
10. **v2**：凍結後再評估。v2 的 `session/prompt` 只回 `messageId`，turn 結束改由 `state_update` 表示，`stateMap.ts` 要多一個輸入來源；因為 v1 已不宣告 fs／terminal，v2 的移除對 Helm 幾乎沒有影響。
11. **Windows 的行程樹終止**：P0 以 `taskkill /T /F /PID` 實作，不新增 Job Object 依賴；代價是 Helm 異常結束時子行程可能殘留，P1 再評估。

## 9. 分階段

| 階段 | 內容 | 完成時能驗證的事 |
|---|---|---|
| P0 | Claude Code／Codex launcher、ACP 對話與取消、權限審批、用量、提醒卡、變更檔案、啟動規格快照、helm-ctl `new --prompt`／`send` | ACP agent 可接收 prompt，並由 ApprovalPanel 回覆明確的選項 |
| 已補上的介面功能 | Markdown 回覆、`/model` 模型與推理強度選單 | adapter 提供選項時，可從 ACP 窗格切換模型和推理強度 |
| P1 | 檔案拖放、helm-ctl `cancel` | 可拖入檔案並從 helm-ctl 取消回合 |
| P2 | `send --wait --reply`（§7.3）、v2 opt-in | 主控可取得 worker 的結構化結果 |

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
| `acp_spawn` | `options: AcpSpawnOptions`、`onMessage: Channel<AcpMessage>` | `Result<(), AcpSpawnError>`。錯誤包含 `kind`（`commandNotFound` 或 `spawnFailed`）與 `message`。 |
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
| `elicitation.ts`、`elicitationRequests.ts`、`elicitationQueue.ts` | 提問的解碼與表單／URL 驗證、JSON-RPC 請求的收尾（每個請求只回一次）、等待回答的清單（§2.6） |
| `subagents.ts`、`notices.ts` | 子 agent 的登記、紀錄與上限，即時通知清單（§2.7） |
| `stateMap.ts` | turn 狀態的 reducer 與 → `AgentState` 的推導（§5.1） |
| `transcript.ts` | 對話紀錄的 reducer（chunk 合併、tool call upsert）、最後回覆、plan → `BriefTask[]`、diff → `ChangedFile[]` |

## 來源

- [ACP 官方網站](https://agentclientprotocol.com)、[v2 Preview 公告](https://agentclientprotocol.com/announcements/acp-v2-preview)、[v2 migration](https://agentclientprotocol.com/protocol/v2/migration)
- v1 規格：[overview](https://agentclientprotocol.com/protocol/v1/overview)、[initialization](https://agentclientprotocol.com/protocol/v1/initialization)、[transports](https://agentclientprotocol.com/protocol/v1/transports)、[session setup](https://agentclientprotocol.com/protocol/v1/session-setup)、[prompt turn](https://agentclientprotocol.com/protocol/v1/prompt-turn)、[tool calls](https://agentclientprotocol.com/protocol/v1/tool-calls)、[file system](https://agentclientprotocol.com/protocol/v1/file-system)、[terminals](https://agentclientprotocol.com/protocol/v1/terminals)、[session config options](https://agentclientprotocol.com/protocol/v1/session-config-options)、[slash commands](https://agentclientprotocol.com/protocol/v1/slash-commands)
- [v2 subagents](https://agentclientprotocol.com/protocol/v2/subagents)、[v2 prompt lifecycle](https://agentclientprotocol.com/protocol/v2/prompt-lifecycle)
- Adapter：[claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp)、[codex-acp](https://github.com/agentclientprotocol/codex-acp)、[Gemini CLI ACP mode](https://github.com/google-gemini/gemini-cli/blob/main/docs/cli/acp-mode.md)、[官方 agents 列表](https://agentclientprotocol.com/get-started/agents)
- 版本與生態佐證（第三方，未獨立驗證）：[Linkly AI](https://linkly.ai/blog/agent-client-protocol)、[AgentRQ](https://agentrq.com/blog/which-coding-agents-support-acp-agent-client-protocol)
