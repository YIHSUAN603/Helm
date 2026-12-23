// ACP `notice`：agent 主動送的即時通知（純函式，node 測試）。沒有 id、不是對話歷史、不改變 session
// 狀態，也不進通知中心或桌面通知；畫面只留最近幾則，相同的合併計數。
import { truncateDisplayText } from "./decode.ts";
import type { SessionUpdate } from "./types.ts";

export const MAX_SESSION_NOTICES = 4;
/** info 顯示多久後自動收起；警告與錯誤留到使用者關閉或被新的擠掉。 */
export const INFO_NOTICE_MS = 12_000;

export type NoticeTone = "info" | "warning" | "error" | "other";

export interface SessionNotice {
  readonly id: number;
  readonly tone: NoticeTone;
  readonly title: string;
  readonly description?: string;
  /** 送出通知的子 agent；主 session 的沒有。 */
  readonly from?: string;
  readonly count: number;
}

/** 未知的嚴重程度照規格用一般樣式，不推測意義。 */
function tone(severity: string): NoticeTone {
  return severity === "info" || severity === "warning" || severity === "error" ? severity : "other";
}

export function pushSessionNotice(
  notices: readonly SessionNotice[],
  update: Extract<SessionUpdate, { sessionUpdate: "notice" }>,
  from?: string,
): readonly SessionNotice[] {
  const next = {
    tone: tone(update.severity), title: truncateDisplayText(update.title, 200), from,
    description: update.description?.trim() ? truncateDisplayText(update.description.trim(), 2_000) : undefined,
  };
  const same = notices.find((item) => item.tone === next.tone && item.title === next.title &&
    item.description === next.description && item.from === next.from);
  // 合併後換新的 id，讓 info 重新計時。
  const id = Math.max(0, ...notices.map((item) => item.id)) + 1;
  const rest = notices.filter((item) => item !== same);
  const list = [...rest, { ...next, id, count: (same?.count ?? 0) + 1 }];
  if (list.length <= MAX_SESSION_NOTICES) return list;
  // 先擠掉 info，避免警告與錯誤被洗掉。
  const drop = list.slice(0, -1).find((item) => item.tone === "info") ?? list[0];
  return list.filter((item) => item !== drop);
}
