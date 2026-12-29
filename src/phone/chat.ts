// 手機對話（docs/mobile-chat-design.md §7）的判斷與文字，純函式，node 測試。
import type { AcpTurnEvent } from "../acp/runtime.ts";
import type { TranscriptEntry } from "../acp/transcript.ts";
import type { PhoneAccess } from "../store/sessionSnapshotSchema.ts";
import { chatBlock } from "./access.ts";
import { TEXT_MAX_AGE_MS } from "./authorize.ts";
import { HIDDEN_ALL, MESSAGE_MAX, clip, folderName, label, type Translate } from "./message.ts";

export type PhoneText =
  | { kind: "status" | "stop" | "help" }
  /** pick：上一份清單的編號。 */
  | { kind: "use"; pick?: number }
  | { kind: "request"; text: string };

/**
 * `/` 開頭的一律當成指令：認不得的只回說明，不能送給 agent，也不能觸發轉接器或 Helm 的
 * 斜線指令（例如 /clear）。
 */
export function parseText(raw: string): PhoneText {
  const text = raw.trim();
  if (!text.startsWith("/")) return text ? { kind: "request", text } : { kind: "help" };
  const [, name, rest = ""] = /^\/(\w+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(text) ?? [];
  switch (name?.toLowerCase()) {
    case "status": return { kind: "status" };
    case "stop": return { kind: "stop" };
    case "use": return { kind: "use", ...(/^\d+$/.test(rest) && { pick: Number(rest) }) };
    default: return { kind: "help" };
  }
}

export function isStale(sentAt: number, now: number): boolean {
  return now - sentAt > TEXT_MAX_AGE_MS;
}

/** Telegram 只有秒級時間。回合同秒開始時仍需確認，之後的秒數一律拒絕。 */
export function startedAfterStop(turn: number, sentAt: number): boolean {
  return Math.floor(turn / 1000) > Math.floor(sentAt / 1000);
}

/** 名稱各限 80 個 UTF-16 單位，最多列五個，保留完整的操作說明。 */
export function questionExplanation(titles: readonly string[], target: string | undefined, computer: boolean, t: Translate): string {
  const names = titles.slice(0, 5).map((title) => t("phone.chat.quoted", { title: label(title) }));
  const remaining = titles.length - names.length;
  if (remaining) names.push(t("phone.chat.moreSessions", { count: remaining }));
  const asking = names.join(t("phone.chat.separator"));
  if (target === undefined) return t("phone.chat.computerPending", { asking });
  return t(computer ? "phone.chat.computerElsewhere" : "phone.chat.questionElsewhere", { asking, title: label(target) });
}

export type ChatRefusal = "gone" | "access" | "operator" | "autoApprove";

/** 此刻能不能從手機對這個 session 送文字、作答或停止；可以就回 null。 */
export function refuseChat(
  session: { kind?: "pty" | "acp"; phoneAccess?: PhoneAccess } | undefined,
  now: { operatorConfirmed: boolean; autoApprove: boolean },
): ChatRefusal | null {
  if (!session) return "gone";
  if (session.phoneAccess !== "chat") return "access";
  if (!now.operatorConfirmed) return "operator";
  const block = chatBlock(session, now.autoApprove);
  return block === "chatAutoApprove" ? "autoApprove" : block ? "access" : null;
}

/**
 * 沒有回覆特定訊息時的對象；多個之間絕不猜測，回 undefined 讓使用者選。`last` 是上一則直接
 * 輸入的文字送去的終端：它離開後只剩別的終端時，使用者可能還不知道，也要重新選。
 */
export function defaultTarget(chatIds: readonly string[], remembered: string | undefined, last?: string): string | undefined {
  if (chatIds.length === 1) return last === undefined || last === chatIds[0] ? chatIds[0] : undefined;
  return remembered !== undefined && chatIds.includes(remembered) ? remembered : undefined;
}

/**
 * 直接輸入的文字（沒有回覆特定訊息）要回答哪個提問。`open` 是每個等待中提問所屬的 session。
 * 回傳 open 的索引；null＝沒有提問，當成需求；many＝分不出是哪一題；elsewhere＝只有別的終端
 * 在問，不能猜使用者想回答還是想對選好的終端提需求。
 */
export function questionForText(open: readonly string[], to: string | undefined): number | "many" | "elsewhere" | null {
  if (open.length === 0) return null;
  const mine = open.flatMap((id, index) => to === undefined || id === to ? [index] : []);
  return mine.length === 1 ? mine[0] : mine.length ? "many" : "elsewhere";
}

/** 使用者輸入時已經看得到 message：它已送達，而且輸入的訊息比較新（私人聊天的 message ID 遞增）。 */
export function sentAfter(messageId: number, message: { messageId?: number } | undefined): boolean {
  return message?.messageId !== undefined && messageId > message.messageId;
}

/** 有上限的 Map：滿了就移除最舊的。 */
export class RecentMap<K, V> extends Map<K, V> {
  private readonly max: number;

  constructor(max: number) {
    super();
    this.max = max;
  }

  override set(key: K, value: V): this {
    this.delete(key);
    super.set(key, value);
    if (this.size > this.max) this.delete(this.keys().next().value as K);
    return this;
  }
}

/** Telegram 一列最多 8 個按鈕，而 Rust 端把所有按鈕放在同一列。 */
export const BUTTON_MAX = 8;

/** 冒號後面是數字，不會和審批按鈕（:a／:r）混淆；32 + 1 + 3 bytes 以內。 */
export function choiceData(code: string, index: number): string {
  return `${code}:${index}`;
}

export function parseChoice(data: string): { code: string; index: number } | undefined {
  const match = /^([0-9a-f]{32}):(\d{1,3})$/.exec(data);
  return match ? { code: match[1], index: Number(match[2]) } : undefined;
}

/** 先保留提示與頁碼空間。每頁只放完整的行，編號對應整份快照。 */
export function sessionPages(sessions: readonly { title: string; cwd?: string }[], t: Translate, note?: string, heading = "phone.chat.pick") {
  const tail = [t("phone.chat.pickHint"), ...(note ? [note] : [])].join("\n\n");
  const head = t(heading);
  const maxPage = t("phone.chat.page", { page: sessions.length, total: sessions.length });
  const limit = MESSAGE_MAX - head.length - maxPage.length - tail.length - 3;
  const pages = [{ start: 0, lines: "" }];
  sessions.forEach(({ title, cwd }, index) => {
    const folder = folderName(cwd);
    const line = `\n${index + 1}. ${label(title)}${folder ? ` · ${label(folder)}` : ""}`;
    const page = pages[pages.length - 1];
    if (page.lines.length + line.length > limit) pages.push({ start: index, lines: line });
    else page.lines += line;
  });
  return pages.map(({ start, lines }, i) => {
    const number = pages.length > 1 ? "\n" + t("phone.chat.page", { page: i + 1, total: pages.length }) : "";
    return { start, end: pages[i + 1]?.start ?? sessions.length, text: `${head}${number}${lines}\n\n${tail}` };
  });
}

/** agent 這一輪的最後一段回覆；不含思考、工具紀錄與先前的段落。 */
export function finalReply(entries: readonly TranscriptEntry[]): string {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.kind === "user") break;
    if (entry.kind === "agent" && entry.text.trim()) return entry.text.trim();
  }
  return "";
}

export function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  const [h, m, s] = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
  return [h && `${h}h`, (h || m) && `${m}m`, `${s}s`].filter(Boolean).join(" ");
}

export type TurnOutcome = Extract<AcpTurnEvent, { type: "ended" }>["outcome"];

/** 短於這個時間的手機回合不另外通知。 */
export const NOTICE_AFTER_MS = 30_000;
/** 結果只求在手機上一眼看完，其餘用「看全文」。 */
export const REPLY_MAX = 800;

export function resultMessage(
  result: { title: string; outcome: TurnOutcome; reply: string; files: number; ms: number }, t: Translate,
): { text: string; clipped: boolean } {
  const reply = result.reply.replace(HIDDEN_ALL, "");
  const heading = result.outcome === "exited" ? "phone.msg.interrupted" : `phone.chat.${result.outcome}`;
  const stats = [
    ...(result.files ? [t("phone.chat.files", { count: result.files })] : []),
    t("phone.chat.duration", { time: duration(result.ms) }),
  ].join(" · ");
  return {
    text: [t(heading, { title: label(result.title) }), ...(reply ? [clip(reply, REPLY_MAX)] : []), stats].join("\n\n"),
    clipped: reply.length > REPLY_MAX,
  };
}

export const FULL_PARTS_MAX = 5;

/** 「看全文」的多則訊息；超過則數時在最後一則說明。 */
export function fullText(title: string, reply: string, t: Translate): string[] {
  // 留給標題、編號與結尾說明。
  const size = MESSAGE_MAX - 300;
  const parts: string[] = [];
  let rest = reply.replace(HIDDEN_ALL, "");
  while (rest && parts.length < FULL_PARTS_MAX) {
    let end = Math.min(size, rest.length);
    if (end < rest.length) {
      const line = rest.lastIndexOf("\n", end);
      if (line > size / 2) end = line;
      // 不切開代理對。
      else if (/[\ud800-\udbff]/.test(rest[end - 1])) end -= 1;
    }
    parts.push(rest.slice(0, end));
    rest = rest.slice(end).replace(/^\n/, "");
  }
  return parts.map((part, i) => [
    `${label(title)} (${i + 1}/${parts.length})`, part,
    ...(rest && i === parts.length - 1 ? [t("phone.chat.fullCut")] : []),
  ].join("\n\n"));
}
