import { useCallback, useEffect, useMemo, useState } from "react";
import { resolveDiffBase, type DiffBase } from "../../diff/diffTarget";
import { parseUnifiedDiff } from "../../diff/parseUnifiedDiff";
import { gitDiffFile, type GitDiffResult, type GitDiffScope } from "../../ipc/git";
import { useSessionStore } from "../../store/sessions";
import { useSettingsStore } from "../../store/settings";
import type { DiffTarget } from "../../store/ui";
import { onGitPanelCommand } from "../ChangedFilesPanel/gitPanelBus";
import { highlightDiff } from "./highlightDiff";

interface ScopeSelection {
  scope: GitDiffScope;
  root: string;
  path: string;
}

let lastScope: { key: string; selection: ScopeSelection } | undefined;

export function useDiffFile(target: DiffTarget | null) {
  const defaultCwd = useSettingsStore((s) => s.defaultCwd);
  const initialScope = target?.repoRoot !== undefined ? target.scope ?? "all" : undefined;
  const targetKey = JSON.stringify([target?.repoRoot, target?.sessionId, target?.path, initialScope]);
  const [selection, setSelection] = useState<(ScopeSelection & { target: DiffTarget }) | undefined>(() =>
    target && lastScope?.key === targetKey ? { ...lastScope.selection, target } : undefined,
  );
  const [fetched, setFetched] = useState<{ key: string; result: GitDiffResult }>();
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision((n) => n + 1), []);
  const selected = selection?.target === target ? selection : undefined;

  // The session cwd is fixed. A snapshot avoids subscribing to streaming edits.
  const base = useMemo<DiffBase | undefined>(() => {
    if (!target) return;
    if (target.repoRoot !== undefined) return { baseDir: target.repoRoot, path: target.path };
    const session = useSessionStore.getState().sessions.find((s) => s.id === target.sessionId);
    return resolveDiffBase(target, session, defaultCwd);
  }, [target, defaultCwd]);
  const blocked = base?.reason;
  const baseDir = selected?.root ?? base?.baseDir;
  const path = selected?.path ?? base?.path;
  // Agent paths can be absolute or cwd-relative. Only use scoped IPC after
  // the first lookup has resolved a worktree root and repo-relative path.
  const scope = selected?.scope ?? initialScope;
  const key = JSON.stringify([baseDir, path, scope, target?.sessionId]);
  const result = fetched?.key === key ? fetched.result : undefined;
  const root = target?.repoRoot ?? selected?.root ?? result?.repoRoot;
  const relative = target?.repoRoot !== undefined ? target.path : selected?.path ?? result?.path;
  const selectScope = (next: GitDiffScope) => {
    if (!target || !root || !relative || next === (scope ?? "all")) return;
    setSelection({ target, scope: next, root, path: relative });
  };
  const rememberScope = () => {
    lastScope = selected ? {
      key: targetKey,
      selection: { scope: selected.scope, root: selected.root, path: selected.path },
    } : undefined;
  };

  useEffect(() => {
    window.addEventListener("focus", reload);
    const unsubscribe = onGitPanelCommand(["refresh"], reload);
    return () => {
      unsubscribe();
      window.removeEventListener("focus", reload);
    };
  }, [reload]);

  // Refresh the existing body in place. A revision isn't part of the key,
  // so loading never replaces a scrollable patch with a one-line placeholder.
  useEffect(() => {
    if (blocked || !path) return;
    let cancelled = false;
    void gitDiffFile({ baseDir, path, scope }).then((result) => {
      if (!cancelled) setFetched({ key, result });
    });
    return () => { cancelled = true; };
  }, [baseDir, blocked, path, scope, key, revision]);

  const patch = result?.status === "ok" || result?.status === "untracked" ? result.patch : undefined;
  const parsed = useMemo(() => patch === undefined ? undefined : parseUnifiedDiff(patch), [patch]);
  const highlighted = useMemo(() => highlightDiff(path ?? "", parsed?.hunks ?? []), [path, parsed]);
  return {
    key, result, blocked, parsed, highlighted, reload, rememberScope,
    scope: scope ?? "all", selectScope: root ? selectScope : undefined,
  };
}
