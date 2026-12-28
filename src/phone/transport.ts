// 審批（bridge.ts）與對話（chatBridge.ts）共用的傳送佇列、連線狀態與訊息歸屬。只在記憶體。
import { t } from "../i18n";
import { telegramEdit, telegramSend } from "../ipc/telegram";
import { useNotificationsStore } from "../store/notifications";
import { useSessionStore, type Session } from "../store/sessions";
import { RecentMap } from "./chat";
import { Outbox, type OutMessage } from "./outbox";
import { usePhoneStatus } from "./status";

export const statusNow = () => usePhoneStatus.getState().status;

export function findSession(id: string): Session | undefined {
  return useSessionStore.getState().sessions.find((s) => s.id === id);
}

/** message ID → 所屬 session；使用者回覆那則訊息時據此決定對象。message 是 Helm 送出的那則。 */
export const messageOwners = new RecentMap<number, { sessionId: string; message?: OutMessage }>(500);

/** 對話內容可以送到手機。能不能操作另看 chat.ts 的 refuseChat。 */
export function mayChat(s: Session | undefined): s is Session {
  return s?.kind === "acp" && s.phoneAccess === "chat" && statusNow().operatorConfirmed && statusNow().paired !== null;
}

/** agent 提問的訊息；回覆它一律是在回答，問題結束後也不能變成新的需求。 */
export const questionMessages = new WeakSet<OutMessage>();

/** 訊息裡還寫了哪些終端的名稱；其中一個離開「對話」後就不再送出。 */
export const mentionedSessions = new WeakMap<OutMessage, readonly string[]>();

/** 說明也可能提到只通知或可操作的終端。撤權後不能再補送它們的名稱。 */
export const mentionedPrompts = new WeakMap<OutMessage, readonly string[]>();

export const outbox = new Outbox({
  online: () => statusNow().phase === "online" && statusNow().paired !== null,
  send: (text, buttons) => telegramSend(statusNow().paired!.id, text, buttons),
  edit: (id, text, buttons) => telegramEdit(statusNow().paired!.id, id, text, buttons),
  allowed: (message) => {
    if (message.kind === "question") return !!findSession(message.sessionId)?.phoneAccess;
    if (message.kind !== "chat" && message.kind !== "note") return true;
    if (message.sessionId && !mayChat(findSession(message.sessionId))) return false;
    if (mentionedPrompts.get(message)?.some((id) => !findSession(id)?.phoneAccess)) return false;
    return (mentionedSessions.get(message) ?? []).every((id) => mayChat(findSession(id)));
  },
  sent: (message) => {
    if (message.sessionId && message.messageId !== undefined) {
      messageOwners.set(message.messageId, { sessionId: message.sessionId, message });
    }
  },
});

/** 稽核紀錄不含操作、需求或回答的內容，也不發桌面通知。 */
export function audit(session: Pick<Session, "id" | "title">, action: "approved" | "rejected" | "requested" | "answered" | "stopped"): void {
  useNotificationsStore.getState().push({
    kind: "phone", sessionId: session.id, sessionTitle: session.title,
    text: t(`phone.audit.${action}`, { title: session.title }),
  });
}
