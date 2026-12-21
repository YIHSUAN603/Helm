import assert from "node:assert/strict";
import {
  isAvailableWorktree,
  selectGitWorktree,
  worktreeSelectionKey,
} from "../src/components/ChangedFilesPanel/worktreeSelection.ts";
import type { GitWorktree, GitWorktreesResult } from "../src/ipc/git.ts";

function check(name: string, condition: boolean) {
  assert.ok(condition, name);
}

function worktree(path: string, branch: string, options: Partial<GitWorktree> = {}): GitWorktree {
  return { path, branch, isMain: false, bare: false, prunable: false, locked: false, detached: false, ...options };
}

const main = worktree("/repo", "main", { isMain: true });
const linked = worktree("/feature", "feature/topic");
const other = worktree("/other", "another");
const unavailable = worktree("/archive", "archive", { prunable: true });
const discovery: Extract<GitWorktreesResult, { status: "ok" }> = {
  status: "ok",
  currentRoot: linked.path,
  primaryBranch: main.branch,
  worktrees: [main, linked, other, unavailable],
  branches: ["main", "feature/topic", "another", "archive"],
  remoteBranches: [],
  hasRemotes: false,
};

check("uses the checked-out primary branch when a linked worktree is current",
  selectGitWorktree(discovery) === main);
check("falls back to the current worktree when the primary branch is not checked out",
  selectGitWorktree({ ...discovery, primaryBranch: "release" }) === linked);
check("falls back to the current worktree when the primary worktree is unavailable",
  selectGitWorktree({ ...discovery, primaryBranch: unavailable.branch }) === linked);
check("keeps an explicit worktree instead of the primary worktree",
  selectGitWorktree(discovery, other.path) === other);
check("ignores a removed or unavailable explicit worktree",
  selectGitWorktree(discovery, "/missing") === main && selectGitWorktree(discovery, unavailable.path) === main);
check("leaves selection empty when neither current nor primary worktree is available",
  selectGitWorktree({ ...discovery, primaryBranch: "release", currentRoot: unavailable.path }) === undefined);
check("keeps locked worktrees inspectable and disallows bare or prunable ones",
  isAvailableWorktree({ ...linked, locked: true }) && !isAvailableWorktree({ ...main, bare: true }) && !isAvailableWorktree(unavailable));

const choices = new Map([[worktreeSelectionKey("space-a", discovery), other.path]]);
const fromDifferentWorktree = { ...discovery, currentRoot: main.path };
check("preserves an explicit choice when the source moves to another worktree in the same Space",
  selectGitWorktree(fromDifferentWorktree, choices.get(worktreeSelectionKey("space-a", fromDifferentWorktree))) === other);
check("uses separate worktree choices for different Spaces",
  selectGitWorktree(discovery, choices.get(worktreeSelectionKey("space-b", discovery))) === main);
check("uses separate worktree choices for different repositories in the same Space",
  worktreeSelectionKey("space-a", discovery) !== worktreeSelectionKey("space-a", {
    ...discovery,
    currentRoot: other.path,
    worktrees: [{ ...other, isMain: true }],
  }));
