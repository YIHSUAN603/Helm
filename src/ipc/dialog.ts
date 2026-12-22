// 前端呼叫 Rust dialog plugin 的封裝層。
import { open } from "@tauri-apps/plugin-dialog";

/** Native folder picker; returns the chosen absolute path or null if cancelled. */
export async function pickFolder(defaultPath?: string): Promise<string | null> {
  const res = await open({ directory: true, multiple: false, defaultPath });
  return typeof res === "string" ? res : null;
}

/** Native file picker opened at the active working directory. */
export async function pickFiles(defaultPath?: string): Promise<string[]> {
  const paths = await open({ directory: false, multiple: true, defaultPath });
  return Array.isArray(paths) ? paths : [];
}

/** Native image-file picker; returns the chosen absolute path or null if cancelled. */
export async function pickImage(): Promise<string | null> {
  const res = await open({
    directory: false,
    multiple: false,
    filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg", "gif", "webp", "bmp"] }],
  });
  return typeof res === "string" ? res : null;
}

/** Native picker for a pet sprite sheet (.webp / .png); null if cancelled. */
export async function pickSpriteSheet(): Promise<string | null> {
  const res = await open({
    directory: false,
    multiple: false,
    filters: [{ name: "Sprite sheet", extensions: ["webp", "png"] }],
  });
  return typeof res === "string" ? res : null;
}

/** Native picker for a notification sound (.wav / .mp3 / .ogg); null if cancelled. */
export async function pickSoundFile(): Promise<string | null> {
  const res = await open({
    directory: false,
    multiple: false,
    filters: [{ name: "Sound", extensions: ["wav", "mp3", "ogg"] }],
  });
  return typeof res === "string" ? res : null;
}
