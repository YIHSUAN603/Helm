// 多檔審閱檢視（modal 層）：左邊可收合的檔案樹，右邊目前檔案的 diff，
// 上方切換比較範圍。diff 的呈現沿用單檔 DiffViewer 的 DiffRows／layoutRows／
// highlightDiff。按鍵表在 reviewKeymap.ts。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { closeReview } from "../../commands/review";
import {
  buildFileTree,
  cycleRange,
  DEFAULT_REVIEW_RANGE,
  REVIEW_RANGES,
  reviewFingerprint,
  reviewMarkKey,
  reconcileReviewed,
  stepFile,
  treeAncestors,
  treeFileOrder,
  visibleTreeRows,
  type ReviewFile,
  type ReviewRangeId,
} from "../../diff/review";
import { parseUnifiedDiff, type DiffLine, type ParsedDiff } from "../../diff/parseUnifiedDiff";
import { handleDismissKey, trapTabKey } from "../../focus/focusUtils";
import { useT } from "../../i18n";
import { displayFolderPath } from "../../store/launchFolder";
import { useUiStore, type ReviewTarget } from "../../store/ui";
import { onGitPanelCommand } from "../ChangedFilesPanel/gitPanelBus";
import { DiffRows } from "../DiffViewer/DiffRows";
import { highlightDiff, type CodeToken } from "../DiffViewer/highlightDiff";
import { jumpHunk, MAX_RENDERED_LINES, useDiffLayout } from "../DiffViewer/useDiffLayout";
import { resolveReviewKey } from "./reviewKeymap";
import { useReviewData, type RepoMeta } from "./useReviewData";
import "../DiffViewer/DiffViewer.css";
import "./ReviewViewer.css";

/** 與 git.rs 的 REVIEW_FILE_CAP／REVIEW_PATCH_CAP 一致，只用於提示文字。 */
const FILE_CAP = 500;
const PATCH_CAP_MB = 2;

/** 已審閱標記：只存在記憶體（關掉檢視再開仍在，重啟 app 就清空）。 */
const reviewedMarks = new Map<string, string>();

const EMPTY_HIGHLIGHT = new Map<DiffLine, CodeToken[]>();

// 目前檔案的解析與語法上色結果，依 patch 文字快取最後一筆：同一個 patch
// 回傳同一個物件，useDiffLayout 的版面計算才不會每次渲染重算。
let viewCache: { path: string; patch: string; parsed: ParsedDiff; highlighted: Map<DiffLine, CodeToken[]> } | undefined;

function parseForView(path: string, patch: string) {
  if (viewCache?.path !== path || viewCache.patch !== patch) {
    const parsed = parseUnifiedDiff(patch);
    viewCache = { path, patch, parsed, highlighted: highlightDiff(path, parsed.hunks) };
  }
  return viewCache;
}

function rangeUnavailable(
  range: ReviewRangeId,
  isAcp: boolean,
  meta: RepoMeta | "none" | undefined,
): string | undefined {
  if (range === "lastTurn") return isAcp ? undefined : "hidden";
  if (range === "uncommitted") return undefined;
  if (meta === "none") return "review.notARepo";
  if (!meta) return undefined;
  if (range === "lastCommit" && !meta.hasHead) return "review.unavailable.noHead";
  if (range === "base" && !meta.baseRef) return "review.unavailable.noBase";
  return undefined;
}

export function ReviewViewer() {
  const target = useUiStore((s) => s.reviewTarget);
  if (!target) return null;
  return <ReviewCard key={target.id} target={target} />;
}

function Counts({ added, removed }: { added?: number; removed?: number }) {
  if (added === undefined && removed === undefined) return null;
  return (
    <span className="diff-stats review-counts">
      {!!added && <span className="diff-stat-add">+{added}</span>}
      {!!removed && <span className="diff-stat-del">−{removed}</span>}
    </span>
  );
}

function ReviewCard({ target }: { target: ReviewTarget }) {
  const t = useT();
  const cardRef = useRef<HTMLDivElement>(null);
  const [range, setRange] = useState<ReviewRangeId>(DEFAULT_REVIEW_RANGE);
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision((n) => n + 1), []);
  const { isAcp, baseDir, git, meta, files, loading } = useReviewData(target, range, revision);
  const [selected, setSelected] = useState<string>();
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [treeHidden, setTreeHidden] = useState(false);
  const [expandedReviewed, setExpandedReviewed] = useState<string>();
  const [, setMarkVersion] = useState(0);

  const repoRoot = git?.status === "ok" ? git.repoRoot : undefined;
  const markScope = range === "lastTurn" ? `acp:${target.sessionId}` : repoRoot ?? baseDir ?? "";
  const tree = useMemo(() => buildFileTree(files), [files]);
  const order = useMemo(() => treeFileOrder(tree), [tree]);
  const rows = useMemo(() => visibleTreeRows(tree, collapsed), [tree, collapsed]);
  const fingerprints = useMemo(() => new Map(files.map((f) => [f.path, reviewFingerprint(f)])), [files]);
  const byPath = useMemo(() => new Map(files.map((f) => [f.path, f])), [files]);
  const current: ReviewFile | undefined = byPath.get(selected ?? "") ?? byPath.get(order[0] ?? "");
  const isReviewed = (file: ReviewFile) =>
    reviewedMarks.get(reviewMarkKey(markScope, range, file.path)) === fingerprints.get(file.path);
  const reviewedCount = files.filter(isReviewed).length;
  const currentReviewed = !!current && isReviewed(current);
  const showCollapsed = currentReviewed && expandedReviewed !== current?.path;
  const currentPath = current?.path;
  const currentPatch = current?.patch;

  // 內容改變（雜湊不同）的檔案自動取消標記。畫面上本來就以指紋相符才算
  // 已審閱，這裡只是把失效的標記清掉，不需要重新渲染。
  useEffect(() => {
    reconcileReviewed(reviewedMarks, markScope, range, files);
  }, [markScope, range, files]);

  useEffect(() => {
    cardRef.current?.focus();
  }, []);

  useEffect(() => {
    window.addEventListener("focus", reload);
    const unsubscribe = onGitPanelCommand(["refresh"], reload);
    return () => {
      unsubscribe();
      window.removeEventListener("focus", reload);
    };
  }, [reload]);

  // 目前檔案在樹中保持可見。
  useEffect(() => {
    cardRef.current
      ?.querySelector<HTMLElement>('.review-tree [aria-current="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [currentPath, treeHidden]);

  const view = currentPatch && !showCollapsed ? parseForView(currentPath ?? "", currentPatch) : undefined;
  const parsed = view?.parsed;
  const highlighted = view?.highlighted ?? EMPTY_HIGHLIGHT;
  const layoutKey = JSON.stringify([markScope, range, currentPath]);
  const { bodyRef, split, setSplit, rows: diffRows, capped, showAll } = useDiffLayout(layoutKey, parsed);

  const shownRanges = REVIEW_RANGES.filter((r) => rangeUnavailable(r, isAcp, meta) !== "hidden");
  const availableRanges = shownRanges.filter((r) => !rangeUnavailable(r, isAcp, meta));

  const select = (path: string | undefined) => {
    if (!path) return;
    setSelected(path);
    setExpandedReviewed(undefined);
    // 切到收合目錄裡的檔案時展開它所在的目錄。
    const ancestors = treeAncestors(tree, path);
    if (ancestors.some((dir) => collapsed.has(dir))) {
      setCollapsed((prev) => new Set([...prev].filter((dir) => !ancestors.includes(dir))));
    }
  };

  const toggleDir = (path: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const toggleReviewed = () => {
    if (!current) return;
    const key = reviewMarkKey(markScope, range, current.path);
    if (isReviewed(current)) reviewedMarks.delete(key);
    else reviewedMarks.set(key, fingerprints.get(current.path) ?? "");
    setExpandedReviewed(undefined);
    setMarkVersion((n) => n + 1);
  };

  const chooseRange = (next: ReviewRangeId) => {
    if (next === range) return;
    setRange(next);
    setExpandedReviewed(undefined);
  };

  const scrollBy = (dy: number) => {
    const body = bodyRef.current;
    if (body) body.scrollTo({ top: body.scrollTop + dy });
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (handleDismissKey(e, closeReview)) return;
    if (e.key === "Tab" && cardRef.current) {
      trapTabKey(e, cardRef.current);
      return;
    }
    // 焦點在按鈕上時 Enter／Space 留給按鈕本身。
    const onButton = (e.target as HTMLElement).tagName === "BUTTON";
    if (onButton && (e.key === "Enter" || e.key === " ")) return;
    const action = resolveReviewKey(e);
    if (!action) return;
    if (action === "show-all" && !capped) return;
    e.preventDefault();
    const body = bodyRef.current;
    const rowH = body?.querySelector<HTMLElement>(".diff-row")?.offsetHeight || 20;
    const page = (body?.clientHeight ?? 0) * 0.9;
    switch (action) {
      case "scroll-down": scrollBy(rowH); break;
      case "scroll-up": scrollBy(-rowH); break;
      case "page-down": scrollBy(page); break;
      case "page-up": scrollBy(-page); break;
      case "top": body?.scrollTo({ top: 0 }); break;
      case "bottom": body?.scrollTo({ top: body.scrollHeight }); break;
      case "next-file": select(stepFile(order, current?.path, 1)); break;
      case "prev-file": select(stepFile(order, current?.path, -1)); break;
      case "next-hunk": jumpHunk(body, 1); break;
      case "prev-hunk": jumpHunk(body, -1); break;
      case "cycle-range": chooseRange(cycleRange(range, availableRanges)); break;
      case "toggle-layout": setSplit(!split); break;
      case "toggle-tree": setTreeHidden((v) => !v); break;
      case "toggle-reviewed": toggleReviewed(); break;
      case "reload": reload(); break;
      case "show-all": showAll(); break;
    }
  };

  const rangeLabel = (r: ReviewRangeId) =>
    t(`review.range.${r}`, r === "base" ? { base: meta && meta !== "none" && meta.baseRef ? meta.baseRef : "main" } : undefined);

  const status = (() => {
    if (range !== "lastTurn" && !baseDir) return t("review.noFolder");
    if (loading) return t("review.loading");
    if (git && git.status !== "ok") {
      return git.status === "notARepo" ? t("review.notARepo")
        : git.status === "noGit" ? t("diff.noGit")
        : t("review.error");
    }
    if (git?.status === "ok" && git.unavailable) return t(`review.unavailable.${git.unavailable}`);
    if (files.length === 0) return t(range === "lastTurn" ? "review.emptyTurn" : "review.empty");
    return undefined;
  })();

  return (
    <div className="diff-overlay">
      <div className="diff-backdrop" onClick={closeReview} />
      <div
        className="diff-card review-card"
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        data-toggle-command="view:review-changes"
        aria-label={t("review.title")}
        data-focus-region="review"
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <div className="diff-header">
          <span className="review-title">{t("review.title")}</span>
          <span className="diff-path" title={repoRoot ?? baseDir}>
            {displayFolderPath(repoRoot ?? baseDir ?? "", 72)}
          </span>
          {files.length > 0 && (
            <span className="review-progress">
              {t("review.progress", { done: reviewedCount, total: files.length })}
            </span>
          )}
          <button
            className="icon-btn"
            aria-label={t("review.toggleTree")}
            aria-pressed={!treeHidden}
            title={`${t("review.toggleTree")} (b)`}
            onClick={() => setTreeHidden((v) => !v)}
          >
            ☰
          </button>
          <button className="icon-btn" aria-label={t("diff.reload")} title={`${t("diff.reload")} (R)`} onClick={reload}>
            ↻
          </button>
          <button className="icon-btn" aria-label={t("diff.close")} title={`${t("diff.close")} (Esc)`} onClick={closeReview}>
            ×
          </button>
        </div>

        <div className="diff-tools">
          <div className="diff-choices" role="group" aria-label={t("review.range")}>
            {shownRanges.map((r) => {
              const reason = rangeUnavailable(r, isAcp, meta);
              return (
                <button
                  key={r}
                  aria-pressed={range === r}
                  disabled={!!reason}
                  title={reason ? t(reason) : `${t("review.range")} (d)`}
                  onClick={() => chooseRange(r)}
                >
                  {rangeLabel(r)}
                </button>
              );
            })}
          </div>
          <div className="diff-choices" role="group" aria-label={t("diff.layout")}>
            <button aria-pressed={!split} title="(v)" onClick={() => setSplit(false)}>{t("diff.unified")}</button>
            <button aria-pressed={split} title="(v)" onClick={() => setSplit(true)}>{t("diff.split")}</button>
          </div>
        </div>

        {git?.status === "ok" && git.filesTruncated && (
          <div className="diff-banner">{t("review.filesCapped", { count: FILE_CAP })}</div>
        )}
        {git?.status === "ok" && git.truncated && (
          <div className="diff-banner">{t("review.patchCapped", { size: PATCH_CAP_MB })}</div>
        )}

        <div className="review-main">
          {!treeHidden && files.length > 0 && (
            <nav className="review-tree" aria-label={t("review.toggleTree")}>
              {rows.map(({ node, depth }) => {
                const indent = { paddingLeft: `${8 + depth * 12}px` };
                if (node.kind === "dir") {
                  const open = !collapsed.has(node.path);
                  return (
                    <button
                      key={`d:${node.path}`}
                      className="review-tree-row review-dir"
                      style={indent}
                      aria-expanded={open}
                      title={node.path}
                      onClick={() => toggleDir(node.path)}
                    >
                      <span className="review-caret" aria-hidden="true">{open ? "▾" : "▸"}</span>
                      <span className="review-name">{node.name}</span>
                      <Counts added={node.added} removed={node.removed} />
                    </button>
                  );
                }
                const reviewed = isReviewed(node.file);
                return (
                  <button
                    key={`f:${node.path}`}
                    className="review-tree-row review-file"
                    style={indent}
                    data-reviewed={reviewed || undefined}
                    aria-current={node.path === current?.path}
                    title={node.path}
                    onClick={() => select(node.path)}
                  >
                    <span className="review-check" aria-hidden="true">{reviewed ? "✓" : ""}</span>
                    <span className="review-name">{node.name}</span>
                    <Counts added={node.file.added} removed={node.file.removed} />
                  </button>
                );
              })}
            </nav>
          )}

          <section className="review-pane">
            {current && !status && (
              <div className="review-file-header">
                <span className="diff-path" title={current.path}>{displayFolderPath(current.path, 72)}</span>
                <Counts added={current.added} removed={current.removed} />
                <button
                  className="diff-show-all"
                  aria-pressed={currentReviewed}
                  title="(m)"
                  onClick={toggleReviewed}
                >
                  {currentReviewed ? `✓ ${t("review.reviewed")}` : t("review.mark")}
                </button>
              </div>
            )}
            <div className="diff-body" key={layoutKey} ref={bodyRef} data-layout={split ? "split" : "unified"}>
              {status && <div className="diff-message">{status}</div>}
              {!status && current && showCollapsed && (
                <div className="diff-message">
                  {t("review.collapsed")}
                  <div className="diff-hint">
                    <button className="diff-show-all" onClick={() => setExpandedReviewed(current.path)}>
                      {t("review.expand")}
                    </button>
                  </div>
                </div>
              )}
              {!status && current && !showCollapsed && current.patch === undefined && (
                <div className="diff-message">{t("review.notLoaded")}</div>
              )}
              {!status && parsed?.binary && <div className="diff-message">{t("diff.binary")}</div>}
              {!status && parsed && !parsed.binary && (
                <>
                  {current?.untracked && range !== "lastTurn" && (
                    <div className="diff-banner">{t("diff.untracked")}</div>
                  )}
                  {current?.truncated && <div className="diff-banner">{t("review.fileTruncated")}</div>}
                  {diffRows.length === 0 && <div className="diff-message">{t("diff.noTextChanges")}</div>}
                  <DiffRows rows={diffRows} highlighted={highlighted} />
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
          </section>
        </div>
      </div>
    </div>
  );
}
