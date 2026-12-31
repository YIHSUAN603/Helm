// Single source for the shortcut reference: the in-app help dialog and the
// docs (docs/shortcuts.zh-TW.md, docs/shortcuts.md) are both generated from
// here, so neither can drift from the tables that actually resolve keys
// (PREFIX_TABLE, KEYMAP, SIDEBAR_TABLE, GIT_PANEL_TABLE, GIT_DIFF_TABLE,
// REVIEW_TABLE, APPROVAL_TABLE, COPY_TABLE).
// Pure module (no stores / DOM), so scripts and node tests can call it.
//
// Rows carry i18n keys rather than resolved text. For prefix/direct rows the
// key is the same `command.*` entry the registry uses for its palette title,
// so wording lives in exactly one place.
import { SIDEBAR_TABLE } from "../components/SessionSidebar/sidebarKeymap.ts";
import { GIT_DIFF_TABLE, GIT_PANEL_TABLE } from "../components/ChangedFilesPanel/gitPanelKeymap.ts";
import { REVIEW_TABLE } from "../components/ReviewViewer/reviewKeymap.ts";
import { APPROVAL_TABLE } from "../components/ApprovalPanel/approvalKeymap.ts";
import { COPY_TABLE } from "../components/Terminal/copyMode.ts";
import { KEYMAP, shortcutLabel } from "./keymap.ts";
import {
  ACP_DRAWER_COMMAND_ID,
  ACP_TIMELINE_COMMAND_ID,
  COPY_MODE_COMMAND_ID,
  DIGITS_LABEL,
  LAZYGIT_COMMAND_ID,
  REVIEW_COMMAND_ID,
  whichKeyHints,
} from "./prefix.ts";

export interface ShortcutRow {
  /** Already platform-formatted, e.g. "Ctrl+A %" or "j · k · ↑ · ↓". */
  keys: string;
  titleKey: string;
}

export interface ShortcutSection {
  titleKey: string;
  /** Optional explanatory line under the section heading. */
  noteKey?: string;
  rows: ShortcutRow[];
}

/**
 * commandId → the i18n key the registry uses for that command's title.
 * Every command reachable by a key must appear here; tests enforce that.
 */
const COMMAND_TITLE_KEYS: Record<string, string> = {
  "palette:open": "command.paletteOpen",
  "agent:launch-codex": "command.launchCodex",
  "agent:launch-claude": "command.launchClaude",
  "layout:split-right": "command.splitRight",
  "layout:split-down": "command.splitDown",
  "layout:close-pane": "command.closePane",
  "layout:focus-next-pane": "command.focusNextPane",
  "layout:toggle-zoom": "command.toggleZoom",
  // The registry composes these four from a direction parameter; the reference
  // collapses them into one row instead (see ARROW_GROUPS).
  "layout:focus-left": "shortcut.prefix.focusPane",
  "layout:focus-right": "shortcut.prefix.focusPane",
  "layout:focus-up": "shortcut.prefix.focusPane",
  "layout:focus-down": "shortcut.prefix.focusPane",
  "layout:resize-left": "command.resizeLeft",
  "layout:resize-right": "command.resizeRight",
  "layout:resize-up": "command.resizeUp",
  "layout:resize-down": "command.resizeDown",
  "session:new": "command.newSession",
  "session:next": "command.nextSession",
  "session:prev": "command.prevSession",
  "session:next-attention": "command.nextAttention",
  [COPY_MODE_COMMAND_ID]: "command.copyMode",
  "session:rename-active": "command.renameSession",
  "agent:resume": "command.resumeAgent",
  [ACP_TIMELINE_COMMAND_ID]: "command.acpTimeline",
  // switch-1..9 collapse into a single "1…9" row (as in the which-key overlay).
  ...Object.fromEntries(
    Array.from({ length: 9 }, (_, i) => [`session:switch-${i + 1}`, "whichKey.switchDigits"]),
  ),
  "workspace:new": "command.newWorkspace",
  "view:toggle-files": "command.toggleFiles",
  [LAZYGIT_COMMAND_ID]: "command.gitOpenLazyGit",
  [REVIEW_COMMAND_ID]: "command.reviewChanges",
  [ACP_DRAWER_COMMAND_ID]: "command.toggleAcpDrawer",
  "view:toggle-notifications": "command.toggleNotifications",
  "view:toggle-brief": "command.toggleBrief",
  "view:toggle-approval": "command.toggleApproval",
  "view:toggle-sidebar": "command.toggleSidebar",
  "theme:toggle": "command.toggleTheme",
  "settings:open": "command.openSettings",
  "approval:approve-active": "command.approveActive",
  "approval:reject-active": "command.rejectActive",
  "approval:approve-all": "command.approveAll",
  "approval:reject-all": "command.rejectAll",
  "focus:cycle-region": "command.cycleFocusRegion",
  "focus:cycle-region-back": "command.cycleFocusRegionBack",
  "focus:terminal": "command.focusTerminal",
  "focus:sidebar": "command.focusSidebar",
  "terminal:search": "command.terminalSearch",
  "terminal:send-prefix": "command.sendCtrlA",
  "help:shortcuts": "command.shortcutsHelp",
};

/** Lookup used by the generator/tests so a missing mapping is visible. */
export function titleKeyFor(commandId: string): string | undefined {
  return COMMAND_TITLE_KEYS[commandId];
}

// e.key values → what a user sees on the keycap.
const KEY_LABELS: Record<string, string> = {
  Escape: "Esc",
  " ": "Space",
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  ArrowDown: "↓",
};

function keyList(keys: string[], shift = false): string {
  // Prefixed per key rather than once for the row: "Shift+↑ · Shift+K" is
  // unambiguous where "Shift+↑ · K" reads as two different gestures.
  return keys.map((k) => (shift ? "Shift+" : "") + (KEY_LABELS[k] ?? k)).join(" · ");
}

// Four directional bindings read better as one row: the first one carries the
// group label, the rest are folded into it.
const ARROW_GROUP_LEAD = "layout:focus-left";
const ARROW_GROUP_REST = new Set([
  "layout:focus-right",
  "layout:focus-up",
  "layout:focus-down",
]);

/** Prefix sequences, in PREFIX_TABLE order (digits collapsed, dupes removed). */
function prefixSection(isMac: boolean): ShortcutSection {
  const rows: ShortcutRow[] = [];
  for (const hint of whichKeyHints(isMac)) {
    if (ARROW_GROUP_REST.has(hint.commandId)) continue;
    const titleKey = COMMAND_TITLE_KEYS[hint.commandId];
    if (!titleKey) continue;
    let keys = hint.keyLabel;
    if (hint.commandId === ARROW_GROUP_LEAD) keys = "← · → · ↑ · ↓";
    else if (hint.keyLabel === DIGITS_LABEL) keys = DIGITS_LABEL;
    rows.push({ keys, titleKey });
  }
  return { titleKey: "shortcut.section.prefix", noteKey: "shortcut.prefixNote", rows };
}

/** The few shortcuts that work without the prefix. */
function directSection(isMac: boolean): ShortcutSection {
  const rows: ShortcutRow[] = [];
  for (const b of KEYMAP) {
    const titleKey = COMMAND_TITLE_KEYS[b.commandId];
    const keys = shortcutLabel(b.commandId, isMac);
    if (!titleKey || !keys) continue;
    rows.push({ keys, titleKey });
  }
  return { titleKey: "shortcut.section.direct", rows };
}

/** Bare keys acting on Space and terminal rows in the sidebar. */
function sidebarSection(): ShortcutSection {
  const rows: ShortcutRow[] = [
    { keys: "↓ · ↑ · j · k", titleKey: "shortcut.sidebar.navigate" },
    { keys: "Home · End · g · G", titleKey: "shortcut.sidebar.jump" },
    { keys: "→ · l", titleKey: "shortcut.sidebar.focusSessions" },
    ...SIDEBAR_TABLE.map((b) => ({ keys: keyList(b.keys, b.shift), titleKey: b.titleKey })),
  ];
  return { titleKey: "shortcut.section.sidebar", noteKey: "shortcut.sidebarNote", rows };
}

/** Git panel: list keys (focus/listNav), the table, then the hand-written rows. */
function gitPanelSection(): ShortcutSection {
  const rows: ShortcutRow[] = [
    { keys: "j · k · ↑ · ↓ · Home · End · G", titleKey: "shortcut.panels.navigate" },
    { keys: "Enter · Space", titleKey: "shortcut.panels.activate" },
    ...GIT_PANEL_TABLE.map((b) => ({ keys: keyList(b.keys), titleKey: b.titleKey })),
    { keys: "⌘/Ctrl+Enter", titleKey: "shortcut.git.commit" },
    { keys: "Enter", titleKey: "shortcut.git.branchEnter" },
    { keys: "Esc", titleKey: "shortcut.git.commitEscape" },
  ];
  return { titleKey: "shortcut.section.gitPanel", noteKey: "shortcut.gitPanelNote", rows };
}

/** Diff viewer: its table, plus Esc (closes the overlay). */
function diffSection(): ShortcutSection {
  const rows: ShortcutRow[] = [
    ...GIT_DIFF_TABLE.map((b) => ({ keys: keyList(b.keys), titleKey: b.titleKey })),
    { keys: "Esc", titleKey: "shortcut.panels.dismiss" },
  ];
  return { titleKey: "shortcut.section.diff", rows };
}

/** 多檔審閱檢視：它的按鍵表，加上 Esc（關閉）。 */
function reviewSection(): ShortcutSection {
  const rows: ShortcutRow[] = [
    ...REVIEW_TABLE.map((b) => ({ keys: keyList(b.keys), titleKey: b.titleKey })),
    { keys: "Esc", titleKey: "shortcut.panels.dismiss" },
  ];
  return { titleKey: "shortcut.section.review", rows };
}

/** 審批面板：清單移動、按鍵表，加上 Enter（前往終端）。 */
function approvalSection(): ShortcutSection {
  const rows: ShortcutRow[] = [
    { keys: "j · k · ↑ · ↓", titleKey: "shortcut.panels.navigate" },
    ...APPROVAL_TABLE.map((b) => ({ keys: keyList(b.keys), titleKey: b.titleKey })),
    { keys: "Enter", titleKey: "shortcut.approval.open" },
    { keys: "Esc", titleKey: "shortcut.sidebar.focusTerminal" },
  ];
  return { titleKey: "shortcut.section.approval", noteKey: "shortcut.approvalNote", rows };
}

/** 終端機複製模式。 */
function copyModeSection(): ShortcutSection {
  const rows = COPY_TABLE.map((b) => ({
    keys: b.ctrl ? b.keys.map((k) => `Ctrl+${k}`).join(" · ") : keyList(b.keys),
    titleKey: b.titleKey,
  }));
  return { titleKey: "shortcut.section.copyMode", noteKey: "shortcut.copyModeNote", rows };
}

// 其餘區段描述各元件自己的按鍵處理，沒有鍵表可讀，
// 只能手寫維護，但至少集中在這裡。
const PANEL_ROWS: ShortcutRow[] = [
  { keys: "Esc", titleKey: "shortcut.panels.dismiss" },
  { keys: "Tab · Shift+Tab", titleKey: "shortcut.panels.trap" },
  { keys: "Enter · Space", titleKey: "shortcut.panels.activate" },
  { keys: "j · k · ↑ · ↓ · g · G", titleKey: "shortcut.panels.navigate" },
  { keys: "Tab · ← → ↑ ↓ · Enter", titleKey: "shortcut.panels.resizer" },
  { keys: "ContextMenu · Shift+F10", titleKey: "shortcut.panels.launcherMenu" },
  { keys: "h · l · ← · →", titleKey: "shortcut.panels.toolbar" },
  { keys: "a", titleKey: "shortcut.panels.markAllRead" },
  { keys: "?", titleKey: "shortcut.panels.help" },
  { keys: "Enter · Esc", titleKey: "shortcut.panels.confirm" },
];

// ACP 輸入框（AcpView.tsx 的 onKeyDown）：焦點在 ACP 窗格的輸入框時才作用。
const ACP_ROWS: ShortcutRow[] = [
  { keys: "Enter", titleKey: "shortcut.acp.queue" },
  { keys: "Ctrl+Enter", titleKey: "shortcut.acp.interject" },
  { keys: "!", titleKey: "shortcut.acp.shell" },
  { keys: "@", titleKey: "shortcut.acp.mention" },
  { keys: "Ctrl+E", titleKey: "shortcut.acp.editor" },
  { keys: "Shift+Tab", titleKey: "shortcut.acp.mode" },
  { keys: "F2", titleKey: "shortcut.acp.model" },
  { keys: "Ctrl+F · ⌘F", titleKey: "shortcut.acp.search" },
  { keys: "Enter · Shift+Enter · Esc", titleKey: "shortcut.acp.searchStep" },
  { keys: "↑ · ↓", titleKey: "shortcut.acp.history" },
  { keys: "Tab · →", titleKey: "shortcut.acp.suggestion" },
  { keys: "PageUp · PageDown", titleKey: "shortcut.acp.scroll" },
  { keys: "1…9", titleKey: "shortcut.acp.permission" },
  { keys: "Esc · Ctrl+C", titleKey: "shortcut.acp.cancel" },
];

const TERMINAL_ROWS: ShortcutRow[] = [
  { keys: "Shift+PageUp · Shift+PageDown", titleKey: "shortcut.terminal.scroll" },
  { keys: "Ctrl+/", titleKey: "shortcut.terminal.ctrlSlash" },
  { keys: "Ctrl+C", titleKey: "shortcut.terminal.copySelection" },
  { keys: "Option+drag (macOS)", titleKey: "shortcut.terminal.forceSelect" },
  { keys: "Ctrl+A", titleKey: "shortcut.terminal.selectAll" },
];

export function buildShortcutDocs(isMac: boolean): ShortcutSection[] {
  return [
    prefixSection(isMac),
    directSection(isMac),
    sidebarSection(),
    approvalSection(),
    copyModeSection(),
    gitPanelSection(),
    diffSection(),
    reviewSection(),
    { titleKey: "shortcut.section.panels", rows: PANEL_ROWS },
    { titleKey: "shortcut.section.acp", rows: ACP_ROWS },
    { titleKey: "shortcut.section.terminal", rows: TERMINAL_ROWS },
  ];
}
