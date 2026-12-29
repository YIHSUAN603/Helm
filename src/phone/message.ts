// 手機訊息的內容（純函式，node 測試）。所有來自 session 的文字都不可信：Telegram 以
// 純文字顯示，這裡只負責長度與會改變顯示結果的字元。
import type { TelegramButton } from "../ipc/telegram.ts";

export type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** Telegram 單則訊息的上限（UTF-16 單位）。 */
export const MESSAGE_MAX = 4096;
const LABEL_MAX = 80;

/** 看不見或會改變顯示順序的字元；換行與 Tab 除外。 */
const HIDDEN = /(?![\n\t])[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
export const HIDDEN_ALL = new RegExp(HIDDEN.source, "gu");

export function hasHiddenText(text: string): boolean {
  return HIDDEN.test(text);
}

export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  // 不切開代理對，否則送出的是無效字元。
  return text.slice(0, max - 1).replace(/[\ud800-\udbff]$/, "") + "…";
}

export function label(text: string): string {
  return clip(text.replace(HIDDEN_ALL, "").replace(/\s+/g, " ").trim(), LABEL_MAX);
}

export interface PhoneSession {
  title: string;
  cwd?: string;
  agentLabel?: string;
}

export function folderName(cwd: string | undefined): string | undefined {
  return cwd?.split(/[\\/]/).filter(Boolean).pop();
}

function header(kind: string, session: PhoneSession, t: Translate): string {
  const folder = folderName(session.cwd);
  return [
    t(`phone.msg.${kind}`, { title: label(session.title) }),
    ...(folder ? [t("phone.msg.folder", { name: label(folder) })] : []),
    ...(session.agentLabel ? [t("phone.msg.agent", { name: label(session.agentLabel) })] : []),
  ].join("\n");
}

/** 沒有內容的訊息：只有名稱、資料夾、agent 與狀態。 */
export function eventMessage(kind: string, session: PhoneSession, t: Translate, note?: string): string {
  return [header(kind, session, t), ...(note ? [note] : [])].join("\n\n");
}

/** 完整內容放得進一則訊息，而且看到的就是實際的內容。不成立就不能給按鈕。 */
export function canShowInFull(content: string, session: PhoneSession, t: Translate): boolean {
  return !hasHiddenText(content) && `${header("approval", session, t)}\n\n${content}`.length <= MESSAGE_MAX;
}

/** 審批、提問與計畫。`note` 放在內容之後；放不下時縮短內容並註明。 */
export function promptMessage(kind: string, content: string, session: PhoneSession, t: Translate, note?: string): string {
  const head = `${header(kind, session, t)}\n\n`;
  const tail = note ? `\n\n${note}` : "";
  const body = content.replace(HIDDEN_ALL, "");
  if (head.length + body.length + tail.length <= MESSAGE_MAX) return head + body + tail;
  const cut = `\n${t("phone.msg.truncated")}${tail}`;
  return head + clip(body, MESSAGE_MAX - head.length - cut.length) + cut;
}

export function approvalButtons(code: string, offer: { approve: boolean; reject: boolean }, t: Translate): TelegramButton[] {
  return [
    ...(offer.approve ? [{ label: t("phone.msg.approve"), data: `${code}:a` }] : []),
    ...(offer.reject ? [{ label: t("phone.msg.reject"), data: `${code}:r` }] : []),
  ];
}

export function statusMessage(sessions: readonly { title: string; state: string }[], t: Translate): string {
  if (sessions.length === 0) return t("phone.msg.statusEmpty");
  return clip(
    [t("phone.msg.statusTitle"), ...sessions.map((s) => `• ${label(s.title)} · ${s.state}`)].join("\n"),
    MESSAGE_MAX,
  );
}
