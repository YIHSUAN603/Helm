// 通知中心的純列表操作（無執行期 import，node 測試可直接載入）。
// 每筆通知對應一次「值得提醒的 agent 事件」：三種 waiting（approval /
// question / plan）、done、error、interrupted、stalled。waiting 類在被回答/
// 清除前為 unresolved；其餘都是瞬時事件，建立時即 resolved（只剩已讀/未讀
// 之分）。
//
// interrupted / stalled 與 done / error 的來源不同：後兩者由狀態轉移邊緣推
// 導（detectAgentEvent），前兩者是明確呼叫發出的 —— agent 工作中 PTY 死掉
// 沒有「轉移」可偵測（那正是它以前完全靜默的原因），停滯更是「什麼都沒發
// 生」。

export type NotifyKind =
  | "approval"
  | "question"
  | "plan"
  | "done"
  | "error"
  | "interrupted"
  | "stalled"
  // helm-ctl 稽核紀錄（腳本做了控制/審批動作）。只進通知中心與事件日記，永遠
  // 不發桌面通知：它是「腳本做了什麼」的帳本，不是需要使用者立刻處理的事件。
  | "script"
  // 從手機核准或拒絕的稽核紀錄，規則同 script。
  | "phone";

/**
 * 需要使用者回應的事件類型。這些通知在被回答/清除前保持 unresolved，桌面
 * 通知也走另一套聚焦抑制規則（見 shouldDesktopNotify）。
 * 定義在此而非 notificationRouter，讓 notifications store 不必反向 import
 * router 就能決定 resolved 初值。
 */
export const WAITING_KINDS: readonly NotifyKind[] = ["approval", "question", "plan"];

export function isWaitingKind(kind: NotifyKind): boolean {
  return WAITING_KINDS.includes(kind);
}

/**
 * 事件類型 → settings 裡對應的類型開關。查表而非三元式串接：新增 NotifyKind 時
 * TS 會直接指出這張表缺一項，而串接的三元式只會默默沿用最後一個 fallback。
 * 放在這裡（而非 settings.ts）是為了讓 NotifyKind 與它的開關並列在同一個檔案，
 * 加一種事件時兩件事一起看到。
 */
export const NOTIFY_TOGGLE_KEYS: Record<
  NotifyKind,
  "notifyWaiting" | "notifyDone" | "notifyError" | "notifyInterrupted" | "notifyStalled" | null
> = {
  approval: "notifyWaiting",
  question: "notifyWaiting",
  plan: "notifyWaiting",
  done: "notifyDone",
  error: "notifyError",
  interrupted: "notifyInterrupted",
  stalled: "notifyStalled",
  // null = 沒有任何開關能打開它的桌面通知（shouldDesktopNotify 與
  // desktopNotifyContext 都把 null 當成「不發」），而不是沿用某個既有開關。
  script: null,
  phone: null,
};

export interface AppNotification {
  id: string;
  kind: NotifyKind;
  sessionId: string;
  sessionTitle: string;
  agentLabel?: string;
  /** waiting 類的提示行；done / error 無內文（渲染時以 i18n 標題呈現）。 */
  text?: string;
  createdAt: number;
  read: boolean;
  resolved: boolean;
}

/** 歷史上限：超過即丟最舊（列表為追加序，尾端最新）。 */
export const NOTIFICATION_CAP = 50;

/**
 * 追加一筆通知。State flapping（同一提示在重繪間反覆觸發邊緣）會以相同
 * 內容重複進來：同 session+kind+text 已有「未解決或未讀」的項目時跳過，
 * 讓風暴收斂成一筆。回傳新陣列；跳過時回傳原參照（呼叫端可短路）。
 */
export function pushNotification(
  list: AppNotification[],
  n: AppNotification,
): AppNotification[] {
  // 稽核紀錄是一次次離散的動作，不是狀態抖動：同一個腳本連送兩次相同的文字就是
  // 兩筆，收斂成一筆會讓帳本少記。
  const dup = n.kind !== "script" && n.kind !== "phone" && list.some(
    (x) =>
      x.sessionId === n.sessionId &&
      x.kind === n.kind &&
      x.text === n.text &&
      (!x.resolved || !x.read),
  );
  if (dup) return list;
  const next = [...list, n];
  return next.length > NOTIFICATION_CAP ? next.slice(next.length - NOTIFICATION_CAP) : next;
}

/**
 * 該 session 的 waiting 類通知已被回答/清除 → 標為 resolved + read。
 * 沒有可標的項目時回傳原參照（zustand set 可據此不觸發重繪）。
 */
export function resolveSessionNotifications(
  list: AppNotification[],
  sessionId: string,
): AppNotification[] {
  if (!list.some((x) => x.sessionId === sessionId && !x.resolved)) return list;
  return list.map((x) =>
    x.sessionId === sessionId && !x.resolved ? { ...x, resolved: true, read: true } : x,
  );
}

/** 標單筆已讀；無此 id 或已讀時回傳原參照。 */
export function markNotificationRead(
  list: AppNotification[],
  id: string,
): AppNotification[] {
  if (!list.some((x) => x.id === id && !x.read)) return list;
  return list.map((x) => (x.id === id ? { ...x, read: true } : x));
}

/** 全部標已讀；本來就全已讀時回傳原參照。 */
export function markAllNotificationsRead(list: AppNotification[]): AppNotification[] {
  if (!list.some((x) => !x.read)) return list;
  return list.map((x) => (x.read ? x : { ...x, read: true }));
}

export function unreadCount(list: AppNotification[]): number {
  return list.reduce((n, x) => (x.read ? n : n + 1), 0);
}
