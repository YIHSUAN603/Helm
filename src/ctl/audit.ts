// helm-ctl 稽核紀錄（docs/scripting-design.md §4.5）：每一次控制或審批動作成功後
// 寫進通知中心，並經由通知 store 寫進 events.jsonl。唯讀指令不記。
//
// 刻意直接 push 到通知 store，而不是走 routeAlert：routeAlert 的另一半是桌面通知，
// 稽核紀錄永遠不該發。kind "script" 在 NOTIFY_TOGGLE_KEYS 裡對應 null，就算哪天
// 有人改走 routeAlert，shouldDesktopNotify 也會擋下來。
//
// 記哪些欄位、怎麼組成句子在 auditFormat.ts（純函式）；這裡只負責寫進 store。
import { useNotificationsStore } from "../store/notifications";
import { t } from "../i18n";
import { auditText, type AuditEntry } from "./auditFormat";

export function recordCtlAudit(entry: AuditEntry): void {
  useNotificationsStore.getState().push({
    kind: "script",
    sessionId: entry.target.id,
    sessionTitle: entry.target.title,
    text: auditText(entry, t),
  });
}
