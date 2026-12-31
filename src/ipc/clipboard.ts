// 不在使用者手勢當下的剪貼簿寫入：WKWebView 會拒絕 navigator.clipboard，
// macOS 一律由原生端寫入（見 src-tauri/src/clipboard.rs）。
import { invoke, isTauri } from "@tauri-apps/api/core";

export async function writeClipboardText(text: string): Promise<void> {
  return isTauri() && navigator.platform.startsWith("Mac")
    ? invoke<void>("clipboard_write_text", { text })
    : navigator.clipboard.writeText(text);
}
