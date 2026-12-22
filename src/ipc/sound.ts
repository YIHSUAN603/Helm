// 前端呼叫 Rust 讀自選音效檔的封裝層。
import { invoke } from "@tauri-apps/api/core";

/** 讀出音效檔位元組（Rust 端限 wav/mp3/ogg、2MB）。 */
export async function readSoundFile(path: string): Promise<ArrayBuffer> {
  const res = await invoke<ArrayBuffer | number[]>("read_sound_file", { path });
  return res instanceof ArrayBuffer ? res : new Uint8Array(res).buffer;
}
