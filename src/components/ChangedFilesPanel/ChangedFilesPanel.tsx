import { memo, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { activateSession } from "../../commands/actions";
import { openReview } from "../../commands/review";
import { focusedWorkspaceId, useSessionStore, type Session } from "../../store/sessions";
import { useUiStore, type DiffTarget } from "../../store/ui";
import { sessionsInWorkspace } from "../../store/workspaceGroups";
import { displayFolderPath } from "../../store/launchFolder";
import { focusActiveTerminal, focusRegion, handleDismissKey } from "../../focus/focusUtils";
import { handleListKey, hasNonShiftModifier } from "../../focus/listNav";
import { useT } from "../../i18n";
import {
  gitCommitStaged, gitFetch, gitPull, gitPush, gitStageFile, gitSwitchBranch, gitTrackBranch,
  type GitChangedFile, type GitWorktree, type GitWorktreeFile,
} from "../../ipc/git";
import { useWorkspaceChanges } from "./WorkspaceChanges";
import { GitPanelResizer, loadGitPanelWidth } from "./GitPanelResizer";
import { isAvailableWorktree } from "./worktreeSelection";
import { resolveGitPanelKey, type GitPanelFocus } from "./gitPanelKeymap";
import { onGitPanelCommand, type GitPanelCommand } from "./gitPanelBus";
import { focusAfterStage, type StageFocusTarget } from "./stageFocus";
import "./ChangedFilesPanel.css";

const GIT_OP_LABELS = {
  added: "A",
  modified: "M",
  deleted: "D",
  untracked: "?",
  conflicted: "!",
};

/** Rows and Agent-section headers share one j/k/g/G list. */
const LIST_ITEM_SELECTOR = ".file-row, .files-group-header";

interface FileAction {
  stage: boolean;
  disabled: boolean;
  run: () => void;
}

function FileRow({ target, action, entry }: { target: DiffTarget; action?: FileAction; entry?: boolean }) {
  const t = useT();
  const git = target.repoRoot !== undefined;
  const actionLabel = action && t(action.stage ? "files.stage" : "files.unstage", { path: target.path });
  const actionKey = action?.stage ? "s" : "u";
  return (
    <div className="file-row-container">
      <button
        className="file-row"
        data-region-entry={entry ? "" : undefined}
        data-file-path={target.path}
        data-scope={"scope" in target ? target.scope : undefined}
        title={t("files.openDiff", { path: target.path })}
        aria-label={t("files.openDiff", { path: target.path })}
        aria-description={git ? t(`files.op.${target.op}`) : target.op}
        onClick={() => useUiStore.getState().openDiff(target)}
      >
        <span className={`file-op op-${target.op.toLowerCase()}`} title={git ? t(`files.op.${target.op}`) : undefined}>
          {git ? GIT_OP_LABELS[target.op] : target.op}
        </span>
        <span className="file-path">{displayFolderPath(target.path, 46)}</span>
      </button>
      {action && (
        <button
          className="files-icon-button file-action"
          data-file-path={target.path}
          aria-disabled={action.disabled}
          aria-label={actionLabel}
          title={`${actionLabel} (${actionKey})`}
          onClick={action.run}
        >
          <span aria-hidden="true">{action.stage ? "+" : "−"}</span>
        </button>
      )}
    </div>
  );
}

// Session references stay stable when files stream into other sessions.
const SessionFileGroup = memo(function SessionFileGroup({ session, entry }: { session: Session; entry: boolean }) {
  const files = session.changedFiles ?? [];
  return (
    <div className="files-group">
      <button
        className="files-group-header"
        data-region-entry={entry ? "" : undefined}
        title={session.title} onClick={() => activateSession(session.id)}>
        <span className="files-group-title">{session.title}</span>
        <span className="files-group-count">{files.length}</span>
      </button>
      {files.map((file) => <FileRow key={file.path} target={{ ...file, sessionId: session.id }} />)}
    </div>
  );
});

interface GitSection {
  name: "staged" | "unstaged" | "untracked" | "conflicts";
  scope: "staged" | "unstaged";
  files: GitChangedFile[];
}

function groupGitFiles(files: GitWorktreeFile[]): GitSection[] {
  const staged: GitSection = { name: "staged", scope: "staged", files: [] };
  const unstaged: GitSection = { name: "unstaged", scope: "unstaged", files: [] };
  const untracked: GitSection = { name: "untracked", scope: "unstaged", files: [] };
  const conflicts: GitSection = { name: "conflicts", scope: "unstaged", files: [] };
  for (const { path, op, staged: indexOp, unstaged: worktreeOp } of files) {
    if (op === "conflicted" || worktreeOp === "conflicted") {
      conflicts.files.push({ path, op: "conflicted" });
      continue;
    }
    if (indexOp) staged.files.push({ path, op: indexOp });
    if (worktreeOp === "untracked" || op === "untracked") {
      untracked.files.push({ path, op: "untracked" });
    } else if (worktreeOp) {
      unstaged.files.push({ path, op: worktreeOp });
    }
  }
  return [conflicts, staged, unstaged, untracked];
}

function worktreeLabel(
  worktree: GitWorktree,
  currentRoot: string,
  primaryBranch: string | undefined,
  t: ReturnType<typeof useT>,
): string {
  const branch = worktree.branch ?? t(worktree.bare ? "files.bare" : "files.detached");
  const flags = [
    worktree.path === currentRoot && t("files.currentWorktree"),
    primaryBranch && worktree.branch === primaryBranch && t("files.primaryBranch"),
    worktree.locked && t("files.locked"),
    worktree.prunable && t("files.unavailable"),
  ].filter(Boolean);
  const label = `${branch} · ${worktree.path}`;
  return flags.length ? `${label} (${flags.join(", ")})` : label;
}

/** Classify the focused element for resolveGitPanelKey. */
function panelFocusOf(target: EventTarget): GitPanelFocus {
  if (!(target instanceof HTMLElement)) return "panel";
  if (target.matches("textarea, input, select, [contenteditable]:not([contenteditable='false'])")) return "text";
  return target.matches(".file-row") ? "row" : "panel";
}

function focusById(id: string): boolean {
  const el = document.getElementById(id);
  if (!el) return false;
  el.focus();
  return true;
}

/** Focus the first list item, or the panel's entry point when the list is empty. */
function focusFirstListItem(panel: HTMLElement | null): void {
  const first = panel?.querySelector<HTMLElement>(`.files-list :is(${LIST_ITEM_SELECTOR})`);
  if (first) first.focus();
  else focusRegion("files");
}

/** Bus commands may arrive before the panel has loaded; retry for about a second. */
const BUS_RETRY_FRAMES = 60;

const PANEL_COMMANDS: GitPanelCommand[] = [
  "focus-commit", "focus-review", "commit", "pull", "push", "focus-worktree", "focus-branch", "switch-branch",
  "open-worktree",
];

interface ChangedFilesPanelProps {
  onOpenWorktree: (path: string, branch?: string) => string | null | void;
  onOpenLazyGit: (path: string) => void;
}

export function ChangedFilesPanel({ onOpenWorktree, onOpenLazyGit }: ChangedFilesPanelProps) {
  const open = useUiStore((s) => s.filesOpen);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  if (!open) return null;
  return (
    <ChangedFilesPanelContent
      onOpenWorktree={onOpenWorktree}
      onOpenLazyGit={onOpenLazyGit}
      drafts={drafts}
      updateDraft={(path, value) => setDrafts((previous) => ({ ...previous, [path]: value }))}
    />
  );
}

function ChangedFilesPanelContent({
  onOpenWorktree,
  onOpenLazyGit,
  drafts,
  updateDraft,
}: ChangedFilesPanelProps & {
  drafts: Record<string, string>;
  updateDraft: (path: string, value: string) => void;
}) {
  const t = useT();
  const setFilesOpen = useUiStore((s) => s.setFilesOpen);
  const {
    baseDir, workspaceId, workspaceName, worktrees, selected, selectWorktree,
    result, refresh, refreshing, mutating, mutate, actionError,
  } = useWorkspaceChanges();
  const agentGroups = useSessionStore(
    useShallow((s) =>
      sessionsInWorkspace(s.sessions, focusedWorkspaceId(s)).filter(
        (session) => (session.changedFiles?.length ?? 0) > 0,
      ),
    ),
  );
  const repo = worktrees?.status === "ok" ? worktrees : undefined;
  const status = result?.status === "ok" ? result : undefined;
  const sections = groupGitFiles(status?.files ?? []);
  const hasStaged = sections.some(({ name, files }) => name === "staged" && files.length > 0);
  const hasConflicts = sections.some(({ name, files }) => name === "conflicts" && files.length > 0);
  const hasWorktrees = !!repo?.worktrees.some(isAvailableWorktree);
  // The region entry is the first list item whenever the list has one, so
  // Ctrl+A f / Ctrl+A Tab land on a file; the header controls are the
  // fallback only for an empty list.
  const firstSection = selected && status?.files.length ? sections.find(({ files }) => files.length > 0)?.name : undefined;
  const hasListItems = !!firstSection || agentGroups.length > 0;
  const selectedBranch = selected?.detached ? undefined : selected?.branch;
  const selectedHead = selected?.detached ? selected.head : undefined;
  const hasCommitTarget = !!(selectedBranch || selectedHead);
  const checkoutKey = JSON.stringify([selected?.path, selectedBranch, selectedHead]);
  const message = selected ? drafts[checkoutKey] ?? "" : "";
  const busy = refreshing || mutating;
  const canCommit = hasCommitTarget && hasStaged && !hasConflicts && !!message.trim() && !busy;
  const sync = selectedBranch ? status?.sync : undefined;
  // Without an upstream, pushing publishes the branch even when it has no new commits.
  const canPush = !!sync?.remote && (!sync.tracking || sync.ahead > 0) && !busy;
  // The behind count is only as fresh as the last fetch, and pull fetches first,
  // so any tracking branch may pull.
  const canPull = !!sync?.tracking && !busy;
  const [branchChoice, setBranchChoice] = useState<{ checkout: string; value: string }>();
  const [fetching, setFetching] = useState(false);
  const branches = repo?.branches ?? [];
  const remoteBranches = repo?.remoteBranches ?? [];
  const choice = branchChoice?.checkout === checkoutKey ? branchChoice.value : undefined;
  const localBranch = branches.find((branch) => choice === `local:${branch}`) ?? selectedBranch;
  const remoteBranch = remoteBranches.find((branch) => choice === `remote:${branch}`);
  const branchValue = remoteBranch ? `remote:${remoteBranch}` : localBranch ? `local:${localBranch}` : "";
  const branchWorktree = localBranch && !remoteBranch ? repo?.worktrees.find(
    ({ branch, path }) => branch === localBranch && path !== selected?.path,
  ) : undefined;
  const canSwitchBranch = !!(remoteBranch || (localBranch && localBranch !== selectedBranch)) && !busy
    && (!branchWorktree || isAvailableWorktree(branchWorktree));
  const canFetch = !!repo?.hasRemotes && !busy;
  const [width, setWidth] = useState(loadGitPanelWidth);
  const panelRef = useRef<HTMLElement>(null);
  const reviewFocus = useRef<{ root: string; path: string; scope?: string } | undefined>(undefined);
  // Set when a stage change starts from a focused row (or its +/- button):
  // once the refresh lands, focus moves to `target` (or the list entry).
  const stageFocus = useRef<{ root: string; target: StageFocusTarget | null } | null>(null);

  // Opening focuses the region entry, but Git status arrives asynchronously:
  // until then the entry is a header control. Move to the first list item once
  // it appears, as long as focus is still where the panel itself put it.
  const openFocus = useRef<Element | null>(null);
  useEffect(() => {
    focusRegion("files");
    openFocus.current = document.activeElement;
  }, []);
  useEffect(() => {
    const fallback = openFocus.current;
    if ((!hasListItems && !selected) || !fallback) return;
    if (document.activeElement !== fallback) {
      openFocus.current = null;
      return;
    }
    focusRegion("files");
    openFocus.current = hasListItems ? null : document.activeElement;
  }, [hasListItems, selected]);
  useEffect(() => {
    const pending = stageFocus.current;
    const panel = panelRef.current;
    if (!pending || !panel || busy) return;
    stageFocus.current = null;
    if (selected?.path !== pending.root) return;
    // Only repair focus that the refresh took away; a row that survived (failed
    // mutation) or a user who already moved on keeps their focus.
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    const replacement = pending.target && [...panel.querySelectorAll<HTMLElement>(".file-row")].find(
      (row) => row.dataset.filePath === pending.target?.path && row.dataset.scope === pending.target?.scope,
    );
    if (replacement) replacement.focus();
    else focusRegion("files");
  }, [busy, result, selected?.path]);

  const close = () => {
    setFilesOpen(false);
    focusActiveTerminal();
  };
  const openInSpace = (worktree: GitWorktree) => {
    const spaceId = onOpenWorktree(worktree.path, worktree.branch);
    if (typeof spaceId === "string") selectWorktree(worktree.path, spaceId);
  };
  const switchBranch = () => {
    if (!selected || !canSwitchBranch) return;
    if (branchWorktree) {
      selectWorktree(branchWorktree.path);
      return;
    }
    void mutate(async () => {
      if (remoteBranch) {
        const trackedBranch = await gitTrackBranch(selected.path, remoteBranch);
        setBranchChoice({ checkout: checkoutKey, value: `local:${trackedBranch}` });
        return;
      }
      if (localBranch) await gitSwitchBranch(selected.path, localBranch);
      // Switching off the default branch should keep this worktree selected.
      selectWorktree(selected.path);
    });
  };
  const fetchBranches = async () => {
    if (!selected || !canFetch) return;
    setFetching(true);
    try {
      await mutate(() => gitFetch(selected.path));
    } finally {
      setFetching(false);
    }
  };
  const changeStage = (root: string, path: string, scope: "staged" | "unstaged", stage: boolean) => {
    if (busy) return;
    const active = document.activeElement;
    const container = active instanceof HTMLElement ? active.closest(".file-row-container") : null;
    const row = container?.querySelector<HTMLElement>(".file-row");
    if (row?.dataset.filePath === path && row.dataset.scope === scope) {
      stageFocus.current = { root, target: focusAfterStage(sections, path, scope) };
    }
    void mutate(() => gitStageFile(root, path, stage));
  };
  const commit = async () => {
    if (!selected || !canCommit) return;
    const { path } = selected;
    if (await mutate(() => gitCommitStaged(path, message, selectedBranch, selectedHead))) updateDraft(checkoutKey, "");
  };
  const push = () => {
    if (!selected || !selectedBranch || !canPush) return;
    const { path } = selected;
    void mutate(() => gitPush(path, selectedBranch));
  };
  const pull = () => {
    if (!selected || !selectedBranch || !canPull) return;
    const { path } = selected;
    void mutate(() => gitPull(path, selectedBranch));
  };
  const refreshIfIdle = () => {
    if (!mutating) refresh();
  };

  /** s / u / - on a focused Git row. Agent rows carry no scope and do nothing. */
  const stageRow = (row: HTMLElement, mode: "stage" | "unstage" | "toggle") => {
    const path = row.dataset.filePath;
    const scope = row.dataset.scope;
    if (!selected || !path || (scope !== "staged" && scope !== "unstaged")) return;
    const stage = scope !== "staged";
    if ((mode === "stage" && !stage) || (mode === "unstage" && stage)) return;
    changeStage(selected.path, path, scope, stage);
  };

  /** { / }: first row of the previous / next non-empty Git section, wrapping. */
  const jumpSection = (row: HTMLElement, step: 1 | -1) => {
    const panel = panelRef.current;
    if (!panel) return;
    const groups = [...panel.querySelectorAll<HTMLElement>("[data-git-section]")]
      .filter((group) => group.querySelector(".file-row"));
    if (groups.length === 0) return;
    const current = groups.indexOf(row.closest<HTMLElement>("[data-git-section]") as HTMLElement);
    const next = current < 0
      ? (step === 1 ? 0 : groups.length - 1)
      : (current + step + groups.length) % groups.length;
    groups[next].querySelector<HTMLElement>(".file-row")?.focus();
  };

  const onPanelKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (handleDismissKey(e, close)) return;
    const target = e.target as HTMLElement;
    if (
      !hasNonShiftModifier(e)
      && e.key !== "g"
      && target.matches(LIST_ITEM_SELECTOR)
      && handleListKey(e.key, target.closest(".files-list"), LIST_ITEM_SELECTOR)
    ) {
      e.preventDefault();
      return;
    }
    const action = resolveGitPanelKey(e, panelFocusOf(target));
    if (!action) return;
    e.preventDefault();
    switch (action) {
      case "stage":
      case "unstage":
        stageRow(target, action);
        break;
      case "toggle-stage":
        stageRow(target, "toggle");
        break;
      case "prev-section":
        jumpSection(target, -1);
        break;
      case "next-section":
        jumpSection(target, 1);
        break;
      case "focus-commit":
        focusById("git-commit-message");
        break;
      case "focus-worktree":
        focusById("git-worktree");
        break;
      case "focus-branch":
        focusById("git-branch");
        break;
      case "open-worktree":
        if (selected) openInSpace(selected);
        break;
      case "open-lazygit":
        if (selected && !e.repeat) onOpenLazyGit(selected.path);
        break;
      case "push":
        push();
        break;
      case "pull":
        pull();
        break;
      case "refresh":
        refreshIfIdle();
        break;
    }
  };

  const onCommitKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      void commit();
    } else if (e.key === "Escape") {
      // Back to the list rather than closing the panel (two-step Escape).
      e.preventDefault();
      e.stopPropagation();
      focusFirstListItem(panelRef.current);
    }
  };

  // Bus commands (palette, diff viewer) use the latest render's state through a
  // ref, so the subscription is made once and a pending command isn't lost to
  // a resubscribe. A handler returns false when what it needs isn't rendered yet.
  const busHandler = useRef<(command: GitPanelCommand) => boolean>(() => false);
  useEffect(() => {
    busHandler.current = (command) => {
      switch (command) {
        case "focus-commit":
          return focusById("git-commit-message");
        case "focus-review": {
          const review = reviewFocus.current;
          const rows = panelRef.current?.querySelectorAll<HTMLElement>(".file-row[data-file-path][data-scope]");
          const matches = review && review.root === selected?.path && rows
            ? Array.from(rows).filter((row) => row.dataset.filePath === review.path)
            : [];
          const row = matches.find((item) => item.dataset.scope === review?.scope) ?? matches[0];
          if (row) row.focus();
          else focusRegion("files");
          return true;
        }
        case "focus-worktree":
          return focusById("git-worktree");
        case "focus-branch":
          return focusById("git-branch");
        case "commit":
          if (canCommit) {
            void commit();
            return true;
          }
          return focusById("git-commit-message");
        case "push":
          push();
          return true;
        case "pull":
          pull();
          return true;
        case "switch-branch":
          if (canSwitchBranch) {
            switchBranch();
            return true;
          }
          return focusById("git-branch");
        case "open-worktree":
          if (!selected) return false;
          openInSpace(selected);
          return true;
        default:
          return true;
      }
    };
  });
  useEffect(() => {
    const frames = new Set<number>();
    const attempt = (command: GitPanelCommand, left: number) => {
      if (busHandler.current(command) || left <= 0) return;
      const frame = requestAnimationFrame(() => {
        frames.delete(frame);
        attempt(command, left - 1);
      });
      frames.add(frame);
    };
    const unsubscribe = onGitPanelCommand(PANEL_COMMANDS, (command) => attempt(command, BUS_RETRY_FRAMES));
    return () => {
      unsubscribe();
      for (const frame of frames) cancelAnimationFrame(frame);
    };
  }, []);

  const readError = worktrees && worktrees.status !== "ok" ? worktrees : result?.status !== "ok" ? result : undefined;
  const statusLabel = readError ? `files.${readError.status}`
    : !baseDir ? "files.chooseFolder"
    : !repo || (selected && !status) ? "files.loading"
    : !selected ? (hasWorktrees ? "files.selectWorktree" : "files.noWorktree")
    : "files.gitClean";
  const commitTarget = selectedBranch ? t("files.commitTarget", { branch: selectedBranch })
    : selectedHead ? t("files.commitTargetDetached", { head: selectedHead.slice(0, 7) })
    : t("files.commitDetached");
  const pushTitle = !sync?.remote ? t("files.pushNoRemote")
    : sync.tracking && sync.ahead === 0 ? t("files.pushUpToDate", { target: sync.target ?? "" })
    : t(sync.tracking ? "files.pushTo" : "files.publishTo", { target: sync.target ?? "" });
  const branchAction = t(branchWorktree ? "files.viewBranchWorktree" : remoteBranch ? "files.trackBranch" : "files.switchBranch");

  return (
    <aside
      ref={panelRef}
      className="files-panel"
      id="workspace-changes"
      style={{ width }}
      aria-labelledby="workspace-changes-heading"
      data-focus-region="files"
      onKeyDown={onPanelKeyDown}
      onFocusCapture={(event) => {
        const row = (event.target as HTMLElement).closest<HTMLElement>(".file-row[data-scope]");
        const path = row?.dataset.filePath;
        if (selected && path) reviewFocus.current = { root: selected.path, path, scope: row?.dataset.scope };
      }}
    >
      <GitPanelResizer panelRef={panelRef} width={width} onWidthChange={setWidth} />
      <header className="files-header">
        <div className="files-heading">
          <h2 id="workspace-changes-heading">{t("files.gitTitle")}</h2>
          {workspaceName && (
            <p className="files-space" title={workspaceName}>{t("files.currentSpace", { name: workspaceName })}</p>
          )}
        </div>
        <div className="files-actions">
          {baseDir && (
            <button
              className="files-icon-button"
              aria-disabled={mutating}
              aria-label={t("files.refresh")}
              title={`${t("files.refresh")} (R)`}
              onClick={refreshIfIdle}
            >
              <span aria-hidden="true">↻</span>
            </button>
          )}
          <button
            className="files-icon-button"
            data-region-entry={!hasListItems && !hasWorktrees ? "" : undefined}
            aria-label={t("files.close")}
            title={`${t("files.close")} (Esc)`}
            onClick={close}
          >
            <span aria-hidden="true">×</span>
          </button>
        </div>
      </header>

      {repo && (
        <div className="files-worktree">
          <div className="files-worktree-heading">
            <label className="files-field-label" htmlFor="git-worktree">{t("files.worktree")}</label>
            <button
              type="button"
              className="files-button"
              onClick={() => useUiStore.getState().setWorktreeWorkspaceId(workspaceId, selected?.path ?? baseDir)}
            >
              {t("files.newWorktree")}
            </button>
          </div>
          <select
            className="files-select"
            id="git-worktree"
            title={`${t("files.worktree")} (w)`}
            data-region-entry={!hasListItems && !selected && hasWorktrees ? "" : undefined}
            value={selected?.path ?? ""}
            disabled={!hasWorktrees}
            onChange={(event) => selectWorktree(event.target.value)}
          >
            {!selected && <option value="" disabled>{t("files.worktree")}</option>}
            {repo.worktrees.map((worktree) => (
              <option key={worktree.path} value={worktree.path} disabled={!isAvailableWorktree(worktree)}>
                {worktreeLabel(worktree, repo.currentRoot, repo.primaryBranch, t)}
              </option>
            ))}
          </select>
          {selected && (
            <>
              <dl className="files-worktree-details">
                <dt>{t("files.path")}</dt>
                <dd title={selected.path}>{displayFolderPath(selected.path, 44)}</dd>
              </dl>
              <div className="files-worktree-actions">
                <button
                  type="button"
                  className="files-button"
                  title={`${t("files.openWorktree")} (o)`}
                  onClick={() => openInSpace(selected)}
                >
                  {t("files.openWorktree")}
                </button>
                <button
                  type="button"
                  className="files-button"
                  data-region-entry={!hasListItems ? "" : undefined}
                  title={`${t("files.openLazyGit")} (g)`}
                  onClick={() => onOpenLazyGit(selected.path)}
                >
                  {t("files.openLazyGit")}
                </button>
                <button
                  type="button"
                  className="files-button"
                  title={`${t("files.reviewAll")} (Ctrl+A v)`}
                  onClick={() => openReview(selected.path)}
                >
                  {t("files.reviewAll")}
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {repo && selected && (
        <div className="files-branch-picker">
          <div className="files-branch-heading">
            <label className="files-field-label" htmlFor="git-branch">{t("files.branch")}</label>
            <button
              type="button"
              className="files-button"
              aria-disabled={!canFetch}
              title={t(repo.hasRemotes ? "files.fetchBranches" : "files.fetchNoRemote")}
              onClick={() => void fetchBranches()}
            >
              {t(fetching ? "files.fetchingBranches" : "files.fetchBranches")}
            </button>
          </div>
          <div className="files-branch-controls">
            <select
              className="files-select"
              id="git-branch"
              title={`${t("files.branch")} (b)`}
              aria-describedby="git-branch-current"
              value={branchValue}
              disabled={branches.length === 0 && remoteBranches.length === 0}
              onChange={(event) => setBranchChoice({ checkout: checkoutKey, value: event.target.value })}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.shiftKey || hasNonShiftModifier(event)) return;
                event.preventDefault();
                switchBranch();
              }}
            >
              {!selectedBranch && <option value="" disabled>{t("files.detached")}</option>}
              {(selectedBranch || branches.length > 0) && (
                <optgroup label={t("files.localBranches")}>
                  {selectedBranch && !branches.includes(selectedBranch) && (
                    <option value={`local:${selectedBranch}`}>{selectedBranch}</option>
                  )}
                  {branches.map((branch) => (
                    <option key={branch} value={`local:${branch}`}>
                      {branch}{branch === repo.primaryBranch && ` (${t("files.primaryBranch")})`}
                    </option>
                  ))}
                </optgroup>
              )}
              {remoteBranches.length > 0 && (
                <optgroup label={t("files.remoteBranches")}>
                  {remoteBranches.map((branch) => (
                    <option key={branch} value={`remote:${branch}`}>{branch}</option>
                  ))}
                </optgroup>
              )}
            </select>
            <button
              type="button"
              className="files-button"
              aria-disabled={!canSwitchBranch}
              title={`${branchAction} (Enter)`}
              onClick={switchBranch}
            >
              {branchAction}
            </button>
          </div>
          <p id="git-branch-current" className="files-branch-current" title={selectedBranch ?? selectedHead}>
            {t("files.currentBranch", { branch: selectedBranch ?? t("files.detached") })}
            {branchWorktree && (
              <span className="files-branch-worktree" title={branchWorktree.path}>
                {isAvailableWorktree(branchWorktree)
                  ? t("files.branchInWorktree", { path: displayFolderPath(branchWorktree.path, 36) })
                  : t("files.branchWorktreeUnavailable")}
              </span>
            )}
          </p>
        </div>
      )}

      {actionError && (
        <div className="files-error" role="alert">
          <strong>{t("files.actionError")}</strong>
          <span>{actionError}</span>
        </div>
      )}
      <div className="files-list">
        {selected && status?.files.length ? (
          <div aria-busy={busy}>
            {sections.map(({ name, scope, files }) => files.length > 0 && (
              <section className="files-group" key={name} data-git-section={name} aria-labelledby={`git-group-${name}`}>
                <h3 className="files-section-label" id={`git-group-${name}`}>
                  {t(`files.${name}`)}
                  <span className="files-group-count">{files.length}</span>
                </h3>
                {files.map((file, index) => (
                  <FileRow
                    key={file.path}
                    entry={name === firstSection && index === 0}
                    target={{ ...file, repoRoot: status.repoRoot, repoFiles: files, scope }}
                    action={{
                      stage: scope !== "staged",
                      disabled: busy,
                      run: () => changeStage(selected.path, file.path, scope, scope !== "staged"),
                    }}
                  />
                ))}
              </section>
            ))}
          </div>
        ) : (
          <div className="files-empty" role="status">
            {t(statusLabel)}
            {readError?.message && <span className="files-error-detail">{readError.message}</span>}
          </div>
        )}
        {agentGroups.length > 0 && (
          <section aria-labelledby="git-group-agents">
            <h3 className="files-section-label" id="git-group-agents">{t("files.agentSection")}</h3>
            {agentGroups.map((session, index) => (
              <SessionFileGroup key={session.id} session={session} entry={!firstSection && index === 0} />
            ))}
          </section>
        )}
      </div>

      {selected && status && (
        <form className="files-commit" onSubmit={(e) => { e.preventDefault(); void commit(); }}>
          <label className="files-field-label" htmlFor="git-commit-message">{t("files.commitMessage")}</label>
          <textarea
            id="git-commit-message"
            className="files-commit-message"
            title={`${t("files.commitMessage")} (c)`}
            onKeyDown={onCommitKeyDown}
            value={message}
            rows={2}
            readOnly={mutating || !hasCommitTarget}
            onChange={(e) => updateDraft(checkoutKey, e.target.value)}
          />
          <div className="files-commit-actions">
            <span className="files-commit-target" title={selectedBranch ?? selectedHead}>{commitTarget}</span>
            <button
              className="files-button files-commit-button"
              type="submit"
              title={`${t("files.commit")} (Ctrl/⌘+Enter)`}
              aria-disabled={!canCommit}
            >
              {t("files.commit")}
            </button>
          </div>
          {sync && (
            <div className="files-commit-actions files-sync">
              <span
                className="files-commit-target"
                title={t("files.syncCounts", { ahead: sync.ahead, behind: sync.behind })}
              >
                {sync.tracking ? `${sync.target ?? ""} ↑${sync.ahead} ↓${sync.behind}` : sync.target ?? t("files.pushNoRemote")}
              </span>
              <span className="files-sync-buttons">
                <button
                  className="files-button"
                  type="button"
                  title={`${sync.tracking ? t("files.pullFrom", { target: sync.target ?? "" }) : t("files.pullNoUpstream")} (p)`}
                  aria-disabled={!canPull}
                  onClick={pull}
                >
                  {t("files.pull")}
                </button>
                <button
                  className="files-button"
                  type="button"
                  title={`${pushTitle} (P)`}
                  aria-disabled={!canPush}
                  onClick={push}
                >
                  {t(sync.tracking ? "files.push" : "files.publish")}
                </button>
              </span>
            </div>
          )}
        </form>
      )}
    </aside>
  );
}
