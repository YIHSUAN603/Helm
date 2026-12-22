// 審閱檢視的資料來源：git 範圍走 Rust 的 git_review_diff，「上一輪」由 ACP
// 對話紀錄在前端組出。重新整理時保留舊內容直到新結果回來，避免畫面閃成載入中。
import { useEffect, useMemo, useState } from "react";
import { getAcpView } from "../../acp/runtime";
import { lastTurnFiles, reviewFilesFromGit, type ReviewFile, type ReviewRangeId } from "../../diff/review";
import { gitReviewDiff, type GitReviewResult } from "../../ipc/git";
import { useSessionStore } from "../../store/sessions";
import type { ReviewTarget } from "../../store/ui";

export interface RepoMeta {
  hasHead: boolean;
  baseRef?: string;
}

export function useReviewData(target: ReviewTarget, range: ReviewRangeId, revision: number) {
  // 開啟當下的 session 快照：審閱檢視不跟著串流輸出重新渲染。
  const session = useMemo(
    () => useSessionStore.getState().sessions.find((s) => s.id === target.sessionId),
    [target.sessionId],
  );
  const isAcp = session?.kind === "acp";
  const baseDir = target.baseDir;
  const key = JSON.stringify([baseDir, range]);
  const [fetched, setFetched] = useState<{ key: string; result: GitReviewResult }>();
  // 範圍可用與否（有沒有 commit、找不找得到 base）取自最近一次成功的 git 結果。
  const [meta, setMeta] = useState<RepoMeta | "none">();

  useEffect(() => {
    if (range === "lastTurn" || !baseDir) return;
    let cancelled = false;
    void gitReviewDiff(baseDir, range).then((result) => {
      if (cancelled) return;
      setFetched({ key, result });
      if (result.status === "ok") setMeta({ hasHead: result.hasHead, baseRef: result.baseRef });
      else if (result.status !== "error") setMeta("none");
    });
    return () => {
      cancelled = true;
    };
  }, [baseDir, range, key, revision]);

  const turnFiles = useMemo(() => {
    if (range !== "lastTurn" || !isAcp || !target.sessionId) return [];
    void revision;
    return lastTurnFiles(getAcpView(target.sessionId).transcript.entries, session?.cwd);
  }, [range, isAcp, target.sessionId, session?.cwd, revision]);

  const git = range === "lastTurn" ? undefined : fetched?.key === key ? fetched.result : undefined;
  const files = useMemo<ReviewFile[]>(
    () => (range === "lastTurn" ? turnFiles : git?.status === "ok" && !git.unavailable ? reviewFilesFromGit(git) : []),
    [range, turnFiles, git],
  );
  const loading = range !== "lastTurn" && !!baseDir && !git;
  return { isAcp, baseDir, git, meta, files, loading };
}
