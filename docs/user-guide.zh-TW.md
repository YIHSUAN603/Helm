# Helm 使用手冊

[English](user-guide.md) | 繁體中文

[回到 README](../README.zh-TW.md) · [鍵盤快捷鍵](shortcuts.zh-TW.md)

- [安裝與更新](#安裝與更新)
- [開始使用](#開始使用)
- [整理終端](#整理終端)
- [分割畫面](#分割畫面)
- [掌握 agent 的進度](#掌握-agent-的進度)
- [Git 與 worktree](#git-與-worktree)
- [Agent 整合（選用）](#agent-整合選用)
- [手機操作（Telegram，選用）](#手機操作telegram選用)
- [腳本控制（helm-ctl）](#腳本控制helm-ctl)
- [設定](#設定)
- [新增其他 agent](#新增其他-agent)
- [資料與網路連線](#資料與網路連線)

## 安裝與更新

安裝指令與下載連結見 [README](../README.zh-TW.md#安裝)。

**macOS 的簽章**：Helm 使用 ad hoc 簽章，沒有經過 Apple 公證，因此 macOS 會顯示「Helm.app 已損毀」並拒絕開啟。Homebrew cask 會在安裝後移除隔離標記，也就是刻意略過 Gatekeeper 的檢查，所以 cask 同時固定了每個磁碟映像檔的 SHA-256。自行安裝 `.dmg` 或仍看到這個訊息時，請執行一次：

```sh
xattr -cr /Applications/Helm.app
```

**Windows**：安裝程式會在檔案總管加入 **Open with Helm** 選單。在 Windows 11，它可能位於「顯示其他選項」。

**更新**：Helm 每次啟動時檢查新版本，你可以從工具列的提示或 **設定 → 關於** 安裝。`brew upgrade` 預設不會更新 Helm；想改由 Homebrew 更新時，請執行 `brew upgrade --cask --greedy helm-terminal`。

**移除**：執行 `brew uninstall --cask helm-terminal`。加上 `--zap` 會一併刪除 `~/Library/Application Support/com.arieschao.helm`，其中包含你的 `agents.json`。

## 開始使用

1. 沒有可還原的工作區時，Helm 會開啟一個 shell。
2. 從 **＋ 終端** 的選單選擇 **Shell**、**Claude Code**、**Codex** 或自訂的啟動器。也可以直接在 shell 執行支援的 agent，Helm 會自動辨識。
3. 想使用對話介面時，選擇 **Claude Code (ACP)** 或 **Codex (ACP)**。請先分別安裝 `claude-agent-acp` 或 `codex-acp`，並確認它在 `PATH` 裡。
4. agent 要求核准時，Helm 會顯示審批面板。ACP 窗格也會在對話中列出 agent 提供的選項。

在終端機窗格可以搜尋內容，也可以拖入檔案來插入路徑。

### ACP 對話

- `Enter` 送出，`Shift+Enter` 換行。
- agent 工作時，`Enter` 會把訊息排入佇列，`Ctrl+Enter` 則取消本輪並立刻送出。
- `↑`／`↓` 叫回先前的提示。取消本輪後，該則提示會回到輸入框。
- `@` 提及檔案；在空白輸入框按 `!` 可以執行本機指令。
- agent 支援提示建議時，按 `Tab` 填入。可以在設定中關閉。

其餘按鍵見[快捷鍵表](shortcuts.zh-TW.md)。

## 整理終端

側欄上方是 **Space** 清單，下方是目前 Space 的終端。Space 維持你排定的順序，不會因 agent 狀態而移動。等待回應的終端會緊接著顯示在所屬 Space 下方，按一下就能切換過去。

`Ctrl+A g` 將焦點移到目前終端所在的列，再按 `←` 或 `h` 可移到 Space 清單。兩份清單都用 `↑`／`↓`、`Home`／`End` 移動，`Enter` 開啟。

### Space

- **新增空白 Space**：從 Space 旁的 **＋** 選擇。
- **開啟專案資料夾…**：在同一個選單，以選定的資料夾開啟 shell。再次開啟相同資料夾會沿用原本的 Space。
- **管理 Space**：從目前 Space 名稱旁的 **⋯** 重新命名、設定或清除資料夾、修改啟動設定，或刪除 Space。刪除時會關閉其中的終端；最後一個 Space 不能刪除。
- **排序**：拖曳 Space，或聚焦後按 `Shift+↑`／`Shift+↓`。

### 終端

- **排序**：在同一個分類內拖曳。
- **重新命名**：按兩下，或選取後按 `F2` 或 `r`；`Ctrl+A r` 在任何位置都能使用。清空名稱會恢復自動命名。
- **釘選**：選取後按 `p`，固定在清單最上方。
- **封存**：選取後按 `e`。終端會結束，之後可以從「已封存」接續。
- **關閉**：按 **×**，或選取後按 `Delete`／`Backspace`。

每個終端都有狀態燈，顯示思考中、執行中、等待審批、完成或錯誤；一般 shell 則顯示閒置、執行中或已結束。

### 重新啟動後還原

Helm 會記住 Space 的名稱與資料夾。在設定中開啟以下選項，可以還原更多內容：

- **還原終端與分割佈局**：重新開啟先前的終端。每個終端都會啟動新的 shell。
- **還原每個 pane 的畫面內容**：把儲存的輸出放回終端機歷史。

若 Helm 關閉時，支援的終端機 agent 仍在執行，Helm 會嘗試在原本的工作目錄接續對話。還原的 ACP 窗格會顯示 **啟動代理程式**，按下後以先前的設定開啟新對話。

找不到 Space 的資料夾時，路徑會加上刪除線，新的 shell 改從家目錄啟動。

## 分割畫面

終端預設占滿整個畫面。分割後，新舊終端會組成一個**分割群組**；切換到任一成員，就會顯示整組佈局。群組只剩一個終端時會自動解散。

| 操作 | 滑鼠 | 鍵盤 |
|---|---|---|
| 向右／向下分割 | 標題列的 ◫／⊟ | `Ctrl+A %`／`Ctrl+A "` |
| 關閉窗格 | 標題列的 **×** | `Ctrl+A x` |
| 調整大小 | 拖曳分隔線，按兩下恢復 50/50 | `Ctrl+A Ctrl+方向鍵` |
| 移動焦點 | 按一下窗格 | `Ctrl+A 方向鍵`；`Ctrl+A o` 切到下一個 |
| 放大／還原 | 標題列的 ⤢ | `Ctrl+A z` |

想在新窗格直接啟動 agent，請在分割按鈕上按右鍵，或使用命令面板（`Ctrl/⌘+Shift+P`）。

## 掌握 agent 的進度

- **審批面板**：目前 Space 有 agent 等你時自動出現，顯示 agent、終端與實際的要求。可以逐一批准或拒絕；有多個要求時也能全部處理。
- **無法一鍵核准時**：若 Helm 讀不到完整指令（例如 agent 摺疊了過長的內容），按鈕會改成前往終端機的連結，核准快捷鍵也只會帶你過去。若回應後同一個要求一再出現，請直接在終端機回答。
- **費用與 token**：工具列顯示目前終端的費用、輸入與輸出 token，以及整個 Space 的合計（Σ）。
- **通知中心**：按工具列的鈴鐺或 `Ctrl+A b`，查看近期的事件。

## Git 與 worktree

### Git 面板

按工具列的 **Git** 或 `Ctrl+A f` 開啟。面板會列出所選 worktree 的變更，包含你手動修改與未追蹤的檔案，並支援暫存、取消暫存、提交、切換分支、fast-forward 拉取與推送。agent 回報的檔案另外依終端分組。

- 選取檔案可開啟 diff，用 `[`／`]` 切換檔案，`Esc` 關閉。
- `Ctrl+A v` 開啟多檔審閱。
- `Ctrl+A l` 開啟目前 worktree 的 LazyGit；在 Git 面板按 `g`，則開啟所選 worktree 的 LazyGit。

### 用 worktree 平行開發

要讓多個 agent 同時修改同一個 repo，可以讓每個 agent 使用自己的分支與資料夾。從以下任一處開啟：

- **＋ 終端** 的 ▾ 選單：**在獨立分支開新終端（git worktree）…**
- Git 面板：**新增 Worktree…**
- 命令面板：**在新的 git worktree 中新增終端**

尚未提交的變更不會帶過去。Helm 不會安裝套件，也不會複製未追蹤的檔案。

關閉終端不會刪除 worktree，用完後請自行清理：

```bash
git worktree remove ../<repo>-<名稱>
git branch -d feature/<名稱>
```

## Agent 整合（選用）

Claude Code 2.1.351 與 Codex 0.179.0 起會主動回報工作中、等待核准與完成等狀態，不需要安裝任何東西。較舊的版本由 Helm 從畫面內容判斷。

**設定 → Agent 整合** 可以補上 agent 沒有主動回報的資訊：

| 整合 | 補上的資訊 | 設定方式 |
|---|---|---|
| Claude Code hooks | 變更檔案的完整路徑、你最後的提示、agent 最後的回覆、對話 ID，以及手機審批所需的完整工具輸入 | 按 **安裝**，寫入 `~/.claude/settings.json` |
| Claude Code statusline | 即時費用、剩餘 context 與方案用量 | 按 **安裝**；已有自訂 statusline 時需[手動整合](#整合現有的-statusline) |
| Codex hooks | 完整的審批提示、變更檔案、計畫進度、你的提示、最後的回覆與對話 ID | 把設定頁產生的項目合併到 `hooks.json`，再於 Codex 執行 `/hooks` 檢查並信任 |

有對話 ID 時，重新啟動後能接續同一段對話；沒有時，只能接續該資料夾最近的一段（`claude --continue` 或 `codex resume --last`）。在 Helm 以外的終端機，Claude Code hook 不會做任何事。

Codex 不再需要 OSC 9 桌面通知。若你已在 `config.toml` 開啟，Helm 仍會讀取。

### 整合現有的 statusline

Helm 不會改寫你自己的 statusline。設定頁顯示「已有自訂 statusline，請手動整合」時，請把以下內容加到指令開頭：

```sh
input=$(cat)
if [ -n "$HELM_EVENT_PORT" ] && [ -n "$HELM_SESSION_ID" ] && [ -n "$HELM_EVENT_TOKEN" ]; then
  printf '%s' "$input" | curl -s -m 2 -X POST \
    -H "X-Helm-Token: $HELM_EVENT_TOKEN" \
    "http://127.0.0.1:$HELM_EVENT_PORT/hook?session=$HELM_SESSION_ID&source=claude-code-statusline" \
    --data-binary @- >/dev/null 2>&1
fi
# …接著是你原本的 statusline，改讀 $input 而不是 stdin
```

- stdin 只能讀一次，後續請使用 `$input`。
- 原封不動轉送 JSON。Helm 會從中讀取費用、context 與方案用量。
- 保留 `source=claude-code-statusline`，Helm 靠它區分 statusline 與 hook 事件。
- 保留 `X-Helm-Token`，Helm 用它驗證請求。
- 保留 `-s -m 2` 與 `>/dev/null`。statusline 每次重繪都會執行，不能卡住或輸出多餘文字。

這些環境變數由 Helm 提供，所以同一份 statusline 在其他終端機也能正常使用。完成後請重新啟動 Claude Code。設定頁仍會顯示為自訂 statusline，這是正常的。

## 手機操作（Telegram，選用）

1. 在 Telegram 的 @BotFather 用 `/newbot` 建立 bot，再到 **設定 → 手機** 貼上 token、連接，並在手機開啟配對連結。
2. 在電腦上核對 Telegram 名稱與數字 ID，確認是你本人後再允許。
3. 在終端上按右鍵，選擇手機權限：

| 權限 | 可以做的事 |
|---|---|
| **只通知** | 接收事件 |
| **可操作** | 接收事件，並核准一次或拒絕 |
| **對話**（只限 ACP） | 包含「可操作」，並可傳送需求、回答提問 |

在 bot 的私人聊天傳送 `/status`，可列出已連接的終端。

**審批**：一般終端需要先安裝 [agent hooks](#agent-整合選用)，而且只有在完整指令與目前的審批畫面相符時，才能從手機核准。ACP 直接使用原始的權限要求。未使用「對話」權限時，其他提問請在電腦上回答。

**對話**：先關閉自動核准，再於私人聊天傳送需求。

- 有多個終端時，用編號按鈕或 `/use` 選擇。清單較長時，先翻到該終端所在的頁面，再輸入 `/use <編號>`。
- 回覆特定訊息，可以指定該訊息所屬的終端。
- agent 忙碌時，每個終端可以排入一則需求。
- `/stop` 會在確認後中斷目前的回合。
- 收到提問已結束的通知時，請先查看對話，再傳送新訊息。

> [!WARNING]
> 需求、回答、agent 回覆、指令與工具輸入都可能經過 Telegram，而 bot 聊天沒有端對端加密。Bot token 存在本機檔案中，以你的使用者身分執行的程式（包含 agent）都讀得到。請勿開啟含敏感內容的終端，密碼等機密只在電腦上輸入。

重新啟動 Helm 後，權限最多保留到「只通知」。換成另一個帳號配對時，會清除所有終端的權限。要移除配對與 token，請在手機設定中斷連接。

## 腳本控制（helm-ctl）

在 Helm 開啟的終端機裡，可以用 `helm-ctl` 查詢與操作其他終端，例如讓一個 agent 分派工作給其他 agent：

```sh
helm-ctl list
id=$(helm-ctl new --launcher claude-code --prompt "執行測試並修正失敗的項目")
helm-ctl wait "$id" --until done --timeout 1800
```

查詢指令預設可用。控制終端、讀取輸出與回應審批都預設關閉，請到 **設定** 的「腳本控制（helm-ctl）」分別開啟。agent 不能透過 `helm-ctl` 核准自己的要求。

完整的指令、權限與結束碼見[腳本控制設計](scripting-design.md)。

## 設定

從側欄底部的齒輪或 `Ctrl+A s` 開啟，變更會立即生效並保存。常用項目：

- **外觀**：10 種內建主題、自訂主題、字型、字級與游標樣式。
- **語言**：繁體中文或英文。
- **終端機預設值**：預設 shell 與工作目錄，留空則使用系統預設。
- **通知**：選擇要通知的事件與音效。
- **重啟還原**：終端、分割佈局與畫面內容。

## 新增其他 agent

### 終端機 agent

Helm 內建支援 Claude Code 與 Codex。要支援其他 CLI agent，或調整審批的判斷方式，請編輯 Helm 設定目錄中的 `agents.json`，描述如何辨識該工具與各種狀態，不需要修改程式。

### ACP agent

開啟 **＋ 終端 → ACP → 瀏覽 ACP Registry**，可以尋找並安裝支援的 npm 或 PyPI 套件。安裝使用 `npx`（隨 Node.js 提供）或 `uvx`（隨 uv 提供），安裝前會顯示完整的指令與環境變數。

為了安全，Registry 項目只能設定開關類的環境變數（例如停用自動更新）。帶有其他值，或會影響程式載入、下載與 TLS 驗證的項目（例如 `NODE_OPTIONS`、`UV_INDEX_URL` 或 proxy），只能手動設定。

安裝後的啟動器會留在 ACP 選單中，可以從 Registry 視窗移除。

要手動設定，請先依該 agent 的說明安裝，再把它的 stdio 指令加入 `agents.json` 的 `launchers`。外層的 `command` 留空，執行檔與參數寫在 `acp`。以 OpenCode 為例：

```json
{
  "launchers": [{
    "label": "OpenCode (ACP)",
    "command": "",
    "profileId": null,
    "acp": { "id": "opencode", "command": "opencode", "args": ["acp"] }
  }]
}
```

請保留檔案裡原有的項目，儲存後重新啟動 Helm。

## 資料與網路連線

Helm 沒有帳號，也沒有自己的伺服器，不含遙測、分析或當機回報。它在本機讀取終端機輸出與 ACP 訊息來判斷 agent 狀態。介面的內容安全政策（CSP）不允許連線到任何遠端主機，字型與素材也都內建在 app 中。

以下功能會使用網路：

- **檢查更新**：啟動時向 GitHub Releases 讀取一個版本檔。未經你同意不會下載或安裝。
- **ACP Registry**：你開啟時會載入線上清單，安裝時由 `npx` 或 `uvx` 下載套件。
- **Git**：拉取與推送會連到你設定的遠端。
- **手機操作**：啟用後會輪詢 Telegram Bot API，並傳送你所選終端的通知。
- **連結**：按下終端機或 ACP 對話中的網址時，會在系統瀏覽器開啟。

Agent hooks 與 `helm-ctl` 使用只綁定 `127.0.0.1` 的本機連線，port 在每次啟動時隨機選擇，區域網路上的其他裝置無法連入。

Claude Code、Codex 等 agent 會自行連線到各自的服務，並使用你在那些服務的帳號。Helm 不代理或轉送這些流量。
