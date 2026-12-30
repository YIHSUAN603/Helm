# Helm user guide

English | [繁體中文](user-guide.zh-TW.md)

[README](../README.md) · [Keyboard shortcuts](shortcuts.md)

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
