<div align="center">

<img src="src-tauri/icons/128x128@2x.png" alt="Helm icon" width="112">

# Helm

**A terminal for keeping track of AI coding agents**

Run Claude Code, Codex, and ACP agents side by side.<br>
See which agents are working, which need your approval, and which ran into an error.

[![Release](https://img.shields.io/github/v/release/YIHSUAN603/Helm?label=release)](https://github.com/YIHSUAN603/Helm/releases/latest)
[![CI](https://github.com/YIHSUAN603/Helm/actions/workflows/ci.yml/badge.svg)](https://github.com/YIHSUAN603/Helm/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

English | [繁體中文](README.zh-TW.md)

[Installing](#installing) · [Getting started](#getting-started) · [User guide](docs/user-guide.md) · [Keyboard shortcuts](docs/shortcuts.md) · [Changelog](CHANGELOG.md)

<img src="docs/images/overview.png" alt="Helm showing Spaces and terminals on the left, Claude Code and Codex side by side, and a pending approval in the lower right" width="900">

</div>

## Why Helm?

When you run several agents at once, it's easy to miss a prompt. One agent
might spend ten minutes waiting for permission while you review another's work.

Helm lets you keep using your usual shell and CLI tools. In one window, you
can check each agent's status, review pending commands, track costs, and see
which files changed.

Helm requires no account and collects no telemetry.

## Features

| Feature | What you can do |
|---|---|
| **Agent status** | Check the indicator on each terminal to see whether an agent is thinking, running a tool, waiting for approval, finished, or reporting an error. |
| **Approvals** | Approve or reject requests individually or in bulk from one panel. If Helm can't read the full command, it takes you to the terminal to review it before you decide. |
| **Notifications** | Get desktop alerts when an agent needs approval, finishes a turn, encounters an error, gets interrupted, or stops responding. Sound is optional. |
| **Splits and Spaces** | Split panes with tmux-style shortcuts and group terminals by project in Spaces. |
| **Parallel development** | Launch each agent in a separate Git worktree with its own branch and working directory. |
| **Code review and Git** | Review diffs across files, stage changes, commit, pull, push, or open LazyGit. |
| **ACP chat** | Chat directly with agents that support the [Agent Client Protocol](https://agentclientprotocol.com/) in a dedicated pane. |
| **Session restore** | Reopen terminals with their previous layout and screen contents. Helm also tries to resume agents that were running when you quit. |
| **Phone access** | Connect Telegram to receive notifications, approve commands, and send prompts from your phone. |
| **Scripting** | Use `helm-ctl` from a Helm terminal to inspect and control other terminals. |

## Installing

### macOS (Homebrew)

```sh
brew tap YIHSUAN603/tap
brew install --cask helm-terminal
```

The cask is called `helm-terminal` because Homebrew already uses `helm` for
Kubernetes Helm.

### Direct download

Choose the installer for your platform from the
[latest GitHub release](https://github.com/YIHSUAN603/Helm/releases/latest).

| Platform | File |
|---|---|
| macOS (Apple silicon) | `Helm_<version>_aarch64.dmg` |
| macOS (Intel) | `Helm_<version>_x64.dmg` |
| Windows (x64) | `Helm_<version>_x64-setup.exe` |
| Linux (x86_64) | `.AppImage`, `.deb`, or `.rpm` |

> [!NOTE]
> Apple hasn't notarized the macOS build. If macOS says “Helm.app is damaged”
> after you install the official `.dmg`, run `xattr -cr /Applications/Helm.app`.
> This clears the app's extended attributes, including the quarantine flag.
> The Homebrew cask removes the flag during installation.

Helm checks for updates at startup. You choose when to install them.

## Getting started

1. Install an agent CLI such as Claude Code or Codex and sign in to it.
2. Open Helm and run `claude` or `codex` in the terminal. You can also choose
   an agent from the ▾ menu next to **+ Terminal**. Helm detects it automatically.
3. Press `Ctrl+A`, then `%` to split the pane to the right. Start a second
   agent in the new pane.
4. When an agent asks for permission, review the command in the lower-right
   panel and select **Approve** or **Reject**.

For shortcuts that start with `Ctrl+A`, press and release `Ctrl+A` first,
then press the next key. Use Control even on macOS.

| Shortcut | Action |
|---|---|
| `Ctrl+A c` | Open a new terminal |
| `Ctrl+A %` / `Ctrl+A "` | Split right / down |
| `Ctrl+A y` / `Ctrl+A N` | Approve / reject the current session's request |
| `Ctrl+A f` | Open the Git panel |
| `Ctrl+A v` | Review changes |
| `Ctrl+A ?` | Show all shortcuts |
| `Ctrl+Shift+P` (`⌘⇧P` on macOS) | Open the Command Palette |

## Supported agents

| Agent | Terminal detection | ACP chat |
|---|---|---|
| Claude Code | Built in | Requires `claude-agent-acp` |
| Codex | Built in | Requires `codex-acp` |
| Other CLI agents | Define detection rules in `agents.json` | — |
| Other ACP agents | — | Install from the ACP Registry or configure in `agents.json` |

Automatic status reporting starts with Claude Code 2.1.351 and Codex
0.179.0. For older versions, Helm infers status from terminal output.
[Optional hooks](docs/user-guide.md#agent-integrations-optional) provide
additional details such as full file paths and conversation IDs.

## Privacy and network connections

Helm has no server of its own and collects no usage data or crash reports.
It reads terminal output and local ACP messages to track agent activity.
Optional agent hooks communicate over `127.0.0.1` on your machine.

Helm connects to external services during these activities.

- At startup, Helm checks GitHub Releases for updates.
- You browse or install agents from the ACP Registry.
- You pull from or push to a Git remote.
- You enable [phone access](docs/user-guide.md#phone-access-with-telegram-optional).
  Messages pass through Telegram and are **not end-to-end encrypted**.

Agent CLIs connect directly to their providers. Helm doesn't route that traffic.

## Documentation

| Guide | Topics |
|---|---|
| [User guide](docs/user-guide.md) | Features, workflows, and settings |
| [Keyboard shortcuts](docs/shortcuts.md) | Full shortcut reference |
| [Scripting](docs/scripting-design.md) (Traditional Chinese) | `helm-ctl` commands, permissions, and design |
| [ACP design](docs/acp-design.md) (Traditional Chinese) | Conversation panes and protocol details |
| [Changelog](CHANGELOG.md) | Changes in each release |

## Building from source

Helm uses Tauri 2, Rust, React 19, and TypeScript. You'll need
[Node.js](https://nodejs.org/) 22.x (at least 22.13) or 24+,
[stable Rust](https://www.rust-lang.org/tools/install), and the
[Tauri prerequisites for your platform](https://v2.tauri.app/start/prerequisites/).

```bash
git clone https://github.com/YIHSUAN603/Helm.git
cd Helm
npm install
npm run tauri dev     # Run the development app
npm run tauri build   # Package an installer
```

Run these checks before submitting changes.

```bash
npm run typecheck && npm run lint && npm test
cd src-tauri && cargo test --workspace
```

See [`CLAUDE.md`](CLAUDE.md) for the architecture and
[`docs/RELEASING.md`](docs/RELEASING.md) for the release process.

## Issues and contributions

[Report a bug or suggest a feature](https://github.com/YIHSUAN603/Helm/issues)
on GitHub. For bug reports, include your operating system, Helm version, and
the name and version of your agent CLI. Pull requests are welcome.

## License

[MIT](LICENSE)
