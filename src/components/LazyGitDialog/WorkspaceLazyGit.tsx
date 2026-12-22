import { useEffect } from "react";
import { closeWorktreeLazyGit } from "../../commands/workspaceFolder";
import { useT } from "../../i18n";
import { useUiStore } from "../../store/ui";
import { useWorkspaceChanges } from "../ChangedFilesPanel/WorkspaceChanges";
import { LazyGitDialog } from "./LazyGitDialog";

export function WorkspaceLazyGit() {
  const t = useT();
  const target = useUiStore((s) => s.lazyGitTarget);
  const { baseDir, workspaceId, worktrees, lazyGitWorktree } = useWorkspaceChanges();
  const sameWorkspace = target?.workspaceId === workspaceId;
  const discoveredPath = sameWorkspace ? lazyGitWorktree?.path : undefined;

  useEffect(() => {
    if (!target || target.path || !discoveredPath) return;
    const ui = useUiStore.getState();
    if (ui.lazyGitTarget === target) ui.setLazyGitTarget({ ...target, path: discoveredPath });
  }, [target, discoveredPath]);

  if (!target) return null;

  const unavailable = !sameWorkspace ? "files.noWorktree"
    : !baseDir ? "files.chooseFolder"
    : worktrees?.status === "ok" ? "files.noWorktree"
    : worktrees ? `files.${worktrees.status}` : undefined;
  const message = !target.path && !discoveredPath && unavailable ? t(unavailable) : undefined;

  return (
    <LazyGitDialog
      key={target.id}
      id={target.id}
      path={target.path}
      message={message}
      onClose={() => closeWorktreeLazyGit(target.id)}
    />
  );
}
