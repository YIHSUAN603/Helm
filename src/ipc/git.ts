// Git commands exposed by the Tauri backend.
import { invoke } from "@tauri-apps/api/core";

export interface GitChangedFile {
  path: string;
  op: "added" | "modified" | "deleted" | "untracked" | "conflicted";
}

export type GitChangesResult =
  | { status: "ok"; repoRoot: string; files: GitChangedFile[] }
  | { status: "notARepo" | "noGit" | "error" };

export async function gitChangedFiles(baseDir: string): Promise<GitChangesResult> {
  try {
    return await invoke<GitChangesResult>("git_changed_files", { baseDir });
  } catch {
    return { status: "error" };
  }
}

export interface GitWorktree {
  path: string;
  branch?: string;
  head?: string;
  isMain: boolean;
  locked: boolean;
  prunable: boolean;
  bare: boolean;
  detached: boolean;
}

type GitReadFailure = { status: "notARepo" | "noGit" | "error"; message?: string };

export type GitWorktreesResult =
  | {
      status: "ok";
      currentRoot: string;
      primaryBranch?: string;
      worktrees: GitWorktree[];
      branches: string[];
      remoteBranches: string[];
      hasRemotes: boolean;
    }
  | GitReadFailure;

export interface GitWorktreeFile extends GitChangedFile {
  staged?: GitChangedFile["op"];
  unstaged?: GitChangedFile["op"];
}

/** Push state of the checked-out branch (absent on a detached HEAD). */
export interface GitSync {
  /** Remote a push would use; absent when there is nowhere to push. */
  remote?: string;
  /** Display name of the destination, e.g. `origin/main`. */
  target?: string;
  /** The branch has an upstream that resolves. */
  tracking: boolean;
  ahead: number;
  behind: number;
}

export type GitWorktreeStatusResult =
  | { status: "ok"; repoRoot: string; files: GitWorktreeFile[]; sync?: GitSync }
  | GitReadFailure;

export async function gitWorktrees(baseDir: string): Promise<GitWorktreesResult> {
  try {
    return await invoke<GitWorktreesResult>("git_worktrees", { baseDir });
  } catch (error) {
    return { status: "error", message: String(error) };
  }
}

export async function gitWorktreeStatus(baseDir: string): Promise<GitWorktreeStatusResult> {
  try {
    return await invoke<GitWorktreeStatusResult>("git_worktree_status", { baseDir });
  } catch (error) {
    return { status: "error", message: String(error) };
  }
}

/** 新 worktree 的預檢問題代碼（i18n key 是 worktree.problem.*）。 */
export type GitWorktreeProblem =
  | "noStart"
  | "invalidBranch"
  | "branchExists"
  | "branchConflict"
  | "pathNotAbsolute"
  | "pathInGitDir"
  | "pathNotEmpty";

export interface GitWorktreeRequest {
  baseDir: string;
  branch: string;
  path: string;
  /** 起點本機分支；省略 = 目前 HEAD。 */
  start?: string;
}

/** 唯讀預檢；無法檢查時回 undefined（建立時後端仍會再驗一次）。 */
export async function gitWorktreeCheck(
  request: GitWorktreeRequest,
): Promise<GitWorktreeProblem | null | undefined> {
  try {
    const result = await invoke<{ status: "ok"; problem: GitWorktreeProblem | null } | GitReadFailure>(
      "git_worktree_check", { ...request },
    );
    return result.status === "ok" ? result.problem : undefined;
  } catch {
    return undefined;
  }
}

/** 建立新分支與新 worktree，回傳建立好的路徑；失敗時 throw 後端訊息。 */
export async function gitWorktreeAdd(request: GitWorktreeRequest): Promise<string> {
  const result = await invoke<{ status: "ok"; path: string } | GitReadFailure>(
    "git_worktree_add", { ...request },
  );
  if (result.status !== "ok") throw new Error("Not a Git worktree");
  return result.path;
}

export function gitStageFile(baseDir: string, path: string, staged: boolean): Promise<void> {
  return invoke("git_stage_file", { baseDir, path, staged });
}

export function gitSwitchBranch(baseDir: string, branch: string): Promise<void> {
  return invoke("git_switch_branch", { baseDir, branch });
}

export function gitTrackBranch(baseDir: string, branch: string): Promise<string> {
  return invoke("git_track_branch", { baseDir, branch });
}

export function gitFetch(baseDir: string): Promise<void> {
  return invoke("git_fetch", { baseDir });
}

export function gitCommitStaged(
  baseDir: string,
  message: string,
  expectedBranch?: string,
  expectedDetachedHead?: string,
): Promise<void> {
  return invoke("git_commit_staged", { baseDir, message, expectedBranch, expectedDetachedHead });
}

/** Push the checked-out branch (never forced); publishes it when it has no upstream. */
export function gitPush(baseDir: string, expectedBranch: string): Promise<void> {
  return invoke("git_push", { baseDir, expectedBranch });
}

/** Fetch and fast-forward the checked-out branch from its upstream (never merges or rebases). */
export function gitPull(baseDir: string, expectedBranch: string): Promise<void> {
  return invoke("git_pull", { baseDir, expectedBranch });
}

/** Rust reports expected outcomes as statuses so they can be localized;
 *  "error" is added here for the rejection case only. */
export type GitDiffStatus =
  | "ok"
  | "unchanged"
  | "untracked"
  | "missing"
  | "not_a_repo"
  | "no_git"
  | "error";

export interface GitDiffResult {
  status: GitDiffStatus;
  path: string;
  repoRoot?: string;
  patch: string;
  truncated: boolean;
}

export type GitDiffScope = "all" | "staged" | "unstaged";

/** Read-only diff of one file. The default compares HEAD to the worktree.
 *  An explicit scope addresses a repo-relative path in the selected worktree.
 *  Returns a status instead of
 *  throwing: a pure-browser environment (`npm run dev`) rejects every invoke,
 *  and the viewer should render a state rather than an unhandled rejection. */
export async function gitDiffFile(args: {
  baseDir?: string;
  path: string;
  scope?: GitDiffScope;
}): Promise<GitDiffResult> {
  try {
    return await invoke<GitDiffResult>("git_diff_file", args);
  } catch {
    return { status: "error", path: args.path, patch: "", truncated: false };
  }
}

/** 審閱檢視中由 git 計算的比較範圍（「上一輪」只在前端由 ACP 對話紀錄組出）。 */
export type GitReviewRange = "uncommitted" | "lastCommit" | "base";

export interface GitReviewFileStat {
  path: string;
  /** 二進位檔沒有行數。 */
  added?: number;
  removed?: number;
}

export interface GitReviewUntracked {
  path: string;
  /** 總額度用完時沒有內容。 */
  patch?: string;
  truncated: boolean;
}

export type GitReviewResult =
  | {
      status: "ok";
      repoRoot: string;
      hasHead: boolean;
      /** 「和 main 比較」使用的 base 名稱；沒有時該範圍不可用。 */
      baseRef?: string;
      /** 這個範圍無法計算的原因。 */
      unavailable?: "noHead" | "noBase";
      files: GitReviewFileStat[];
      untracked: GitReviewUntracked[];
      filesTruncated: boolean;
      /** 已追蹤檔的合併 patch（不偵測改名）。 */
      patch: string;
      truncated: boolean;
    }
  | GitReadFailure;

/** 唯讀：一次取回某比較範圍的所有變更檔與合併 patch。 */
export async function gitReviewDiff(baseDir: string, range: GitReviewRange): Promise<GitReviewResult> {
  try {
    return await invoke<GitReviewResult>("git_review_diff", { baseDir, range });
  } catch (error) {
    return { status: "error", message: String(error) };
  }
}
