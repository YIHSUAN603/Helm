import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { gitWorktrees, gitWorktreeStatus } from "../../ipc/git";
import { focusedWorkspaceId, useSessionStore } from "../../store/sessions";
import { useSettingsStore } from "../../store/settings";
import { useUiStore } from "../../store/ui";
import { useWorkspaceStore } from "../../store/workspaces";
import { isAvailableWorktree, selectGitWorktree, worktreeSelectionKey } from "./worktreeSelection";
import { onGitPanelCommand } from "./gitPanelBus";

function useGitPoll<Result>(
  path: string | undefined,
  key: string,
  interval: number,
  revision: number,
  load: (path: string) => Promise<Result>,
) {
  const [snapshot, setSnapshot] = useState<{ key: string; revision: number; result: Result }>();

  useEffect(() => {
    if (!path) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      if (!document.hidden) {
        const result = await load(path);
        if (disposed) return;
        setSnapshot({ key, revision, result });
      }
      if (!disposed) timer = setTimeout(() => void poll(), interval);
    };
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [path, key, interval, revision, load]);

  return snapshot?.key === key && path ? snapshot : undefined;
}

function useGitWorkspace() {
  const workspaceId = useSessionStore(focusedWorkspaceId);
  const workspace = useWorkspaceStore((s) => s.workspaces.find((w) => w.id === workspaceId));
  const sessionCwd = useSessionStore((s) => s.sessions.find((session) => session.id === s.activeId)?.cwd);
  const defaultCwd = useSettingsStore((s) => s.defaultCwd);
  const open = useUiStore((s) => s.filesOpen);
  const baseDir = workspace?.folder || sessionCwd || defaultCwd || undefined;
  const [choices, setChoices] = useState<Record<string, string>>({});
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  // Always mounted, so a stage from the diff viewer refreshes even with the panel closed.
  useEffect(() => onGitPanelCommand(["refresh"], refresh), [refresh]);
  const interval = open ? 5_000 : 15_000;
  const discovery = useGitPoll(baseDir, JSON.stringify([workspaceId, baseDir]), interval, revision, gitWorktrees);
  const worktrees = discovery?.result;
  const repo = worktrees?.status === "ok" ? worktrees : undefined;
  const preferredPath = repo ? choices[worktreeSelectionKey(workspaceId, repo)] : undefined;
  const selected = repo ? selectGitWorktree(repo, preferredPath) : undefined;
  const lazyGitWorktree = repo?.worktrees.find((tree) => tree.path === preferredPath && isAvailableWorktree(tree))
    ?? repo?.worktrees.find((tree) => tree.path === repo.currentRoot && isAvailableWorktree(tree))
    ?? selected;
  const selectWorktree = (path: string, spaceId = workspaceId) => {
    if (repo) setChoices((previous) => ({ ...previous, [worktreeSelectionKey(spaceId, repo)]: path }));
  };
  const statusKey = JSON.stringify([workspaceId, selected?.path, selected?.branch, selected?.detached]);
  const status = useGitPoll(selected?.path, statusKey, interval, revision, gitWorktreeStatus);
  const result = status?.result;
  const refreshing = !!baseDir && (discovery?.revision !== revision || (!!selected && status?.revision !== revision));
  const [mutating, setMutating] = useState(false);
  const inFlight = useRef(false);
  const [actionError, setActionError] = useState<{ path: string; message: string }>();
  const mutate = async (operation: () => Promise<void>) => {
    if (!selected || refreshing || inFlight.current) return false;
    inFlight.current = true;
    setMutating(true);
    setActionError(undefined);
    try {
      await operation();
      return true;
    } catch (error) {
      setActionError({
        path: selected.path,
        message: error instanceof Error ? error.message : String(error),
      });
      return false;
    } finally {
      refresh();
      inFlight.current = false;
      setMutating(false);
    }
  };
  return {
    baseDir,
    workspaceId,
    workspaceName: workspace?.name,
    worktrees,
    selected,
    lazyGitWorktree,
    selectWorktree,
    result,
    refresh,
    refreshing,
    mutating,
    mutate,
    actionError: actionError?.path === selected?.path ? actionError?.message : undefined,
  };
}

const WorkspaceChangesContext = createContext<ReturnType<typeof useGitWorkspace> | null>(null);

export function useWorkspaceChanges() {
  const changes = useContext(WorkspaceChangesContext);
  if (!changes) throw new Error("The Git panel must be inside WorkspaceChanges.");
  return changes;
}

export function WorkspaceChanges({ children }: { children: ReactNode }) {
  const changes = useGitWorkspace();
  return (
    <WorkspaceChangesContext.Provider value={changes}>
      {children}
    </WorkspaceChangesContext.Provider>
  );
}
