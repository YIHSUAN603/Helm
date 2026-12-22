// Git panel and diff viewer keyboard mapping (region layer: bare keys only).
// DOM-free tables so the shortcut reference can be generated from them — see
// commands/shortcutDocs.ts — and the resolvers stay node-testable.
import { hasNonShiftModifier, type ModifierStateLike } from "../../focus/listNav.ts";

export type GitPanelShortcut =
  | "stage"
  | "unstage"
  | "toggle-stage"
  | "prev-section"
  | "next-section"
  | "focus-commit"
  | "focus-worktree"
  | "focus-branch"
  | "open-worktree"
  | "open-lazygit"
  | "push"
  | "pull"
  | "refresh";

export type GitDiffShortcut =
  | "scroll-down"
  | "scroll-up"
  | "page-down"
  | "page-up"
  | "top"
  | "bottom"
  | "next-hunk"
  | "prev-hunk"
  | "prev-file"
  | "next-file"
  | "stage"
  | "unstage"
  | "reload"
  | "show-all"
  | "toggle-layout";

export interface KeyBinding<Action extends string> {
  /** e.key values that trigger the action; keys[0] is the canonical label. */
  keys: string[];
  action: Action;
  /**
   * "row": only while a file row in the list has focus.
   * "panel": anywhere in the panel except text fields and <select> (letters
   * there are typing / type-ahead).
   */
  scope?: "row" | "panel";
  /** i18n key for the generated shortcut reference. */
  titleKey: string;
}

/** List navigation (j/k/Home/End/G) and Enter/Space are handled by focus/listNav. */
export const GIT_PANEL_TABLE: KeyBinding<GitPanelShortcut>[] = [
  { keys: ["s"], action: "stage", scope: "row", titleKey: "shortcut.git.stage" },
  { keys: ["u"], action: "unstage", scope: "row", titleKey: "shortcut.git.unstage" },
  { keys: ["-"], action: "toggle-stage", scope: "row", titleKey: "shortcut.git.toggleStage" },
  { keys: ["{"], action: "prev-section", scope: "row", titleKey: "shortcut.git.prevSection" },
  { keys: ["}"], action: "next-section", scope: "row", titleKey: "shortcut.git.nextSection" },
  { keys: ["c"], action: "focus-commit", scope: "panel", titleKey: "shortcut.git.focusCommit" },
  { keys: ["w"], action: "focus-worktree", scope: "panel", titleKey: "shortcut.git.focusWorktree" },
  { keys: ["b"], action: "focus-branch", scope: "panel", titleKey: "shortcut.git.focusBranch" },
  { keys: ["o"], action: "open-worktree", scope: "panel", titleKey: "shortcut.git.openWorktree" },
  { keys: ["g"], action: "open-lazygit", scope: "panel", titleKey: "shortcut.git.openLazyGit" },
  { keys: ["p"], action: "pull", scope: "panel", titleKey: "shortcut.git.pull" },
  { keys: ["P"], action: "push", scope: "panel", titleKey: "shortcut.git.push" },
  { keys: ["R", "F5"], action: "refresh", scope: "panel", titleKey: "shortcut.git.refresh" },
];

/** Escape (close) and Tab (focus trap) stay in DiffViewer's own handler. */
export const GIT_DIFF_TABLE: KeyBinding<GitDiffShortcut>[] = [
  { keys: ["j", "ArrowDown"], action: "scroll-down", titleKey: "shortcut.diff.scrollDown" },
  { keys: ["k", "ArrowUp"], action: "scroll-up", titleKey: "shortcut.diff.scrollUp" },
  { keys: ["PageDown", " "], action: "page-down", titleKey: "shortcut.diff.pageDown" },
  { keys: ["PageUp"], action: "page-up", titleKey: "shortcut.diff.pageUp" },
  { keys: ["g", "Home"], action: "top", titleKey: "shortcut.diff.top" },
  { keys: ["G", "End"], action: "bottom", titleKey: "shortcut.diff.bottom" },
  { keys: ["n"], action: "next-hunk", titleKey: "shortcut.diff.nextHunk" },
  { keys: ["p"], action: "prev-hunk", titleKey: "shortcut.diff.prevHunk" },
  { keys: ["["], action: "prev-file", titleKey: "shortcut.diff.prevFile" },
  { keys: ["]"], action: "next-file", titleKey: "shortcut.diff.nextFile" },
  { keys: ["s"], action: "stage", titleKey: "shortcut.diff.stage" },
  { keys: ["u"], action: "unstage", titleKey: "shortcut.diff.unstage" },
  { keys: ["R"], action: "reload", titleKey: "shortcut.diff.reload" },
  { keys: ["a"], action: "show-all", titleKey: "shortcut.diff.showAll" },
  { keys: ["v"], action: "toggle-layout", titleKey: "shortcut.diff.toggleLayout" },
];

/** Subset of KeyboardEvent the resolvers need (keeps them DOM-free). */
export interface GitKeyLike extends ModifierStateLike {
  key: string;
}

/** Where focus sits inside the Git panel when the key arrives. */
export type GitPanelFocus = "row" | "panel" | "text";

/**
 * Resolve a keydown inside the Git panel. `focus` is "text" for the commit
 * textarea and the <select>s, where no letter binding may fire.
 */
export function resolveGitPanelKey(e: GitKeyLike, focus: GitPanelFocus): GitPanelShortcut | null {
  if (hasNonShiftModifier(e) || focus === "text") return null;
  for (const b of GIT_PANEL_TABLE) {
    if (b.scope === "row" && focus !== "row") continue;
    if (b.keys.includes(e.key)) return b.action;
  }
  return null;
}

export function resolveGitDiffKey(e: GitKeyLike): GitDiffShortcut | null {
  if (hasNonShiftModifier(e)) return null;
  for (const b of GIT_DIFF_TABLE) {
    if (b.keys.includes(e.key)) return b.action;
  }
  return null;
}
