// ACP 窗格底部的終端機抽屜：純函式（node-tested，無 React / store / DOM）。
//
// 抽屜是 ACP session 的附屬 shell，不是 session：它的 PTY 用獨立 id、不出現在
// 側欄，也不接 agent 偵測、hook 與 helm-ctl（見 Terminal 的 plain 模式與 pty.rs 的
// hooks 選項）。這裡只放 id、高度與快照欄位的規則。

/** 每個 ACP session 持久化的抽屜狀態（寫進 sessions.json，選填欄位）。 */
export interface AcpDrawerState {
  open: boolean;
  /** 使用者拖曳出的高度（px）。實際顯示時仍受 pane 大小限制。 */
  height: number;
}

export const DRAWER_MIN_HEIGHT = 80;
export const DRAWER_DEFAULT_HEIGHT = 240;
/** 抽屜之上至少留給對話紀錄與輸入框的高度。 */
export const DRAWER_MIN_CONVERSATION = 160;
/** 快照裡高度的上限：手改壞的檔案不該存下一個荒謬的值。 */
export const DRAWER_STORED_MAX = 4000;
/** 鍵盤調整高度的步距。 */
export const DRAWER_KEY_STEP = 24;

const DRAWER_ID_SUFFIX = ":drawer";

/**
 * 抽屜 PTY 的 id。與 session id 分開：PTY 登記表、`pty://exit/<id>` 與
 * generation 都以 id 為 key，共用 session id 會互相取代。session id 是 UUID，
 * 加上後綴不會與任何 session id 相撞。
 */
export function drawerPtyId(sessionId: string): string {
  return sessionId + DRAWER_ID_SUFFIX;
}

/** 這個 PTY id 是否屬於某個抽屜。 */
export function isDrawerPtyId(id: string): boolean {
  return id.endsWith(DRAWER_ID_SUFFIX);
}

/**
 * 依 pane 可用高度夾住抽屜高度：至少 DRAWER_MIN_HEIGHT，最多讓上方保留
 * DRAWER_MIN_CONVERSATION。pane 太小時以最小值為準（抽屜不會消失）。
 */
export function clampDrawerHeight(height: number, available: number): number {
  const max = Math.max(DRAWER_MIN_HEIGHT, available - DRAWER_MIN_CONVERSATION);
  const value = Number.isFinite(height) ? height : DRAWER_DEFAULT_HEIGHT;
  return Math.round(Math.min(max, Math.max(DRAWER_MIN_HEIGHT, value)));
}

/** 拖曳分隔線：往上拉（clientY 變小）抽屜變高。 */
export function drawerHeightAfterDrag(
  startHeight: number,
  startY: number,
  currentY: number,
  available: number,
): number {
  return clampDrawerHeight(startHeight + (startY - currentY), available);
}

/** 切換開關；第一次開啟時給預設高度。 */
export function toggleDrawerState(state: AcpDrawerState | undefined): AcpDrawerState {
  return { open: !state?.open, height: state?.height ?? DRAWER_DEFAULT_HEIGHT };
}

/** 快照裡的抽屜狀態：形狀不對就只丟這個欄位，不值得為它丟掉整個 pane。 */
export function normalizeDrawerState(raw: unknown): AcpDrawerState | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const { open, height } = raw as Record<string, unknown>;
  if (typeof open !== "boolean") return undefined;
  const value = typeof height === "number" && Number.isFinite(height) ? height : DRAWER_DEFAULT_HEIGHT;
  return {
    open,
    height: Math.round(Math.min(DRAWER_STORED_MAX, Math.max(DRAWER_MIN_HEIGHT, value))),
  };
}

export function sameDrawerState(a?: AcpDrawerState, b?: AcpDrawerState): boolean {
  if (a === b) return true;
  return !!a && !!b && a.open === b.open && a.height === b.height;
}
