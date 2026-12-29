# Helm 腳本控制設計稿（helm-ctl）

> 狀態：§0–§11 已實作；§12 P0（①②③）已實作，P1（④⑤⑥）未實作 · 最後更新 2026-12-18

讓在 Helm 終端機裡跑的腳本（以及 agent 本身）可以查詢 session 狀態、開 session、送指令、回應審批。介面是一支命令列程式 `helm-ctl`：

```sh
helm-ctl list --json
id=$(helm-ctl new --workspace api --launcher claude-code)
helm-ctl send "$id" "跑測試並修掉失敗的項目" --enter --wait done --timeout 1800
helm-ctl approve "$id" --seq 7
```

## 0. 範圍與不可違反的界線

已決定的範圍：

| 項目 | 決定 |
|---|---|
| 用途 | 操作 session、查詢狀態、審批自動化 |
| 誰能呼叫 | **只限 Helm 內的終端機**（外部程式拿不到 token） |
| 介面 | `helm-ctl` 子指令（腳本不必處理 port、token、HTTP） |
| v1 不做 | 事件訂閱串流、外部程式呼叫、讀取畫面內容（見 §9） |

三條界線，全部寫成純函式並用測試鎖住，不靠呼叫端自律：

1. **呼叫者身分由 token 決定，不接受自行宣稱。** 每個 PTY 有自己的 token，server 從 token 反查是哪個 session 在呼叫。
2. **腳本不能透過 Helm 核准自己所屬 agent 的審批**：包括它直接或間接建立的 session，以及它曾送過輸入的 session（§4.4）。審批的意義在於有人類把關，agent 一旦能替自己按 Approve，這道關卡就等於不存在。
3. **控制類與審批類指令預設關閉**，而且每一次執行都記進通知中心。唯讀指令預設開啟。

## 1. 為什麼另做一支 `helm-ctl`，不沿用 `helm` 主程式

直覺做法是讓 `helm ctl list` 走主程式，但有三個問題：

- **release 版沒有 stdout。** `main.rs` 在 release 版設定 `windows_subsystem = "windows"`，屬於 GUI 子系統，`$(helm ctl list)` 抓不到任何輸出，cmd 也不會等它跑完。
- **會被 single-instance 攔下。** release 版第一個註冊的 plugin 就是 single-instance，第二個行程的 argv 會被轉成 `app://open-folder`，然後行程直接結束。
- **名稱衝突。** `helm` 已經是 Kubernetes Helm 的指令名稱，Homebrew cask 因此改叫 `helm-terminal`（見 README）。

做法：

- 另寫一支 console 程式 `helm-ctl`，放在獨立的 crate `src-tauri/ctl/`（設為 workspace member）。依賴只有 `std::net::TcpStream` 和 `serde_json`，不引入 tauri，執行檔維持很小。
- 透過 Tauri 的 `bundle.externalBin` 當 sidecar 一起打包，和主程式放在同一個目錄。
- `pty_spawn` 時，把 sidecar 所在的目錄**加到該 PTY 的 `PATH` 最前面**。所以只有 Helm 開出來的終端機找得到 `helm-ctl`：不改安裝器、不寫系統 PATH，也符合「只限 Helm 內」的範圍。
  - Windows 的環境變數 key 不分大小寫（實際名稱是 `Path`），要用既有的 case-insensitive 邏輯處理。
  - 順序：先套用 workspace recipe 的 env，再把目錄加到 PATH 前面。所以 recipe 改了 PATH，`helm-ctl` 仍然找得到。PATH **不列為保留 key**，使用者依然可以自己調整。

## 2. 通訊與身分

### 2.1 Token

- 每個 PTY 在 spawn 時產生一組自己的 `HELM_CTL_TOKEN`（32 bytes 亂數，產生方式同 `hookserver::generate_token`），由 Rust 端記錄 token → session id 的對應。PTY 結束（EOF 或 `pty_kill`）時移除這筆對應。
- **不共用 `HELM_EVENT_TOKEN`**：兩者用途不同、各自一張對應表（`session_tokens.rs` 的 `SessionTokens`），其中一組外洩不會牽連另一組。hook token 起初全域只有一組、無法分辨呼叫者，後來也改成每個 PTY 一組並由 token 反查 session（防止一個 PTY 裡的程式替別的 session 偽造審批提示），但仍與 ctl token 分開。
- 重啟後還原的 session，id 不變，但 PTY 是新開的，所以會拿到新 token，舊 token 自然失效。
- `HELM_CTL_TOKEN` 加入 `RESERVED_ENV_KEYS`（TS 的 `workspaceGroups.ts` 和 Rust 的 `pty.rs` 兩邊都要加），recipe 不能覆寫。
- 設定裡的「啟用 helm-ctl」總開關關閉時，新開的 PTY 不注入 token，也不加 PATH（透過 `SpawnOptions` 傳一個旗標）。

### 2.2 傳輸

沿用 hook server 的 listener（同一個 port，只綁 127.0.0.1），新增路徑 `/ctl`。兩者的規則刻意不同：

| | `/hook` | `/ctl` |
|---|---|---|
| 回應 | 一律回 200 空內容（hook 程序絕不能因為 Helm 而失敗） | 回真正的狀態碼和 JSON |
| Token header | `X-Helm-Token`（全域） | `X-Helm-Ctl-Token`（各 session 一組） |
| 處理方式 | 在 listener 執行緒上同步處理 | 驗完 token 後交給另一條執行緒（要等前端回覆，不能卡住 hook） |

驗證 token 的理由和 hook 相同：只收 POST 加自訂 header，網頁的 CORS 預檢一定失敗；先驗 token 再讀 body。

請求和回應的格式：

```jsonc
// POST /ctl
{ "v": 1, "cmd": "send", "args": { "target": "3f2a", "text": "npm test", "enter": true } }

// 成功
{ "ok": true, "result": { ... } }
// 失敗
{ "ok": false, "error": { "code": "not_found", "message": "沒有符合 3f2a 的 session" } }
```

### 2.3 Rust 和前端之間的橋接

session 的狀態放在前端的 Zustand 裡，Rust 端並不知道。所以每個請求都要轉給前端處理：

```
helm-ctl ──HTTP──▶ ctl.rs：驗 token → 得到 caller session id → 產生 reqId
                     │  emit ctl://request { reqId, caller, cmd, args }
                     ▼
               前端 handleCtlRequest（src/ctl/handler.ts）
                     │  invoke ctl_reply { reqId, response }
                     ▼
            ctl.rs：用 reqId 找到等待中的 channel → 回 HTTP
```

- 一般指令逾時 5 秒（`send` 30 秒）：前端沒有回覆（例如正在熱重載或尚未 bootstrap）就回 `unavailable`。
- `wait` 是長輪詢，單次最多等 60 秒；CLI 會帶著上一次的 `after` 自動續等，直到符合條件或 `--timeout` 到期（§4.2）。
- 同時等待中的請求最多 16 個，超過就回 `busy`，避免失控的腳本把執行緒耗光。
- body 上限 64 KB，`send` 的文字上限也由此決定。

## 3. 指定 session

`<target>` 可以是：

| 寫法 | 意義 |
|---|---|
| 完整 id | 也就是 `HELM_SESSION_ID` |
| 唯一前綴（至少 4 個字元） | 同 git 的短 hash；有多個符合時回 `ambiguous` |
| `@self` | 呼叫者自己所在的 session |
| `@active` | 使用者目前正在看的 session |

**刻意不支援用標題指定。** Claude Code 每次 spinner 轉動都會改寫標題，用標題比對結果不穩定。

解析邏輯寫成純函式 `resolveTarget(sessions, ref, callerId)`，放在 `src/ctl/resolveTarget.ts`，用 node 測試。

## 4. 指令

### 4.1 指令一覽

| 指令 | 等級 | 說明 |
|---|---|---|
| `list [--workspace W]` | 唯讀 | 列出 session |
| `get <target>` | 唯讀 | 單一 session 的詳細資料 |
| `wait <target> --until <條件> [--after N] [--timeout 秒]` | 唯讀 | 阻塞直到條件成立 |
| `workspaces` | 唯讀 | 列出 workspace（id、名稱、資料夾） |
| `new [--workspace W] [--cwd DIR] [--launcher ID] [--title T] [--no-recipe] [--focus]` | 控制 | 開新 session，印出 id |
| `split <target> --right\|--down [--launcher ID] [--focus]` | 控制 | 分割 target，印出新 session 的 id |
| `send <target> <文字\|-> [--enter] [--paste] [--wait <條件>]` | 控制 | 把文字寫進 PTY |
| `rename <target> <標題>` | 控制 | 等同使用者改名（會鎖定標題） |
| `focus <target>` | 控制 | 切換到該 session |
| `close <target>` | 控制 | 關閉 session（PTY 會被結束） |
| `approve <target> [--seq N]` / `reject <target> [--seq N]` | 審批 | 回應工具審批 |

所有指令都支援 `--json`。沒加時輸出給人看的格式；加了則輸出穩定的 JSON 結構，腳本請用這個。

### 4.2 查詢：`list`／`get`／`wait`

公開欄位採**白名單**，由純函式 `toPublicSession(session)` 產生：

```jsonc
{
  "id": "3f2a…", "title": "api", "active": false, "restored": false,
  "workspace": { "id": "…", "name": "api" }, "cwd": "C:\\repo\\api",
  "agent": { "id": "claude-code", "label": "Claude Code" },   // 沒偵測到 agent 時為 null
  "state": "waiting", "stateSince": 1734400000000, "stateSeq": 42,
  "stalled": false,
  "prompt": { "kind": "approval", "text": "Bash: npm test", "seq": 7 }, // 沒有提示時為 null
  "usage": { "cost": 0.42, "tokensIn": 1200, "tokensOut": 800, "contextLeftPercent": 61 }
}
```

**刻意不輸出** `env`（recipe 裡可能放了密鑰）、`note`、`goal`、`lastReply` 和 `changedFiles`。理由見 §9 的「讀取畫面內容」。

**`wait` 的競態問題。** 最常見的寫法是 `send` 之後接著 `wait --until done`。但送出指令的當下，session 可能還停在上一輪的 `done`，`wait` 會立刻返回。解法：

- 每個 session 有一個執行期的 `stateSeq`，`agentState` 每改變一次就加 1。同時記錄 `lastEntered[state] = seq`，也就是最近一次進入各狀態時的 seq。這些資料都不持久化。
- `wait --until done --after N` 的意思是「`lastEntered.done > N` 才算成立」。這樣比對的是有沒有發生過這個邊緣，而不是此刻的狀態，所以就算狀態一閃即逝、或是剛好落在兩次長輪詢之間，都不會漏掉。
- `send --wait done` 是簡寫：`send` 回傳寫入前的 `stateSeq` 和解析後的完整 `id`，CLI 再以那個 `id` 帶著 `--after` 去等。用 `id` 而不是原本的 target，是為了讓 `@active` 不會在等待途中被重新解析成使用者剛切過去的另一個 session。
- 沒給 `--after` 時，只要目前狀態已經符合就立即返回。

`--until` 可用的條件：`done`、`error`、`finished`（`done`、`error` 或 PTY 結束）、`waiting`、`idle`（目前不在 busy，判斷沿用 `isBusyState`）、`exit`。條件判斷寫成純函式 `matchesWait(cond, view, after)`。

**等 `done` 時 worker 失敗**（例如額度用盡）：agent 進入 `error`，或 session 已結束，就立刻回 `failed` 並附上原因，不會一直等到逾時（`cannotFinish`）。`error` 只採用 ACP 回合錯誤與程式自己以 OSC 7501 回報的錯誤；畫面掃描推測的不算，免得啟動畫面上的「failed」字樣讓等待提早失敗。給了 `--after N` 時，N 之前就有的錯誤不算。想把錯誤當成正常結束時用 `finished`。

**ACP 呼叫者的狀態**：ACP pane 執行 `helm-ctl wait`（含 `--children`）期間視為工作中，即使回合已經結束（agent 把指令放到背景執行）。詳見 `acp-design.md` §5.1。

### 4.3 控制：`new`／`split`／`send`／`rename`／`focus`／`close`

- **預設不搶焦點。** 腳本不該把使用者正在看的畫面切走。`new`／`split` 預設不切換 active session，加 `--focus` 才切換。現有的 `newSession` 和 `splitPane` 都會順帶改變焦點，需要多加一個 `{ focus }` 選項。
- **`new` 的 workspace 規則和 UI 的新增 session 一致**：資料夾和 recipe 一樣以快照方式寫入新 session。`new` 算是「明確的新增 session」路徑，所以 recipe 的 `command` 會執行；有給 `--launcher` 時改跑 launcher（同 UI 的規則），加 `--no-recipe` 則完全不跑。`env` 一律套用。
- **`--cwd` 指到不存在的目錄時直接報錯**，不像還原流程那樣退回 `$HOME`。腳本應該明確失敗，而不是讓 agent 在錯的 repo 裡啟動。
- **`send`** 和 launcher 走同一條寫入路徑（`ptyWrite`）。`-` 表示從 stdin 讀入；`--enter` 在結尾補 `\r`；`--paste` 會用 bracketed paste（`ESC[200~ … ESC[201~`）包起來，讓多行文字送進 agent TUI 時不會一碰到換行就提前送出。
  文字與 Enter 分兩次寫入（`src/ctl/typeText.ts`），等終端機 0.4 秒沒有輸出才按 Enter，等待上限隨長度增加、最多 25 秒：Codex 會把緊接在貼上之後的 Enter 當成換行，訊息停在輸入框，而它讀貼上時會一直重繪。這段時間若跳出新的提示就不按 Enter，回 `invalid_state`（文字已打進去）。同一個 session 的多個 `send` 依序執行。很長的內容仍建議放在檔案裡。
- **`close @self`** 允許執行，但呼叫者會在收到回應之前就被結束，文件要寫清楚這一點。

### 4.4 審批：`approve`／`reject`

直接包裝既有的 `respondApproval`，所以 `markApprovalAnswered`、`clearNotifyDedupe` 等副作用和按 ApprovalPanel 完全一樣。前置條件全部不符就回錯誤，不會「盡量試試看」：

- target 必須處於 `waiting` 且 `kind = approval`。`question`／`plan` 回 `not_approval`，原因和 ApprovalPanel 不顯示 Approve 按鈕相同：一鍵回應會直接選中第一個選項。
- `--seq N`：每出現一個新的提示，`prompt.seq` 就加 1。如果腳本看到提示之後、送出核准之前提示已經換了，就回 `stale`。這可以避免「看到 A、核准了 B」的狀況。正式腳本都應該帶上 `--seq`。
- 被 profile 的 `states.ignore` 排除的提示（例如 Claude Code 的「trust this folder」）本來就不會變成 approval，所以 `approve` 不會碰到。

**影響範圍規則（界線 2 的實作）。** 每個 session 有一個執行期的集合 `influencedBy`，不持久化，只增不減：

- `new`／`split` 開出的子 session：`influencedBy(子) = {呼叫者} ∪ influencedBy(呼叫者)`
- `send` 送進 target：`influencedBy(target) ∪= {呼叫者} ∪ influencedBy(呼叫者)`

如果 `target = 呼叫者`，或 target ∈ `influencedBy(呼叫者)`，就拒絕 `approve`／`reject`；如果 target 有偵測到 agent，同樣拒絕 `send`。錯誤碼是 `self_influence`。

**`send` 進正在等回答的 session 視同審批**（2026-12-18 補上）：target 處於 `waiting` 時，送一個 Enter 就選中了選單的預設選項（Claude Code 是 Yes），等於核准。所以這時 `send` 除了控制開關，還要求「允許腳本回應審批」（否則回 `disabled`），並套用上面審批的 `self_influence` 規則（純 shell 也一樣，因為 waiting 本身就代表有 agent 在等）。殘留的競態：判斷用的是 Helm 此刻看到的狀態，選單剛畫出來、Helm 還沒偵測到 waiting 的那一瞬間送進去的 Enter 擋不到；有 OSC 7501 的 agent 狀態幾乎即時，這段空窗很短。這條規則能擋下以下繞路：

| 繞路方式 | 為什麼會被擋 |
|---|---|
| agent 在 A 的背景程序裡執行 `helm-ctl approve @self` | target = 呼叫者 |
| A 開出 C，再叫 C 去核准 A | `influencedBy(C) ∋ A` |
| A 對使用者原有的 session B 送 `helm-ctl approve A` | `send` 讓 `influencedBy(B) ∋ A` |

反方向是允許的：A 可以核准自己開出的 C。這是 orchestrator 管理 worker 的典型用法，而且必須由使用者自己打開審批開關（§5）才會生效。

**這條規則保證不到的事**：它只管透過 Helm 的路徑。agent 如果用 Helm 以外的方式繞過（例如直接修改 CLI 自己的權限設定），不在這份設計的範圍內。

### 4.5 稽核

每一次控制或審批動作都會寫進通知中心和 `events.jsonl`，例如：「`api` 透過 helm-ctl 核准了 `worker-2`：Bash: npm test」。這類紀錄**不發桌面通知**。

`send` 的紀錄**只記長度、不記內容**（例如「送出 42 個字元到 `worker-2`」）：腳本可能用 `send` 送出密碼或其他密鑰，而 `events.jsonl` 會長期留存。

`NotifyKind` 由 `NOTIFY_TOGGLE_KEYS` 窮舉檢查，新增 `script` 這個 kind 時編譯器會強制補上對應項目。這一項要對應到「永不發桌面通知」，不能沿用其他 kind 的預設值。

## 5. 設定

設定對話框新增「腳本控制」區塊：

| 開關 | 預設 | 效果 |
|---|---|---|
| 啟用 helm-ctl | 開 | 關閉後，新開的 PTY 不注入 token、不加 PATH（已在跑的 PTY 不受影響） |
| 允許腳本控制 session | **關** | `new`／`split`／`send`／`rename`／`focus`／`close` |
| 允許腳本回應審批 | **關** | `approve`／`reject`，以及對正在等回答（`waiting`）的 session `send`／`keys`（§4.4） |
| 允許腳本讀取終端輸出 | **關** | `read`、`wait --output`，只限子孫與 `--shared`（§12.4 ⑥） |

總開關以外的都在**收到請求時**由前端判斷，改了立即生效。被設定擋下時回錯誤碼 `disabled`，訊息會指出要去開哪一個開關。授權判斷寫成純函式 `authorize(cmd, caller, target, settings, influence)`。

## 6. 輸出與 exit code

| exit code | 意義 | 錯誤碼 |
|---|---|---|
| 0 | 成功；`wait` 等到條件成立 | |
| 1 | 其他錯誤 | `bad_request` 等 |
| 2 | 用法錯誤（參數不對） | |
| 3 | 找不到 session，或 target 有歧義 | `not_found`、`ambiguous`、`gone` |
| 4 | 被拒絕 | `disabled`、`self_influence`、`not_approval`、`stale` |
| 5 | `wait` 逾時 | `timeout` |
| 6 | 連不上 Helm：沒有 token（不在 Helm 終端機內）、Helm 已經關閉或前端沒有回應 | `unavailable`、`busy` |

沒有 `HELM_CTL_TOKEN` 時印出 `helm-ctl: must be run inside a Helm terminal`，並以 6 結束。

**給人看的輸出一律用英文**（用法說明、錯誤訊息、表格標題，以及 Rust 和前端回在 `error.message` 裡的文字）。Windows 的 PowerShell 擷取 stderr（`2>&1`、`>`）時會用 cp950 解碼，UTF-8 的中文會變成亂碼；實測時就是這樣壞掉的。`--json` 輸出另外把非 ASCII 字元跳脫成 `\uXXXX`，所以 title、路徑等資料仍可以是中文。

## 7. 程式結構

**Rust**

| 檔案 | 內容 |
|---|---|
| `src-tauri/src/ctl.rs`（新增） | token 對應表、等待中請求表（reqId → channel）、`ctl_reply` 指令、`/ctl` 的驗證和解析 |
| `src-tauri/src/hookserver.rs` | 依路徑把 `/ctl` 轉給 `ctl.rs`（交給另一條執行緒處理） |
| `src-tauri/src/pty.rs` | 產生並注入 `HELM_CTL_TOKEN`、PATH 加目錄、PTY 結束時註銷 token、保留 key |
| `src-tauri/src/lib.rs` | 註冊 `ctl_reply`、manage 對應表 |
| `src-tauri/ctl/`（新增 crate） | `helm-ctl`：參數解析（純函式，cargo 測試）、HTTP client、輸出格式 |
| `tauri.conf.json` | `bundle.externalBin`；外加建置腳本產生 Tauri 要求的 `helm-ctl-<target-triple>` 檔名，`tauri dev` 也要先建好這支 sidecar |

**前端**（純函式全部用 node 測試）

| 檔案 | 內容 |
|---|---|
| `src/ipc/ctl.ts` | 監聽 `ctl://request`、包裝 `ctlReply` |
| `src/ctl/protocol.ts` | 請求版本、指令和參數驗證 |
| `src/ctl/resolveTarget.ts` | §3 |
| `src/ctl/sessionView.ts` | `toPublicSession` 白名單 |
| `src/ctl/waitFor.ts` | `matchesWait` 和 `stateSeq`／`lastEntered` 的記帳規則 |
| `src/ctl/influence.ts` | `influencedBy` 的閉包更新 |
| `src/ctl/authorize.ts` | 等級、設定、影響範圍的判斷 |
| `src/ctl/handler.ts` | 副作用：呼叫 `actions.ts`、`ptyWrite`、`respondApproval`，寫稽核紀錄 |
| `src/commands/actions.ts` | `newSession`／`splitPane` 加上 `{ focus, cwd, title, recipe }` 選項 |
| `src/store/sessions.ts` | `setAgentState` 遞增 `stateSeq`、記錄 `lastEntered`；新提示遞增 `prompt.seq` |

`stateSeq`、`prompt.seq`、`influencedBy` 都是執行期資料，不寫進快照，理由和 `agentState` 不持久化相同。

**E2E**：`tests/e2e/test_ctl.py`，比照 `test_program_status.py` 用 PTY 替身，驗證「在 pane 裡執行 `helm-ctl` → 前端處理 → 回到 stdout」整條接線，以及 `self_influence` 確實擋得下來。

## 8. 分階段

| 階段 | 內容 | 完成時能驗證的事 |
|---|---|---|
| 1 | sidecar 打包和 PATH 注入、per-session token、`/ctl` 橋接、`list`／`get`／`workspaces`／`wait`、總開關 | 打包、身分辨識、長輪詢整條管線；三個平台都找得到 `helm-ctl` |
| 2 | `new`／`split`／`send`／`rename`／`focus`／`close`、`influencedBy`、稽核、控制開關 | 腳本開 worker 並等它完成 |
| 3 | `approve`／`reject`、`prompt.seq`、`self_influence` 審批規則、審批開關 | orchestrator 核准 worker；agent 無法核准自己 |

第一階段先把風險最高的部分做掉：sidecar 打包（Windows 和 macOS ad hoc 簽章）以及橋接的執行緒模型。後兩個階段主要是在前端增加指令。

## 9. v1 不做的事

- **外部程式呼叫。** 之後如果要做，可以把 token 寫進 app config 目錄的檔案（只有使用者本人可讀），再加一個設定開關。協定和指令都不用改。
- **事件訂閱串流。** `wait` 已經涵蓋「等某件事發生」這個最常見的需求。
- **讀取畫面或 scrollback（類似 tmux 的 `capture-pane`）。**（v2 以限定範圍的 `read` 實作，見 §12.4 ⑥） 很實用，但會讓任何 session 裡的 agent 讀到其他 session 的畫面，可能包含密鑰或其他專案的程式碼。基於同一個理由，§4.2 的白名單也排除了 `lastReply` 和 `note`。
- **具名按鍵**（例如 `C-c`、方向鍵；v2 已實作，見 §12.4 ⑤）。v1 的 `send` 只送原樣文字。
- **版面調整**（resize、zoom、調整群組）。

## 10. 已決定事項（2026-12-17）

1. **`send` 算使用者輸入**：呼叫 `ptyWrite` 時使用 `isUserInput = true`，等同使用者打字。實作時要確認它對「剛開的空 session」判斷（`initialSessionTracker`）沒有副作用。
2. **orchestrator 可以核准自己開出的子 session**（§4.4），不另加開關。只有在「允許腳本回應審批」打開時才會生效。子核准父、核准自己，一律禁止。
3. **sidecar 在 macOS 的簽章**留到第一階段實作時實測：`externalBin` 會不會一起被 ad hoc 簽章，以及 cask 移除 quarantine 時能不能涵蓋到它。有問題再回報決定。
4. **名稱定為 `helm-ctl`**。

## 11. 介面契約（實作依據）

三個部分（Rust 後端、`helm-ctl` CLI、前端）平行實作，彼此只透過本節約定的介面溝通。欄位名稱一律 camelCase。

### 11.1 PTY 環境變數

| 變數 | 來源 | 說明 |
|---|---|---|
| `HELM_EVENT_PORT` | 既有 | CLI 連線的 port（與 hook 共用 listener） |
| `HELM_CTL_TOKEN` | 新增 | 每個 PTY 一組，64 字元 hex；保留 key，recipe 不能覆寫 |
| `PATH` | 前置 | `current_exe()` 所在目錄存在 `helm-ctl`（Windows 為 `helm-ctl.exe`）時才前置 |

`SpawnOptions` 新增 `ctl?: boolean`（缺省視為 `true`）；`false` 時不產生 token、不注入 `HELM_CTL_TOKEN`、不前置 PATH。

### 11.2 HTTP

- `POST /ctl`，header `X-Helm-Ctl-Token: <token>`，body 為 JSON：`{ "v": 1, "cmd": "<指令>", "args": { ... } }`，上限 64 KB。
- 回應一律是 JSON：`{ "ok": true, "result": {...} }` 或 `{ "ok": false, "error": { "code": "...", "message": "..." } }`。CLI 只看 `error.code`，HTTP 狀態碼僅供參考。
- Rust 自己產生的錯誤：

| code | HTTP | 情況 |
|---|---|---|
| `unauthorized` | 401 | 缺 header 或 token 不符（不讀 body） |
| `bad_request` | 400 | body 過大、不是 JSON、`v != 1`、缺 `cmd` |
| `busy` | 503 | 等待中的請求已達 16 個 |
| `unavailable` | 503 | 前端在期限內沒有回覆 |

- 前端回覆期限：`wait` 為 `args.pollMs + 5000` 毫秒（`pollMs` 上限 60000），`send` 30000 毫秒（等終端機讀完文字才按 Enter），其他指令 5000 毫秒。

### 11.3 Rust ↔ 前端

- Rust emit `ctl://request`，payload：`{ "reqId": string, "caller": string, "cmd": string, "args": unknown }`。`caller` 是 token 對應的 session id。
- 前端呼叫 Tauri 指令 `ctl_reply`，參數 `{ reqId: string, response: object }`。`response` 是 11.2 的整個回應物件，Rust 原樣作為 HTTP body 回傳（`ok:true` → 200，`ok:false` → 200）。`reqId` 不存在（已逾時）時靜默忽略並回 `Ok(())`。

### 11.4 指令與參數

`target` 的寫法見 §3。所有欄位未標 `?` 者為必填。

| cmd | args | result |
|---|---|---|
| `list` | `{ workspace?: string }` | `{ sessions: PublicSession[] }` |
| `get` | `{ target }` | `{ session: PublicSession }` |
| `workspaces` | `{}` | `{ workspaces: { id, name, folder: string \| null }[] }` |
| `wait` | `{ target, until, after?: number, pollMs: number }` | `{ matched: boolean, session: PublicSession \| null, stateSeq: number }` |
| `new` | `{ workspace?: string, cwd?: string, launcher?: string, title?: string, recipe?: boolean, focus?: boolean }` | `{ id }` |
| `split` | `{ target, dir: "right" \| "down", launcher?: string, focus?: boolean }` | `{ id }` |
| `send` | `{ target, text, enter?: boolean, paste?: boolean }` | `{ id, stateSeq }`（`id` 為解析後的完整 session id；`stateSeq` 為寫入**前**的值） |
| `rename` | `{ target, title }` | `{}` |
| `focus` | `{ target }` | `{}` |
| `close` | `{ target }` | `{}` |
| `approve` / `reject` | `{ target, seq?: number }` | `{}` |

- `workspace` 參數可用 id 或完整名稱。`recipe` 缺省為 `true`，`focus` 缺省為 `false`。
- `until`：`done` | `error` | `finished` | `waiting` | `idle` | `exit`。`wait` 在 `pollMs` 內沒等到時回 `matched: false`（不是錯誤），CLI 帶同一個 `after` 續等。session 已不存在時：`until` 為 `exit`／`finished` 回 `matched: true, session: null`，其他回錯誤 `gone`。
- `PublicSession`：

```ts
interface PublicSession {
  id: string; title: string; active: boolean; restored: boolean;
  workspace: { id: string; name: string };
  cwd: string | null;
  agent: { id: string; label: string } | null;
  state: AgentState | null; stateSince: number | null; stateSeq: number;
  stalled: boolean;
  error: string | null; // ACP 上一輪以錯誤結束的原因，沒有時為 null
  prompt: { kind: "approval" | "question" | "plan"; text: string; seq: number } | null;
  usage: { cost: number | null; tokensIn: number | null; tokensOut: number | null; contextLeftPercent: number | null };
}
```

### 11.5 錯誤碼與 exit code

| code | exit | 產生者 |
|---|---|---|
| （成功） | 0 | |
| `bad_request`、`failed`（等 `done` 時 worker 出錯或結束）、其他未列出的 code | 1 | Rust／前端 |
| （CLI 參數錯誤） | 2 | CLI |
| `not_found`、`ambiguous`、`gone` | 3 | 前端 |
| `disabled`、`self_influence`、`not_approval`、`no_approval`、`stale`、`invalid_state` | 4 | 前端 |
| （`wait` 整體 `--timeout` 到期） | 5 | CLI |
| `unauthorized`、`busy`、`unavailable`、缺環境變數、連線失敗 | 6 | Rust／CLI |

`no_approval`：target 不在 waiting。`invalid_state`：例如 pane 太小無法分割。

### 11.6 CLI 語法

```
helm-ctl list [--workspace W] [--json]
helm-ctl get <target> [--json]
helm-ctl workspaces [--json]
helm-ctl wait <target> --until <cond> [--after N] [--timeout SEC] [--json]
helm-ctl new [--workspace W] [--cwd DIR] [--launcher ID] [--title T] [--no-recipe] [--focus] [--json]
helm-ctl split <target> (--right | --down) [--launcher ID] [--focus] [--json]
helm-ctl send <target> (<text> | -) [--enter] [--paste] [--wait <cond>] [--timeout SEC] [--json]
helm-ctl rename <target> <title>
helm-ctl focus <target>
helm-ctl close <target>
helm-ctl approve <target> [--seq N]
helm-ctl reject <target> [--seq N]
helm-ctl --help | --version
```

- `--timeout` 缺省為不限時；CLI 每次長輪詢用 `pollMs = min(剩餘時間, 30000)`。
- `send --wait <cond>`：以 `send` 回傳的 `id` 為 target、`stateSeq` 為 `after` 呼叫 `wait`（result 沒有 `id` 時退回原本的 target）。
- 錯誤訊息印到 stderr；`--json` 時成功印出 `result` 的 JSON，失敗印出 `error` 的 JSON 到 stderr。

### 11.7 設定 key（前端）

`ctlEnabled`（預設 `true`，傳給 `SpawnOptions.ctl`）、`ctlAllowControl`（預設 `false`）、`ctlAllowApproval`（預設 `false`）。

## 12. v2：管理背景 worker

> 狀態：P0（§12.3）與 P1（§12.4）已實作。本節不改變 §0 的三條界線。

### 12.1 動機

v1 讓腳本能「控制一個 session」；實際的 orchestrator 流程需要的是「管理一群 worker」。對照目前用 hc（herdr-core）跑的流程：

| 流程 | hc 終端機 | 用到的 hc 功能 |
|---|---|---|
| 平行實作切片 | 每條軌道一個 Claude Code 實作者 | `run --bg --parent` 帶第一句任務、`wait --children any`、`read`、`send`、`kill` 連帶結束 |
| 交叉審查 | 每條軌道一個 Codex 審查者 | 同上（Codex 以 `-a never` 執行，不會跳審批） |
| 開發環境 | `dev`（前後端 dev server） | `wait --output <就緒訊號>`、`keys q`／`ctrl+c`、`read` 查錯 |

hc 的弱點是 worker 跳出審批時使用者看不到，必須自己 `hc attach` 進去按；這正是 Helm 的強項（ApprovalPanel、workspace 徽章、桌面通知）。v2 的目標是讓前兩類 worker 改在 Helm 裡跑。

**不追求取代 hc 的部分**：hc 的終端機不綁任何 app，關掉之後下一個 session 還能接手；Helm 的 PTY 隨 app 結束。要補這點得做成常駐 daemon，成本與風險都不成比例，所以搬到 Helm 的 `dev`（P1）要接受關閉 Helm 時也會停。

### 12.2 背景 worker 不需要新機制

「平常不佔畫面、卡住時通知」用現有功能就做得到：

- `new` 預設不搶焦點（§4.3）。
- 使用者先建一個專用 workspace（例如 `背景`）並收合；腳本用 `new --workspace 背景`。
- 其他 workspace 的 waiting session 會在側欄標題顯示徽章，桌面通知是全域的，所以收合狀態下的審批仍然看得到。

因此 v2 **不新增** `--bg` 或隱藏 session 的概念。

### 12.3 P0：取代實作者與審查者

**① 穩定名稱 `--name`**

- `new`／`split` 可帶 `--name <名稱>`；名稱在存活的 session 中唯一，建立後不變，與標題無關（§3 不用標題指定的理由不受影響）。
- `<target>` 解析順序：完整 id → 名稱完全相符（分大小寫）→ id 唯一前綴。為了不和 id 前綴混淆，**只由十六進位字元與 `-` 組成、長度 4 以上的名稱在建立時拒絕**（`bad_name`）；UUID 含 `-`，所以 `3f2a-01` 這類名稱也要擋。
- 字元限 ASCII 英數與 `.`／`_`／`-`，以英數開頭，最長 64：名稱會出現在命令列與錯誤訊息裡，而給人看的錯誤訊息遇到非 ASCII 會被 CLI 換成通用訊息（§6）。
- 重名回 `name_taken`。名稱放進 `PublicSession.name`（沒有時為 `null`）。
- 名稱只在本次執行有效（§12.6）。session 關閉即釋放名稱；`wait` 仍可用已關閉 session 的名稱續等（同 §4.2 用 id 續等的規則）。

**② `new` 帶指令與第一句任務**

- `--command <指令>`：等同臨時的 launcher，走同一條寫入路徑，與 `--launcher` 互斥。
- `--prompt <文字>`／`--prompt-file <檔案>`：Helm 等 agent 就緒後才送出第一句。在 PTY 中用 bracketed paste 貼上，等終端機安靜後再按 Enter（同 §4.3 的 `send`）。在 ACP 中，等 adapter 完成 `session/new` 且窗格可接收輸入後送出 `session/prompt`。兩種路徑都支援 `wait --until prompted`。
- **`new` 請求不等 agent 就緒**（2026-12-18 決定）：Rust 給一般指令的回覆期限只有 5 秒（§11.2），agent 啟動常常更久；改成讓請求長時間占著等待名額也不划算。所以 `new` 立刻回傳，前端另外掛一個「送第一句」的工作，狀態放在 `PublicSession.firstMessage`（`pending` → `sent` 或 `expired`）。CLI 接著用 `wait <id> --until prompted` 長輪詢，最後輸出 `{ id, name, firstMessageSent }`。
- 在 PTY 中，就緒訊號是 OSC 7501 的 `state=idle`（`firstMessage.ts` 的 `isReadyForFirstMessage`）。例如 Claude Code 的「trust this folder」回報為 `blocked`，會等使用者處理後再送。Codex 的 PTY 模式若未回報 OSC 7501 會逾時，Codex ACP 則可以透過 `session/new` 就緒。
- 在 `--timeout`（缺省 120 秒，上限 30 分鐘）內沒等到就緒，或 session 先結束時為 `expired`，`firstMessageSent: false`。exit code 仍是 0（session 確實開好了），沒有 `--json` 時另在 stderr 印出提醒，由腳本決定要不要通知使用者。session 若在 CLI 查到結果前就關閉，第一句即使已送出也會回報 `false`，所以腳本不能只憑 `false` 就重送。
- `send` 的稽核規則同樣適用：只記長度，不記內容。

**③ 父子關係**

- `spawnedBy` 記錄直接建立者的 id，隨 session 一起還原（§12.6）。`new`／`split` 一律記錄呼叫者，不必另帶參數。主 agent 本身就在 Helm session 裡，所以**不需要 hc 那種空殼 hub**。
- 與 `influencedBy` 的差別：`influencedBy` 包含 `send` 過的對象，是審批界線用的；`spawnedBy` 只記建立關係，是管理與讀取權限用的（§12.4 ⑥）。
- `wait --children (--any | --all) --until <cond>`：等呼叫者的子 session（`waitFor.ts` 的 `evaluateChildren`）。
  - **範圍是第一次輪詢時的快照**：第一次輪詢不帶 `after`，前端以呼叫者此刻的子 session 為範圍，回傳各自的 `stateSeqs`；CLI 之後每次原樣帶回（`after: { [id]: seq }`），等待途中才開出來的子 session 不算。前端只採用 after 表裡確實是呼叫者開出來的 id。
  - 每個子 session「此刻符合，或在自己的基準 seq 之後進入過該狀態」就算符合：後者讓一閃即逝的狀態不會漏，前者讓第一次輪詢時已經 done 的子 session 在之後仍然算數（`--all` 才等得完）。
  - `--any`：任一個符合；`--all`：全部符合。回傳 `changed`（符合的存活子 session）與 `gone`（快照中已關閉的 id）。
  - 已關閉的子 session 只滿足 `finished`／`exit`。其他條件下，`--all` 有任一個關了、`--any` 全部都關了，就回 `gone`（再等也不可能成立）。等 `done` 時，出錯或結束的子 session 同樣處理，但回 `failed` 並列出名稱與原因：`--all` 有任一個就立刻回，`--any` 要全部都不可能才回。
  - 呼叫者沒有子 session 時回 `not_found`（exit 3），而不是立刻成立或等到逾時。
- `list --children`：只列呼叫者的子 session。
- `close <target> --tree`：連同子孫一起關閉，由葉往根關，呼叫者若在其中則最後關。走訪會穿過已關閉的中間節點。例如 A 開 B、B 開 C、B 先關掉，同一次執行期間仍能從 A 經由 B 找到 C。重啟後，A、C 都有還原才能沿這條路徑找到 C。回傳 `{ closed: string[] }`。

- **跑完自動關閉**：`new`／`split` 開出、帶啟動指令的 PTY session，在 PTY 以結束碼 0 結束時自動關閉（`lineage.ts` 的 `closesOnExit`），例如 `new --command "claude -p … ; exit"`。結束碼非 0 或不明時保留窗格，讓使用者看得到錯誤；使用者自己開的終端不受影響。指令沒有接 `; exit` 時 shell 還在，不會關閉。PowerShell 的 `cmd ; exit` 一律回 0，要保留失敗的窗格得寫 `exit $LASTEXITCODE`。等待中的 `wait --until finished`／`exit` 照樣成立。
  - 重啟後還原的終端一律不自動關閉：它的啟動指令是 Helm 自己的接續指令，不是 worker 的指令。
  - 限制：worker 自動關閉後，`close <它> --tree` 會回 `not_found`，它開出的子終端要逐一 `close`。
  - 限制：Windows 上以結束碼 259（`STILL_ACTIVE`）結束的程式，可能永遠不會被判定為已結束。

### 12.4 P1：取代開發環境（已實作，2026-12-29）

**④ `wait <target> --output <文字>`**

- 純文字比對（不是 regex），逐行比對，折行的長行會先接回一行。文字不可含換行或控制字元。
- **比對的是 xterm 的緩衝區，不是去除 ANSI 後的原始輸出**（原本規劃在 Rust 端做）：中文字被切在兩次讀取之間、ConPTY 以游標移動代替空格、清畫面與重繪，xterm 都已處理完。實作在 `src/ctl/terminalOutput.ts`。
- **起點是 `outputCursor`**：`new`、`split`、`send`、`keys` 與 `wait --output` 都會回傳，以 `--since` 帶入，指令送出後、開始等待前的輸出就不會漏掉。`new` 回的是 0，代表從緩衝區開頭算起。沒給 `--since` 時從開始等待那一刻算起。
  - 游標以 xterm marker 追蹤，回捲與 reflow 後仍指向同一處。畫面被清掉（`ESC[2J`、`ESC c`）時改從當時的畫面頂端算起。
  - 成立時回傳的游標在「比對到的那一行」之後，可以接著等下一段文字。
  - 每個終端機保留最近 100 個游標，更舊的或終端機重建前的回 `stale`。
- 程式結束而文字沒出現時立刻回 `failed`（exit 1），不等到逾時；最後一批輸出會先比對完。session 已關閉回 `gone`。
- 限制：只比對一般畫面，全螢幕程式（alternate screen）不適用。開始等待前就已被清掉或捲出回捲上限的文字比對不到。送出的指令本身會回顯在終端機，要等的文字不要和指令相同。

**⑤ 具名按鍵 `keys <target> <鍵...>`**

- 支援 `enter`、`esc`、`tab`、`up`／`down`／`left`／`right`、`ctrl+<字母>`、單一字元；其他鍵名回 `bad_request`。一次最多 64 個。
- `esc` 只能放在最後一個：實測 ConPTY 會把 `esc` 和緊接的鍵併成 Alt 組合鍵。
- 權限等級與 `send` 相同（控制），同樣受 `self_influence` 規則約束。稽核只記鍵數，不記鍵名。
- 對 `waiting` 的 target 送鍵，比照 `send` 要求審批開關並套用審批的 `self_influence` 規則（§4.4）：方向鍵加 Enter 可以選中任何選項。

**⑥ 有範圍的 `read <target> [--lines N]`**

- §9 不做讀取畫面，理由是「任何 session 的 agent 都能讀到其他 session」。這裡把範圍收窄到**呼叫者的子孫**（沿 `spawnedBy` 往下，`lineage.ts` 的 `isDescendant`），以及**開啟者以 `new --shared` 明確同意公開的 session**。讀不到使用者自己開的終端，也讀不到父或兄弟 session。`wait --output` 可以一再試探而拼出內容，所以套用同一條規則。
- `--shared` 是為了 dev 這類「A 開、B 接手」的終端。代價是 Helm 內所有拿得到 token 的 session 都能讀，包括使用者之後在裡面輸入的內容。它只在本次執行有效，不寫進快照。
- 另加設定 `ctlAllowRead`（預設 `false`）。`read` 每次執行都記進稽核（只記行數）；`wait --output` 不記，它不回傳內容，而長輪詢會讓紀錄洗版。
- `--lines` 缺省 100、上限 2000，回傳純文字。全螢幕程式讀到的是目前畫面。

**⑦ 公開結束狀態**：`PublicSession` 加 `exited` 與 `exitCode`（不明時為 `null`）。

**用 helm-ctl 跑 dev 要注意**

- `--command` 是打進 shell 執行的，程式結束後 shell 還在，`exited` 仍是 `false`。要讓 `exited`、`wait --output` 的提早失敗生效，指令後面接 `; exit $LASTEXITCODE`（PowerShell）或 `; exit`（POSIX shell）。
- 接了之後，以結束碼 0 結束的 session 會自動關閉（§12.3 ③）：正常停掉 dev 之後 `get dev` 回 `not_found`，掛掉的才會留下窗格與結束碼。

```sh
helm-ctl new --name dev --shared --cwd . --command 'pwsh -NoProfile -File run.ps1; exit $LASTEXITCODE'
helm-ctl wait dev --output "前後端啟動完成" --since 0 --timeout 240
cursor=$(helm-ctl keys dev r --json | jq .outputCursor)
helm-ctl wait dev --output "後端 PID" --since "$cursor" --timeout 60
```

### 12.4.1 派工：只等新消息（已實作，2026-12-29）

- **`--until` 可用逗號給多個條件**，任一成立就返回，例如 `--until finished,waiting`。單一 target、`--children` 與 `send --wait` 都適用。
- **`wait --children --any --since <cursor>`**：只看游標之後的變化。每次 `wait --children` 都回傳 `cursor`，下次帶回即可；第一次可以不帶（此刻已符合的也算）或帶 0。
  - 沒有 `--since` 時「此刻符合」也算成立，已經 done、正在等審查的 worker 會讓每次呼叫立刻返回，所以主控迴圈要帶它。
  - `cursor` 是所有 session 共用的遞增時間軸（`runtime.ts` 的 `tick`，每次狀態改變、結束或關閉加 1），所以一個數字就夠，游標之後才開的子 session 也算在內。它從啟動時的毫秒數起跳，Helm 重啟後舊游標仍可用。
  - 結束或關閉只回報一次；先結束、後來才關閉的不再回報。主控自己關掉的子 session 也會在 `gone` 回報一次。
  - 沒有新消息、而且已沒有執行中的子 session 時回 `gone`，不會永遠等下去。
  - 每次帶的 `--until` 要一致：游標會越過當次沒在等的變化。
  - 限制：worker 一直停在 `waiting`、只是換了另一個提示時不算新的變化。
- 只能搭配 `--any`；`prompted` 不是狀態變化，不能和 `--since` 併用。

### 12.5 介面契約增補

P0（已實作）：

| cmd | 新增 args | result |
|---|---|---|
| `new` | `name?`、`command?`（與 `launcher` 互斥）、`prompt?`、`promptTimeoutMs?`（只在有 `prompt` 時允許，上限 1800000） | `{ id, name: string \| null, firstMessage: "pending" \| null }` |
| `split` | `name?` | `{ id, name: string \| null }` |
| `list` | `children?: boolean`（缺省 `false`） | 不變 |
| `wait`（子 session） | `{ children: "any" \| "all", until, after?: Record<string, number>, pollMs }`，不帶 `target` | `{ matched, changed: PublicSession[], gone: string[], stateSeqs: Record<string, number> }` |
| `close` | `tree?: boolean`（缺省 `false`） | `{ closed: string[] }` |

- `until` 新增 `prompted`：`firstMessage` 不是 `pending`（沒有第一句工作的 session 立即成立）。
- `PublicSession` 加 `name: string | null`、`spawnedBy: string | null`、`firstMessage: "pending" | "sent" | "expired" | null`。
- 新錯誤碼：`name_taken`、`bad_name`（exit 1）。
- CLI 的 `new --prompt` 最後輸出 `{ id, name, firstMessageSent: boolean }`（沒給 prompt 時就是 `new` 的原始 result）。

P1（已實作）：

| cmd | 新增 args | result |
|---|---|---|
| `wait` | `until` 可為逗號分隔的多個條件 | 不變 |
| `wait`（子 session） | `since?: number`（只能搭配 `children: "any"`，與 `after` 互斥） | 加 `cursor: number`；帶 `since` 時沒有 `stateSeqs` |
| `wait`（輸出） | `{ target, output: string, since?: number, pollMs }`，不帶 `until`／`after` | `{ matched, session, stateSeq, outputCursor: number }` |
| `new` | `shared?: boolean`（缺省 `false`） | 加 `outputCursor` |
| `split`、`send` | 不變 | 加 `outputCursor: number \| null`（ACP 為 `null`） |
| `keys`（新） | `{ target, keys: string[] }` | `{ id, stateSeq, outputCursor }` |
| `read`（新） | `{ target, lines?: number }`（1～2000，缺省 100） | `{ id, text }` |

- `PublicSession` 加 `shared: boolean`、`exited: boolean`、`exitCode: number | null`。
- 新錯誤碼：`not_descendant`（exit 4，`read`／`wait --output` 的 target 既不是子孫也不是 shared）。`stale` 也用於失效的 `outputCursor`，`failed` 也用於等不到輸出就結束。
- 新設定 key：`ctlAllowRead`（預設 `false`）。

CLI 語法：

```
helm-ctl new [...] [--launcher ID | --command CMD] [--name N] [--prompt TEXT | --prompt-file F] [--timeout SEC] [--shared]
helm-ctl split <target> (--right | --down) [...] [--name N]
helm-ctl list [--workspace W] [--children] [--json]
helm-ctl wait <target> --until <cond>[,<cond>...] [--after N] [--timeout SEC]
helm-ctl wait <target> --output TEXT [--since CURSOR] [--timeout SEC]
helm-ctl wait --children (--any [--since CURSOR] | --all) --until <cond>[,<cond>...] [--timeout SEC]
helm-ctl close <target> [--tree]
helm-ctl keys <target> <key>...
helm-ctl read <target> [--lines N]
```

### 12.6 決定事項與待決定事項

1. **名稱不持久化**（已決定）：名稱供腳本在本次執行中指定 worker。即使 Helm 會自動接續關閉時仍在執行的 agent，保留舊名稱也會占用新一輪腳本要用的名稱，讓 `new`／`split` 遇到 `name_taken`。
2. **`spawnedBy` 隨 session 持久化**（已決定）：`sessions.json` 只保存連接存活 session 的建立關係，包含已關閉的中間節點。重啟後，`list --children`、`wait --children` 能認出還原的直接子 session，`close --tree` 也能找到還原的子孫。名稱、`firstMessage` 與 `influencedBy` 只在本次執行有效。
3. **審批開關的建議值**：§4.4 允許 orchestrator 核准自己開出的子 session。若使用者的流程規定「agent 不得替使用者按審批」，`ctlAllowApproval` 應維持關閉；文件要寫明這是使用者的選擇，不是 Helm 的限制。
4. **P1**（2026-12-29 決定）：實作，讓派工與開發環境都能搬離 hc。讀取範圍採「子孫 + 開啟者明確 `--shared`」。Helm 關閉時 dev 也會停，不做常駐 daemon。
