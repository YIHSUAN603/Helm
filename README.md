# Helm

A terminal that watches your AI coding agents for you.

## What Helm does

Helm is a desktop terminal app. Run an AI coding agent like Claude Code or
Codex in a shell, or open an ACP conversation with a compatible adapter.
Helm tracks what the agent is doing: thinking, running a tool, waiting
for your approval, done, or stuck on an error. Pending approvals, running
cost, and files an agent has changed are all surfaced in one place, so you
can run several agents side by side without babysitting each terminal
individually.

## Local data and network connections

Helm has no account, no sign-in, and no server of its own — there is nothing
to register for. Helm reads terminal output or local ACP messages to track
agent activity. There is no telemetry, no analytics, and no crash reporting.
Its own window is locked down by a content-security policy that permits no
remote host at all, and its fonts and assets are bundled rather than fetched
from a CDN.

Helm uses these network connections:

- **The update check** — at startup Helm asks GitHub Releases whether a newer
  version exists. That is one request for a small version file. It only
  checks: nothing is downloaded or installed until you say so (see
  [Installing](#installing)).
- **A loopback listener for agent hooks** — if you set up the optional
  [agent integrations](#agent-integrations-optional), Helm listens
  on `127.0.0.1` on a random port picked at startup, and the CLI's own hook
  processes POST their JSON to it. That traffic never leaves your machine and
  the listener is not reachable from your network.
- **[Phone access](#phone-access-with-telegram-optional)** — when enabled, Helm
  polls the Telegram Bot API and sends notifications for sessions you choose.
- **Git sync** — pulling and pushing run Git against the configured remote.
  Pushing sends commits to that remote.
- **Links you click** — clicking an `http`/`https` URL in terminal output or
  an ACP conversation opens it in your system browser.

The agent CLIs you run are a separate matter: Claude Code and Codex talk to
their own providers' APIs and need their own accounts. That is the CLI doing
exactly what it does in any terminal — Helm neither proxies nor relays it,
and adds nothing of its own on top.

## Installing

### macOS (Homebrew)

```sh
brew tap YIHSUAN603/tap
brew install --cask helm-terminal
```

`YIHSUAN603/tap` is the
[homebrew-tap](https://github.com/YIHSUAN603/homebrew-tap) repository. The cask
is called `helm-terminal` because homebrew/core already has an unrelated `helm`
formula (Kubernetes Helm).

macOS builds are signed ad hoc rather than notarized by Apple, so macOS would
otherwise refuse to open the app ("Helm.app is damaged"). The cask removes the
quarantine flag for you after installing — that deliberately steps around
Gatekeeper, which is why the cask also pins the SHA-256 of each disk image. If
you still see the dialog, run `xattr -cr /Applications/Helm.app` once.

Helm keeps itself up to date, so `brew upgrade` leaves it alone; use
`brew upgrade --cask --greedy helm-terminal` if you would rather Homebrew did
it. To remove it: `brew uninstall --cask helm-terminal`, or add `--zap` to also
delete `~/Library/Application Support/com.arieschao.helm` — which is where your
`agents.json` lives.

### Other platforms, or a direct download

Download the installer for your platform from the
[GitHub Releases page](https://github.com/YIHSUAN603/Helm/releases). If you
use Windows, choose the NSIS setup `.exe`; it installs the Explorer **Open with
Helm** menu (on Windows 11 it may appear under **Show more options**). If you
install the macOS `.dmg` yourself, clear the quarantine flag before first
launch: `xattr -cr /Applications/Helm.app`.

Helm checks for updates automatically every time it starts and lets you know
when a new version is available — you choose when to install it, either from
the prompt in the toolbar or from **Settings → About**.

What changed in each version is summarised in [CHANGELOG.md](CHANGELOG.md); the
full notes for any release live on its
[GitHub Releases](https://github.com/YIHSUAN603/Helm/releases) page.

Prefer to build it yourself? See [Building from source](#building-from-source)
below.

## Getting started

1. Helm opens with one shell when there is no saved workspace to restore.
2. Use the **+ Terminal** launcher menu in the current Space to choose
   **Shell**, **Claude Code**, **Codex**, or a custom launcher. You can also
   start a supported agent directly from a shell and Helm will detect it.
3. Choose **Claude Code (ACP)** or **Codex (ACP)** to open a conversation pane.
   Install `claude-agent-acp` or `codex-acp`, respectively, and make sure the
   adapter is on your `PATH`. Press `Enter` to send a message and
  `Shift+Enter` for a new line. Terminal search and dropping files to insert
   a path are available in shell panes. In ACP panes, `↑` / `↓` recall earlier
   prompts, cancelling a turn puts its prompt back in the input, and adapters
   that support prompt suggestions show one you can fill in with `Tab`
   (turn it off in Settings).
4. When an agent asks for approval, Helm shows the approval panel. ACP panes
   also show the options provided by the adapter in the conversation.

## Organizing sessions

The sidebar lists **Spaces** above the current Space's terminals, in the order
you arrange them; agent status never moves a Space. Terminals waiting for input
appear as rows directly beneath their Space. Select a waiting row to focus its
terminal, or select a Space to switch to it and continue browsing the sidebar. `Ctrl+A g` focuses
the current terminal's row; when the Space list is shown, press `←` or `h` there to reach it. In both lists,
`↑` / `↓` and `Home` / `End` move focus and `Enter` opens the focused item.
If the current Space has no terminals, `Ctrl+A g` goes to the Space list, or to
**+ Terminal** when that list is hidden.

- Choose **New empty Space** from the **+** beside Spaces, then use **Open first
  terminal** when you're ready to start working.
- Choose **Open project folder** from the same menu to open a shell in a folder.
  Opening that folder again reuses its Space.
- Use **⋯** beside the current Space name to rename it, set or clear its folder,
  change its startup settings, or delete it and close its terminals. Any Space,
  including the first one, can be deleted as long as another one remains.
- Use **+ Terminal** or its launcher menu to open another terminal in the current Space.
- **Reorder Spaces** — drag a Space up or down, or focus it and press
  `Shift+↑`/`Shift+↓` (`Shift+K`/`Shift+J`). The order is remembered.
- **Reorder sessions** — drag sessions within their category.
- **Rename a session** — double-click it, or select it and press `F2` or
  `r` (`Ctrl+A r` works from anywhere). Handy when three tabs are all
  running `claude`. Clear the name to go back to the automatic one the
  agent sets.
- **Close a session** — click its **×**, or select it and press
  `Delete`/`Backspace`.

Each session shows a status dot (thinking, running, awaiting approval, done,
error — or idle/running/exited for a plain shell). Switching back to a project
restores the last terminal you viewed there.

Helm remembers Space names and folders between launches. Enable **Restore
sessions and split layout** in Settings to reopen your sessions. Restored
terminal panes open a fresh shell, and **Restore each pane's screen contents**
replays saved output into the terminal history. If a supported terminal agent
was still running when Helm closed, Helm attempts to resume its conversation
in the original working directory. Restored ACP panes show **Start agent**,
which opens a new conversation with the saved launcher settings.

If a Space's folder is unavailable, Helm shows its path struck through and
starts new shells there in your home directory.

### Parallel work with git worktrees

Choose **New terminal on its own branch (git worktree)…** from the launcher menu (▾), **New worktree…** in the Git panel, or **New Session in git Worktree** in the command palette to start a terminal or ACP agent on its own branch and folder, so several agents can change one repository without stepping on each other. Uncommitted changes are not carried over, and Helm installs nothing and copies no untracked files.

Closing the session never deletes the worktree. Clean up yourself when you are done:

```bash
git worktree remove ../<repo>-<name>
git branch -d feature/<name>
```

## Split groups

Each session controls its own layout. A session normally fills the whole
screen; splitting it creates a new session next to it and the two form a
**split group** — switching to any member of the group shows the whole
group's layout, while sessions outside it still show fullscreen. When a
group is down to one pane it dissolves and that session goes back to
fullscreen.

- **Split a pane** — use the ◫ (split right) / ⊟ (split down) buttons on a
  pane's title bar, or `Ctrl+A %` (right) and `Ctrl+A "` (down), just like
  tmux. Right-click a split button (or use the Command Palette) to choose
  which agent to launch in the new pane instead of a plain shell.
- **Close a pane** — the **×** on its title bar, or `Ctrl+A x`.
- **Resize** — drag the divider between panes (double-click a divider to
  reset it to 50/50), or `Ctrl+A Ctrl+arrow` to resize the focused pane in
  small steps.
- **Move focus between panes** — `Ctrl+A arrow`, or `Ctrl+A o` to cycle to
  the next one.

## Keeping track of your agents

- **Approval panel** — pops up automatically whenever an agent in your
  current workspace is waiting on you. Shows the agent, the session, and
  its actual question, with Approve/Reject per session and Approve
  All/Reject All when more than one is waiting. When Helm cannot read the
  whole command (for example, the agent folded a long one), the buttons are
  replaced by a link to the terminal, and the approve shortcuts take you
  there instead of approving. If the same prompt keeps
  reappearing after you respond, Helm will tell you the automated
  keystrokes may not match that agent — reply directly in the terminal
  instead.
- **Cost and tokens** — the toolbar shows the active session's running cost
  and input/output token counts, plus a workspace-wide total (Σ).
- **Git panel** — click the Git button in the toolbar or press `Ctrl+A f`.
  The panel shows changes in the selected worktree, including manual edits
  and untracked files. Select a file to open its diff. Use `[` and `]` to
  step through files and `Esc` to close the diff. The panel supports staging,
  unstaging, committing, switching branches, fast-forward pulls, and pushes.
  Agent-reported files also appear in a separate section grouped by session.
- **LazyGit popup** — press `Ctrl+A l` to toggle LazyGit for the current worktree,
  or press `g` in the Git panel to open it for the selected worktree.

## Phone access with Telegram (optional)

1. Create a bot with `/newbot` in Telegram's @BotFather. In **Settings → Phone**,
   paste the token, connect, and open the pairing link on your phone.
2. Check the Telegram name and numeric ID on your computer before confirming.
3. Right-click a session and choose **Notify only**, **Can operate**, or
   **Chat** (ACP sessions only).
   Send `/status` in the bot's private chat to list connected sessions.

For shell sessions, install the [agent hooks](#agent-integrations-optional)
to enable actions. Helm offers one-time approval or rejection only when it can
match the full command to the current approval dialog. ACP uses the original
permission request. Outside **Chat**, answer other prompts on your computer.

With **Chat**, turn off automatic approval first. Send a request in the bot's
private chat. If several sessions are available, choose one with the numbered
buttons or `/use`. For a long list, go to the page showing the session
before entering `/use <number>`. Reply to a specific message to target its session. A busy
session can queue one request. Helm edits the progress message with the final
reply and elapsed time. Use `/stop` and confirm to interrupt the current turn.

Answer supported questions in Telegram. Enter passwords and other secrets
only on your computer. If you receive a notice that a question has ended,
check the conversation before sending another message.

**Privacy** — Telegram can receive requests, answers, agent replies,
commands and tool inputs. Bot chats
lack end-to-end encryption. The bot token lives in a local file readable by
programs running as your user, including agents. Leave sensitive sessions off.
Restarting Helm reduces access to notifications. Pairing a different account
clears all session grants. Disconnect in Phone settings to remove the pairing
and saved token.

## Agent integrations (optional)

Nothing needs installing for Helm to know what an agent is doing. Claude Code
(2.1.351 and later) and Codex (0.179.0 and later) report their own state —
working, waiting for approval, done — to the terminal, and Helm reads those
reports directly. Older versions fall back to reading what's on screen.

The integrations in Settings → **Agent integrations** are optional extras,
each adding information the agents don't report on their own:

- **Claude Code hooks** — click **Install**. This adds a small forwarding hook
  to `~/.claude/settings.json` that tells Helm which files changed (with full
  paths), your latest prompt and the agent's last reply for the session brief,
  and the conversation ID, so a restart resumes the exact conversation rather
  than the most recent one in that folder (`claude --continue`). Outside Helm
  the hook does nothing. The PermissionRequest hook also supplies the full
  tool input for phone approvals.
- **Claude Code statusline** — a separate opt-in install that reports live
  cost, remaining context, and plan usage. If you already have a custom
  statusline, Helm won't touch it — see below to wire it up by hand.
- **Codex hooks** — Settings generates a `hooks.json` snippet for the Helm
  events missing from your user configuration. Merge it into the file shown
  in Settings, then run `/hooks` in Codex to review and trust the entries.
  Hooks report the exact approval prompt, changed files, plan updates, your
  prompt, and the last reply. They also let Helm resume the exact
  conversation by ID. Without a captured ID, `codex resume --last` selects the
  most recent interactive conversation in the pane's working directory.

Codex's OSC 9 desktop notifications are no longer required. If you already
enabled them in `config.toml`, Helm still reads them.

### Integrating a statusline you already have

Helm never rewrites a statusline you wrote yourself, so if
`~/.claude/settings.json` already has a `statusLine`, Settings shows
*Custom statusline exists; integrate manually* instead of an Install
button. Add this forwarding to the start of your own command.

```sh
input=$(cat)
if [ -n "$HELM_EVENT_PORT" ] && [ -n "$HELM_SESSION_ID" ] && [ -n "$HELM_EVENT_TOKEN" ]; then
  printf '%s' "$input" | curl -s -m 2 -X POST \
    -H "X-Helm-Token: $HELM_EVENT_TOKEN" \
    "http://127.0.0.1:$HELM_EVENT_PORT/hook?session=$HELM_SESSION_ID&source=claude-code-statusline" \
    --data-binary @- >/dev/null 2>&1
fi
# ...your existing statusline, reading $input instead of stdin
```

- **Read stdin once.** `input=$(cat)` up front, then use `$input` for both
  the forwarding and your own formatting — a second `cat` gets nothing.
- **Forward the JSON unchanged.** Helm parses cost, context window and plan
  rate limits out of Claude Code's own payload; whatever you print for
  yourself is irrelevant to it.
- **Keep `source=claude-code-statusline` exactly.** Statusline payloads
  carry no event name, so that string is how Helm tells them apart from
  hook events.
- **Include `X-Helm-Token`.** Helm authenticates the request with the
  `HELM_EVENT_TOKEN` supplied to the terminal session.
- **Stay quiet and bounded.** `-s -m 2` and `>/dev/null` — this runs on
  every repaint, so it must not block, and anything it prints would land in
  your status line.

Helm supplies these environment variables to its shell sessions. The guard
skips forwarding when any of them is missing, so the same statusline can
run in other terminals.

Settings will keep reporting the statusline as custom rather than
installed — that check looks for Helm's own script path, not for the
forwarding. Restart your Claude Code sessions afterwards; the statusline
command is read at startup.

## Command Palette

Press `Ctrl/⌘+Shift+P` to open a searchable list of everything Helm can do
— split panes, start a session with a specific agent, toggle the theme,
approve/reject, open Settings, jump to a session, and more — each shown
with its keyboard shortcut. Type to filter, arrow keys plus Enter to run.

## Keyboard shortcuts

Helm uses **tmux-style prefix shortcuts**: press `Ctrl+A` (the prefix —
literally Ctrl, on every platform including macOS), then a second key. While
the prefix is active a hint panel lists every available key; press `Esc`
(or wait a moment) to cancel. An unknown second key is swallowed, never
typed into the terminal.

Because the shell itself uses Ctrl+A for "beginning of line", press
`Ctrl+A a` (or `Ctrl+A Ctrl+A`) to send a literal Ctrl+A through to the
terminal.

The same reference is available in the app at any time with `Ctrl+A ?` (or the
`?` button at the bottom of the sidebar). Both it and the tables below are
generated from the key tables in the source, so they cannot fall out of date.

<!-- shortcuts:start -->
<!-- Generated by scripts/gen-shortcut-docs.ts — edit the key tables, not this block. -->

### Global (Ctrl+A prefix)

Press Ctrl+A, then the second key. Esc or 3 seconds cancels; an unrecognised second key is swallowed and never reaches the terminal. Ctrl+A in a text field stays select-all.

| Key | Action |
| --- | --- |
| `%` | Split Right |
| `"` | Split Down |
| `x` | Close Pane |
| `o` | Focus: Next Pane |
| `z` | Zoom / Restore Pane |
| `← · → · ↑ · ↓` | Focus the pane in that direction |
| `Ctrl+←` | Shrink Pane |
| `Ctrl+→` | Widen Pane |
| `Ctrl+↑` | Shorten Pane |
| `Ctrl+↓` | Heighten Pane |
| `c` | New Session (shell) |
| `n` | Next Session |
| `p` | Previous Session |
| `u` | Jump to Next Terminal Needing Attention |
| `r` | Rename Session |
| `R` | Resume Agent Conversation |
| `j` | ACP: Jump to a Message You Sent |
| `1…9` | Switch to Session 1–9 |
| `g` | Focus Sidebar |
| `w` | New Workspace |
| `f` | Git Panel |
| `l` | Git: Open LazyGit |
| `v` | Review Changes (multi-file diff) |
| `d` | Toggle ACP terminal drawer |
| `e` | Toggle Sidebar |
| `b` | Notifications |
| `m` | Session brief |
| `h` | Approval Panel |
| `t` | Toggle Theme |
| `s` | Open Settings |
| `y` | Approve Current Session |
| `N` | Reject Current Session |
| `Ctrl+y` | Approve All (This Workspace) |
| `Ctrl+n` | Reject All (This Workspace) |
| `Tab` | Cycle Focus Region |
| `Shift+Tab` | Cycle Focus Region (Backward) |
| `i` | Back to Terminal |
| `/` | Find in Terminal or ACP Conversation |
| `[` | Copy Mode (ACP: Focus Transcript) |
| `:` | Command Palette |
| `?` | Keyboard Shortcuts |
| `a` | Send Ctrl+A to Terminal |

### Direct shortcuts

| Key | Action |
| --- | --- |
| `Ctrl+Shift+P` | Command Palette |
| `Ctrl+Shift+1` | Open Codex in a new terminal |
| `Ctrl+Shift+2` | Open Claude Code in a new terminal |

### Space and terminal lists

Use Ctrl+A g to reach the sidebar. Rename fields keep their text editing shortcuts.

| Key | Action |
| --- | --- |
| `↓ · ↑ · j · k` | Move up or down across the Space and terminal lists |
| `Home · End · g · G` | Jump to the first or last row of the focused list |
| `→ · l` | From the Space list, focus the selected Space’s active or first terminal row. In an empty Space, focus New Terminal. |
| `Shift+↑ · Shift+K` | Move the Space, or the terminal within its category, up |
| `Shift+↓ · Shift+J` | Move the Space, or the terminal within its category, down |
| `r · F2` | Rename |
| `c` | New terminal in this Space |
| `w` | New empty Space |
| `f` | Choose a folder and open a terminal |
| `m` | Open the Space menu |
| `v` | Cycle the filter (all / current Space / needs attention) |
| `p` | Pin or unpin the terminal (a split group moves as a whole) |
| `e` | Archive the terminal (ends its process; resume from Archived) |
| `Delete · Backspace · x` | Close the terminal or delete the Space (asks first) |
| `Esc` | Back to the terminal |
| `Enter · Space` | Select the focused Space, or open the focused terminal |
| `h · ←` | Return from the terminals to the Space list |

### Approval panel

Ctrl+A h expands and focuses the approval panel, or collapses it when focus is already inside. Keys act only on the focused request.

| Key | Action |
| --- | --- |
| `j · k · ↑ · ↓` | Move through a list or menu |
| `y` | Approve this request (opens the terminal when its content is incomplete) |
| `N` | Reject this request |
| `Enter` | Go to the terminal that asked |
| `Esc` | Back to the terminal |

### Copy mode

Press Ctrl+A [ in a terminal to scroll, select and open links. In an ACP pane it focuses the transcript instead: j/k/g/G scroll, Tab reaches its buttons, Esc returns to the composer.

| Key | Action |
| --- | --- |
| `h · ←` | Left one cell |
| `j · ↓` | Down one line |
| `k · ↑` | Up one line |
| `l · →` | Right one cell |
| `w` | Next word |
| `b` | Previous word |
| `0 · Home` | Start of line |
| `$ · End` | End of line |
| `Ctrl+u` | Up half a page |
| `Ctrl+d` | Down half a page |
| `PageUp` | Up one page |
| `PageDown` | Down one page |
| `g` | Top of the scrollback |
| `G` | Bottom |
| `v · Space` | Start or cancel a selection |
| `V` | Select whole lines |
| `y · Enter` | Copy and exit (the current line when nothing is selected) |
| `o` | Open the link on the cursor's line |
| `/` | Find; closing the find bar leaves the cursor on the match |
| `Esc · q` | Exit (Esc first cancels a selection) |

### Git panel

Ctrl+A f opens or focuses the Git panel. Letter keys do nothing inside the commit message or the drop-downs; Esc in the commit message returns to the file list, and Esc there closes the panel.

| Key | Action |
| --- | --- |
| `j · k · ↑ · ↓ · Home · End · G` | Move through a list or menu |
| `Enter · Space` | Activate the focused row |
| `s` | Stage the focused file |
| `u` | Unstage the focused file |
| `-` | Toggle staging for the focused file |
| `{` | Jump to the previous section |
| `}` | Jump to the next section |
| `c` | Focus the commit message |
| `w` | Focus the worktree picker |
| `b` | Focus the branch picker |
| `o` | Open the current worktree in a Space |
| `g` | Open LazyGit in the selected worktree |
| `p` | Pull the current branch (fast-forward only) |
| `P` | Push the current branch |
| `R · F5` | Refresh Git status |
| `⌘/Ctrl+Enter` | Commit from the commit message |
| `Enter` | Switch to the chosen branch from the branch picker |
| `Esc` | Return from the commit message to the file list |

### Diff viewer

| Key | Action |
| --- | --- |
| `j · ↓` | Scroll down one line |
| `k · ↑` | Scroll up one line |
| `PageDown · Space` | Scroll down one page |
| `PageUp` | Scroll up one page |
| `g · Home` | Scroll to the top |
| `G · End` | Scroll to the bottom |
| `n` | Jump to the next hunk |
| `p` | Jump to the previous hunk |
| `[` | Previous changed file |
| `]` | Next changed file |
| `s` | Stage the current file |
| `u` | Unstage the current file |
| `R` | Reload the diff |
| `a` | Show every line past the limit |
| `v` | Toggle unified / side-by-side |
| `Esc` | Close the panel or overlay, restoring focus |

### Review viewer

| Key | Action |
| --- | --- |
| `j · ↓` | Scroll down one line |
| `k · ↑` | Scroll up one line |
| `PageDown · Space` | Scroll down one page |
| `PageUp` | Scroll up one page |
| `g · Home` | Scroll to the top |
| `G · End` | Scroll to the bottom |
| `n` | Jump to the next hunk |
| `p` | Jump to the previous hunk |
| `[` | Previous file |
| `]` | Next file |
| `d` | Cycle the comparison range |
| `v` | Toggle unified / side-by-side |
| `b` | Show / hide the file tree |
| `m` | Mark / unmark as reviewed |
| `R` | Reload the diff |
| `a` | Show every line past the limit |
| `Esc` | Close the panel or overlay, restoring focus |

### Panels and overlays

| Key | Action |
| --- | --- |
| `Esc` | Close the panel or overlay, restoring focus |
| `Tab · Shift+Tab` | Move within a dialog (focus stays inside) |
| `Enter · Space` | Activate the focused row |
| `j · k · ↑ · ↓ · g · G` | Move through a list or menu |
| `Tab · ← → ↑ ↓ · Enter` | Focus a split divider, resize it, Enter resets to 50/50 |
| `ContextMenu · Shift+F10` | Open the launcher menu on a pane's split button |
| `h · l · ← · →` | Move between toolbar controls |
| `a` | Notification center: mark all as read |
| `?` | Open this reference (outside terminals and text fields) |
| `Enter · Esc` | Confirm / cancel a pending confirmation |

### ACP composer

| Key | Action |
| --- | --- |
| `Enter` | Send; while the agent works, queue it (one slot, replaced by the next) and send when the turn ends |
| `Ctrl+Enter` | Interject: cancel the turn, then send right away (same as Enter when idle) |
| `!` | In an empty input, enter local shell mode (Esc, or Backspace when empty, leaves) |
| `@` | Mention a file (fuzzy match; @path#20-45 for a line range) |
| `Ctrl+E` | Edit the draft in an external editor |
| `Shift+Tab` | Cycle agent modes (when there are two or more) |
| `F2` | Cycle recently used models |
| `Ctrl+F · ⌘F` | Find in the conversation |
| `Enter · Shift+Enter · Esc` | In the find bar: next, previous, close |
| `↑ · ↓` | Recall earlier prompts (from the first or last line of the input) |
| `Tab · →` | Fill in the suggested prompt when the input is empty |
| `PageUp · PageDown` | Scroll the conversation while the composer keeps focus |
| `1…9` | Pick that option while the approval card has focus (Ctrl+A i moves there) |
| `Esc · Ctrl+C` | Cancel the turn and put its prompt back in the input |

### Terminal

| Key | Action |
| --- | --- |
| `Shift+PageUp · Shift+PageDown` | Scroll the terminal history |
| `Ctrl+/` | Sends 0x1F, so <C-/> works in nvim and friends |
| `Ctrl+C` | Copies when there is a selection, otherwise interrupts |
| `Ctrl+A` | Arms the prefix; in a text field it stays select-all |

<!-- shortcuts:end -->

## Settings

Open Settings from the gear icon at the bottom of the sidebar. Everything
here applies immediately and is remembered for next time:

- **Theme** — 10 presets (Dark, Light, Solarized Dark, Nord, Dracula,
  Gruvbox Dark, One Dark, Tokyo Night, GitHub Dark, GitHub Light)
- **Language** — English or Traditional Chinese (繁體中文)
- **Font family** and **font size** (8–32)
- **Cursor style** (block, bar, underline) and **cursor blink**
- **Default shell** and **default working directory** for new sessions
  (leave blank to use your system's defaults)
- **Agent integrations** — one-click setup for the official Claude Code /
  Codex signals (see [Agent integrations](#agent-integrations-optional))
- Installed app version and current update status

## Supported agents & customization

Helm recognizes **Claude Code** and **Codex** out of the box. To add
support for another CLI agent (or customize how approvals are detected),
create or edit an `agents.json` file in Helm's config directory — no code
required, just describes how to recognize the tool and its states.

For ACP agents, open **+ Terminal → ACP → Browse ACP Registry**. Use the
list in Helm to find and install supported pinned npm or PyPI packages using
`npx` (included in Node.js) or `uvx` (included in uv). Helm shows the exact
command, including any environment variables the entry sets, before you install.
An entry may only set on/off flags (such as disabling auto-update); entries whose
variables carry other values, or touch how `npx`/`uvx` load code, download or verify
TLS (such as `NODE_OPTIONS`, `UV_INDEX_URL` or proxy settings), are listed for manual setup only.
The launcher stays in the ACP menu, and you can remove it from the Registry dialog. For a
manual or native installation, follow the agent's instructions and add its stdio command to the
`launchers` array in Helm's `agents.json`. Use an empty outer `command`
and place the executable and its arguments under `acp`. For example, if
OpenCode is installed:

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

Keep any existing entries in `agents.json`, then restart Helm and choose the
new launcher from the ACP submenu.

## Building from source

Prefer to run Helm from source, or contribute to it?

Use [Node.js](https://nodejs.org/) 22.13 or newer in the 22.x series (see
`.nvmrc`), or Node.js 24 or newer. You also need
[Rust](https://www.rust-lang.org/tools/install) (stable) and Tauri's
platform dependencies (see the
[Tauri prerequisites guide](https://v2.tauri.app/start/prerequisites/)).

```bash
npm install
npm run tauri dev     # run the app
npm run tauri build   # package an installer
```

See [`CLAUDE.md`](./CLAUDE.md) for the codebase architecture and
[`docs/RELEASING.md`](./docs/RELEASING.md) for the release process.

## License

MIT — see [`LICENSE`](./LICENSE).
