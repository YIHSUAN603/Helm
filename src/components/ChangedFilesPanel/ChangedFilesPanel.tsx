import { memo, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { activateSession } from "../../commands/actions";
import { focusedWorkspaceId, useSessionStore, type Session } from "../../store/sessions";
import { useUiStore, type DiffTarget } from "../../store/ui";
import { sessionsInWorkspace } from "../../store/workspaceGroups";
import { displayFolderPath } from "../../store/launchFolder";
import { focusActiveTerminal, handleDismissKey } from "../../focus/focusUtils";
import { handleListKey, hasNonShiftModifier } from "../../focus/listNav";
import { usePopoverDismiss } from "../../focus/popover";
import { useT } from "../../i18n";
import { useWorkspaceChanges } from "./WorkspaceChanges";
import "./ChangedFilesPanel.css";

const GIT_OP_LABELS = {
  added: "A",
  modified: "M",
  deleted: "D",
  untracked: "?",
  conflicted: "!",
};

function FileRow({ target, entry }: { target: DiffTarget; entry: boolean }) {
  const t = useT();
  const git = target.repoRoot !== undefined;
  const openDiff = () => useUiStore.getState().openDiff(target);
  return (
    <button
      className="file-row"
      data-region-entry={entry ? "" : undefined}
      title={t("files.openDiff", { path: target.path })}
      onClick={openDiff}
      onKeyDown={(e) => {
        if (!hasNonShiftModifier(e) && handleListKey(e.key, e.currentTarget.closest(".files-list"), ".file-row")) {
          e.preventDefault();
        }
      }}
    >
      <span
        className={`file-op op-${target.op.toLowerCase()}`}
        aria-label={git ? t(`files.op.${target.op}`) : undefined}
      >
        {git ? GIT_OP_LABELS[target.op] : target.op}
      </span>
      <span className="file-path">{displayFolderPath(target.path, 48)}</span>
    </button>
  );
}

// Memoized: session refs are stable for untouched sessions, so streaming file
// changes in one session re-render only that group.
const SessionFileGroup = memo(function SessionFileGroup({
  session,
  isFirst,
}: {
  session: Session;
  isFirst: boolean;
}) {
  const files = session.changedFiles ?? [];

  return (
    <div className="files-group">
      <button
        className="files-group-header"
        title={session.title}
        onClick={() => activateSession(session.id)}
      >
        <span className="files-group-title">{session.title}</span>
        <span className="files-group-count">{files.length}</span>
      </button>
      {files.map((f, i) => (
        <FileRow
          key={`${session.id}:${f.path}`}
          target={{ ...f, sessionId: session.id }}
          entry={isFirst && i === 0}
        />
      ))}
    </div>
  );
});

// Gate component: while the panel is closed only the filesOpen flag is
// subscribed, so session store ticks don't re-render anything here.
export function ChangedFilesPanel() {
  const open = useUiStore((s) => s.filesOpen);
  if (!open) return null;
  return <ChangedFilesPanelContent />;
}

function ChangedFilesPanelContent() {
  const t = useT();
  const setFilesOpen = useUiStore((s) => s.setFilesOpen);
  const { baseDir, result, refresh } = useWorkspaceChanges();
  const groups = useSessionStore(
    useShallow((s) =>
      sessionsInWorkspace(s.sessions, focusedWorkspaceId(s)).filter(
        (x) => (x.changedFiles?.length ?? 0) > 0,
      ),
    ),
  );
  const repo = result?.status === "ok" ? result : undefined;
  const total = repo?.files.length ?? groups.reduce((sum, s) => sum + (s.changedFiles?.length ?? 0), 0);
  const location = repo?.repoRoot ?? baseDir;
  const message = !baseDir ? "files.chooseFolder"
    : !result ? "files.loading"
    : result.status === "ok" ? "files.gitClean"
    : `files.${result.status}`;

  const onClose = () => setFilesOpen(false);
  const panelRef = useRef<HTMLDivElement>(null);
  usePopoverDismiss(panelRef, "files", onClose);

  const onKeyDown = (e: React.KeyboardEvent) => {
    handleDismissKey(e, () => {
      onClose();
      focusActiveTerminal();
    });
  };

  return (
    <div
      ref={panelRef}
      className="files-panel"
      id="workspace-changes"
      data-focus-region="files"
      onKeyDown={onKeyDown}
    >
      <div className="files-header">
        <div className="files-heading">
          <span>{repo || total > 0 ? t("files.titleWithCount", { count: total }) : t("files.title")}</span>
          {location && <span className="files-location" title={location}>{displayFolderPath(location, 46)}</span>}
        </div>
        <div className="files-actions">
          {baseDir && (
            <button className="files-close" onClick={refresh} aria-label={t("files.refresh")} title={t("files.refresh")}>↻</button>
          )}
          <button className="files-close" onClick={onClose} aria-label={t("files.close")} title={t("files.close")}>×</button>
        </div>
      </div>
      <div className="files-list">
        {repo?.files.length ? (
          <>
            <div className="files-section-label">{t("files.gitSection")}</div>
            {repo.files.map((file, i) => (
              <FileRow key={file.path} target={{ ...file, repoRoot: repo.repoRoot, repoFiles: repo.files }} entry={i === 0} />
            ))}
          </>
        ) : <div className="files-empty" role="status">{t(message)}</div>}
        {groups.length > 0 && <div className="files-section-label">{t("files.agentSection")}</div>}
        {groups.map((s, i) => (
          <SessionFileGroup key={s.id} session={s} isFirst={i === 0 && !repo?.files.length} />
        ))}
      </div>
    </div>
  );
}
