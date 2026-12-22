import { useEffect, useMemo, useRef, useState } from "react";
import { useSessionStore } from "../../store/sessions";
import { useUiStore } from "../../store/ui";
import { gitStageFile } from "../../ipc/git";
import { resolveGitDiffKey } from "../ChangedFilesPanel/gitPanelKeymap";
import { dispatchGitPanelCommand } from "../ChangedFilesPanel/gitPanelBus";
import { DiffRows } from "./DiffRows";
import { useDiffFile } from "./useDiffFile";
import { jumpHunk, MAX_RENDERED_LINES, useDiffLayout } from "./useDiffLayout";
import { displayFolderPath } from "../../store/launchFolder";
import {
  focusActiveTerminal,
  focusRegion,
  handleDismissKey,
  trapTabKey,
} from "../../focus/focusUtils";
import { useT } from "../../i18n";
import "./DiffViewer.css";

/** Message key for a result that has no diff body to show. */
const STATUS_KEYS: Record<string, string> = {
  unchanged: "diff.unchanged",
  missing: "diff.missing",
  not_a_repo: "diff.notARepo",
  no_git: "diff.noGit",
  error: "diff.error",
};

export function DiffViewer() {
  const t = useT();
  const target = useUiStore((s) => s.diffTarget);
  const closeDiff = useUiStore((s) => s.closeDiff);
  const filesOpen = useUiStore((s) => s.filesOpen);
  const cardRef = useRef<HTMLDivElement>(null);
  const { key, result, blocked, parsed, highlighted, reload, rememberScope, scope, selectScope } = useDiffFile(target);
  const { bodyRef, split, setSplit, rows, capped, showAll } = useDiffLayout(key, parsed);
  const stagingRef = useRef(false);
  const [notice, setNotice] = useState<string | null>(null);
  const noticeTimer = useRef<number | undefined>(undefined);

  const flash = (msg: string) => {
    setNotice(msg);
    window.clearTimeout(noticeTimer.current);
    noticeTimer.current = window.setTimeout(() => setNotice(null), 2500);
  };
  useEffect(() => () => window.clearTimeout(noticeTimer.current), []);

  const sessionId = target?.sessionId;
  const path = target?.path;

  // Snapshot the session's file list for prev/next: a live subscription would
  // re-render the overlay on every streaming edit, for no benefit.
  const sessionFiles = useMemo(() => {
    if (!sessionId) return [];
    const sess = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
    return sess?.changedFiles ?? [];
  }, [sessionId]);
  const siblings = target?.repoFiles ?? sessionFiles;

  useEffect(() => {
    cardRef.current?.focus();
  }, []);

  if (!target) return null;

  const loading = !blocked && !result;

  const onClose = () => {
    rememberScope();
    closeDiff();
    if (target.focusOrigin?.isConnected) {
      target.focusOrigin.focus();
      if (document.activeElement === target.focusOrigin) return;
    }
    if (!filesOpen) {
      focusActiveTerminal();
      return;
    }
    // Return to the row the diff was showing (keyboard users keep their place);
    // fall back to the region entry when that row is gone (e.g. just staged).
    const rows = document.querySelectorAll<HTMLElement>(
      '[data-focus-region="files"] .file-row[data-file-path]',
    );
    const matches = Array.from(rows).filter((el) => el.dataset.filePath === path);
    const originScope = target.repoRoot !== undefined ? target.listScope ?? target.scope : undefined;
    const row = matches.find((el) => el.dataset.scope === originScope) ?? matches[0];
    if (row) row.focus();
    else focusRegion("files");
  };

  const step = (delta: number) => {
    if (siblings.length < 2) return;
    const idx = siblings.findIndex((f) => f.path === path);
    const next = siblings[(idx + delta + siblings.length) % siblings.length];
    const openDiff = useUiStore.getState().openDiff;
    if (target.repoRoot !== undefined) {
      const file = target.repoFiles[(idx + delta + target.repoFiles.length) % target.repoFiles.length];
      openDiff({ ...target, ...file, scope: target.listScope ?? target.scope, listScope: undefined });
    } else if (next) {
      openDiff({ ...next, sessionId: target.sessionId, focusOrigin: target.focusOrigin });
    }
  };

  const scrollBodyTo = (top: number) => {
    bodyRef.current?.scrollTo({ top });
  };
  const scrollBodyBy = (dy: number) => {
    const body = bodyRef.current;
    if (body) body.scrollTo({ top: body.scrollTop + dy });
  };

  const setStaged = async (stage: boolean) => {
    if (target.repoRoot === undefined) {
      flash(t("diff.stageUnavailable"));
      return;
    }
    const current = target.scope ?? "unstaged";
    if (scope === (stage ? "staged" : "unstaged")) return;
    if (stagingRef.current) return;
    stagingRef.current = true;
    try {
      await gitStageFile(target.repoRoot, target.path, stage);
      dispatchGitPanelCommand("refresh");
      // Don't reopen a closed viewer or jump back after rapid file navigation.
      if (useUiStore.getState().diffTarget !== target) return;
      const op = stage && target.op === "untracked" ? "added" : target.op;
      useUiStore.getState().openDiff({
        ...target,
        op,
        scope: stage ? "staged" : "unstaged",
        listScope: target.listScope ?? current,
      });
      flash(t(stage ? "diff.staged" : "diff.unstaged", { path: target.path }));
    } catch (err) {
      flash(String(err));
    } finally {
      stagingRef.current = false;
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (handleDismissKey(e, onClose)) return;
    if (e.key === "Tab" && cardRef.current) {
      trapTabKey(e, cardRef.current);
      return;
    }
    // A focused header button keeps Enter/Space for itself.
    const onButton = (e.target as HTMLElement).tagName === "BUTTON";
    if (onButton && (e.key === "Enter" || e.key === " ")) return;
    const action = resolveGitDiffKey(e);
    if (!action) return;
    if (action === "show-all" && !capped) return;
    e.preventDefault();
    const body = bodyRef.current;
    const rowH = body?.querySelector<HTMLElement>(".diff-row")?.offsetHeight || 20;
    const page = (body?.clientHeight ?? 0) * 0.9;
    switch (action) {
      case "scroll-down": scrollBodyBy(rowH); break;
      case "scroll-up": scrollBodyBy(-rowH); break;
      case "page-down": scrollBodyBy(page); break;
      case "page-up": scrollBodyBy(-page); break;
      case "top": scrollBodyTo(0); break;
      case "bottom": scrollBodyTo(body?.scrollHeight ?? 0); break;
      case "next-hunk": jumpHunk(body, 1); break;
      case "prev-hunk": jumpHunk(body, -1); break;
      case "prev-file": step(-1); break;
      case "next-file": step(1); break;
      case "stage": void setStaged(true); break;
      case "unstage": void setStaged(false); break;
      case "reload": reload(); break;
      case "show-all": showAll(); break;
      case "toggle-layout": setSplit(!split); break;
    }
  };

  return (
    <div className="diff-overlay">
      <div className="diff-backdrop" onClick={onClose} />
      <div
        className="diff-card"
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-label={t("diff.title")}
        data-focus-region="diff"
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <div className="diff-header">
          <span className={`file-op op-${target.op.toLowerCase()}`}>{target.op}</span>
          {/* Head-clipped so the file name survives a long path; the full path
              stays in the title. See displayFolderPath for why not CSS. */}
          <span className="diff-path" title={result?.path ?? target.path}>
            {displayFolderPath(result?.path ?? target.path, 72)}
          </span>
          {parsed && !parsed.binary && (
            <span className="diff-stats">
              <span className="diff-stat-add">+{parsed.added}</span>
              <span className="diff-stat-del">−{parsed.removed}</span>
            </span>
          )}
          {siblings.length > 1 && (
            <>
              <button className="icon-btn" aria-label={t("diff.prev")} title={`${t("diff.prev")} ([)`} onClick={() => step(-1)}>
                ‹
              </button>
              <button className="icon-btn" aria-label={t("diff.next")} title={`${t("diff.next")} (])`} onClick={() => step(1)}>
                ›
              </button>
            </>
          )}
          <button
            className="icon-btn"
            aria-label={t("diff.reload")}
            title={`${t("diff.reload")} (R)`}
            onClick={reload}
          >
            ↻
          </button>
          <button className="icon-btn" aria-label={t("diff.close")} title={t("diff.close")} onClick={onClose}>
            ×
          </button>
        </div>

        <div className="diff-tools">
          {selectScope && (
            <div className="diff-choices" role="group" aria-label={t("diff.scope")}>
              {(["all", "staged", "unstaged"] as const).map((option) => (
                <button
                  key={option}
                  aria-pressed={scope === option}
                  onClick={() => selectScope(option)}
                >
                  {t(option === "all" ? "diff.all" : `files.${option}`)}
                </button>
              ))}
            </div>
          )}
          <span className="diff-baseline">
            {t(scope === "unstaged" ? "diff.baselineIndex" : scope === "staged" ? "diff.baselineStaged" : "diff.baseline")}
          </span>
          <div className="diff-choices" role="group" aria-label={t("diff.layout")}>
            <button aria-pressed={!split} title="(v)" onClick={() => setSplit(false)}>{t("diff.unified")}</button>
            <button aria-pressed={split} title="(v)" onClick={() => setSplit(true)}>{t("diff.split")}</button>
          </div>
        </div>

        {notice && (
          <div className="diff-notice" role="status">
            {notice}
          </div>
        )}

        <div className="diff-body" key={key} ref={bodyRef} data-layout={split ? "split" : "unified"}>
          {loading && <div className="diff-message">{t("diff.loading")}</div>}

          {!loading && blocked && (
            <div className="diff-message">
              {blocked === "truncated" ? t("diff.truncatedPath") : t("diff.unresolvable")}
              <div className="diff-hint">{t("diff.scanHint")}</div>
            </div>
          )}

          {!loading && !blocked && result && STATUS_KEYS[result.status] && (
            <div className="diff-message">
              {t(STATUS_KEYS[result.status])}
              {target.source === "scan" && result.status === "missing" && (
                <div className="diff-hint">{t("diff.scanHint")}</div>
              )}
            </div>
          )}

          {!loading && parsed?.binary && <div className="diff-message">{t("diff.binary")}</div>}

          {!loading && parsed && !parsed.binary && (
            <>
              {result?.status === "untracked" && (
                <div className="diff-banner">{t("diff.untracked")}</div>
              )}
              {result?.truncated && (
                <div className="diff-banner">{t("diff.truncated", { size: 512 })}</div>
              )}
              {rows.length === 0 && <div className="diff-message">{t("diff.noTextChanges")}</div>}
              <DiffRows rows={rows} highlighted={highlighted} />
              {capped && (
                <div className="diff-banner">
                  {t("diff.renderCapped", { count: MAX_RENDERED_LINES })}
                  <button className="diff-show-all" title="(a)" onClick={showAll}>
                    {t("diff.showAll")}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
