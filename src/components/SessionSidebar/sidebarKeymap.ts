// Sidebar-local keyboard mapping. Keeping this DOM-free makes the interaction
// contract easy to test.
// A table (rather than an if-chain) so the shortcut reference can be generated
// from it — see commands/shortcutDocs.ts.
import { hasNonShiftModifier, type ModifierStateLike } from "../../focus/listNav.ts";

export type SidebarShortcut =
  | "activate-session"
  | "focus-parent"
  | "rename"
  | "new-session"
  | "new-workspace"
  | "choose-folder"
  | "request-delete"
  | "focus-terminal"
  | "move-up"
  | "move-down"
  | "toggle-pin"
  | "manage-space"
  | "cycle-filter"
  | "archive";

export interface SidebarBinding {
  /** e.key values that trigger the action; keys[0] is the canonical label. */
  keys: string[];
  /**
   * Only matches with Shift held. Absent = either way — letters already encode
   * Shift in `key` ("J"), and Shift has always been allowed through the region
   * guard. This exists for the arrows: Shift+ArrowUp still reports
   * `key === "ArrowUp"`, so without it a reorder binding would hijack plain
   * list navigation.
   */
  shift?: boolean;
  action: SidebarShortcut;
  /** i18n key for the generated shortcut reference. */
  titleKey: string;
}

/**
 * Letters are aligned with the global layer on purpose: `c`/`w`/`x`/`r` mean the
 * same thing here as after the Ctrl+A prefix. `f` (folder) and `g`/`G` (list
 * navigation, handled by listNav) are region-local vocabulary and deliberately
 * differ from the global `Ctrl+A f`/`Ctrl+A g`. `p`（釘選）與 `e`（封存）同樣是
 * 側欄自己的詞彙，和 `Ctrl+A p`（上一個 session）無關。封存刻意不用 `a`：它曾是
 * 新增 session 的舊鍵，肌肉記憶按下去會變成結束一個 PTY（見 sidebar-keymap 測試
 * 的 legacy 檢查）；`e` 是 Gmail 的封存鍵。
 */
export const SIDEBAR_TABLE: SidebarBinding[] = [
  // Shift+k reports key "K" *and* shiftKey, so one entry covers both gestures.
  // (CapsLock+k reports "K" without shiftKey and correctly does not reorder.)
  {
    keys: ["ArrowUp", "K"],
    shift: true,
    action: "move-up",
    titleKey: "shortcut.sidebar.moveUp",
  },
  {
    keys: ["ArrowDown", "J"],
    shift: true,
    action: "move-down",
    titleKey: "shortcut.sidebar.moveDown",
  },
  { keys: ["r", "F2"], action: "rename", titleKey: "shortcut.sidebar.rename" },
  { keys: ["c"], action: "new-session", titleKey: "shortcut.sidebar.newSession" },
  { keys: ["w"], action: "new-workspace", titleKey: "shortcut.sidebar.newWorkspace" },
  { keys: ["f"], action: "choose-folder", titleKey: "shortcut.sidebar.chooseFolder" },
  { keys: ["m"], action: "manage-space", titleKey: "shortcut.sidebar.manageSpace" },
  { keys: ["v"], action: "cycle-filter", titleKey: "shortcut.sidebar.cycleFilter" },
  { keys: ["p"], action: "toggle-pin", titleKey: "shortcut.sidebar.togglePin" },
  { keys: ["e"], action: "archive", titleKey: "shortcut.sidebar.archive" },
  {
    keys: ["Delete", "Backspace", "x"],
    action: "request-delete",
    titleKey: "shortcut.sidebar.delete",
  },
  { keys: ["Escape"], action: "focus-terminal", titleKey: "shortcut.sidebar.focusTerminal" },
  {
    keys: ["Enter", " "],
    action: "activate-session",
    titleKey: "shortcut.sidebar.activateSession",
  },
  {
    keys: ["h", "ArrowLeft"],
    action: "focus-parent",
    titleKey: "shortcut.sidebar.focusParent",
  },
];

/** Subset of KeyboardEvent this module needs (keeps it DOM-free). */
export interface SidebarKeyLike extends ModifierStateLike {
  key: string;
  shiftKey?: boolean;
}

export function resolveSidebarShortcut(e: SidebarKeyLike): SidebarShortcut | null {
  if (hasNonShiftModifier(e)) return null;
  for (const b of SIDEBAR_TABLE) {
    if (b.shift && !e.shiftKey) continue;
    if (b.keys.includes(e.key)) return b.action;
  }
  return null;
}
