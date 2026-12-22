import { pickFolder } from "../ipc/dialog";
import { focusActiveTerminal } from "../focus/focusUtils";
import { dispatchGitPanelCommand } from "../components/ChangedFilesPanel/gitPanelBus";
import { initialSessionTracker } from "../store/initialSession";
import { findWorkspaceByFolder } from "../store/launchFolder";
import { focusedWorkspaceId, useSessionStore } from "../store/sessions";
import { useUiStore } from "../store/ui";
import { expandWorkspace, useWorkspaceStore } from "../store/workspaces";
import { newSession, openFolderSession } from "./actions";

/** Both sidebar folder entry points share the same initialization behavior. */
export async function chooseWorkspaceFolder(workspaceId: string): Promise<void> {
  const workspace = useWorkspaceStore.getState().workspaces.find((w) => w.id === workspaceId);
  if (!workspace) {
    return;
  }
  const path = await pickFolder(workspace.folder);
  const workspaces = useWorkspaceStore.getState();
  if (!path || !workspaces.workspaces.some((w) => w.id === workspaceId)) {
    return;
  }
  const originalId = initialSessionTracker.takeCandidate(workspaceId, useSessionStore.getState().sessions);
  workspaces.setWorkspaceFolder(workspaceId, path);
  const replacementId = newSession(undefined, workspaceId);
  if (originalId) {
    initialSessionTracker.begin(workspaceId, originalId, replacementId);
  }
}

/** A home-directory fallback is usable, but does not qualify as a successful replacement. */
export function completeFolderSession(sessionId: string, requestedFolderStarted: boolean): void {
  const originalId = initialSessionTracker.finish(
    sessionId, requestedFolderStarted, useSessionStore.getState().sessions,
  );
  if (originalId) {
    useSessionStore.getState().closeSession(originalId);
  }
}

export function openWorktreeSpace(path: string): string {
  const existing = findWorkspaceByFolder(
    useWorkspaceStore.getState().workspaces,
    path,
    navigator.platform.startsWith("Win"),
  );
  const sessions = useSessionStore.getState();
  if (!existing || !sessions.sessions.some((session) => session.workspaceId === existing.id)) {
    return openFolderSession(path);
  }

  sessions.selectWorkspace(existing.id);
  expandWorkspace(existing.id);
  requestAnimationFrame(() => focusActiveTerminal());
  return existing.id;
}

export function openWorktreeLazyGit(path?: string): void {
  const ui = useUiStore.getState();
  if (ui.lazyGitTarget) return;
  const focusOrigin = document.activeElement;
  ui.setLazyGitTarget({
    id: crypto.randomUUID(),
    workspaceId: focusedWorkspaceId(useSessionStore.getState()),
    path,
    focusOrigin: focusOrigin instanceof HTMLElement ? focusOrigin : undefined,
  });
}

export function closeWorktreeLazyGit(id: string): void {
  const ui = useUiStore.getState();
  const target = ui.lazyGitTarget;
  if (target?.id !== id) return;
  ui.setLazyGitTarget(null);
  if (target.path) dispatchGitPanelCommand("refresh");
  requestAnimationFrame(() => {
    if (useUiStore.getState().lazyGitTarget) return;
    if (target.focusOrigin?.isConnected) {
      target.focusOrigin.focus();
      if (document.activeElement === target.focusOrigin) return;
    }
    if (target.focusOrigin?.closest('[data-focus-region="files"]') && useUiStore.getState().filesOpen) {
      dispatchGitPanelCommand("focus-review");
    } else {
      focusActiveTerminal();
    }
  });
}

export function toggleWorktreeLazyGit(): void {
  const target = useUiStore.getState().lazyGitTarget;
  if (target) closeWorktreeLazyGit(target.id);
  else openWorktreeLazyGit();
}
