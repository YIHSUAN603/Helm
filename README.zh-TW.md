<div align="center">

<img src="src-tauri/icons/128x128@2x.png" alt="Helm 圖示" width="112">

# Helm

**幫你盯著 AI coding agent 的終端機**

同時執行多個 Claude Code、Codex 或 ACP agent，<br>
誰在工作、誰在等你核准、誰出錯了，一個視窗就看得到。

[![最新版本](https://img.shields.io/github/v/release/YIHSUAN603/Helm?label=release)](https://github.com/YIHSUAN603/Helm/releases/latest)
[![CI](https://github.com/YIHSUAN603/Helm/actions/workflows/ci.yml/badge.svg)](https://github.com/YIHSUAN603/Helm/actions/workflows/ci.yml)
[![授權：MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[English](README.md) | 繁體中文

[安裝](#安裝) · [快速開始](#快速開始) · [使用手冊](docs/user-guide.zh-TW.md) · [快捷鍵](docs/shortcuts.zh-TW.md) · [更新紀錄](CHANGELOG.md)

<img src="docs/images/overview.zh-TW.png" alt="Helm 主畫面：左側是 Space 與終端清單，中間並排 Claude Code 與 Codex，右下角顯示待核准的指令" width="900">

</div>

## 為什麼用 Helm

同時開好幾個 agent 時，最花時間的是輪流切換視窗，看哪一個停下來等你。Helm 仍然是一般的終端機，照常執行你的 shell 和 CLI，另外把每個 agent 的狀態、待核准的指令、費用和檔案變更集中顯示。

不需要註冊帳號，也沒有遙測。

## 特色

| | |
|---|---|
| **狀態一目了然** | 每個終端都有狀態燈：思考中、執行中、等待審批、完成、錯誤。 |
| **集中審批** | 待核准的指令集中在同一個面板，可以逐一或全部處理。讀不到完整指令時不提供一鍵核准，改為帶你回終端機確認。 |
| **通知** | 需要核准、回合完成、發生錯誤、工作中斷或長時間沒有回應時，發出桌面通知，也可以開啟音效。 |
| **分割與 Space** | tmux 風格的分割畫面與前綴鍵，並用 Space 依專案整理終端。 |
| **平行開發** | 在新的 git worktree 開啟 agent，多個 agent 各用自己的分支和資料夾。 |
| **審閱與 Git** | 查看多檔 diff、暫存、提交、拉取與推送，也可以直接開啟 LazyGit。 |
| **ACP 對話** | 除了終端機，也能用對話介面操作支援 [Agent Client Protocol](https://agentclientprotocol.com/) 的 agent。 |
| **重啟後還原** | 還原終端、分割佈局和畫面內容，並嘗試接續關閉時仍在執行的 agent。 |
| **手機操作** | 透過 Telegram 接收通知、核准指令或傳送需求（選用）。 |
| **腳本控制** | 在 Helm 的終端機裡用 `helm-ctl` 查詢與操作其他終端。 |

## 安裝

### macOS（Homebrew）

```sh
brew tap YIHSUAN603/tap
brew install --cask helm-terminal
```

Cask 名稱是 `helm-terminal`，因為 `helm` 已經是 Kubernetes Helm 的名稱。

### 直接下載

到 [GitHub Releases](https://github.com/YIHSUAN603/Helm/releases/latest) 下載安裝檔：

| 平台 | 檔案 |
|---|---|
| macOS（Apple 晶片） | `Helm_<版本>_aarch64.dmg` |
| macOS（Intel） | `Helm_<版本>_x64.dmg` |
| Windows（x64） | `Helm_<版本>_x64-setup.exe` |
| Linux（x86_64） | `.AppImage`、`.deb` 或 `.rpm` |

> [!NOTE]
> macOS 版沒有經過 Apple 公證。自行安裝 `.dmg` 後若顯示「Helm.app 已損毀」，請執行 `xattr -cr /Applications/Helm.app`。Homebrew 會在安裝時代為處理，原因見[使用手冊](docs/user-guide.zh-TW.md#安裝與更新)。

Helm 啟動時會檢查新版本，由你決定何時安裝。

## 快速開始

1. 先安裝你要用的 agent CLI，例如 Claude Code 或 Codex，並完成登入。
2. 開啟 Helm，在終端機直接執行 `claude` 或 `codex`，或從 **＋ 終端** 旁的 ▾ 選單選擇。Helm 會自動辨識 agent。
3. 按 `Ctrl+A %` 向右分割，再開一個 agent。
4. agent 需要核准時，在右下角的面板按 **批准** 或 **拒絕**。

常用按鍵（先按 `Ctrl+A`，再按第二個鍵）：

| 按鍵 | 動作 |
|---|---|
| `Ctrl+A c` | 新增終端 |
| `Ctrl+A %`／`Ctrl+A "` | 向右／向下分割 |
| `Ctrl+A y`／`Ctrl+A N` | 核准／拒絕目前終端的要求 |
| `Ctrl+A f` | Git 面板 |
| `Ctrl+A v` | 審閱變更 |
| `Ctrl+A ?` | 查看所有快捷鍵 |
| `Ctrl+Shift+P`（macOS 為 `⌘⇧P`） | 命令面板 |

## 支援的 agent

| Agent | 終端機 | ACP 對話 |
|---|---|---|
| Claude Code | 內建 | 需要 `claude-agent-acp` |
| Codex | 內建 | 需要 `codex-acp` |
| 其他 CLI agent | 在 `agents.json` 描述辨識方式 | — |
| 其他 ACP agent | — | 從 ACP Registry 安裝，或在 `agents.json` 設定 |

Claude Code 2.1.351 與 Codex 0.179.0 起會主動回報狀態，不需要額外設定；較舊的版本由 Helm 從畫面內容判斷。選用的 hooks 可以補上完整檔案路徑、對話 ID 等資訊，設定方式見 [Agent 整合](docs/user-guide.zh-TW.md#agent-整合選用)。

## 隱私與網路連線

Helm 沒有自己的伺服器，也不收集使用資料或當機報告。它只在這些情況連線：

- 啟動時向 GitHub Releases 檢查新版本。
- 你瀏覽或安裝 ACP Registry 裡的 agent。
- 你拉取或推送 Git 變更。
- 你啟用 Telegram 手機操作。訊息會經過 Telegram，而且沒有端對端加密。

Agent CLI 會自行連線到它們的服務，Helm 不經手這些流量。詳細說明見[使用手冊](docs/user-guide.zh-TW.md#資料與網路連線)。

## 文件

| 文件 | 內容 |
|---|---|
| [使用手冊](docs/user-guide.zh-TW.md) | 各項功能的操作與設定 |
| [鍵盤快捷鍵](docs/shortcuts.zh-TW.md) | 完整按鍵表 |
| [腳本控制](docs/scripting-design.md) | `helm-ctl` 的指令、權限與設計 |
| [ACP 設計](docs/acp-design.md) | ACP 窗格的行為與協定細節 |
| [更新紀錄](CHANGELOG.md) | 各版本的變更 |

## 從原始碼建置

需要 [Node.js](https://nodejs.org/) 22.13 以上的 22.x 版，或 24 以上；另外需要 [Rust](https://www.rust-lang.org/tools/install) stable 與 [Tauri 的平台相依套件](https://v2.tauri.app/start/prerequisites/)。

```bash
git clone https://github.com/YIHSUAN603/Helm.git
cd Helm
npm install
npm run tauri dev     # 執行開發版
npm run tauri build   # 打包安裝檔
```

提交變更前請執行：

```bash
npm run typecheck && npm run lint && npm test
cd src-tauri && cargo test --workspace
```

Helm 以 Tauri 2、Rust、React 19 和 TypeScript 開發。架構說明在 [`CLAUDE.md`](CLAUDE.md)，發版流程在 [`docs/RELEASING.md`](docs/RELEASING.md)。

## 回報問題與貢獻

歡迎到 [GitHub Issues](https://github.com/YIHSUAN603/Helm/issues) 回報問題或提出建議，也歡迎送出 Pull Request。回報時請附上作業系統、Helm 版本，以及 agent CLI 的名稱與版本。

## 授權

[MIT](LICENSE)
