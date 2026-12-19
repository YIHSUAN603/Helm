import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { gitChangedFiles, type GitChangesResult } from "../../ipc/git";
import { focusedWorkspaceId, useSessionStore } from "../../store/sessions";
import { useSettingsStore } from "../../store/settings";
import { useUiStore } from "../../store/ui";
import { useWorkspaceStore } from "../../store/workspaces";

interface WorkspaceChangesState {
  baseDir: string | undefined;
  result: GitChangesResult | undefined;
  refresh: () => void;
}

const WorkspaceChangesContext = createContext<WorkspaceChangesState>({
  baseDir: undefined,
  result: undefined,
  refresh: () => {},
});

export function useWorkspaceChanges() {
  return useContext(WorkspaceChangesContext);
}

export function WorkspaceChanges({ children }: { children: ReactNode }) {
  const workspaceId = useSessionStore(focusedWorkspaceId);
  const folder = useWorkspaceStore((s) => s.workspaces.find((w) => w.id === workspaceId)?.folder);
  const sessionCwd = useSessionStore((s) => s.sessions.find((session) => session.id === s.activeId)?.cwd);
  const defaultCwd = useSettingsStore((s) => s.defaultCwd);
  const open = useUiStore((s) => s.filesOpen);
  const baseDir = folder || sessionCwd || defaultCwd || undefined;
  const [loaded, setLoaded] = useState<{ workspaceId: string; baseDir: string; result: GitChangesResult }>();
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    if (!baseDir) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      if (!document.hidden) {
        const result = await gitChangedFiles(baseDir);
        if (disposed) return;
        setLoaded({ workspaceId, baseDir, result });
      }
      if (!disposed) timer = setTimeout(() => void poll(), open ? 5_000 : 15_000);
    };
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [baseDir, workspaceId, open, revision]);

  const result = loaded?.workspaceId === workspaceId && loaded.baseDir === baseDir
    ? loaded.result
    : undefined;

  return (
    <WorkspaceChangesContext.Provider value={{ baseDir, result, refresh }}>
      {children}
    </WorkspaceChangesContext.Provider>
  );
}
