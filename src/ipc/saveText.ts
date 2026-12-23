// 「另存文字檔」的通用封裝（見 src-tauri/src/save_text.rs）。儲存對話框由 Rust 開啟，
// webview 只提供預設檔名與內容，無法指定寫入路徑。
import { invoke } from "@tauri-apps/api/core";

/** 回傳寫入的路徑；使用者取消時回 null，寫入失敗會 reject。 */
export function saveTextFile(defaultName: string, text: string): Promise<string | null> {
  return invoke<string | null>("save_text_file", { defaultName, contents: text });
}
