// OSC 52 剪貼簿 payload 解析（純函式，node 可測）。
// 序列格式：`\x1b]52;<selection>;<base64>\x07`，handler 收到的是
// `<selection>;<base64>` 這段；selection 為 c/p/s/0-7 的組合，可為空。

/** Parse an OSC 52 payload ("<selection>;<base64>"). Returns the decoded
 *  UTF-8 text to copy, or null for queries ("?") / malformed payloads. */
export function decodeOsc52(data: string): string | null {
  const sep = data.indexOf(";");
  if (sep < 0) return null;
  const payload = data.slice(sep + 1);
  // `?` 是讀取剪貼簿的查詢：刻意不支援（回應會把剪貼簿洩漏給任何寫入
  // PTY 的程式；貼進 TUI 走 Cmd+V / bracketed paste 即可）。
  if (payload === "?") return null;
  try {
    const bin = atob(payload);
    const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

/** OSC 52 寫入的解碼後大小上限。yank 一段程式碼遠小於此；上限擋的是一口氣
 *  灌進大量內容的輸出。 */
export const OSC52_MAX_BYTES = 100 * 1024;

export interface Osc52WriteContext {
  /** 設定的「允許終端機程式寫入剪貼簿」開關。 */
  enabled: boolean;
  /** 送出序列的這個 pane 正有鍵盤焦點（xterm 的 textarea 是 activeElement）。 */
  paneFocused: boolean;
  /** 視窗在前景（document.hasFocus()）。 */
  windowFocused: boolean;
}

/**
 * Whether an OSC 52 write should reach the system clipboard. Terminal output is
 * untrusted — `cat` of a file, an ssh session, an agent echoing a web page can
 * all emit the sequence — so a silent write is a pastejacking vector: the user
 * later pastes something other than what they copied. A write is accepted only
 * from the pane the user is typing in, while Helm is in the foreground, under
 * OSC52_MAX_BYTES. The size is judged from the base64 length before decoding,
 * so an oversized payload is never decoded at all.
 */
export function shouldAcceptOsc52Write(data: string, ctx: Osc52WriteContext): boolean {
  if (!ctx.enabled || !ctx.paneFocused || !ctx.windowFocused) return false;
  const sep = data.indexOf(";");
  const payload = sep < 0 ? "" : data.slice(sep + 1);
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  return Math.floor((payload.length * 3) / 4) - padding <= OSC52_MAX_BYTES;
}
