# Changelog

All notable changes to Helm are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

This file was assembled from the published [GitHub Releases](https://github.com/YIHSUAN603/Helm/releases), which remain the canonical record -- each heading links back to its release, where the full notes and the download table for that version live.

## [0.31.0](https://github.com/YIHSUAN603/Helm/releases/tag/v0.31.0) - 2026-12-31

### Added

- Helm can now be used entirely from the keyboard.
- `Ctrl+A u` jumps to the next terminal that needs attention, in any Space.
- `Ctrl+A [` starts copy mode: move, select, copy and open links in a terminal. In an ACP pane it focuses the conversation.
- `Ctrl+A :` opens the command palette, and `?` opens the shortcut reference outside terminals and text fields.
- Approval panel: `j`/`k` to move, `y` to approve, `N` to reject. ACP approval cards accept `1`–`9`.
- Spaces can be renamed, deleted and managed from the sidebar with single keys.
- `PageUp`/`PageDown` scroll an ACP conversation from the input box.

### Changed

- `Ctrl+A x` asks before closing a running terminal.
- `Ctrl+A h` now moves focus to the approval panel first, and collapses it when pressed again.

### Fixed

- Shortcuts no longer act on terminals hidden behind an open dialog.
- Entering the approval panel no longer lands on **Approve all**.
- Keyboard focus is no longer lost after hiding the sidebar, closing a dialog or answering an approval.
- The startup settings dialog takes focus when no variables are set.

## [0.30.8](https://github.com/YIHSUAN603/Helm/releases/tag/v0.30.8) - 2026-12-30

### Added

- On macOS, hold Option and drag to select text while a program such as Claude Code is using the mouse, then press ⌘C to copy it.

### Changed

- The README, user guide and keyboard shortcut reference are now available in both English and Traditional Chinese.

### Fixed

- On macOS, text copied by a program in the terminal, such as a selection in Claude Code, now reaches the clipboard. Before, nothing was copied and no error was shown.
- Moving the mouse after selecting text no longer clears the selection while a program is tracking the mouse.

## [0.30.7](https://github.com/YIHSUAN603/Helm/releases/tag/v0.30.7) - 2026-12-29

### Performance

- Terminals that print a lot of output quickly put much less load on the app. Output that arrives within a few milliseconds is now delivered to the window together instead of in a separate message for every few bytes. Typing is not delayed.
- Long agent replies in ACP panes stream more smoothly. The formatted text is refreshed less often as the reply grows, and always catches up when it ends.
- The companion pet uses much less CPU while it stands still. The stars at night now twinkle in steps.
- Saving a terminal's screen no longer reads its whole scrollback.

### Fixed

- Pasting a large text while the program in the terminal is not reading input no longer freezes the whole app. Closing a terminal no longer briefly blocks the window either.

## [0.30.6](https://github.com/YIHSUAN603/Helm/releases/tag/v0.30.6) - 2026-12-29

### Fixed

- Version 0.30.5 was never published because its Apple silicon build could not be completed. This release includes all of its changes and has installers for every platform.

## [0.30.5](https://github.com/YIHSUAN603/Helm/releases/tag/v0.30.5) - 2026-12-29

### Changed

- `helm-ctl send --enter` now waits for the terminal to go quiet before it presses Enter, so it returns a little later, and longer texts take longer. If a new prompt appears in the meantime, Enter is not pressed and the command fails instead of answering the prompt.

### Fixed

- Messages sent to Codex with `helm-ctl send --enter` or `helm-ctl new --prompt` no longer stay in its input box without being submitted.
- Texts sent to the same terminal by several `helm-ctl send` commands at once no longer run together.
- An agent that has just started and is waiting for its first message, such as Codex, is no longer shown as done.

## [0.30.4](https://github.com/YIHSUAN603/Helm/releases/tag/v0.30.4) - 2026-12-29

### Added

- `helm-ctl read` prints the last lines of a terminal, and `helm-ctl wait --output TEXT` waits until text appears there. Both need the new **Allow scripts to read terminal output** setting, which is off by default.
- Scripts can read only terminals they created, directly or through another terminal, and terminals opened with `helm-ctl new --shared`. Terminals you open yourself can never be read.
- `helm-ctl keys` presses named keys in a terminal, such as `enter`, `esc`, the arrow keys or `ctrl+c`. It follows the same permissions as `send`.
- `helm-ctl wait --children --any --since CURSOR` reports only what changed after the previous call, so a worker you have already handled no longer makes it return immediately.
- `--until` accepts several conditions separated by commas and returns when any of them is met.
- `helm-ctl` JSON output for a session now includes `exited` and `exitCode`.

## [0.30.3](https://github.com/YIHSUAN603/Helm/releases/tag/v0.30.3) - 2026-12-29

### Added

- **New worktree…** in the Git panel creates a worktree starting from the one selected in the panel.

### Changed

- The new-terminal menu now lists ACP together with the other agents. The worktree entry moved below a divider and is now called **New terminal on its own branch (git worktree)…**.
- `helm-ctl wait --until done` now fails right away, with the reason when one is available, if the session exits or its agent reports an error (such as a usage limit), instead of waiting until it times out. Use `--until finished` to accept errors as well.
- `helm-ctl` JSON output for a session now includes `error`, the reason an ACP agent's last turn failed.

### Fixed

- An ACP agent now stays shown as running while it waits for other terminals with `helm-ctl wait`, or keeps working after its turn ends. It shows as done after 15 seconds of quiet.
- Approval requests an ACP agent makes while it continues working after its turn are now shown to you instead of being cancelled automatically.

## [0.30.2](https://github.com/YIHSUAN603/Helm/releases/tag/v0.30.2) - 2026-12-29

### Fixed

- Typing with an input method (such as Chinese) in a terminal now shows its own underline, highlighted selection and cursor while you compose, including in Claude Code and Codex.

## [0.30.1](https://github.com/YIHSUAN603/Helm/releases/tag/v0.30.1) - 2026-12-29

### Changed

- `Ctrl+A g` now focuses the current terminal's row in the sidebar. Press `←` or `h` there to reach the Space list. `Ctrl+A ←` from the leftmost pane does the same.

### Fixed

- Background images now show through ACP panes, including the message box and terminal drawer.
- Background dimming now starts at the intended 40% if you have never adjusted it. Existing backgrounds may look darker after updating; a value you set yourself, including 0%, is kept.

## [0.30.0](https://github.com/YIHSUAN603/Helm/releases/tag/v0.30.0) - 2026-12-28

### Added

- Connect your own Telegram bot in **Settings → Phone** to follow terminals from your phone. Nothing is sent until you turn it on for a terminal.
- Choose what each terminal allows: notifications only, approving or rejecting a single request, or chat (ACP terminals only).
- Chat with an ACP agent from Telegram: send a request, get the final reply with the number of changed files and elapsed time, answer supported questions, and stop the current turn with `/stop`.
- `/status` lists connected terminals and `/use` switches between them. Replying to a message sends your text to the terminal it came from.

### Changed

- One-click approval is offered only when Helm can read the complete command and Enter would select the first option. Otherwise Helm takes you to the terminal.

### Fixed

- Approval cards show the command again with Claude Code 2.1.358.
- Approval notifications keep shell pipe characters at the start and end of a line.

## [0.29.3](https://github.com/YIHSUAN603/Helm/releases/tag/v0.29.3) - 2026-12-27

### Added

- Worker terminals now appear indented beneath the terminal that opened them in the sidebar.
- Parent-child relationships created through `helm-ctl` are preserved across restarts.

### Fixed

- Worker terminals launched through `helm-ctl` with a startup command now close automatically on successful exit. Failed workers and those with an unknown exit status stay open for inspection.
- Restored terminals and newly restarted workers no longer risk being closed by an earlier process exiting.
- `helm-ctl new --prompt` now reports `firstMessageSent: false` when the terminal closes before receiving its first message.

## [0.29.2](https://github.com/YIHSUAN603/Helm/releases/tag/v0.29.2) - 2026-12-25

### Added

- Terminals that have been working or waiting for a minute or more show how long, such as `3m` or `2h`.
- Resize the Space list by dragging the divider below it, or with `↑` / `↓`. Double-click it to return to the automatic height.

### Changed

- The Attention filter now shows one list across all Spaces, grouped into waiting, errors, and finished work you have not viewed. The filter button shows the count.
- Each Space stays on a single line, with small badges for running, failed, and unviewed terminals.
- Pin, archive, and close buttons appear over the row on hover or focus without shortening the title, and sidebar buttons are easier to click.
- Status lights use different shapes by default. If you turned this off, it stays off.
- The Space list is hidden when there is only one Space.
- Helm now uses "Space" and "terminal" consistently across the interface.

### Fixed

- Opening the ACP message timeline (`Ctrl+A j`) no longer blanks the whole window on newer Chromium-based web views.
- Plan usage in the toolbar now updates from ACP panes, and Codex no longer shows outdated usage after reaching its limit.
- The Space list no longer changes height when Spaces are added or their state changes.
- Status lights now have names for screen readers.

## [0.29.1](https://github.com/YIHSUAN603/Helm/releases/tag/v0.29.1) - 2026-12-24

### Added

- ACP panes show a worker strip above the composer with running subagents and the sessions started from that pane with `helm-ctl`, including which ones are waiting.
- Recall earlier prompts in the ACP composer with `↑` / `↓`. Cancelling a turn puts your prompt back if the composer is empty.
- ACP agents that support it can suggest your next prompt. Press `Tab` or `→` to fill it in; it is never sent automatically. On by default, uses one extra model request per turn, and can be turned off in Settings.
- Reorder Spaces by dragging, or with `Shift+↑` / `Shift+↓`.
- Any Space can be deleted, including the default one, as long as one remains.

### Changed

- Spaces keep a fixed order instead of being grouped by agent state. Each row shows its own state.
- Claude subagents in ACP panes appear in the worker strip and inside their tool call instead of as separate cards.
- The terminal Helm opens on a fresh start no longer runs the Space's startup command. Its folder and environment variables still apply.

### Fixed

- ACP conversations keep following new output while the agent streams, and stop only when you scroll up.
- Dragging a terminal outside the list no longer changes its order after the list has been scrolled.
- The first click after a cancelled drag is no longer ignored.

## [0.29.0](https://github.com/YIHSUAN603/Helm/releases/tag/v0.29.0) - 2026-12-23

### Added

- Start a terminal or ACP agent in a new git worktree from the launcher menu or command palette, so several agents can work on one repository in parallel. Splits stay in the same worktree, and closing a session never deletes it.
- Review all changes in one multi-file viewer (`Ctrl+A v`) with a file tree, reviewed marks, and a choice of comparison: last agent turn (ACP), uncommitted changes, last commit, or against main.
- Toggle LazyGit in a popup with `Ctrl+A l`, or press `g` in the Git panel to open it for the selected worktree. LazyGit must be installed separately.
- Diffs can be shown side by side (`v`) and have syntax highlighting.
- Pin terminals to the top of the list, archive them to resume later, and filter the list to the current Space or to terminals that need attention.
- Choose a notification sound for each event type, from built-in sounds or your own wav, mp3 or ogg file. Sounds are off by default.
- ACP composer: queue a message while the agent works or interject with `Ctrl+Enter`, run local shell commands with `!`, mention files with `@`, paste images, drop files, and edit the draft in an external editor with `Ctrl+E`.
- ACP conversations: browse and resume the agent's earlier conversations, search with `Ctrl+F`, jump to a message you sent (`Ctrl+A j`), copy messages, export to Markdown, and clear with `/clear`.
- ACP panes show live command output, subagent cards, grouped tool calls, turn statistics, context compaction and agent notices, and highlight code blocks.
- Answer questions from ACP agents through forms or links in the pane.
- ACP panes gain a terminal drawer (`Ctrl+A d`), per-session auto-approve that resets on restart, stall detection, on/off agent options, and an in-memory traffic log for troubleshooting.

### Changed

- In the Git panel, `g` now opens LazyGit; use `Home` to jump to the top of the list.
- Restored terminals no longer show the button for viewing the previous history. The history is still replayed into the scrollback.

### Security

- Hook events are tied to the terminal that sent them, so a program in one terminal can no longer forge an approval prompt for another. Installed hooks keep working without reinstalling.
- Terminal programs can write to the clipboard (OSC 52) only from the focused terminal while Helm is in the foreground, up to 100 KB. A new setting turns this off entirely.
- Terminal hyperlinks (OSC 8) open only `http` and `https` addresses, in your browser.
- Removed an unused permission that covered reading files in the home folder.

## [0.28.4](https://github.com/YIHSUAN603/Helm/releases/tag/v0.28.4) - 2026-12-22

### Added

- Open Agent Client Protocol (ACP) sessions for Codex, Claude Code, and custom agents. The conversation pane renders Markdown and supports slash commands, file attachments, and controls for model, reasoning effort, and permissions where available.
- Switch agents in the same pane while keeping the working directory and transcript. Preview the conversation handoff before sending your next message.
- Browse the ACP Registry in Helm and install supported adapters at pinned versions.

### Changed

- Codex and Claude Code can report status through OSC 7501 on supported versions. Helm labels the remaining agent integrations as optional and removes the Codex OSC 9 setup prompt.

### Fixed

- Switching back to a Codex session that has yet to save a conversation opens a fresh session in the same pane and preserves the handoff.

## [0.28.3](https://github.com/YIHSUAN603/Helm/releases/tag/v0.28.3) - 2026-12-21

### Added

- `Ctrl+Shift+1` opens Codex and `Ctrl+Shift+2` opens Claude Code in a new terminal (`⇧⌘1` / `⇧⌘2` on macOS). Holding the keys down opens only one terminal.

### Changed

- Creating a local tracking branch from a remote branch in the Git panel no longer switches to it. Your current branch, staged changes and unstaged edits stay as they are; the branch picker selects the new branch so you can switch with **Switch branch** when you're ready.

## [0.28.2](https://github.com/YIHSUAN603/Helm/releases/tag/v0.28.2) - 2026-12-21

### Added

- The Git panel can fetch remote branches. The branch picker groups local and remote branches, and selecting a remote branch lets you create and switch to a local tracking branch.

### Changed

- The Worktree section now contains the action for opening a worktree in a Space. If a branch is already checked out in another worktree, the branch picker lets you view that worktree.

## [0.28.1](https://github.com/YIHSUAN603/Helm/releases/tag/v0.28.1) - 2026-12-21

### Fixed

- On Windows, console windows no longer flash on screen every few seconds. The Git panel's background refresh, which keeps running while the panel is closed, launched each `git` command in a visible console window.

## [0.28.0](https://github.com/YIHSUAN603/Helm/releases/tag/v0.28.0) - 2026-12-20

### Added

- The Git panel can pull and push the current branch. It shows how far the branch is ahead of or behind its upstream; **Pull** only fast-forwards and reports an error instead of merging or rebasing when the branch has diverged, and **Push** never forces — a branch without an upstream is published to `origin` (or the only remote) and starts tracking it. Use `p` / `P` in the panel or the command palette.

### Changed

- Restored terminals start a fresh shell right away, with the previous history replayed into the scrollback, replacing the read-only snapshot from 0.27.0. Terminals where an agent was still running when Helm closed resume it automatically with the CLI's own resume command (`claude --resume` / `codex resume`); terminals that had already returned to the shell just open the shell. The first restart after upgrading does not resume agents, because older saves don't record whether one was running.

## [0.27.0](https://github.com/YIHSUAN603/Helm/releases/tag/v0.27.0) - 2026-12-20

### Added

- The Git panel lets you pick a worktree, switch branches, stage or unstage individual files and commit, and it can be resized by dragging its edge. Changes now come from the Space's Git working tree, so manual edits and untracked files can also be opened as diffs.
- Every Git panel action works from the keyboard. `s` / `u` / `-` stage, unstage or toggle the focused file, `{` / `}` jump between sections, `c` / `w` / `b` focus the commit message, worktree and branch pickers, `o` opens the worktree in a Space, and `R` / `F5` refresh. `⌘/Ctrl+Enter` commits, and `Esc` steps back from the commit message to the file list, then closes the panel.
- The diff viewer is fully keyboard driven: scroll with `j` / `k`, `Space` / `PageUp` and `g` / `G`, jump between hunks with `n` / `p` and between files with `[` / `]`, and stage or unstage the current file with `s` / `u`.
- The command palette gains Git commands for refreshing, committing, choosing a worktree or branch, and opening a worktree in a Space.

### Changed

- Restored terminals now show a read-only snapshot of the previous screen, including full-screen agents and colors. Select **Open shell** to start a fresh shell there; nothing is run or resumed automatically.
- `Ctrl+A f` opens the Git panel, focuses it if it is already open, or closes it and returns to the terminal if it already has focus. Opening the panel focuses the first file.
- The status bar merges agent status into a cross-Space list of terminals, tucks usage details, update actions and the notification count into the toolbar, and hides the Git change count when there are no changes.
- Quitting from the app menu and installing an update now save your layout and screens first.

### Fixed

- Closing a diff returns focus to the file you were viewing instead of the top of the panel.
- Moving to another file with `[` / `]` after staging inside the diff no longer compares it against the wrong section.

## [0.26.1](https://github.com/YIHSUAN603/Helm/releases/tag/v0.26.1) - 2026-12-19

### Added

- The appearance settings include a terminal preview that shows your font, size and theme colors as you change them.
- Clearing the saved workspace now asks for confirmation first, and says so if some of the saved data could not be removed.

### Changed

- Settings are regrouped by purpose (terminal defaults, notifications, theme and colors, terminal text), and the Agent integrations section shows when status is still loading or unavailable, with the generated configuration behind **View configuration**.
- Keyboard navigation now runs across the Space list and the terminal list as one path. `↑` / `↓` (`k` / `j`) and `Home` / `End` (`g` / `G`) work the same in both, `→` / `l` moves from a Space to its active or first terminal (or to **New Terminal** in an empty Space), and `←` / `h` returns to the Space list. `Enter` selects the focused Space, toggles the Idle group, or opens the focused terminal.

### Fixed

- Settings content no longer overflows in a narrow window.

## [0.26.0](https://github.com/YIHSUAN603/Helm/releases/tag/v0.26.0) - 2026-12-19

### Added

- The sidebar now lists Spaces above the current Space's terminals, grouped into **Needs input**, **Running** and a collapsible **Idle** list. A Space appears once, in the first group that applies, so you can see which projects need you while working somewhere else. Select a waiting row to jump straight to that terminal, or select a Space to switch to it. `Ctrl+A g` focuses the Space list; `↑` / `↓`, `Home` / `End` and `Enter` navigate it.
- The **+** beside Spaces offers **New empty Space** and **Open project folder…**. An empty Space opens without a terminal until you choose **Open first terminal**. Opening a folder that already has a Space reuses it.
- Switching back to a Space returns you to the terminal you last viewed there.

### Changed

- "Workspaces" are now called "Spaces", and "sessions" are called "terminals" in the sidebar.
- Space settings (rename, folder, startup settings, delete) moved to the **⋯** menu beside the current Space's name, and **+ Terminal** opens a new terminal in the current Space.
- The terminal list groups terminals by what they run (Shell or the detected agent). Dragging and `Shift+↑` / `Shift+↓` reorder a terminal within its group.
- The per-workspace pending-approval badge is replaced by the **Needs input** group, which lists each waiting terminal and whether it needs an approval or an answer.

## [0.25.3](https://github.com/YIHSUAN603/Helm/releases/tag/v0.25.3) - 2026-12-18

### Added

- `helm-ctl` can now manage background workers. `new` and `split` accept `--name`, a stable name that scripts can use instead of the session id, and `list --children` lists only the sessions the calling script opened.
- `helm-ctl new` accepts `--command` to run a command in the new session, and `--prompt` / `--prompt-file` to send the agent its first message once it is ready for input. Use `wait --until prompted` to find out when that message was sent. Readiness comes from the OSC 7501 status report, so this currently works with Claude Code but not with Codex.
- `helm-ctl wait --children --any|--all` waits on the sessions a script opened, and `close --tree` closes a session together with every session it opened.

### Fixed

- The approval panel can now approve or reject prompts it cannot fully parse on screen, such as Claude Code's "Do you want to proceed?" dialog for MCP tools or with a title suffix like "(unsandboxed)". In that case the card shows the prompt reported by hooks or OSC 7501, as long as the approval menu is still on screen.
- Sending text with `helm-ctl send` to a session that is waiting for an answer now also requires "Allow scripts to answer approvals". Pressing Enter there picks the menu's default option, so before this fix, scripts allowed only to control sessions could also approve prompts.

## [0.25.2](https://github.com/YIHSUAN603/Helm/releases/tag/v0.25.2) - 2026-12-18

### Fixed

- Agent usage in the toolbar now follows the agent running in the session. When Codex starts in the same terminal after Claude Code exits, or the reverse, usage, the status light and approval detection switch to the new agent.
- A plain shell is no longer identified as Claude Code when its output mentions "anthropic" or "Claude Code", for example after running `cat package.json` in a project that uses the Anthropic SDK.

## [0.25.1](https://github.com/YIHSUAN603/Helm/releases/tag/v0.25.1) - 2026-12-17

### Added

- Helm now ships `helm-ctl`, a command-line tool for scripts running inside Helm. Scripts can list or open sessions, send input, wait for a session to reach a state, and respond to approval prompts, subject to Helm’s permissions.
- Desktop notifications can show actions for supported Codex and Claude Code prompts. If a prompt has expired, clicking its action opens the source terminal.
- The toolbar shows agent usage for the active session. Narrow windows retain access to pending approvals and usage, and the sidebar adds a persistent entry point for creating sessions.

### Fixed

- Codex sends completion notifications for fast turns and keeps asynchronous questions unread until reviewed.
- Split panes inherit the workspace recipe’s environment. Restarting a session with the same ID preserves the replacement terminal.
- Incomplete requests no longer stall hook event processing.

### Changed

- Settings tabs support keyboard navigation, and the `helm-ctl` architecture and scripting workflow are documented.

## [0.25.0](https://github.com/YIHSUAN603/Helm/releases/tag/v0.25.0) - 2026-12-17

### Added

- Claude Code status without hooks: Helm now answers the OSC 7501 Program Status probe, so Claude Code (2.1.351+) reports working, blocked and done directly. Approval prompts (with the exact "approve Bash: …" text) and finished turns surface without installing hooks. The startup "trust this folder" dialog is excluded so one-click approve can never pick its default "No, exit". Hooks and the statusline are still needed for changed files, cost, and plan usage.
- Codex async questions: questions Codex asks while it keeps working appear in the notification center without interrupting the session's working state, and MCP input requests are recognized as questions waiting for an answer.
- Codex integration setup: Settings now checks your notification filter and existing hook definitions, generates a `hooks.json` snippet only for the Helm events that are missing, and warns when hooks are disabled under `[features]` in your Codex config.

### Fixed

- Claude Code's status light no longer flickers between "tool" and "thinking" while a tool runs. The blinking `●` in front of the tool line used to be read as thinking on its blank frame.
- Claude Code 2.1.351's quarter-circle title spinner (`◐◑◒◓`) is now recognized as busy.

## [0.24.1](https://github.com/YIHSUAN603/Helm/releases/tag/v0.24.1) - 2026-11-11

### Fixed

- Codex plan usage: the toolbar now shows Codex's remaining 5-hour and weekly quota next to Claude Code's whenever a Codex session is open. It is read from the rate-limit events in Codex's own local session logs (`~/.codex/sessions`, honoring `CODEX_HOME`) and refreshed every 30 seconds; context-window usage is never shown in its place.
- Codex question detection: when Codex ends its turn with a question, the session now goes to waiting so it surfaces like an approval. Only lines above the input composer are considered, so text you are typing into the composer cannot trigger it.
- Plan usage tooltips now include the date when a reset is more than 24 hours away. Weekly quotas previously showed only the time (e.g. "resets 3:38 PM"), which read as today — or as a time already past.

## [0.24.0](https://github.com/YIHSUAN603/Helm/releases/tag/v0.24.0) - 2026-11-09

### Added

- "Done but not yet seen": a finished session now stays highlighted only until you have actually looked at it. A session counts as seen if its pane was on screen with the window focused when it finished, or later when you switch to it, close it, unzoom, or bring the window back into focus. Seen sessions drop to the idle status light and no longer count toward the fleet chip, fleet jumps or workspace roll-ups; the toolbar chip now reads "N to review".
- Workspace status lights: each workspace header in the sidebar shows a roll-up light for the sessions inside it (waiting > error > working > done and unseen).
- Shape-coded status lights: a new Settings → Appearance toggle, "Distinguish states by shape" (off by default), adds shapes on top of colors — triangle = waiting, cross = error, diamond = done and unseen, hollow circle = idle — so states can be told apart without relying on color.
- Pane zoom: `Ctrl+A z` or the ⤢ button on a pane's title bar temporarily enlarges one pane of a split group to fill the view, marked "zoomed". It restores automatically when focus moves to another session, or when you split or the group changes. Added to the native menu and the shortcut reference.

### Fixed

- Release: the auto-update manifest (`latest.json`) is now generated once after every platform has finished building, instead of being edited concurrently by each build job. Previously platforms could silently drop out of it (v0.23.1's listed Linux only), so those platforms were never offered the update.

## [0.23.1](https://github.com/YIHSUAN603/Helm/releases/tag/v0.23.1) - 2026-11-06

### Added

- Companion: after you hide the pet, it occasionally peeks up from the bottom edge of the toolbar when an agent turn finishes, shows only its head for a moment, then ducks back down. It is deliberately rare: not within 30 minutes of hiding it, a 15% chance per finished turn, a 2-hour cooldown, and at most twice per launch. It never appears while a session is waiting for approval or has errored, or under reduced motion; touching it with the cursor makes it duck away sooner without re-enabling the pet or adding affinity. It can be turned off in Settings → Companion ("Peek in now and then while hidden", on by default).

### Fixed

- Companion: the pet no longer jumps when the deck changes width (e.g. when fleet-status chips or the plan-usage meters appear or disappear in the toolbar). Its on-screen position is now preserved across the resize, and it then walks back to its spot as usual.

## [0.23.0](https://github.com/YIHSUAN603/Helm/releases/tag/v0.23.0) - 2026-11-04

### Added

- Companion: deck weather, an ambient layer behind the pet that reflects the whole fleet while the pet follows the active session. The sea is flat when nothing is running, swells higher the more agents are thinking or using tools, and turns choppy when any session has errored; the sky shows a setting sun at dusk (17–19h) and twinkling stars at night (19–5h). A long turn finishing draws a soft light arc, and a milestone sets off a few sparkles. While an approval is pending the sea freezes and dims so the pet's reminder is the only thing moving. It reads only the theme's `--accent` / `--fg` (never the status colors, never a background fill), so no theme's colors change; it is fainter on light themes and with a background image, hidden when the deck is narrower than 120px, static under reduced motion, and can be turned off in Settings → Companion ("Deck weather", on by default).
- Companion: stroke the pet by moving the cursor back and forth over it three times; it hops and shows a ♥ (3s cooldown, shares the daily affinity cap with clicks, ignored while an approval is pending).
- Companion: when a turn finishes after at least 5 minutes of actual agent work (thinking / tool use; time spent waiting for your approval does not count), the pet celebrates with a longer jump.

### Changed

- Companion: the pet now reacts mostly through actions instead of speech. Streaks, returning from idle, being poked, fleeing, getting back up, long approval waits, stalls and the launch greetings no longer show a bubble; clicking it always waves but only says something about one time in four. Speech is kept for the unlock introduction, the late-night "go to bed" nudge and occasional clicks, plus symbol bubbles (`!`, `z`, `♥`).

### Fixed

- Companion: one-off reactions (such as the wave after a click) no longer freeze on a single frame while the cursor rests on the pet. Since clicking always leaves the cursor there, the click wave never actually played before.

## [0.22.3](https://github.com/YIHSUAN603/Helm/releases/tag/v0.22.3) - 2026-11-04

### Changed

- Companion: the pet now stays in place while an agent is working or waiting for approval. Thinking and tool use share one in-place animation, so the frequent switches between them no longer send it pacing back and forth across the deck; after a minute of waiting for approval it waves at you instead of running laps. It only wanders off its spot when you have been idle (a slow stroll), or when entering and leaving.

## [0.22.2](https://github.com/YIHSUAN603/Helm/releases/tag/v0.22.2) - 2026-10-29

### Fixed

- Companion: answering a prompt now counts toward unlocking the pet. Answers given through Helm's approval panel buttons, `Ctrl+A y` / `Ctrl+A N`, or approve/reject-all were never counted, nor were terminal answers after which the agent stopped right away, so the answered-prompt count could stay at 0 indefinitely. Counts from before this version are not backfilled.

## [0.22.1](https://github.com/YIHSUAN603/Helm/releases/tag/v0.22.1) - 2026-10-28

### Fixed

- Companion: the pet no longer teleports when it switches actions (e.g. between thinking and tool use). It now walks back to its spot or starts pacing from where it stands, and speed changes no longer make it skip frames. One-off reactions (waving, jumping) play in place.

## [0.22.0](https://github.com/YIHSUAN603/Helm/releases/tag/v0.22.0) - 2026-10-28

### Added

- Companion: a hidden toolbar pet that reacts to your agents. It unlocks after you have answered 30 prompts or agents have completed 20 turns, and stays completely invisible before then. It plays animations matching the agent state (thinking, tool use, done, error, stalled), and a pending approval takes priority over every other reaction so it doesn't go unnoticed. Interaction is mouse-only (click, double-click, drag, right-click menu, head-tracking the cursor) and never captures a key. Affinity, levels, dialogue and a voyage log are saved in `companion.json` in the app data dir.
- The built-in pet is a seagull in a sailor hat. A new Companion tab in Settings (shown only once unlocked) lets you import your own WebP / PNG pets in the same format Codex uses (`pet.json` + 8×9 sprite sheet), plus an extended variant with two extra rows of turn directions.

## [0.21.2](https://github.com/YIHSUAN603/Helm/releases/tag/v0.21.2) - 2026-10-27

### Fixed

- Windows: hook content containing non-ASCII text (e.g. Chinese in the brief card's last reply or task list) no longer arrives garbled. The PowerShell forwarder scripts now read stdin as UTF-8 instead of the system's OEM code page (cp950 on Traditional Chinese Windows). Installed scripts are updated automatically on the next launch, so no reinstall is needed.

## [0.21.1](https://github.com/YIHSUAN603/Helm/releases/tag/v0.21.1) - 2026-10-26

### Fixed

- macOS: after installing an update, Helm now quits and relaunches itself into the new version instead of leaving the old process running until you quit it by hand. The session snapshot and scrollback are flushed first. v0.21.0 itself lacks this fix, so the update to 0.21.1 still needs one manual restart.
- Light themes: status colors (pending-approval header, status dots, Approve/Reject buttons, notification icons, diff and changed-file badges) now use saturated colors with enough contrast instead of the dark theme's pastels. Custom light themes get the same treatment.
- The toolbar no longer wraps or overlaps at narrow widths: it hides the agent name first, then the meter bars and session count, then the usage block.
- The notification center and changed-files panel can now be closed with `Esc` right after opening them from the toolbar, and by clicking anywhere outside. The changed-files panel stays open while its diff viewer is shown, and focuses the first file when opened.
- Workspace names in the sidebar are no longer cut down to a few characters (e.g. "WORKS…CE 1"): the header's hover-only buttons no longer take up space until you hover.

## [0.21.0](https://github.com/YIHSUAN603/Helm/releases/tag/v0.21.0) - 2026-10-22

### Added

- Session brief card: when you return to a session after more than 60 seconds away and something happened meanwhile, a card in the pane's top-right corner shows its state and how long it has been in it, any pending prompt, the session goal (your last submitted prompt, via the new `UserPromptSubmit` hook), and what happened while you were away (tool calls, files, notifications). Typing dismisses it and goes to the terminal as usual; `Esc` closes it without reaching the agent; `Ctrl+A m` toggles it. A master switch lives in Settings.
- The brief card also shows task progress (Claude Code `TaskCreate` / `TaskUpdate`, legacy `TodoWrite`, Codex `update_plan`), the agent's last reply, an editable note, and can be pinned as a one-line summary in the pane corner. Goal, tasks, note and pin state are saved in `sessions.json`.
- Hovering a session in the sidebar for 450ms (or moving to it with `j`/`k` / arrow keys) shows a summary card with its full title, agent and state, pending prompt, goal, progress and note.

### Changed

- The sidebar session row's native tooltip was removed; its content now lives in the summary card.
- Existing hook installs must be reinstalled from Settings → Agent integrations to send `UserPromptSubmit`; for Codex, re-paste the `hooks.json` snippet and trust it via `/hooks`.

### Fixed

- `npm run docs:shortcuts` and the shortcut-docs test now keep README's existing line endings, so they no longer fail or mix line endings on a Windows CRLF checkout.

## [0.20.7](https://github.com/YIHSUAN603/Helm/releases/tag/v0.20.7) - 2026-10-19

### Added

- Codex hooks integration: Settings → Agent integrations generates the Codex `hooks.json` snippet and detects whether it is installed (in `hooks.json` or `config.toml`'s `[hooks]`). Approval prompts, turn completion and changed files now arrive from Codex directly instead of being inferred from the screen.
- Codex sessions can be resumed (`codex resume <id>` / `--last`), and Codex approvals now take a single `y` keypress.
- Changed files for Codex `apply_patch` edits are read from the patch headers, and the approval prompt lists the file paths being changed.

### Changed

- Hook events must now carry a random token generated each time Helm starts. Events without it are dropped before their body is read, so other local processes and web pages can no longer inject fake agent events. Installed Helm forwarder scripts are updated automatically at startup. An older Unix inline hook command without the token shows as not installed until you reinstall it.

### Fixed

- The status light no longer stays on the green "done" color while Codex or Claude Code is thinking. Their spinner redraws every ~100ms, which kept postponing the screen scan for the whole turn. Scans now have a maximum wait (500ms for visible panes, 2000ms for hidden ones).
- Codex no longer goes back to "thinking" after a turn ends because the word "reasoning" appeared in the intro text or your prompt. Detection now keys only on "esc to interrupt".
- Hook events sent through Windows PowerShell 5.1 are accepted even when it adds a BOM, and Helm's `.ps1` scripts are always written with CRLF line endings.

### Validation

- Added regression tests for Codex hook event normalization, resume commands, the scan scheduler's maximum wait, and Codex state patterns.
- Tested live against Codex 0.163.0: hooks run on Windows, the token is delivered, a single `y` approves, and a missing session is reported. The two-turn status-light fix was verified by replaying captured output through a headless xterm.

## [0.20.6](https://github.com/YIHSUAN603/Helm/releases/tag/v0.20.6) - 2026-10-19

### Added

- Terminal diagnostics in Settings → About shows up to 50 unexpected PTY errors from the current app run, with repeat counts and a Clear button.

### Changed

- Selecting a workspace folder replaces its unused initial session only after the new terminal starts successfully. Sessions already used are kept.

### Fixed

- Codex approval prompts clear after a response, preventing stale prompts and repeated actions.
- Untracked-file diff previews limit reads before generating patches, preserve truncation indicators, and report read failures.

### Validation

- Added regression tests for bounded file reads and terminal diagnostics.
- TypeScript, ESLint, frontend build, Rust diff tests and Clippy passed.
- Workspace-folder interaction checks and diagnostic UI checks passed.

## [0.20.5](https://github.com/YIHSUAN603/Helm/releases/tag/v0.20.5) - 2026-09-10

### Fixed

- Restoring a pane no longer wipes its saved history. Since 0.20.3 the new shell's first prompt line landed after the replayed history, so the next snapshot was written with only that line and every restart lost the previous session's output. Snapshots now carry the replayed history forward and append the new output after it, within the existing 1000-line cap.

### Validation

- Added 4 regression checks for the snapshot merge, and reproduced the loss against 0.20.4 with a Playwright restore scenario (history → prompt → second launch).

## [0.20.4](https://github.com/YIHSUAN603/Helm/releases/tag/v0.20.4) - 2026-09-10

### Added

- A restored pane now shows a **Previous session history** button in its top-right corner. It opens the last session's scrollback in a separate plain-text panel that survives `clear`, alt-screen TUIs and anything else the new shell does to the terminal. Press Escape or the button again to close it.

### Fixed

- A hidden pane restored on startup no longer sends a collapsed grid to its PTY. Every fit path, including the delayed callbacks, now checks the container's live size through `canFit` before resizing.
- On Windows, growing the window no longer pulls history back into the active screen. xterm now runs with the ConPTY backend option, which leaves the redraw to ConPTY.

### Validation

- Added a third Playwright suite, `test_terminal_restore` (17 checks), covering the restore flow end to end: grid size, cursor row, history in scrollback, the history panel, and ConPTY resize behaviour.

## [0.20.3](https://github.com/YIHSUAN603/Helm/releases/tag/v0.20.3) - 2026-09-09

### Fixed

- Restored Windows terminals no longer jump to the top or overwrite saved history when typing. Previous output is moved into scrollback, and the new shell starts on a clean screen. Scroll up to view restored history.

### Validation

- Added 55 regression checks and verified actual ConPTY output from Windows PowerShell and PowerShell 7.

## [0.20.2](https://github.com/YIHSUAN603/Helm/releases/tag/v0.20.2) - 2026-08-31

_Restored panes come back the right size_

### Fixed

- **A restored session no longer comes back squashed into a narrow column.** After restarting Helm the shell was wedged into a thin strip down the left side, with the cursor stuck at the top of the screen. Replaying the scrollback waited only for the pane's *width*, but `.terminal-pane` is `flex: 1 1 auto` with `min-height: 0`, so on a cold start the width settles a frame before the height does — leaving a window where the pane measured `clientWidth > 0` and `clientHeight === 0`. A fit performed at that instant computes the minimum row count (and a too-small column count with it), and the replay's raw `write` then burns those line breaks permanently into the buffer, where no later fit can undo them. Windows saw it on nearly every restart: WebView2's first layout pass is slower than WKWebView's, and ConPTY — unlike a Unix PTY, where the shell redraws itself after `SIGWINCH` — keeps the wrong row count indefinitely. The wait now requires both dimensions, matching what the other two fit call sites already did. The timeout is unchanged: a hidden pane is still released after `REPLAY_WIDTH_WAIT_MS` rather than blocking its PTY forever.

### Changed

- **The three places that decide "does this pane have a usable size yet?" now share one definition.** `Terminal.tsx` had the comparison written out separately at each fit call site — the first fit after `open()`, the replay wait, and the `ResizeObserver` — and the replay copy was the one missing the height check, which is the bug above. All three now call the pure `canFit` (`fitGuard.ts`), which additionally refuses `NaN`, `Infinity`, and negative values; the guard's whole point is to decline to fit when the size is not known. Behaviour is otherwise identical. Pulling it out of the `useEffect` also made it testable — it takes two numbers and touches no DOM — and `tests/fit-guard.test.ts` pins the rule that a pane with width but zero height is not fittable.
- **A Playwright interaction layer now covers the integration gap the pure-function tests cannot reach**, run in CI on every push. Two suites — sidebar drag (12 checks) and pane sizing (16 checks) — drive the real components in a real browser, targeting the class of bug where the logic is correct and fully unit-tested but wired to the DOM incorrectly. Both of the last two releases shipped exactly that failure: 0.20.1's sidebar drag, where `sidebarOrder.ts` was correct yet nothing moved on Windows, and the replay-sizing bug above. Neither was visible to the 761 node checks. `tests/e2e/README.md` records what this layer honestly cannot prove — Chromium is not WebView2, so removing `setPointerCapture` does not fail the suite — which is why the sizing guard is pinned by the `canFit` unit test instead.

## [0.20.1](https://github.com/YIHSUAN603/Helm/releases/tag/v0.20.1) - 2026-08-31

_Sidebar dragging works on Windows_

### Fixed

- **Sessions can be dragged in the sidebar on Windows again.** Dragging a session did nothing at all: no insertion line, only a "not allowed" cursor, and the row never moved. The cause was below the sidebar's own code. Tauri's `dragDropEnabled` defaults to true, which registers a native `IDropTarget` on the WebView2 window and swallows every drag reaching the webview — including a drag between two DOM elements on the same page, where `dragstart` fires but `dragover` and `drop` never arrive. Turning that flag off is not available either: the same handler feeds the terminal's file-drop path, whose HTML5 fallback yields a bare file name rather than the absolute path the PTY needs. The sidebar therefore implements dragging with **pointer events**, never touching the native handler, so both features coexist. Two details decide whether it works at all — `setPointerCapture` on the source row once the drag threshold is crossed, and `touch-action: none` on the rows; without them WebView2 starts its own OLE drag on the first pointer move and the event stream stops dead. Both resizers in the app already did this, which was the only difference between the drags that worked and the one that did not.
- **Long session lists scroll while you drag.** Once a row takes pointer capture the list stops scrolling on its own, which made any target outside the visible area unreachable. A pure velocity curve (`autoScroll.ts`, unit-tested) drives a rAF loop near the edges.
- **A drag that loses pointer capture now commits at the current position instead of being discarded.** Losing capture means the captured row was repainted while the pointer was still down — dropping the move silently lost it.

### Changed

- **Dragging a session now only reorders it within its own workspace.** A foreign session is refused during the hover phase rather than at drop: no insertion line and no outline, so "this cannot go here" reads as the absence of a target rather than a move that quietly does nothing. The store's cross-workspace `reorderSession` is untouched — including the invariant that evicts the session from its split group — it simply has no sidebar gesture reaching it, and the keyboard path already clamped at the workspace boundary.

## [0.20.0](https://github.com/YIHSUAN603/Helm/releases/tag/v0.20.0) - 2026-08-25

_The sidebar takes the order you give it_

### Added

- **Workspaces and sessions can be reordered in the sidebar.** Drag a session between its siblings, or a workspace header among the other workspaces, and the arrangement persists across launches — workspaces through `helm.workspaces`, sessions through the `sessions.json` snapshot. Neither needed a new `order` field: a workspace's position already *is* its index in `workspaces[]`, and a session's position inside its workspace *is* its index in the global `sessions[]` filtered by `workspaceId`, so reordering is array surgery, kept pure and unit-tested in `store/sidebarOrder.ts`. Because the sidebar's visual order is also the switching order, `Ctrl+A n`/`p` and `Ctrl+A 1..9` now follow whatever arrangement you set — you can put the session you reach for most on `Ctrl+A 1`.
- **`Shift+↑` / `Shift+↓` — or `Shift+K` / `Shift+J` — move the focused row without a mouse.** Shift is the only modifier the sidebar's region key layer allows, which is what rules out the `Alt+↑/↓` other editors use. A move **clamps at the workspace boundary instead of hopping into the next workspace**: crossing one runs the cross-workspace path, which evicts the session from its split group, and an arrow key should not be able to destroy a layout with no undo. Focus stays on the row you moved, so a following `j`/`k` continues from its new position.

### Changed

- **A split group moves as a single block when reordered inside its workspace**, and the insertion line snaps to the group's outer edges rather than pointing between two of its members. A gap inside a rendered cluster is not a real position — the next render pulls the members back together, and the row would land somewhere you never pointed at. Dragging a member to a *different* workspace is unchanged: it still leaves the split group first, preserving the rule that a group never spans workspaces.
- **The sidebar's drop indicators are visible again.** All three — the insertion line, the whole-group outline, and the workspace edge marker — now draw in `--accent`. They had been using `--active`, which is the *selected row background*, a surface grey that is very nearly invisible on the dark themes. The insertion line also gets a `z-index`: it is drawn with a negative margin so it never reflows the rows around it, and that left the next row's background painting over it.
- **Session drags carry a named MIME type** (`application/x-helm-session`, alongside the `text/plain` payload that was already there) and workspace drags carry their own. `getData` is unreadable during `dragover`, so the drop indicator has to decide from `dataTransfer.types` — with a single type, a workspace drag would have been read as a session drop. An unrelated drag from outside the app is now rejected outright instead of showing a move cursor over the sidebar.

## [0.19.3](https://github.com/YIHSUAN603/Helm/releases/tag/v0.19.3) - 2026-08-24

_The seam beside the sidebar closes_

### Fixed

- **The sidebar no longer shows a thin bright seam where it meets the terminal.** The width handle is a 6px transparent hit area meant to straddle the boundary without occupying any layout width, but it only cancelled half of itself: `margin-left: -3px` offsets the handle onto the edge, and with no matching `margin-right` the remaining 3px stayed in the flex row and pushed the terminal away from the sidebar. The gap let the lighter `--app-bg` show through as a vertical line — precisely the permanent divider that v0.19.2 removed on purpose. Both margins are now `-3px`, so the hit area costs nothing and still spans both sides of the boundary.

### Changed

- **`tauri-plugin-single-instance` is registered in release builds only.** A debug build now allows several windows at once, which is what makes it possible to put the same layout side by side under different themes or DPI settings while working on it. Shipped behaviour is untouched: `helm .` and the Explorer right-click entry still focus the running window instead of starting a second copy of the app.

## [0.19.2](https://github.com/YIHSUAN603/Helm/releases/tag/v0.19.2) - 2026-08-24

_The sidebar handle stops drawing on itself_

### Added

- **A `CHANGELOG.md`**, assembled from the published GitHub Releases and covering every version back to the first. The releases remain the canonical record — each heading links to its own release page, where the full notes and that version's download table live.

### Changed

- **The sidebar width handle no longer draws a centre line** in any state — hover, drag, or keyboard focus. The 6px hit area and the drag behaviour are unchanged; the `col-resize` cursor is already the affordance, and an accent-coloured 2px line appearing under the pointer was the loudest thing on screen in a dark theme, right next to a border that was deliberately removed for the same reason. `:focus-visible { outline: none }` stays, so the browser default frame does not step in to replace what was just taken out.

## [0.19.1](https://github.com/YIHSUAN603/Helm/releases/tag/v0.19.1) - 2026-08-24

_The workspace actions come back to one line_

### Changed

- **All four workspace actions are back on the header line**, ordered settings → create → destroy, revealed on hover or keyboard focus of the header. The folder and recipe buttons keep their accent tint at rest, because "this workspace has a folder" is information rather than an action.
- **Group membership is shown by a left rail, not by indentation.** A few px of padding is a weak signal; a continuous vertical line makes it obvious at a glance which sessions belong to which workspace, and it stops costing the session titles their width. Only the focused workspace lights its rail in the accent color — six lit rails would be the same as none.
- **The active session row is the loudest thing in the list**, with an accent edge in the rail, full-contrast text and a heavier weight. Split-group connector brackets moved into that same rail track; at their old position they sat a few px from the workspace rail and the two read as one smudged double line.
- **Workspace names render as 10px letter-spaced uppercase** so they read as section labels one level above the sentence-case session titles, and only the focused workspace gets full contrast. Status dots shrank from 8px to 6px — with a glow attached, 8px was competing with the session name it labels.
- **Groups are separated by space rather than rules**, and the panel's own `SESSIONS` label steps back: it never changes, so it should lose to every workspace name under it.

### Fixed

- **Workspace names and folder paths no longer get clipped from the tail.** The truncation budgets were calibrated against the old type sizes and row contents, and were too generous once those changed — so CSS reached the string first and cut the end off, discarding exactly the trailing half that middle-eliding exists to preserve. Both budgets are now derived from measured values (the name box is `sidebarWidth - 124 - 20 × always-on badges` px, its font averaging 6.83px per uppercase character) instead of estimates.
- **Buttons that stay visible at rest are now charged against the name's width.** The folder and recipe buttons keep their tint after the pointer leaves, and the approval badge stays until the prompt is answered; each costs 20px. A workspace with a folder set is permanently narrower than one without, so the budget takes a per-row badge count rather than folding a fixed reserve into every row.
- **The name budget's floor is 5 characters, not lower.** Below 5, middle-eliding returns the string untouched, so a smaller floor did not mean "elide harder" — it meant no eliding at all, and the whole name spilled out for CSS to clip. The CSS `min-width` is pinned to match, so the two halves cannot disagree at the minimum sidebar width.

## [0.19.0](https://github.com/YIHSUAN603/Helm/releases/tag/v0.19.0) - 2026-08-21

_A sidebar you can actually read_

### Added

- **Drag the sidebar to any width you like** — the width is a setting (`helm.sidebarWidth`, clamped 180–480, default 220), so it persists across launches. The new `SidebarResizer` reuses the pointer-capture pattern the split resizers already use, and supports dragging, arrow-key nudging, and double-click to reset. It is deliberately a *sibling* of `.sidebar` with its own `tabIndex`: the sidebar's region key layer already spends `h`/`l`/arrows on collapse/expand, so a handle living inside the sidebar would collide with those bindings.

### Changed

- **Workspace action buttons (📁 ⚙ ＋ ×) moved to a second row**, expanding on hover/focus so the first row carries information only. Visibility is driven solely by the container's `display` rather than stacking a second mechanism on top of the hover-action opacity. The trigger is bound to `.workspace-group` instead of the header — on the header, moving the cursor onto a button would make the button row vanish underneath it.
- **Workspace names now truncate in the middle** (new `middleEllipsis`), keeping both the beginning and the end visible — for names like `client-alpha/…/frontend`, the halves that identify it.
- **Path truncation adapts to the sidebar width.** `displayFolderPath`'s 30-character budget was calibrated against 220px; once the width is adjustable that premise no longer holds, so the budget is now derived from the actual width by `sidebarCharBudget`, with a tighter `workspaceNameBudget` for the name row, which also has to share space with the chevron, session count and waiting badge.
- **Session title tooltips carry the full title plus the rename hint**, following the same "value + hint" wording the folder row already used. `.session-name` also picked up the `min-width: 0` it was missing, without which flex refuses to shrink the label and the ellipsis never appears. **Known trade-off:** hovering a workspace makes it taller, so the session list below shifts down. That is the price of giving the workspace name the full row width.

## [0.18.2](https://github.com/YIHSUAN603/Helm/releases/tag/v0.18.2) - 2026-08-12

_Windows file diffs work again_

### Fixed

- **Every file diff on Windows reported `not_a_repo`** — `resolve_abs` canonicalizes the target path, and on Windows `canonicalize` returns the verbatim `\\?\C:\...` form, while `git rev-parse --show-toplevel` returns a plain `C:/...`. `to_repo_relative` compares the two with `strip_prefix`, so the prefix made that comparison fail for **every** lookup — the diff overlay was effectively dead on Windows, for tracked and untracked files alike. Both sides are now normalized: `strip_unc` (already used for launch folders, now `pub(crate)`) is applied to the resolved path, and git's own answer is canonicalized too, so a symlinked worktree or an 8.3-shortened checkout can't disagree with it either.
- **Scan-sourced diffs resolved against the wrong repository** — `DiffViewer` called `resolveDiffBase` with no session, so entries found by the viewport scanner (whose paths are relative, sometimes a bare basename) skipped the session's own `cwd` and fell through to the global `defaultCwd` — a different repository, or empty, which surfaces as "unresolvable". The session is now read via `getState()` rather than a subscription, since a session's `cwd` is fixed at creation and re-rendering on every streaming edit would buy nothing. The existing unit test hand-wrote both paths, so it never saw what `canonicalize` actually produces — that is exactly how this got through. A regression test now goes through the real filesystem.

## [0.18.1](https://github.com/YIHSUAN603/Helm/releases/tag/v0.18.1) - 2026-08-12

### Fixed

- A patch release for two visible glitches: scrollback snapshots that had Helm's own replay banner baked into them, and Windows paths in the sidebar that looked scrambled.
- **Corrupted scrollback snapshots are now discarded and self-heal** — before v0.18.0's width fix, a pane replaying at a collapsed width (14 or 28 columns in practice) wrapped the replay banner across two or three physical rows. The scan floor counts absolute rows and only covered part of it, so a truncated header tail (`ssion ──`) plus the footer and resume hint were saved back into the snapshot file. That earlier fix only stopped *new* bad files from being written — **existing files stayed on disk** and kept replaying, stacking another layer on every launch. Now a snapshot containing the banner is discarded on read, so the next poll overwrites it with a clean screen and old files repair themselves without you deleting anything. A second check before writing catches the case where line wrapping throws the floor off; writing nothing deliberately does not delete the existing file, so the worst case is keeping the older snapshot. The detection deliberately matches Helm's own banner text *and* requires `──`, rather than a "starts and ends with `──`" shape rule — that rule would also eat ordinary output like `─── Coverage summary ───`, and a false positive throws away your real history, which is far worse than missing one.
- **Long folder paths in the sidebar are truncated from the front instead of reordered** — the workspace folder and diff header used `direction: rtl` to keep the tail of a path visible, but that flips the paragraph's base direction, so the bidi algorithm reorders the LTR segments inside the path and puts the ellipsis on the wrong side. Windows paths ended up looking out of order and jammed against the left edge. A new pure `displayFolderPath` trims from the head and keeps the string plain LTR; the full path is still in the hover tooltip.

## [0.18.0](https://github.com/YIHSUAN603/Helm/releases/tag/v0.18.0) - 2026-08-10

_Per-workspace startup, and files you can drag in_

### Added

- **Workspace startup recipe** — the sidebar header's new **⚙** button edits an `env` map and a startup `command`, stored alongside the workspace's folder. New sessions in that workspace inherit both. The two halves deliberately reach different paths: `env` is inert until something reads it, so it applies everywhere a PTY spawns (including restored sessions, where it travels in the snapshot next to `cwd`); `command` *executes*, so it is confined to explicit new-session paths — `helm .`, the Explorer entry and restore-on-launch never run it. Picking a launcher from the menu is the more specific intent, so its command wins over the recipe's; `env` applies either way. `HELM_SESSION_ID`, `HELM_EVENT_PORT` and `TERM` can never be overridden — a recipe resetting the first two would misroute hook events and silently kill agent awareness.
- **Drag files from the file manager into a pane** — dropping a file writes its quoted absolute path into that pane's PTY as keyboard input, so a CLI agent can read it. **Enter is deliberately not sent**: a path is usually part of a sentence, and submitting on your behalf can't be taken back. Quoting is per-platform (Windows treats backslashes inside double quotes literally; POSIX uses single quotes so `$` and backticks don't expand), and control characters are stripped before writing — a stray CR would amount to pressing Enter for you. The drop lands in whichever pane is under the cursor, using the same geometry the layout already computed.

### Fixed

- **Restored hidden panes no longer replay their scrollback at a collapsed width** — on restore only the active session's pane is laid out; the rest are `display:none` and measure 0×0, which clamped the terminal grid to a minimum like 9×5. Because replayed lines carry hard line breaks, that width was permanently burned into the buffer — showing the pane later couldn't undo it. Replay now waits for the container to have a real width (up to 2s) and hidden panes keep xterm's 80×24 default instead of being squeezed.
- **Windows now publishes only the NSIS installer** — the Explorer "Open with Helm" entries are registered by an NSIS install hook that an MSI build never runs, so anyone who downloaded the `.msi` got an installer silently missing that feature. Only `Helm_0.18.0_x64-setup.exe` is published for Windows from this version on.

## [0.17.0](https://github.com/YIHSUAN603/Helm/releases/tag/v0.17.0) - 2026-08-07

_Open Helm in a folder_

### Added

- **`helm <folder>` on the command line** — a relative argument resolves against the directory you ran it from, a *file* argument opens its parent folder, and a path that doesn't exist is ignored rather than passed through to the shell. The folder becomes the session's working directory, so the shell simply starts there; no `cd` is typed into the terminal, which would otherwise race with your shell's own startup and clutter the scrollback.
- **Explorer context menu (Windows)** — the installer registers two entries: right-clicking a folder, and right-clicking empty space *inside* a folder. Both are written under `HKCU`, so no administrator rights are needed. They're added by a fresh install of this version.
- **Second launch focuses the existing window** — running `helm .` again while Helm is open no longer starts a second copy of the app. The running window comes to the front and adds the new folder's session. Workspaces bound to the same folder are matched by a normalized path comparison, folding separator style and trailing slashes (and letter case on Windows), so `C:\repo`, `C:/repo/` and `c:\repo` all land in one workspace. See the assets below to download and install this version.

## [0.16.2](https://github.com/YIHSUAN603/Helm/releases/tag/v0.16.2) - 2026-08-06

_Double-click rename works again on Linux_

### Fixed

- **Double-click rename on WebKitGTK** — `SessionItem` now starts the rename on the second `mousedown` (`detail === 2`) instead of waiting for a `dblclick` that the drag machinery swallows. Two focus paths that would immediately close the fresh input are also suppressed while a rename is open: `activateSession`'s `requestAnimationFrame` focus grab and `Terminal`'s focused effect — either one would blur the input and commit it before you could type. Keyboard rename (`F2` / `r` in the sidebar, `Ctrl+A r`) was unaffected and continues to work. See the assets below to download and install this version.

## [0.16.1](https://github.com/YIHSUAN603/Helm/releases/tag/v0.16.1) - 2026-08-05

_The close button works again_

### Fixed

- **Closing the window quits the app again** — `core:window:allow-destroy` is granted, and every path through the close handler now reaches `destroy()`. The snapshot flush is wrapped in a catch plus a 2s timeout (a slow or failing write must not hold the window open — the snapshot is designed to be correct-when-stale), a repeat close request skips the flush but still destroys, and a failing `destroy()` is logged instead of swallowed: on screen that failure looks like nothing happening. A new test scans the frontend for window API calls and fails when the capability does not grant one — type checking cannot see these, and `allow-set-focus` / `allow-unminimize` were both added the same way, after hitting the runtime rejection.

### Internal

- **Manual statusline integration** — Settings only offers one-click install when no `statusLine` is set, so a user with their own statusline had no documented path. The README now carries the forwarding snippet plus the four rules behind it (read stdin once, forward the payload unchanged, keep the source string exact, stay quiet and bounded), and notes that the status keeps reading "custom" because that check looks for Helm's own script path rather than for the forwarding. **If you are on v0.16.0** and the window will not close, ⌘Q (or Quit from the menu) still works — this release fixes the button. See the assets below to download and install this version.

## [0.16.0](https://github.com/YIHSUAN603/Helm/releases/tag/v0.16.0) - 2026-08-05

_Your workspace survives a restart_

### Added

- **Cold restore of sessions and split layout** — the session list and split-group geometry are snapshotted to `sessions.json` and rebuilt at startup. Cost, tokens, changed files, agent state and pending approvals are structurally excluded from the file, so a ghost "waiting for your approval" prompt cannot survive a restart. A launch command is remembered but never re-run silently on restore.
- **Scrollback snapshot and replay** — each pane's normal buffer is stored as plain text and replayed inside a dimmed frame that says how long ago it was captured. Replay bypasses the scan pipeline entirely, so a request you already answered can't be re-detected as an active approval.
- **Resume agent conversations** — Helm now collects the agent's own session id from hook payloads and offers a resume button that runs the CLI's real resume command (`claude --resume <id>`, falling back to `claude --continue` when no id is known). Agents that don't support resuming show no button rather than a command that might silently attach to the wrong conversation, and resuming is blocked outright if the pane's working directory has gone missing — resume is scoped by directory, so the wrong directory means the wrong repo. Optional auto-resume on launch is off by default.
- **Notification history is kept on disk** — the notification center was memory-only, so the record of what your agents did overnight was gone by morning. Events now append to `events.jsonl` and are read back at boot as already-read entries. A corrupt line drops only that line.
- **Stall detection** — `interrupted` only catches a PTY that actually died. A process that is alive but stuck (an agent waiting on a request that never returns, a dropped connection) produced no event at all, and silence looks exactly like progress on screen. A watchdog now flags a session that has been busy and silent for five minutes.
- **Terminal renderer fallback completed** — the canvas renderer had no handling for `contextlost` (GPU process restarts and memory pressure both trigger it); the symptom was a pane that simply stopped repainting. Losing the context now drops the addon and falls back to xterm's built-in DOM renderer with a full repaint.
- **Install via Homebrew on macOS** — `brew tap YIHSUAN603/tap` then `brew install --cask helm-terminal`. The cask is regenerated automatically whenever a release is published, and it clears the quarantine flag (macOS builds are ad-hoc signed, not notarized).

### Fixed

- **Bootstrap no longer aborts without a Tauri runtime** — `getCurrentWindow()` throws *synchronously* when there is no Tauri runtime rather than returning a rejecting promise, so a `.catch()` never saw it. Because it ran before session creation, browser-only `npm run dev` started with no session at all. The same class of bug applied to `ptyKill`, where the thrown error aborted the terminal's cleanup halfway and left xterm erroring against a torn-down viewport.
- **Restored panes no longer accumulate their own resume command** — the snapshot preferred the pane's live launch command over the carried one, so each restart pushed the original one level further out (`claude` → `claude --resume X` → …) until even relaunching meant resuming a stale id. See the assets below to download and install this version.

## [0.15.5](https://github.com/YIHSUAN603/Helm/releases/tag/v0.15.5) - 2026-08-04

_Codex notification signals stop lying_

### Fixed

- **Terminal progress sequences no longer force a false "done"** — OSC 9 is shared by two unrelated protocols: desktop notifications (what Codex uses) and ConEmu / Windows Terminal progress reporting (`9;4;<state>;<pct>`). Helm forwarded both into the notification path, where any message that isn't an approval request is treated as turn-complete. So on a Codex session, *any* program emitting a progress sequence — common on Windows — marked the turn finished, cleared a pending approval, and turned the status light green while you were still being asked to approve something. Progress subcommands `9;1`–`9;4` are now dropped before they reach state detection; real notifications that merely start with a digit (`"3 files changed"`) still get through.
- **Codex OSC 9 detection now parses the TOML instead of scanning lines** — the "Agent integrations" check for `~/.codex/config.toml` compared strings line by line without tracking which `[table]` it was in, prefix-matched keys, and substring-matched values. It reported "configured" for `notification_method = "not-osc9"`, for `notification_method_fallback = "osc9"`, for a trailing comment `# osc9`, and for the keys sitting under any other table entirely — a false green being the worst outcome, since the setup banner is suppressed and the notifications never arrive. Conversely it reported "not configured" for legitimate dotted-key and inline-table spellings, nagging users who had it right. It now parses the file properly, and honors `CODEX_HOME`. See the assets below to download and install this version.

## [0.15.3](https://github.com/YIHSUAN603/Helm/releases/tag/v0.15.3) - 2026-08-03

_Pane splits inherit their workspace folder_

### Changed

- **Busy sessions pulse blue in the sidebar** — the busy status dot was the same green as idle-but-done, which made a working session hard to spot at a glance. It's now blue with a slow pulse. See the assets below to download and install this version.

### Fixed

- **Splitting from a pane label now inherits the workspace folder** — the split buttons on a pane's label created the new session without a working directory, so its shell (and any agent launched into it) started in the default folder instead of the workspace's. Splitting via `Ctrl+A "` / `Ctrl+A %` was unaffected; both paths now share one code path.

## [0.15.2](https://github.com/YIHSUAN603/Helm/releases/tag/v0.15.2) - 2026-08-03

_Terminal search and mouse-friendly confirmations_

### Added

- **Terminal buffer search** — search the scrollback with match highlighting, plus a configurable scrollback line count and support for clickable links and wide characters.
- **Codex `Action Required` detection** — Codex 0.146.0 advertises a blocked turn in its terminal title (`[ ! ] Action Required`) and sends an OSC 9 notification for plan-mode prompts. Helm now reads both, so a waiting Codex session lights up even when the on-screen text has drifted. Because a title can't reveal whether Codex wants an approval or an answer, these sessions are flagged as questions and deliberately show no one-click approve button.
- **Mouse-completable delete confirmations** — the sidebar's inline "Close this session?" / "Delete this workspace?" confirmations now show ✓ / ✕ buttons, so they no longer require pressing Enter or Esc. Clicking anywhere else on the row cancels, mirroring the keyboard behavior.

### Changed

- **The approval panel lists approvals only again** — question-type prompts can't be answered from the panel, only from the terminal, so mixing them in blurred the panel's meaning and skewed the batch-approve count. Questions still reach you through notifications and the sidebar.

### Fixed

- **README no longer claims automatic update installation** — Helm notifies you about updates but does not install them for you; the docs said otherwise. See the assets below to download and install this version.

## [0.15.1](https://github.com/YIHSUAN603/Helm/releases/tag/v0.15.1) - 2026-07-29

_Collapsible approval panel_

### Added

- **Collapse / expand the approval panel** — a new toggle button on the approval panel header, bound to `Ctrl+A h`, hides the panel when you want the terminal to fill the view and brings it back on demand.

### Fixed

- **Shortcut-doc generator no longer fails silently** — the `docs:shortcuts` generation script was silently skipped when the repo path contained a space; the path is now quoted so it runs correctly. See the assets below to download and install this version.

## [0.15.0](https://github.com/YIHSUAN603/Helm/releases/tag/v0.15.0) - 2026-07-27

_Keyboard input, restructured into four layers_

### Added

- **Four keyboard layers, one rule each** — *global* handles only `Ctrl+A` prefix sequences (plus `⌘⇧P`), *region* accepts bare keys only (Ctrl/Alt/Meta now bail out), *modal* routes every `Escape` through one dismiss path that returns focus to whatever opened the dialog, and everything else reaches the terminal untouched.
- **`Ctrl+A` stays select-all in text fields** — arming the prefix is suppressed while focus is in a real input, so renaming a session, searching the command palette, and editing settings all behave normally again.
- **New prefix bindings** — `Ctrl+A b` (notification center), `Ctrl+A i` (back to terminal), `Ctrl+A ?` (shortcut help), and `Ctrl+A Ctrl+y` / `Ctrl+A Ctrl+n` to approve or reject an entire workspace.
- **Shortcut help dialog** — a searchable reference generated from the actual keymaps, reachable via `Ctrl+A ?`, the sidebar `?` button, or the Help menu; the README block is generated from the same source.
- **Sidebar keys aligned with the global layer** — `c`/`w`/`x`/`r` on a focused row now mirror `Ctrl+A c`/`w`/`x`/`r`.
- **Native menu discoverability** — menu labels carry their `(Ctrl+A x)` hints, and a Help menu was added. A unit test now fails the build if a binding is undocumented, an i18n string is missing in either language, the README block goes stale, or a menu hint disagrees with its keymap label — so the reference can't drift from the implementation. See the assets below to download and install this version.

## [0.14.2](https://github.com/YIHSUAN603/Helm/releases/tag/v0.14.2) - 2026-07-27

_Sidebar keyboard navigation, redesigned_

### Added

- **Unified Vim-style tree navigation** for workspaces and sessions — `h`/`l` (or ←/→) to collapse, expand, and enter items; `j`/`k` and arrows to move focus; `Enter`/`Space` to activate a session or toggle a workspace.
- **Inline delete confirmation** — pressing `Delete`/`Backspace` on a session or workspace now asks for confirmation in place (`Enter` to confirm · `Esc` to cancel), including a count of sessions a workspace will take with it.
- **Discoverable shortcuts** — a sidebar shortcut help panel and consistent key mapping across workspace and session rows.
- **Quick actions from focus** — `r`/`F2` rename, `a` new session, `A` new workspace, `f` set folder, `Esc` jumps focus back to the terminal.
- Fully localized copy (English / 繁體中文) and shortcut-mapping unit tests. See the assets below to download and install this version.

## [0.14.1](https://github.com/YIHSUAN603/Helm/releases/tag/v0.14.1) - 2026-07-26

### Added

- **Set a workspace folder from the keyboard.** Focus a workspace header in the sidebar and press `f` to choose its default folder, without opening a menu.

### Fixed

- **Claude Code plan usage and the active agent's session stats now appear side by side.** Viewing a Codex session no longer hides your Claude Code plan allowance.
- **The pending-input panel now includes questions as well as approvals.** Questions show an `Answer` action that takes you directly to the relevant session; approval batch actions remain limited to actual approvals.

## [0.14.0](https://github.com/YIHSUAN603/Helm/releases/tag/v0.14.0) - 2026-07-26

### Added

- **Click a changed file to see its diff.** The changed-files panel's rows are now buttons: clicking one opens a read-only diff of that file against the last commit, right inside Helm, so reviewing what an agent did doesn't mean switching to another tool. `[` and `]` step through the files, `Esc` closes. It is strictly read-only — Helm only ever runs `git rev-parse`, `diff`, and `status`, never stages, commits, or edits, and untracked files get a synthesized patch rather than being touched with `git add -N`.
- **Workspaces are remembered between launches.** Your workspace list — names, default folders, and collapsed state — is persisted, so the layout you set up is still there next time you open Helm. Sessions deliberately are not: every launch still starts with one fresh session.
- **Rename a session.** Double-click a session in the sidebar, or select it and press `F2` or `r`; `Ctrl+A r` renames the active one from anywhere, and there's a command-palette entry too. Handy when three sessions are all just called `claude`. An explicit name sticks — Claude Code rewrites its terminal title on every spinner tick, and that no longer overwrites your label. Clear the name to hand control back to the agent's automatic title.
- **A workspace folder that isn't there any more says so.** A persisted folder can point at an unmounted volume or a project you've moved. Helm now checks, shows the path struck through in the sidebar, and starts new sessions in your home directory instead — and deliberately does *not* auto-run the agent command on that fallback, so an agent never silently starts against the wrong repo.

### Fixed

- **Panes no longer under-count their rows after a resize.** Dragging a split divider could leave the terminal fitted to the pre-resize geometry; Helm now re-fits once the resize settles, so the PTY sees the size you actually dragged to.

## [0.13.3](https://github.com/YIHSUAN603/Helm/releases/tag/v0.13.3) - 2026-07-24

### Fixed

- **Custom background image now displays.** The image chosen in Settings is loaded by Rust into an in-memory `data:` URL instead of going through the Tauri asset protocol, so it renders reliably behind all chrome — including from external drives — without hitting the asset protocol's scope limits.

## [0.13.2](https://github.com/YIHSUAN603/Helm/releases/tag/v0.13.2) - 2026-07-24

### Added

- **Custom background image with adjustable dim overlay.** Choose an image file as an app-wide background, rendered behind all chrome via the asset protocol. A 0–100 dim slider controls a readability overlay, and terminal panes turn transparent so the image shows through the gaps between splits. Both the image and the dim level persist across launches.

## [0.13.1](https://github.com/YIHSUAN603/Helm/releases/tag/v0.13.1) - 2026-07-24

### Added

- **Deleting a workspace now closes its sessions.** Previously, removing a workspace moved its sessions into the default workspace, leaving their PTYs (and any running agents) alive and cluttering the sidebar. Deleting a workspace now closes every session inside it, so the panes unmount and their PTYs terminate — deleting a workspace means the whole group is gone.

## [0.13.0](https://github.com/YIHSUAN603/Helm/releases/tag/v0.13.0) - 2026-07-22

### Added

- **Fleet status strip in the toolbar.** The toolbar's left side now shows the whole fleet at once: chips for running, waiting, error, and done, each appearing only when its count is nonzero. Clicking a chip jumps to the next session in that state in sidebar order and wraps around, so repeated clicks cycle through all of them — useful when several agents are waiting and you want to work through them without hunting in the sidebar.
- **Plan usage is account-wide.** The 5h/weekly rate-limit meters read from the latest statusline data of any session rather than only the active one, so they stay visible whenever Helm knows them instead of blanking out when you switch to a session that hasn't reported yet.

### Fixed

- **Claude Code statusline integration works on macOS.** The installed `statusLine` command path was written unquoted, and Claude Code runs it through a shell — so on macOS the path broke at the space in "Application Support" and the statusline died with exit 127, meaning no cost, token, or context data ever reached Helm. The path is now quoted, and reinstalling from Settings → Agent integrations rewrites an existing Helm entry to repair an old broken install. If you installed the statusline before this release, reinstall it once.

### Removed

- **Broadcast box.** The toolbar's broadcast input, its target selector, and the `Ctrl+A b` shortcut are gone, replaced by the fleet status strip. Sending the same text to several agents at once was rarely the useful part of managing a fleet — knowing which ones need attention, and getting to them fast, was.

## [0.12.0](https://github.com/YIHSUAN603/Helm/releases/tag/v0.12.0) - 2026-07-22

### Added

- **OSC 52 clipboard copy from TUIs.** Copying inside nvim, tmux, and other TUIs that use the OSC 52 escape sequence now reaches the system clipboard — xterm.js doesn't implement it, so yanks inside Helm were silently dropped. Write-only by design: clipboard read queries are ignored, so a program running in the terminal can never read your clipboard (pasting already works via Cmd+V / bracketed paste).

### Fixed

- **Collapsed and empty workspaces are keyboard-reachable again.** `j`/`k` in the sidebar now stop on workspace headers that have no visible session rows (collapsed or empty), so every workspace can be reached without the mouse; headers with visible sessions are still skipped and entered via `h`/`l`.
- **Visible focus ring in the sidebar.** macOS WKWebView never shows `:focus-visible` for script-moved focus, leaving the sidebar's roving focus invisible — session rows, workspace headers, and launcher menu items now draw an inset outline on focus.

## [0.11.0](https://github.com/YIHSUAN603/Helm/releases/tag/v0.11.0) - 2026-07-19

### Added

- **macOS notification health surfaced in Settings.** When system notification authorization fails (unsigned build, permission denied), Helm silently fell back to AppleScript notifications that are attributed to Script Editor and can't focus Helm when clicked. Settings now shows a warning under the notifications toggle with the exact failure reason and an "Open System Settings" button that jumps straight to the notification permissions pane. Helm also re-requests authorization on each notification, so granting the permission later heals native notifications immediately — no restart needed.
- **Smoother sidebar navigation.** `j`/`k` (and `↑`/`↓`) now move only between session rows, skipping workspace headers — headers are still entered and left with `h`/`l`. From a focused header, `j`/`k` bridges to the nearest session row, and `Ctrl+A g` expands the active session's workspace before focusing the sidebar so you always land on a session row.

## [0.10.0](https://github.com/YIHSUAN603/Helm/releases/tag/v0.10.0) - 2026-07-17

### Added

- **Keyboard-driven sidebar with vim-friendly navigation.** `Ctrl+A g` jumps focus into the sidebar (unhiding it first if collapsed), and `Ctrl+A ←` overflows into the sidebar from the leftmost pane, vim-tmux-navigator style. Once there, navigate with vim keys — `j`/`k` move up/down and `g`/`G` jump to the ends (also in the pane launcher menu), while `h`/`l` (or `←`/`→`) collapse/expand a workspace, dive into its first session, or jump back from a session to its header. Rows have action keys too: `d` closes a session, `r` renames a workspace, `a` adds a session to it.
- **Shell-only default launchers.** The launcher menu no longer ships with built-in Claude Code, Codex, or demo entries — just Shell. Add your own launchers in `agents.json` (the template it generates is now empty).

### Fixed

- **Bottom terminal row no longer clipped.** The 8px pane padding sat on the wrong element, so the fit logic overestimated the available height by 16px — it computed one extra row that was then cut off by the pane edge. The padding now lives on the terminal element itself, where the fit calculation accounts for it.

## [0.8.0](https://github.com/YIHSUAN603/Helm/releases/tag/untagged-90617b532c5a038e1e18) - 2026-07-16

### Added

- **Collapsible sidebar.** A « button on the sidebar header edge (or `Ctrl+A e`, the View menu, and the command palette) hides the session sidebar to free up terminal width. While hidden, a ☰ button at the toolbar's left end brings it back. Like the rest of the layout, the state is not persisted across launches.
- **Notifications for off-screen panes.** While the window is focused, a session waiting for approval or hitting an error now triggers a desktop notification if its pane is not visible on screen — e.g. it's outside the active split group, or the sidebar is collapsed. Previously the whole focused workspace was suppressed, so a hidden pane could block on an approval without you ever noticing. A new "hidden panes" toggle in Settings (default on) restores the old behavior when disabled.

### Fixed

- **macOS notifications actually deliver now.** `UNUserNotificationCenter` only works for code-signed apps, and the bundle was never signed — so the permission prompt never appeared and every notification was silently dropped. The app is now ad-hoc signed in both local and CI builds, authorization failures are logged instead of swallowed, and unsigned/denied environments fall back to the osascript path.
- **Terminal grid is vertically centered.** The rounding remainder from fitting rows into the pane height used to pile up as a bottom gap that grew with window height; the leftover space now splits evenly above and below the grid (like kitty/alacritty).
- **Download links and updater endpoint fixed.** README links and the auto-updater endpoint pointed at an account that no longer exists, returning 404s and breaking auto-update. Both now point at the current repository.

## [0.7.0](https://github.com/YIHSUAN603/Helm/releases/tag/v0.7.0) - 2026-07-14

### Added

- **Notification center.** A bell button in the toolbar (with an unread badge) opens a panel collecting every agent alert — approval prompts, questions, plan reviews, task completion, and errors. Clicking an entry jumps to that session; pending-approval entries resolve automatically once the prompt is answered. The list keeps the latest 50 alerts and lives in memory only.
- **Notifications for done and error.** Desktop notifications now also fire when an agent finishes or hits an error, not just when it waits for approval. Three per-type switches (approvals / done / errors) in Settings let you pick exactly which alerts reach your desktop, under the existing master toggle.
- **Tabbed Settings dialog.** Settings are reorganized into four tabs — General, Appearance, Agent integrations, and About — with the custom theme editor now housed under Appearance.

### Changed

- The sidebar workspace badge now counts every waiting session — questions and plan reviews included, not just approvals — and clicking it cycles through them.
- Theme "Dark/Light" labels are properly localized in the English UI, and the updater no longer shows a raw translation key when the app is up to date.

## [0.6.2](https://github.com/YIHSUAN603/Helm/releases/tag/v0.6.2) - 2026-07-14

### Added

- **Custom color themes.** Create any number of named themes from the Settings dialog — "New custom theme from current" copies the active theme as a starting point, then color pickers let you tune the 9 interface colors, the 4 terminal base colors (background, foreground, cursor, selection), and the full 16-color ANSI palette, all applied live. Themes are stored locally and can be renamed or deleted at any time.
- **Desktop notifications toggle.** A new "Desktop notifications" switch in Settings lets you turn off approval-prompt notifications entirely (on by default). The setting persists across launches.

### Changed

- New app icon across all platforms and sizes.

## [0.6.1](https://github.com/YIHSUAN603/Helm/releases/tag/v0.6.1) - 2026-07-13

### Added

- **Codex OSC 9 setup hint.** When a session is detected as Codex but its `config.toml` doesn't have OSC 9 desktop notifications enabled, a small banner appears in the corner of the terminal with an "Open settings" shortcut straight to the Agent integrations section (including the copyable `config.toml` snippet). Dismissing it with × remembers your choice permanently; Helm still never edits `~/.codex/config.toml` for you.

### Fixed

- **Key repeat on macOS.** Holding a key now repeats instead of popping the press-and-hold accent picker — Helm opts its own defaults domain out of `ApplePressAndHoldEnabled` before the webview is created, so your global macOS setting is untouched.
- **Terminal opening at the wrong size.** All resize paths (font loading, font/settings changes, pane visibility changes) now reach the PTY through a single sync point, with an authoritative sync after spawn. This fixes Claude Code rendering at a stale, too-short height on a macOS cold start.

### Internal

- Removed the agent label tag from pane labels and the sidebar — the status dot already conveys agent state, and the tag added visual noise.
- Removed the "response may not have registered" hint from the approval panel; official hook-sourced prompts made it redundant.

## [0.6.0](https://github.com/YIHSUAN603/Helm/releases/tag/v0.6.0) - 2026-07-12

### Added

- **Claude Code plan usage in the toolbar.** For Pro/Max accounts, Helm now shows your remaining rate limit (5-hour and weekly %, with the reset time in the tooltip), parsed from the statusline `rate_limits` payload. It's account-level, so the figure is shared across every session.
- **Bundled Nerd Font symbols.** Helm now ships *Symbols Nerd Font Mono* as the trailing fallback in the terminal font-family chain, so Nerd Font glyphs (Neovim / TUI Private Use Area icons) render regardless of your chosen primary font — no separate font install required.

### Fixed

- **macOS 26 notifications.** macOS notifications now use the modern `UserNotifications` framework (`UNUserNotificationCenter`), replacing the `NSUserNotification` API that was removed in macOS 26. Unbundled dev builds fall back to `osascript` (shows the notification, though without click-through).
- **"Picked a font, nothing changed" / blank icons.** Changing the terminal font now clears the glyph atlas and repaints — on font change *and* cold start — so a newly selected font takes effect immediately and previously-blank Nerd Font icons appear.

### Internal

- Bumped the version across `package.json`, `tauri.conf.json`, `Cargo.toml`, and `Cargo.lock`.
- Ignore exFAT AppleDouble files (`._*`) and the machine-specific `src-tauri/.cargo` config.
- Fixed a `cargo fmt --check` failure (import ordering in `notify.rs`) and bumped the CI/release workflows to `actions/checkout@v5` + `actions/setup-node@v5` (off the deprecated Node.js 20 runtime).
- Added node-tested coverage for the new rate-limit hook parsing and font-family fallback.

## [0.5.0](https://github.com/YIHSUAN603/Helm/releases/tag/v0.5.0) - 2026-07-10

### Added

- Official hook-driven agent awareness (opt-in, one click). Helm now runs a tiny local hook server; every PTY is injected with a session id and event port, and Claude Code / Codex hook processes POST their events straight back. PermissionRequest → an exact tool_name: tool_input approval prompt, Stop → done, PostToolUse → changed files, and Claude Code’s statusline JSON → cost & remaining context. Enable it from the new Settings → Agent integrations section, which idempotently merges into ~/.claude/settings.json (never touching your existing entries) and shows a copyable config.toml snippet for Codex.
- Codex desktop notifications (OSC 9). Codex’s tui.notifications are parsed directly, so approval/waiting alerts fire even without hooks.
- Codex menu-style approvals & remaining context. Helm now recognizes Codex’s arrow/numbered approval and question menus, sends Esc to reject (so a stray n can’t land on the highlighted Yes), and surfaces Codex’s “72% context left” in the toolbar when token counts aren’t available.
- Terminal-title busy/rest signal. The OSC 0/2 title (the spinner CLIs set themselves) now refines state classification — vetoing false done/error while an agent is working, and clearing leftover “thinking” once it’s at rest.
- File changes captured from the viewport. Alt-screen TUIs (Claude Code 2.1+) repaint with almost no newlines, so the line-by-line stream never sees their ⏺ Update(...) lines; changed files are now extracted from the visible viewport as well (deduped by path).

### Fixed

- Panels no longer overflow on short windows. The approval, command, and changed-files panels now use a fixed header with internal scrolling and aligned box-sizing.
- Claude Code detection recalibrated to current TUI output (2.1.206) — ● bullets and randomized completion verbs.

### Internal

- Synced package-lock.json to 0.5.0 (it had lagged at 0.3.5) and dropped a stale @tauri-apps/plugin-notification entry.
- Added node-tested normalization for hook events plus engine/extract coverage, and resolved a clippy -D warnings failure in the hook-server tests.

## [0.4.1](https://github.com/YIHSUAN603/Helm/releases/tag/v0.4.1) - 2026-07-09

_Agent-aware terminal — each session is a PTY, and Helm passively detects the_

### Added

- **Per-workspace default folder** — each workspace can now set its own default folder (📁 in the workspace header); new sessions created in that workspace spawn in that directory, falling back to the global default when unset.
- **Click a notification to jump to the session** — clicking a desktop notification now raises the Helm window and switches to the exact session that triggered it.
- **Notify on Claude Code free-text questions** — you're now alerted when Claude Code asks an open-ended (free-text) question, not only on approval menus.
- **More readable sidebar** — workspace/section titles use the foreground color for better contrast.

### Fixed

- **Full-width “？” prompts detected as waiting** — question menus using the full-width CJK question mark are now correctly recognized as an awaiting-input state.
- **Idle asterisks no longer mask “done”** — decorative idle-animation asterisks stopped a finished agent from being reported as done; the done state now shows through.
- **macOS builds restored** — fixed a `mac-notification-sys` API signature mismatch that broke the macOS release build (the reason v0.4.0 shipped no macOS binaries).

## [0.3.5](https://github.com/YIHSUAN603/Helm/releases/tag/v0.3.5) - 2026-07-08

### Fixed

- **Full-screen terminal apps now render on macOS.** Programs that use the terminal's alternate screen — Neovim/Vim, lazygit, htop, and similar — previously opened as a blank, unresponsive pane on macOS while working fine on Windows. They now render and respond correctly.

### Internal

- Moved to the WKWebView-proven rendering stack: `@xterm/xterm` 6.x → 5.5.0 with the canvas renderer (the built-in DOM renderer as fallback). This replaces the earlier one-off WKWebView repaint workarounds, which never reliably painted the alternate screen on xterm 6.x.

## [0.3.3](https://github.com/YIHSUAN603/Helm/releases/tag/v0.3.3) - 2026-07-08

### Fixed

- Full-screen terminal UIs like **nvim** (and other alternate-screen TUIs such as `less`, `htop`, `git rebase`) rendered as a blank pane and looked like they failed to launch. The `@xterm/addon-webgl` renderer was painting the alternate-screen buffer blank on macOS WKWebView — the program was running fine, it just wasn't visible. Helm now uses xterm's built-in DOM renderer. *(Trade-off: GPU-accelerated rendering is disabled; the canvas addon isn't yet published for xterm 6.x.)* (ed9f24d)

### Internal

- Dropped the stale `@xterm/addon-webgl` reference from the Vite manual-chunk config, which was breaking the production build after the addon was removed. (2792863)

## [0.3.2](https://github.com/YIHSUAN603/Helm/releases/tag/v0.3.2) - 2026-07-08

### Fixed

- Agent status no longer sticks on a stale tool/error icon after exit — a composer-idle check marks it done, and closing a pane clears leftover approval/state (e0ed3c4)
- Tab focus is now trapped inside the Settings and Command Palette dialogs (0e20ee6)
- Font size input clamped to its 8–32 range (867aeca)
- Scan state clears on session close; desktop notifications now fire for pending approvals in unfocused workspaces even while the window is focused (56d38f7)
- PTY child processes are reaped and sessions removed on shell exit, fixing zombie processes and leaked file descriptors (788bd26)
- Ctrl+/ now sends `0x1F` so nvim/LazyVim's `<C-/>` binding works (8c2d47e)

### Security

- Content-Security-Policy enabled for the webview, locking down script/connect origins in production (747e3b4)

### Performance

- PTY writes no longer block the global session-map lock, so a stalled write in one session can't stall others (448fc7f)
- Stream extraction capped at the trailing 200 lines per PTY chunk, preventing main-thread stalls during output floods (fcd27fa)
- PTY chunks are decoded only when a session streams to an agent extractor (83060cb)
- Sidebar rows are projected to their visible fields, so cost/token ticks no longer re-render the whole tree (2f556c4)
- Detection regexes and the command list are cached, and store subscriptions narrowed (b1c0cdc)

### Internal

- Added an ESLint flat config with lint/typecheck scripts and a CI step (6ab17a5)
- Filled in Cargo package metadata and relaxed the `fontdb` version pin (bdf7f4f)
- Added coverage for agent registry detection, scan state, list navigation, and i18n key parity (2b5235c)

## [0.3.1](https://github.com/YIHSUAN603/Helm/releases/tag/v0.3.1) - 2026-07-08

_v0.3.1_

### Changed

- Sidebar now visually clusters sessions that belong to the same split group into a contiguous block (with a connector bracket and shared tint), instead of scattering them among other sessions. Session cycling (Cmd+1..9, next/prev) follows this same order.
- Update checks no longer auto-download and relaunch on startup — you'll now see a banner (and a matching option in Settings) to review and consent before installing an update.
- The font picker in Settings is now populated with your system's actual installed monospace fonts, falling back to built-in presets if none are found; "Custom…" is still available for manual entry.
- Resolved a clippy lint (`unnecessary_sort_by`) in the font-scanning code that was breaking CI.

## [0.3.0](https://github.com/YIHSUAN603/Helm/releases/tag/v0.3.0) - 2026-07-08

_v0.3.0_

### Added

- Split layout replaced the global view mode with **per-group split trees** (tmux window/pane-style).
- Agents now **classify prompt kinds** and extract cost/token usage from the visible viewport.
- Settings: font family is now a **preset picker** instead of a free-text input.

### Fixed

- Hidden panes release their WebGL contexts and recover from context loss.

### Removed

- Direct `Ctrl/⌘` keybindings are **replaced by a `Ctrl+A` prefix system**: press `Ctrl+A`, then a second key (e.g. `%` split right, `"` split down, `c` new session, `1`–`9` switch, `y`/`N` approve/reject).
- A **which-key hint panel** appears while the prefix is armed, listing every available key and dimming disabled ones.
- `Esc`, a 3-second timeout, or window blur cancels the prefix; unknown second keys are swallowed rather than typed into the terminal.
- `Ctrl+A a` (or `Ctrl+A Ctrl+A`) sends a literal `Ctrl+A` through to the shell (beginning-of-line).
- `⌘⇧P` (Command Palette) remains the only direct, non-prefix shortcut.

### Performance

- **PTY output** now streams raw bytes over an invoke `Channel` instead of base64-encoded events — lower latency and no per-chunk encode/decode overhead.
- **Command palette and settings dialog** are lazy-loaded.
- **UI re-renders** are isolated via memoized panes and cached derived values.
- **Agent scanning** relaxed for hidden panes, with pre-filtered extractor regexes.
- **Session store** skips no-op updates and redundant ANSI stripping.

### Internal

- Added a release profile and vite build targets; dropped the unused JS opener dependency.

## [0.2.0](https://github.com/YIHSUAN603/Helm/releases/tag/v0.2.0) - 2026-07-07

_See the assets below to download and install this versioHelm v0.2.0_

### Fixed

- Renamed the app from aiterminal to Helm everywhere — window title, app identifier, installer name, and default shell env var (AITERMINAL_SHELL → HELM_SHELL). ⚠️ Upgrade note This release changes the app's bundle identifier (com.arieschao.aiterminal → com.arieschao.helm). Because of that:
- If you're upgrading from v0.1.x, this will install as a separate app rather than an in-place update — please uninstall the old "aiterminal" build after switching.
- Your saved preferences (theme, language, font, default shell/cwd) will reset to defaults, since they're stored under the new app identity.
- If you use a custom agents.json, you'll need to re-create it under the new config location (or copy it over). No functional/feature changes in this release — it's a housekeeping rename to match the project's actual name, Helm.n.

## [0.1.1](https://github.com/YIHSUAN603/Helm/releases/tag/v0.1.1) - 2026-07-06

_First working release_

> Released under the project's former name, `aiterminal`.

### Added

- Agent awareness — detects when an agent is thinking, running a tool, waiting for approval, done, or stuck, and pops up an approval prompt automatically (Ctrl/⌘+Shift+Y / Ctrl/⌘+Shift+N)
- tmux-style split view — split panes, keyboard-driven layout control
- Workspace-grouped sidebar — sessions organized into collapsible workspaces; approvals, cost, and changed files are scoped to the focused workspace
- Settings — theme presets, font, cursor, default shell/cwd
- Language support — UI strings externalized for i18n
- Auto-update — checks for and installs updates automatically on launch

### Fixed

- Fixed the release build failing during updater artifact signing (rotated the signing key)

---

`v0.1.0`, `v0.4.0` and `v0.9.0` are tagged in the repository but were never published as GitHub Releases, so they have no notes to summarise here. `v0.15.4` was built as a draft and never published. The `v0.8.0` release object lost its tag association upstream, so its heading links to that release's own ref rather than to `/releases/tag/v0.8.0`.
