// 稽核紀錄的內容（純函式，node 測試）：哪個動作記哪些欄位、組成哪一句話。
//
// send 刻意只記字元數、不記任何送出的文字：腳本可能用 send 送密碼或 token，
// 稽核會進通知中心，也會被寫進 events.jsonl 永久留存。型別上 send 的稽核就沒有
// detail 欄位，handler 想把文字帶進來也編譯不過。

export type AuditAction =
  | "new"
  | "split"
  | "send"
  | "keys"
  | "read"
  | "rename"
  | "focus"
  | "close"
  | "approve"
  | "reject";

interface AuditBase {
  /** 呼叫者的標題；呼叫者已不在（例如剛 close @self）時由呼叫端給替代文字。 */
  callerTitle: string;
  /** 被操作的 session：通知項點下去跳到它。 */
  target: { id: string; title: string };
}

/**
 * 一筆稽核。detail 只有 rename（舊名稱）與 approve / reject（提示）有；send 只有
 * chars（送出的字元數，見 sentCharCount）。
 */
export type AuditEntry =
  | (AuditBase & { action: "new" | "split" | "focus" | "close" })
  | (AuditBase & { action: "rename" | "approve" | "reject"; detail: string })
  | (AuditBase & { action: "send"; chars: number })
  /** 只記鍵數／行數，不記按了什麼、讀到什麼。 */
  | (AuditBase & { action: "keys" | "read"; count: number });

export type Translate = (key: string, vars?: Record<string, string | number>) => string;

/**
 * send 的字元數：以 Unicode code point 計（中文、emoji 各算一個），按 Enter 再
 * 加一。不含 bracketed paste 的起訖序列 —— 那是 Helm 自己包上去的，不是腳本送的。
 */
export function sentCharCount(text: string, enter: boolean): number {
  return Array.from(text).length + (enter ? 1 : 0);
}

/** send 的稽核項。只從請求取長度，文字本身不會離開這個函式。 */
export function sendAuditEntry(
  req: { text: string; enter: boolean },
  callerTitle: string,
  target: { id: string; title: string },
): AuditEntry {
  return { action: "send", callerTitle, target, chars: sentCharCount(req.text, req.enter) };
}

/** 稽核項 → 通知中心顯示的那一句話（依使用者目前的介面語言）。 */
export function auditText(entry: AuditEntry, translate: Translate): string {
  return translate(`ctl.audit.${entry.action}`, {
    caller: entry.callerTitle,
    target: entry.target.title,
    detail: "detail" in entry ? entry.detail : "",
    count: "chars" in entry ? entry.chars : "count" in entry ? entry.count : 0,
  });
}
