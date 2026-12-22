// 多檔審閱檢視的按鍵表（modal 層內的裸鍵；不含 DOM，供 node 測試與快捷鍵
// 說明產生器使用，見 commands/shortcutDocs.ts）。Esc 與 Tab 由元件自己處理。
import { hasNonShiftModifier } from "../../focus/listNav.ts";
import type { GitKeyLike, KeyBinding } from "../ChangedFilesPanel/gitPanelKeymap.ts";

export type ReviewShortcut =
  | "scroll-down"
  | "scroll-up"
  | "page-down"
  | "page-up"
  | "top"
  | "bottom"
  | "next-file"
  | "prev-file"
  | "next-hunk"
  | "prev-hunk"
  | "cycle-range"
  | "toggle-layout"
  | "toggle-tree"
  | "toggle-reviewed"
  | "reload"
  | "show-all";

export const REVIEW_TABLE: KeyBinding<ReviewShortcut>[] = [
  { keys: ["j", "ArrowDown"], action: "scroll-down", titleKey: "shortcut.diff.scrollDown" },
  { keys: ["k", "ArrowUp"], action: "scroll-up", titleKey: "shortcut.diff.scrollUp" },
  { keys: ["PageDown", " "], action: "page-down", titleKey: "shortcut.diff.pageDown" },
  { keys: ["PageUp"], action: "page-up", titleKey: "shortcut.diff.pageUp" },
  { keys: ["g", "Home"], action: "top", titleKey: "shortcut.diff.top" },
  { keys: ["G", "End"], action: "bottom", titleKey: "shortcut.diff.bottom" },
  // 與單檔 Diff（GIT_DIFF_TABLE）一致：n／p 跳 hunk，[／] 換檔案。
  { keys: ["n"], action: "next-hunk", titleKey: "shortcut.diff.nextHunk" },
  { keys: ["p"], action: "prev-hunk", titleKey: "shortcut.diff.prevHunk" },
  { keys: ["["], action: "prev-file", titleKey: "shortcut.review.prevFile" },
  { keys: ["]"], action: "next-file", titleKey: "shortcut.review.nextFile" },
  { keys: ["d"], action: "cycle-range", titleKey: "shortcut.review.cycleRange" },
  { keys: ["v"], action: "toggle-layout", titleKey: "shortcut.diff.toggleLayout" },
  { keys: ["b"], action: "toggle-tree", titleKey: "shortcut.review.toggleTree" },
  { keys: ["m"], action: "toggle-reviewed", titleKey: "shortcut.review.toggleReviewed" },
  { keys: ["R"], action: "reload", titleKey: "shortcut.diff.reload" },
  { keys: ["a"], action: "show-all", titleKey: "shortcut.diff.showAll" },
];

export function resolveReviewKey(e: GitKeyLike): ReviewShortcut | null {
  if (hasNonShiftModifier(e)) return null;
  for (const b of REVIEW_TABLE) {
    if (b.keys.includes(e.key)) return b.action;
  }
  return null;
}
