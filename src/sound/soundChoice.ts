// 通知音效的選擇與內建音色配方（純資料與純函式，node 測試可直接載入）。
// 播放（Web Audio / Blob URL）在 player.ts，這裡不碰任何瀏覽器 API。
import type { NotifyKind } from "../store/notificationCenter.ts";

/** 會發音效的事件類型（script 是稽核帳本，不發音效）。 */
export type SoundKind = Exclude<NotifyKind, "script" | "phone">;

export const SOUND_KINDS: readonly SoundKind[] = [
  "approval",
  "question",
  "plan",
  "done",
  "error",
  "interrupted",
  "stalled",
];

export function isSoundKind(kind: NotifyKind): kind is SoundKind {
  return (SOUND_KINDS as readonly string[]).includes(kind);
}

/** 一個音符：頻率、起始秒數、長度、波形與相對音量。 */
export interface SynthNote {
  freq: number;
  start: number;
  dur: number;
  wave: OscillatorType;
  gain: number;
}

/** 內建音色：以 oscillator + 包絡即時合成，不附二進位音檔。 */
export const SOUND_PRESETS = {
  chime: [
    { freq: 784, start: 0, dur: 0.25, wave: "sine", gain: 0.8 },
    { freq: 1175, start: 0.12, dur: 0.4, wave: "sine", gain: 0.8 },
  ],
  ping: [{ freq: 1568, start: 0, dur: 0.18, wave: "sine", gain: 0.9 }],
  knock: [
    { freq: 196, start: 0, dur: 0.12, wave: "triangle", gain: 1 },
    { freq: 196, start: 0.16, dur: 0.12, wave: "triangle", gain: 1 },
  ],
  alarm: [
    { freq: 880, start: 0, dur: 0.12, wave: "square", gain: 0.45 },
    { freq: 880, start: 0.18, dur: 0.12, wave: "square", gain: 0.45 },
    { freq: 880, start: 0.36, dur: 0.12, wave: "square", gain: 0.45 },
  ],
  bell: [
    { freq: 523, start: 0, dur: 0.9, wave: "sine", gain: 0.7 },
    { freq: 1047, start: 0, dur: 0.6, wave: "sine", gain: 0.35 },
    { freq: 1568, start: 0, dur: 0.35, wave: "sine", gain: 0.2 },
  ],
} as const satisfies Record<string, readonly SynthNote[]>;

export type PresetId = keyof typeof SOUND_PRESETS;
export const PRESET_IDS = Object.keys(SOUND_PRESETS) as PresetId[];

export function isPresetId(v: string): v is PresetId {
  return Object.prototype.hasOwnProperty.call(SOUND_PRESETS, v);
}

export type SoundChoice =
  | { type: "off" }
  | { type: "preset"; id: PresetId }
  | { type: "file"; path: string };

/** 存進 localStorage 的字串形式："off" | "preset:<id>" | "file:<path>"。 */
export function encodeChoice(c: SoundChoice): string {
  if (c.type === "off") return "off";
  return c.type === "preset" ? `preset:${c.id}` : `file:${c.path}`;
}

/** 解析失敗（未知 preset、空路徑、亂字串）一律回 null，由呼叫端退回預設。 */
export function decodeChoice(raw: unknown): SoundChoice | null {
  if (typeof raw !== "string") return null;
  if (raw === "off") return { type: "off" };
  if (raw.startsWith("preset:")) {
    const id = raw.slice(7);
    return isPresetId(id) ? { type: "preset", id } : null;
  }
  if (raw.startsWith("file:")) {
    const path = raw.slice(5);
    return path ? { type: "file", path } : null;
  }
  return null;
}

export type SoundChoices = Record<SoundKind, SoundChoice>;

/** 預設：審批與提問用較明顯的音色，瞬時事件用較輕的。 */
export const DEFAULT_SOUND_CHOICES: SoundChoices = {
  approval: { type: "preset", id: "alarm" },
  question: { type: "preset", id: "chime" },
  plan: { type: "preset", id: "chime" },
  done: { type: "preset", id: "ping" },
  error: { type: "preset", id: "knock" },
  interrupted: { type: "preset", id: "knock" },
  stalled: { type: "preset", id: "bell" },
};

/** 從 localStorage 的 JSON 字串還原；壞掉的欄位個別退回預設。 */
export function parseSoundChoices(json: string | null): SoundChoices {
  const out: SoundChoices = { ...DEFAULT_SOUND_CHOICES };
  if (!json) return out;
  let obj: unknown;
  try {
    obj = JSON.parse(json);
  } catch {
    return out;
  }
  if (typeof obj !== "object" || obj === null) return out;
  for (const kind of SOUND_KINDS) {
    const c = decodeChoice((obj as Record<string, unknown>)[kind]);
    if (c) out[kind] = c;
  }
  return out;
}

export function serializeSoundChoices(choices: SoundChoices): string {
  const o: Record<string, string> = {};
  for (const kind of SOUND_KINDS) o[kind] = encodeChoice(choices[kind]);
  return JSON.stringify(o);
}

export const SOUND_VOLUME_DEFAULT = 70;

/** 音量夾在 0–100 的整數；非有限數回預設。 */
export function clampVolume(v: number): number {
  if (!Number.isFinite(v)) return SOUND_VOLUME_DEFAULT;
  return Math.min(100, Math.max(0, Math.round(v)));
}

/** 自選檔的 MIME（Blob 需要，否則部分解碼器不認）。 */
export function mimeForSoundPath(path: string): string | null {
  const m = /\.([A-Za-z0-9]+)$/.exec(path);
  switch (m?.[1].toLowerCase()) {
    case "wav":
      return "audio/wav";
    case "mp3":
      return "audio/mpeg";
    case "ogg":
      return "audio/ogg";
    default:
      return null;
  }
}
