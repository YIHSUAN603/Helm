import type { GitWorktree, GitWorktreesResult } from "../../ipc/git.ts";

type WorktreeDiscovery = Extract<GitWorktreesResult, { status: "ok" }>;

export function isAvailableWorktree(worktree: GitWorktree): boolean {
  return !worktree.bare && !worktree.prunable;
}

export function worktreeSelectionKey(spaceId: string, discovery: WorktreeDiscovery): string {
  const repository = discovery.worktrees.find((worktree) => worktree.isMain)?.path ?? discovery.currentRoot;
  return JSON.stringify([spaceId, repository]);
}

export function selectGitWorktree(discovery: WorktreeDiscovery, preferredPath?: string): GitWorktree | undefined {
  const available = discovery.worktrees.filter(isAvailableWorktree);
  return available.find((worktree) => worktree.path === preferredPath)
    ?? (discovery.primaryBranch ? available.find((worktree) => worktree.branch === discovery.primaryBranch) : undefined)
    ?? available.find((worktree) => worktree.path === discovery.currentRoot);
}
