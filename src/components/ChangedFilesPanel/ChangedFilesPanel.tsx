import { memo, useEffect, useRef, useState, type MouseEvent } from "react";
import { useShallow } from "zustand/react/shallow";
import { activateSession } from "../../commands/actions";
import { focusedWorkspaceId, useSessionStore, type Session } from "../../store/sessions";
import { useUiStore, type DiffTarget } from "../../store/ui";
import { sessionsInWorkspace } from "../../store/workspaceGroups";
import { displayFolderPath } from "../../store/launchFolder";
import { focusActiveTerminal, focusRegion, handleDismissKey } from "../../focus/focusUtils";
import { handleListKey, hasNonShiftModifier } from "../../focus/listNav";
import { useT } from "../../i18n";
import {
  gitCommitStaged, gitStageFile, gitSwitchBranch,
  type GitChangedFile, type GitWorktree, type GitWorktreeFile,
} from "../../ipc/git";
import { useWorkspaceChanges } from "./WorkspaceChanges";
import { GitPanelResizer, loadGitPanelWidth } from "./GitPanelResizer";
import { isAvailableWorktree } from "./worktreeSelection";
import "./ChangedFilesPanel.css";

const GIT_OP_LABELS = {
  added: "A",
  modified: "M",
  deleted: "D",
  untracked: "?",
  conflicted: "!",
};

interface FileAction {
  stage: boolean;
  disabled: boolean;
  run: (e: MouseEvent<HTMLButtonElement>) => void;
}

function FileRow({ target, action }: { target: DiffTarget; action?: FileAction }) {
  const t = useT();
  const git = target.repoRoot !== undefined;
  const actionLabel = action && t(action.stage ? "files.stage" : "files.unstage", { path: target.path });
  return (
    <div className="file-row-container">
      <button
        className="file-row"
        title={t("files.openDiff", { path: target.path })}
        aria-label={t("files.openDiff", { path: target.path })}
        aria-description={git ? t(`files.op.${target.op}`) : target.op}
        onClick={() => useUiStore.getState().openDiff(target)}
        onKeyDown={(e) => {
          if (!hasNonShiftModifier(e) && handleListKey(e.key, e.currentTarget.closest(".files-list"), ".file-row")) {
            e.preventDefault();
          }
        }}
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
          title={actionLabel}
          onClick={action.run}
        >
          <span aria-hidden="true">{action.stage ? "+" : "−"}</span>
        </button>
      )}
    </div>
  );
}

// Session references stay stable when files stream into other sessions.
const SessionFileGroup = memo(function SessionFileGroup({ session }: { session: Session }) {
  const files = session.changedFiles ?? [];
  return (
    <div className="files-group">
      <button className="files-group-header" title={session.title} onClick={() => activateSession(session.id)}>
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

interface ChangedFilesPanelProps {
  onOpenWorktree: (path: string, branch?: string) => string | null | void;
}

export function ChangedFilesPanel({ onOpenWorktree }: ChangedFilesPanelProps) {
  const open = useUiStore((s) => s.filesOpen);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  if (!open) return null;
  return (
    <ChangedFilesPanelContent
      onOpenWorktree={onOpenWorktree}
      drafts={drafts}
      updateDraft={(path, value) => setDrafts((previous) => ({ ...previous, [path]: value }))}
    />
  );
}

function ChangedFilesPanelContent({
  onOpenWorktree,
  drafts,
  updateDraft,
}: ChangedFilesPanelProps & {
  drafts: Record<string, string>;
  updateDraft: (path: string, value: string) => void;
}) {
  const t = useT();
  const setFilesOpen = useUiStore((s) => s.setFilesOpen);
  const {
    baseDir, workspaceName, worktrees, selected, selectWorktree,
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
  const selectedBranch = selected?.detached ? undefined : selected?.branch;
  const selectedHead = selected?.detached ? selected.head : undefined;
  const hasCommitTarget = !!(selectedBranch || selectedHead);
  const checkoutKey = JSON.stringify([selected?.path, selectedBranch, selectedHead]);
  const message = selected ? drafts[checkoutKey] ?? "" : "";
  const busy = refreshing || mutating;
  const canCommit = hasCommitTarget && hasStaged && !hasConflicts && !!message.trim() && !busy;
  const [branchChoice, setBranchChoice] = useState<{ checkout: string; branch: string }>();
  const branches = repo?.branches ?? [];
  const branchValue = branchChoice?.checkout === checkoutKey && branches.includes(branchChoice.branch)
    ? branchChoice.branch
    : selectedBranch ?? "";
  const branchWorktree = repo?.worktrees.find(({ branch, path }) => branch === branchValue && path !== selected?.path);
  const canSwitchBranch = !!branchValue && branchValue !== selectedBranch && !busy
    && (!branchWorktree || isAvailableWorktree(branchWorktree));
  const [width, setWidth] = useState(loadGitPanelWidth);
  const panelRef = useRef<HTMLElement>(null);
  const stageFocus = useRef<{ button: HTMLButtonElement; root: string; path: string } | null>(null);

  useEffect(() => focusRegion("files"), []);
  useEffect(() => {
    const previous = stageFocus.current;
    const panel = panelRef.current;
    if (!previous || !panel || busy) return;
    stageFocus.current = null;
    if (previous.button.isConnected || selected?.path !== previous.root || document.activeElement !== document.body) return;
    const replacement = [...panel.querySelectorAll<HTMLButtonElement>(".file-action")].find(
      (button) => button.dataset.filePath === previous.path,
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
      openInSpace(branchWorktree);
      return;
    }
    void mutate(async () => {
      await gitSwitchBranch(selected.path, branchValue);
      // Switching off the default branch should keep this worktree selected.
      selectWorktree(selected.path);
    });
  };
  const changeStage = (
    event: MouseEvent<HTMLButtonElement>,
    root: string,
    path: string,
    stage: boolean,
  ) => {
    if (busy) return;
    if (document.activeElement === event.currentTarget) {
      stageFocus.current = { button: event.currentTarget, root, path };
    }
    void mutate(() => gitStageFile(root, path, stage));
  };
  const commit = async () => {
    if (!selected || !canCommit) return;
    const { path } = selected;
    if (await mutate(() => gitCommitStaged(path, message, selectedBranch, selectedHead))) updateDraft(checkoutKey, "");
  };

  const readError = worktrees && worktrees.status !== "ok" ? worktrees : result?.status !== "ok" ? result : undefined;
  const statusLabel = readError ? `files.${readError.status}`
    : !baseDir ? "files.chooseFolder"
    : !repo || (selected && !status) ? "files.loading"
    : !selected ? (hasWorktrees ? "files.selectWorktree" : "files.noWorktree")
    : "files.gitClean";
  const commitTarget = selectedBranch ? t("files.commitTarget", { branch: selectedBranch })
    : selectedHead ? t("files.commitTargetDetached", { head: selectedHead.slice(0, 7) })
    : t("files.commitDetached");

  return (
    <aside
      ref={panelRef}
      className="files-panel"
      id="workspace-changes"
      style={{ width }}
      aria-labelledby="workspace-changes-heading"
      data-focus-region="files"
      onKeyDown={(e) => {
        if (!e.nativeEvent.isComposing) handleDismissKey(e, close);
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
              title={t("files.refresh")}
              onClick={() => { if (!mutating) refresh(); }}
            >
              <span aria-hidden="true">↻</span>
            </button>
          )}
          <button
            className="files-icon-button"
            data-region-entry={!hasWorktrees ? "" : undefined}
            aria-label={t("files.close")}
            title={t("files.close")}
            onClick={close}
          >
            <span aria-hidden="true">×</span>
          </button>
        </div>
      </header>

      {repo && (
        <div className="files-worktree">
          <label className="files-field-label" htmlFor="git-worktree">{t("files.worktree")}</label>
          <select
            className="files-select"
            id="git-worktree"
            data-region-entry={hasWorktrees ? "" : undefined}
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
              <div className="files-branch-picker">
                <label className="files-field-label" htmlFor="git-branch">{t("files.branch")}</label>
                <div className="files-branch-controls">
                  <select
                    className="files-select"
                    id="git-branch"
                    aria-describedby="git-branch-current"
                    value={branchValue}
                    disabled={branches.length === 0}
                    onChange={(event) => setBranchChoice({ checkout: checkoutKey, branch: event.target.value })}
                  >
                    {!selectedBranch && <option value="" disabled>{t("files.detached")}</option>}
                    {selectedBranch && !branches.includes(selectedBranch) && (
                      <option value={selectedBranch}>{selectedBranch}</option>
                    )}
                    {branches.map((branch) => (
                      <option key={branch} value={branch}>
                        {branch}{branch === repo.primaryBranch && ` (${t("files.primaryBranch")})`}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="files-button files-branch-action"
                    aria-disabled={!canSwitchBranch}
                    title={branchWorktree?.path}
                    onClick={switchBranch}
                  >
                    {t(branchWorktree ? "files.openBranchWorktree" : "files.switchBranch")}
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
              <dl className="files-worktree-details">
                <dt>{t("files.path")}</dt>
                <dd title={selected.path}>{displayFolderPath(selected.path, 44)}</dd>
              </dl>
              <button className="files-button files-open-worktree" onClick={() => openInSpace(selected)}>{t("files.openWorktree")}</button>
            </>
          )}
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
              <section className="files-group" key={name} aria-labelledby={`git-group-${name}`}>
                <h3 className="files-section-label" id={`git-group-${name}`}>
                  {t(`files.${name}`)}
                  <span className="files-group-count">{files.length}</span>
                </h3>
                {files.map((file) => (
                  <FileRow
                    key={file.path}
                    target={{ ...file, repoRoot: status.repoRoot, repoFiles: files, scope }}
                    action={{
                      stage: scope !== "staged",
                      disabled: busy,
                      run: (event) => changeStage(event, selected.path, file.path, scope !== "staged"),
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
            {agentGroups.map((session) => <SessionFileGroup key={session.id} session={session} />)}
          </section>
        )}
      </div>

      {selected && status && (
        <form className="files-commit" onSubmit={(e) => { e.preventDefault(); void commit(); }}>
          <label className="files-field-label" htmlFor="git-commit-message">{t("files.commitMessage")}</label>
          <textarea
            id="git-commit-message"
            className="files-commit-message"
            value={message}
            rows={2}
            readOnly={mutating || !hasCommitTarget}
            onChange={(e) => updateDraft(checkoutKey, e.target.value)}
          />
          <div className="files-commit-actions">
            <span className="files-commit-target" title={selectedBranch ?? selectedHead}>{commitTarget}</span>
            <button className="files-button files-commit-button" type="submit" aria-disabled={!canCommit}>
              {t("files.commit")}
            </button>
          </div>
        </form>
      )}
    </aside>
  );
}
