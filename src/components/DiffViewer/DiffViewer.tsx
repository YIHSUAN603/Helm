// Read-only diff overlay for one changed file.
// Display-only: all the logic worth testing lives in the pure modules
// src/diff/diffTarget.ts and src/diff/parseUnifiedDiff.ts.
import { useEffect, useMemo, useRef, useState } from "react";
import { useSessionStore } from "../../store/sessions";
import { useSettingsStore } from "../../store/settings";
import { useUiStore } from "../../store/ui";
import { gitDiffFile, gitStageFile, type GitDiffResult } from "../../ipc/git";
import { resolveGitDiffKey } from "../ChangedFilesPanel/gitPanelKeymap";
import { dispatchGitPanelCommand } from "../ChangedFilesPanel/gitPanelBus";
import { resolveDiffBase, type DiffBlockReason } from "../../diff/diffTarget";
import { parseUnifiedDiff } from "../../diff/parseUnifiedDiff";
import { displayFolderPath } from "../../store/launchFolder";
import {
  focusActiveTerminal,
  focusRegion,
  handleDismissKey,
  trapTabKey,
} from "../../focus/focusUtils";
import { useT } from "../../i18n";
import "./DiffViewer.css";

/** 512 KiB of patch can be ~10k lines; that many DOM nodes janks the overlay. */
const MAX_RENDERED_LINES = 2000;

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
  const defaultCwd = useSettingsStore((s) => s.defaultCwd);
  const cardRef = useRef<HTMLDivElement>(null);
  // Keyed by request rather than a plain loading flag, so nothing has to be
  // reset synchronously inside the effect (which would cascade renders).
  const [fetched, setFetched] = useState<{ key: string; result: GitDiffResult } | null>(null);
  const [showAllKey, setShowAllKey] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const bodyRef = useRef<HTMLDivElement>(null);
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
  const scope = target && target.repoRoot !== undefined ? target.scope : undefined;
  const requestKey = JSON.stringify([sessionId ?? target?.repoRoot, path, scope, reloadNonce]);

  // Snapshot the session's file list for prev/next: a live subscription would
  // re-render the overlay on every streaming edit, for no benefit.
  const sessionFiles = useMemo(() => {
    if (!sessionId) return [];
    const sess = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
    return sess?.changedFiles ?? [];
  }, [sessionId]);
  const siblings = target?.repoFiles ?? sessionFiles;

  // Pure, so it belongs in render rather than an effect. A blocked target
  // never reaches IPC at all.
  //
  // getState() rather than a subscription, for the same reason as `siblings`:
  // cwd is fixed for a session's life, so re-rendering on every streaming edit
  // would buy nothing. Passing the session matters for scan-sourced entries —
  // their paths are relative, and without it resolveDiffBase falls through to
  // the global defaultCwd (a different repo, or empty → "unresolvable").
  const base = useMemo(() => {
    if (!target) return null;
    if (target.repoRoot !== undefined) {
      return { baseDir: target.repoRoot, path: target.scope ? target.path : `./${target.path}` };
    }
    const sess = useSessionStore.getState().sessions.find((s) => s.id === target.sessionId);
    return resolveDiffBase(target, sess, defaultCwd);
  }, [target, defaultCwd]);
  const blocked: DiffBlockReason | null = base?.reason ?? null;

  useEffect(() => {
    if (!base || base.reason) return;
    let cancelled = false;
    void gitDiffFile({ baseDir: base.baseDir, path: base.path, ...(scope ? { scope } : {}) }).then((r) => {
      // A fast prev/next must not apply a stale result.
      if (!cancelled) setFetched({ key: requestKey, result: r });
    });
    return () => {
      cancelled = true;
    };
    // `base` already folds in the session's cwd, read once above; a session's
    // cwd does not change after creation, so it needs no dependency of its own.
  }, [base, requestKey, scope]);

  useEffect(() => {
    cardRef.current?.focus();
  }, []);

  if (!target) return null;

  const result = fetched?.key === requestKey ? fetched.result : null;
  const loading = !blocked && result === null;
  const showAll = showAllKey === requestKey;

  const parsed = result?.status === "ok" || result?.status === "untracked"
    ? parseUnifiedDiff(result.patch)
    : null;

  const onClose = () => {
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
    const row = Array.from(rows).find((el) => el.dataset.filePath === path);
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

  const doReload = () => setReloadNonce((n) => n + 1);

  const scrollBodyTo = (top: number) => {
    bodyRef.current?.scrollTo({ top });
  };
  const scrollBodyBy = (dy: number) => {
    const body = bodyRef.current;
    if (body) body.scrollTo({ top: body.scrollTop + dy });
  };

  const jumpHunk = (dir: 1 | -1) => {
    const body = bodyRef.current;
    if (!body) return;
    const MARGIN = 8;
    const bodyTop = body.getBoundingClientRect().top;
    const tops = Array.from(body.querySelectorAll<HTMLElement>(".diff-hunk")).map(
      (el) => el.getBoundingClientRect().top - bodyTop + body.scrollTop,
    );
    const cur = body.scrollTop;
    // 1px slack: the previous jump lands at (hunkTop - MARGIN), which must not
    // count as "still ahead" of the current position.
    const dest =
      dir === 1
        ? tops.find((y) => y - MARGIN > cur + 1)
        : [...tops].reverse().find((y) => y - MARGIN < cur - 1);
    if (dest !== undefined) scrollBodyTo(Math.max(0, dest - MARGIN));
  };

  const setStaged = async (stage: boolean) => {
    if (target.repoRoot === undefined) {
      flash(t("diff.stageUnavailable"));
      return;
    }
    const current = target.scope ?? "unstaged";
    if (stage === (current === "staged")) return;
    if (stagingRef.current) return;
    stagingRef.current = true;
    try {
      await gitStageFile(target.repoRoot, target.path, stage);
      dispatchGitPanelCommand("refresh");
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
      case "next-hunk": jumpHunk(1); break;
      case "prev-hunk": jumpHunk(-1); break;
      case "prev-file": step(-1); break;
      case "next-file": step(1); break;
      case "stage": void setStaged(true); break;
      case "unstage": void setStaged(false); break;
      case "reload": doReload(); break;
      case "show-all": setShowAllKey(requestKey); break;
    }
  };

  const allLines = parsed?.hunks.flatMap((h) => [h, ...h.lines]) ?? [];
  const capped = !showAll && allLines.length > MAX_RENDERED_LINES;
  const shown = capped ? allLines.slice(0, MAX_RENDERED_LINES) : allLines;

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
          <span className="diff-baseline">
            {t(scope === "unstaged" ? "diff.baselineIndex" : scope === "staged" ? "diff.baselineStaged" : "diff.baseline")}
          </span>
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
            onClick={doReload}
          >
            ↻
          </button>
          <button className="icon-btn" aria-label={t("diff.close")} title={t("diff.close")} onClick={onClose}>
            ×
          </button>
        </div>

        {notice && (
          <div className="diff-notice" role="status">
            {notice}
          </div>
        )}

        <div className="diff-body" ref={bodyRef}>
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
              {allLines.length === 0 && <div className="diff-message">{t("diff.noTextChanges")}</div>}
              {shown.map((item, i) =>
                "lines" in item ? (
                  <div className="diff-hunk" key={`h${i}`}>
                    {item.header}
                  </div>
                ) : (
                  <div className={`diff-row kind-${item.kind}`} key={`l${i}`}>
                    <span className="diff-gutter">{item.oldNo ?? ""}</span>
                    <span className="diff-gutter">{item.newNo ?? ""}</span>
                    <span className="diff-text">
                      {item.kind === "add" ? "+" : item.kind === "del" ? "-" : " "}
                      {item.text}
                    </span>
                  </div>
                ),
              )}
              {capped && (
                <div className="diff-banner">
                  {t("diff.renderCapped", { count: MAX_RENDERED_LINES })}
                  <button className="diff-show-all" title="(a)" onClick={() => setShowAllKey(requestKey)}>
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
