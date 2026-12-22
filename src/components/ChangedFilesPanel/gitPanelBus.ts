// Command channel into the Git panel for callers that live outside it (the
// command palette, the diff viewer). The panel owns its state (selected
// worktree, commit draft, branch choice), so outsiders ask rather than reach in.
//
// A command nobody handles yet is kept as pending and delivered to the first
// listener that subscribes for it: the palette opens the panel and dispatches
// in the same tick, before the panel has mounted. Pending commands expire after
// PENDING_TTL_MS so a stale "commit" can never fire when the panel opens later.
// Pure module state, no DOM.

export type GitPanelCommand =
  | "refresh"
  | "focus-commit"
  | "focus-review"
  | "commit"
  | "push"
  | "pull"
  | "focus-worktree"
  | "focus-branch"
  | "switch-branch"
  | "open-worktree";

type Listener = { commands: ReadonlySet<GitPanelCommand>; handler: (command: GitPanelCommand) => void };

export const PENDING_TTL_MS = 2000;

const listeners = new Set<Listener>();
const pending = new Map<GitPanelCommand, number>();

export function dispatchGitPanelCommand(command: GitPanelCommand, now = Date.now()): void {
  let handled = false;
  for (const listener of [...listeners]) {
    if (!listener.commands.has(command)) continue;
    handled = true;
    listener.handler(command);
  }
  if (!handled) pending.set(command, now);
}

/** Subscribe for some commands; returns the unsubscribe function. */
export function onGitPanelCommand(
  commands: readonly GitPanelCommand[],
  handler: (command: GitPanelCommand) => void,
  now = Date.now(),
): () => void {
  const listener: Listener = { commands: new Set(commands), handler };
  listeners.add(listener);
  for (const command of commands) {
    const at = pending.get(command);
    if (at === undefined) continue;
    pending.delete(command);
    if (now - at <= PENDING_TTL_MS) handler(command);
  }
  return () => {
    listeners.delete(listener);
  };
}

/** Test hook: forget listeners and pending commands. */
export function resetGitPanelBus(): void {
  listeners.clear();
  pending.clear();
}
