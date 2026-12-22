// Ctrl+A d／pane 標題列按鈕：切換 ACP 窗格底部的終端機抽屜（見 components/AcpDrawer）。
import { useSessionStore } from "../store/sessions";
import { drawerPtyId, toggleDrawerState } from "../acp/drawer";
import { focusActiveTerminal } from "../focus/focusUtils";
import { ptyWrite } from "../ipc/pty";

/** 命令的 enabled：active session 是 ACP 才可用（WhichKey 據此變暗）。 */
export function activeIsAcp(): boolean {
  const { sessions, activeId } = useSessionStore.getState();
  return sessions.find((s) => s.id === activeId)?.kind === "acp";
}

function drawerTerminalInput(sessionId: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(
    `[data-acp-drawer="${CSS.escape(sessionId)}"] .xterm-helper-textarea`,
  );
}

/**
 * 抽屜第一次開啟時 Terminal 才掛載，xterm 的輸入框要等 effect 跑完才存在，
 * 所以逐幀重試幾次，而不是賭在某一幀。
 */
function focusWhenReady(find: () => HTMLElement | null, frames = 20): void {
  const tick = (left: number) => {
    const el = find();
    if (el) {
      el.focus();
      if (document.activeElement === el) return;
    }
    if (left > 0) requestAnimationFrame(() => tick(left - 1));
  };
  requestAnimationFrame(() => tick(frames));
}

/**
 * 開啟時聚焦抽屜的終端機；關閉時焦點回到 ACP 輸入框（輸入框還不能用時，
 * focusActiveTerminal 會退回 pane 裡可聚焦的控制項）。
 */
export function toggleAcpDrawer(sessionId: string): void {
  const store = useSessionStore.getState();
  const session = store.sessions.find((s) => s.id === sessionId);
  if (session?.kind !== "acp") return;
  const next = toggleDrawerState(session.acpDrawer);
  store.setAcpDrawer(sessionId, next);
  if (next.open) focusWhenReady(() => drawerTerminalInput(sessionId));
  else requestAnimationFrame(focusActiveTerminal);
}

export function toggleActiveAcpDrawer(): void {
  const { activeId } = useSessionStore.getState();
  if (activeId) toggleAcpDrawer(activeId);
}

/**
 * 焦點在 active session 的抽屜裡時，回傳抽屜 PTY 的 id（Ctrl+A a 要送進抽屜，
 * 和一般終端機一樣）；否則 undefined。
 */
function focusedDrawerPtyId(activeId: string): string | undefined {
  const host = document.activeElement?.closest<HTMLElement>("[data-acp-drawer]");
  return host?.dataset.acpDrawer === activeId ? drawerPtyId(activeId) : undefined;
}

/** Ctrl+A a 在抽屜裡：把字面的 Ctrl+A 送進抽屜的 shell。 */
export function sendPrefixLiteralToDrawer(activeId: string): boolean {
  const id = focusedDrawerPtyId(activeId);
  if (!id) return false;
  void ptyWrite(id, "\x01");
  return true;
}
