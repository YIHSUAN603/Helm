// helm-ctl 稽核紀錄（docs/scripting-design.md §4.5）：每一次控制或審批動作成功後
// 寫進通知中心，並經由通知 store 寫進 events.jsonl。唯讀指令不記。
//
// 刻意直接 push 到通知 store，而不是走 routeAlert：routeAlert 的另一半是桌面通知，
// 稽核紀錄永遠不該發。kind "script" 在 NOTIFY_TOGGLE_KEYS 裡對應 null，就算哪天
// 有人改走 routeAlert，shouldDesktopNotify 也會擋下來。
import { useNotificationsStore } from "../store/notifications";
import { t } from "../i18n";

export type AuditAction =
  | "new"
  | "split"
  | "send"
  | "rename"
  | "focus"
  | "close"
  | "approve"
  | "reject";

export function recordCtlAudit(input: {
  action: AuditAction;
  /** 呼叫者的標題；呼叫者已不在（例如剛 close @self）時由呼叫端給替代文字。 */
  callerTitle: string;
  /** 被操作的 session：通知項點下去跳到它。 */
  target: { id: string; title: string };
  /** 附帶內容：send 的預覽、approve 的提示、rename 的舊名稱。 */
  detail?: string;
}): void {
  const text = t(`ctl.audit.${input.action}`, {
    caller: input.callerTitle,
    target: input.target.title,
    detail: input.detail ?? "",
  });
  useNotificationsStore.getState().push({
    kind: "script",
    sessionId: input.target.id,
    sessionTitle: input.target.title,
    text,
  });
}
