// 稽核紀錄的文字處理（純函式，node 測試）。
import { PASTE_END, PASTE_START } from "./protocol.ts";

/** 稽核裡 send 文字的預覽長度：夠辨認做了什麼，又不會把整段貼上內容抄進日記。 */
export const SEND_PREVIEW_MAX = 60;

/**
 * 把 send 的文字縮成一行預覽：換行顯示成 ⏎、其他控制字元（含 ESC）拿掉，超過
 * 長度截斷加 …。通知中心是單行顯示，events.jsonl 也有每欄的長度上限；控制字元
 * 不拿掉的話，日記被別的工具 cat 出來時會直接控制那個終端機。
 */
export function previewSentText(text: string, max = SEND_PREVIEW_MAX): string {
  const flat = text
    .split(PASTE_START)
    .join("")
    .split(PASTE_END)
    .join("")
    .replace(/\r\n|\r|\n/g, "⏎")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}
