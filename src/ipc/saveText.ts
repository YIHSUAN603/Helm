// 「另存文字檔」的封裝。儲存對話框與寫檔都在 Rust，前端碰不到任意路徑。
import { invoke } from "@tauri-apps/api/core";

/** 回傳實際寫入的路徑；使用者取消時回 null。 */
export function saveTextFile(defaultName: string, text: string): Promise<string | null> {
  return invoke<string | null>("save_text_file", { defaultName, text });
}
