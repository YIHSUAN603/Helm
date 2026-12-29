// Focus helpers shared by commands, the palette, and components.
// Regions are marked with data-focus-region so F6 can cycle between them;
// nothing here auto-refocuses on blur (that would fight other regions).

// Visual order; "notifications" sits next to the toolbar bell that opens it.
const REGION_ORDER = [
  "sidebar",
  "toolbar",
  "notifications",
  "terminal",
  "approvals",
  "files",
  "diff",
  "review",
] as const;

export type FocusRegion = (typeof REGION_ORDER)[number];

const FOCUSABLE = 'button, input, select, [tabindex="0"]';

/** 可成為 Tab 停留點的元素（modal focus trap 用；排除 disabled 與 tabindex=-1）。 */
const MODAL_FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), details > summary:first-of-type, [tabindex]:not([tabindex="-1"])';

/**
 * Modal focus trap：aria-modal 只是語意宣告，Tab 仍會把焦點帶出對話框到
 * 底層終端機；在容器內首尾邊界 wrap。呼叫端先判斷 e.key === "Tab"。
 * 參數用結構型別，React 與原生 KeyboardEvent 都可傳入。
 */
export function trapTabKey(
  e: { shiftKey: boolean; preventDefault(): void },
  container: HTMLElement,
): void {
  const focusables = Array.from(
    container.querySelectorAll<HTMLElement>(MODAL_FOCUSABLE),
  ).filter((el) =>
    el.offsetParent !== null &&
    // roving tabindex 的其他項目不是 Tab 停留點。
    el.getAttribute("tabindex") !== "-1" &&
    !el.matches("details:not([open]) > :not(summary), details:not([open]) > :not(summary) *"),
  );
  if (focusables.length === 0) return;
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement;
  // 以 DOM 順序判斷邊界：焦點可能在非停留點上（方向鍵移到 tabindex=-1 的項目）。
  const side = e.shiftKey ? Node.DOCUMENT_POSITION_PRECEDING : Node.DOCUMENT_POSITION_FOLLOWING;
  const inside = active !== null && container.contains(active);
  if (!inside || !focusables.some((el) => el !== active && active.compareDocumentPosition(el) & side)) {
    e.preventDefault();
    (e.shiftKey ? last : first).focus();
  }
}

/**
 * Standard Escape handling for every overlay and panel: swallow the key so no
 * outer layer reacts to the same press, then run the caller's close (which is
 * responsible for restoring focus to the opener or the terminal).
 * Returns whether the key was handled.
 */
export function handleDismissKey(
  e: { key: string; preventDefault(): void; stopPropagation(): void },
  close: () => void,
): boolean {
  if (e.key !== "Escape") return false;
  e.preventDefault();
  e.stopPropagation();
  close();
  return true;
}

/** Focus the active terminal input or the empty Space's first-terminal button. */
export function focusActiveTerminal(): void {
  entryPoint("terminal")?.focus();
}

function regionOf(el: Element | null): FocusRegion {
  const host = el?.closest<HTMLElement>("[data-focus-region]");
  const name = host?.dataset.focusRegion as FocusRegion | undefined;
  return name && REGION_ORDER.includes(name) ? name : "terminal";
}

/** The element that receives focus when a region is entered; null if region absent. */
function entryPoint(region: FocusRegion): HTMLElement | null {
  if (region === "terminal") {
    return document.querySelector<HTMLElement>(
      // ACP 終端機抽屜（收起時仍掛載）不算 pane 的入口：入口是 ACP 輸入框。
      '.pane[data-active="true"] :is(.xterm-helper-textarea, [data-agent-input]:not(:disabled), [data-acp-focus]):not([data-acp-drawer] *)',
    ) ?? document.querySelector<HTMLElement>('[data-focus-region="terminal"] [data-region-entry]');
  }
  const host = document.querySelector<HTMLElement>(`[data-focus-region="${region}"]`);
  if (!host) return null;
  return (
    host.querySelector<HTMLElement>("[data-region-entry]") ??
    host.querySelector<HTMLElement>(FOCUSABLE)
  );
}

/** Focus a region's entry point directly; no-op when the region is absent. */
export function focusRegion(region: FocusRegion): void {
  entryPoint(region)?.focus();
}

/** 聚焦側欄中目前 session 的列；它不在清單上時（空的 Space、篩選）退回側欄的進入點。 */
export function focusActiveSessionRow(): void {
  const row = document.querySelector<HTMLElement>(
    '[data-focus-region="sidebar"] .session-item.active',
  );
  (row ?? entryPoint("sidebar"))?.focus();
}

/** Move focus to the next/previous visible region (F6 / Shift+F6). */
export function cycleFocusRegion(step: 1 | -1): void {
  const n = REGION_ORDER.length;
  const idx = REGION_ORDER.indexOf(regionOf(document.activeElement));
  for (let i = 1; i <= n; i++) {
    const next = REGION_ORDER[(idx + step * i + n * i) % n];
    const el = entryPoint(next);
    if (el) {
      el.focus();
      return;
    }
  }
}
