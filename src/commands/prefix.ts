// tmux-style prefix key (Ctrl+A): table + state machine (pure, node-testable).
// Pressing Ctrl+A "arms" prefix mode; the next keystroke picks a command from
// PREFIX_TABLE. Matching semantics:
// - single-char `key` entries compare e.key case-sensitively and ignore
//   shiftKey — the character itself carries shift ('"', '%', 'N');
// - named-key entries (Tab, arrows) and `code` entries (Digit1..9) compare
//   ctrl/shift strictly;
// - an unknown second key is swallowed and cancels the prefix (tmux behavior).
import type { KeyEventLike } from "./types";

/** Armed mode auto-expires after this long (which-key overlay lifetime). */
export const PREFIX_TIMEOUT_MS = 3000;
export const LAZYGIT_COMMAND_ID = "git:open-lazygit";
export const REVIEW_COMMAND_ID = "view:review-changes";
// ACP 窗格的終端機抽屜（實作在 commands/acpDrawer.ts）。
export const ACP_DRAWER_COMMAND_ID = "view:toggle-acp-drawer";
export const COPY_MODE_COMMAND_ID = "terminal:copy-mode";
export const ACP_TIMELINE_COMMAND_ID = "acp:timeline";

export interface PrefixBinding {
  /** Exact, case-sensitive e.key match ('"', '%', 'N', 'Tab', 'ArrowLeft'…). */
  key?: string;
  /** Matched against e.code (layout-independent digits); wins over `key`. */
  code?: string;
  /** Second key must be pressed with Ctrl (resize arrows, literal Ctrl+A). */
  ctrl?: boolean;
  /** Only meaningful for named-key / code entries; single chars encode shift. */
  shift?: boolean;
  commandId: string;
}

export const PREFIX_TABLE: PrefixBinding[] = [
  { key: "%", commandId: "layout:split-right" },
  { key: '"', commandId: "layout:split-down" },
  { key: "x", commandId: "layout:close-pane" },
  { key: "o", commandId: "layout:focus-next-pane" },
  { key: "z", commandId: "layout:toggle-zoom" },
  { key: "ArrowLeft", commandId: "layout:focus-left" },
  { key: "ArrowRight", commandId: "layout:focus-right" },
  { key: "ArrowUp", commandId: "layout:focus-up" },
  { key: "ArrowDown", commandId: "layout:focus-down" },
  { key: "ArrowLeft", ctrl: true, commandId: "layout:resize-left" },
  { key: "ArrowRight", ctrl: true, commandId: "layout:resize-right" },
  { key: "ArrowUp", ctrl: true, commandId: "layout:resize-up" },
  { key: "ArrowDown", ctrl: true, commandId: "layout:resize-down" },
  { key: "c", commandId: "session:new" },
  { key: "n", commandId: "session:next" },
  { key: "p", commandId: "session:prev" },
  // u = unattended：跳到下一個待處理的終端（可跨 Space）。
  { key: "u", commandId: "session:next-attention" },
  { key: "r", commandId: "session:rename-active" },
  // Capital R: resume the agent conversation (lowercase r is rename).
  { key: "R", commandId: "agent:resume" },
  // j = jump：列出這個 ACP session 送過的訊息並跳過去（只有 active 是 ACP 時可用）。
  { key: "j", commandId: ACP_TIMELINE_COMMAND_ID },
  ...Array.from({ length: 9 }, (_, i) => ({
    code: `Digit${i + 1}`,
    commandId: `session:switch-${i + 1}`,
  })),
  { key: "g", commandId: "focus:sidebar" },
  { key: "w", commandId: "workspace:new" },
  { key: "f", commandId: "view:toggle-files" },
  { key: "l", commandId: LAZYGIT_COMMAND_ID },
  { key: "v", commandId: REVIEW_COMMAND_ID },
  { key: "d", commandId: ACP_DRAWER_COMMAND_ID },
  { key: "e", commandId: "view:toggle-sidebar" },
  { key: "b", commandId: "view:toggle-notifications" },
  { key: "m", commandId: "view:toggle-brief" },
  { key: "h", commandId: "view:toggle-approval" },
  { key: "t", commandId: "theme:toggle" },
  { key: "s", commandId: "settings:open" },
  { key: "y", commandId: "approval:approve-active" },
  { key: "N", commandId: "approval:reject-active" },
  // Ctrl on the second key = the workspace-wide variant of the same action.
  { key: "y", ctrl: true, commandId: "approval:approve-all" },
  { key: "n", ctrl: true, commandId: "approval:reject-all" },
  { key: "Tab", commandId: "focus:cycle-region" },
  { key: "Tab", shift: true, commandId: "focus:cycle-region-back" },
  { key: "i", commandId: "focus:terminal" },
  { key: "/", commandId: "terminal:search" },
  // tmux 的 copy-mode 鍵；ACP 窗格則聚焦對話紀錄。
  { key: "[", commandId: COPY_MODE_COMMAND_ID },
  // tmux 的 command-prompt 鍵。
  { key: ":", commandId: "palette:open" },
  { key: "?", commandId: "help:shortcuts" },
  // screen-style literal passthrough: C-a a / C-a C-a → 0x01 to the PTY.
  { key: "a", commandId: "terminal:send-prefix" },
  { key: "a", ctrl: true, commandId: "terminal:send-prefix" },
];

/** Strict Ctrl+A: any extra modifier (or Cmd) is not the prefix. */
export function isPrefixKey(e: KeyEventLike): boolean {
  return (
    e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "a"
  );
}

export type PrefixAction =
  | { type: "arm" }
  | { type: "run"; commandId: string }
  | { type: "cancel" }
  | { type: "ignore" }
  | { type: "pass" };

const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta"]);

/** 單獨按下修飾鍵（使用者正要按組合鍵）。 */
export function isModifierKey(key: string): boolean {
  return MODIFIER_KEYS.has(key);
}

function bindingMatches(b: PrefixBinding, e: KeyEventLike): boolean {
  if ((b.ctrl ?? false) !== e.ctrlKey) return false;
  if (b.code) {
    if (b.code !== e.code) return false;
    return (b.shift ?? false) === e.shiftKey;
  }
  const key = b.key ?? "";
  if (key.length > 1) {
    if (key !== e.key) return false;
    return (b.shift ?? false) === e.shiftKey;
  }
  // Single character: shift is encoded in the character itself.
  return key === e.key;
}

/**
 * Decide what a keydown means for the prefix state machine.
 * When a popup reserves one command, unmatched keys pass back to its terminal.
 */
export function resolvePrefixInput(
  armed: boolean,
  e: KeyEventLike,
  onlyCommandId?: string,
): PrefixAction {
  if (!armed) return isPrefixKey(e) ? { type: "arm" } : { type: "pass" };
  // A lone modifier keydown (user is composing Ctrl+arrow etc.) keeps waiting.
  if (isModifierKey(e.key)) return { type: "ignore" };
  if (e.key !== "Escape" && !e.metaKey && !e.altKey) {
    for (const b of PREFIX_TABLE) {
      if (onlyCommandId && b.commandId !== onlyCommandId) continue;
      if (bindingMatches(b, e)) return { type: "run", commandId: b.commandId };
    }
  }
  return onlyCommandId ? { type: "pass" } : { type: "cancel" };
}

const NAMED_LABELS: Record<string, string> = {
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  ArrowDown: "↓",
  Tab: "Tab",
};

function secondKeyLabel(b: PrefixBinding, isMac: boolean): string {
  const base = b.code?.startsWith("Digit")
    ? b.code.slice(5)
    : (NAMED_LABELS[b.key ?? ""] ?? b.key ?? "");
  const ctrl = b.ctrl ? (isMac ? "⌃" : "Ctrl+") : "";
  const shift = b.shift ? (isMac ? "⇧" : "Shift+") : "";
  return `${ctrl}${shift}${base}`;
}

/** The prefix itself, platform-formatted ("⌃A" / "Ctrl+A"). */
export function prefixKeyLabel(isMac: boolean): string {
  return isMac ? "⌃A" : "Ctrl+A";
}

/** Human-readable sequence for a command ("⌃A %" / "Ctrl+A %"). */
export function prefixLabel(commandId: string, isMac: boolean): string | undefined {
  const b = PREFIX_TABLE.find((x) => x.commandId === commandId);
  if (!b) return undefined;
  return `${prefixKeyLabel(isMac)} ${secondKeyLabel(b, isMac)}`;
}

export interface WhichKeyHint {
  keyLabel: string;
  commandId: string;
}

/** Collapsed Digit1..9 row label in which-key hints. */
export const DIGITS_LABEL = "1…9";

/**
 * Rows for the which-key overlay, in table order: Digit1..9 collapse into a
 * single "1…9" row, and a command bound twice (send-prefix) appears once.
 */
export function whichKeyHints(isMac: boolean): WhichKeyHint[] {
  const rows: WhichKeyHint[] = [];
  const seen = new Set<string>();
  let digitsDone = false;
  for (const b of PREFIX_TABLE) {
    if (b.code?.startsWith("Digit")) {
      if (!digitsDone) {
        rows.push({ keyLabel: DIGITS_LABEL, commandId: b.commandId });
        digitsDone = true;
      }
      continue;
    }
    if (seen.has(b.commandId)) continue;
    seen.add(b.commandId);
    rows.push({ keyLabel: secondKeyLabel(b, isMac), commandId: b.commandId });
  }
  return rows;
}
