// 時間軸：列出使用者在這個 ACP session 送過的訊息（純函式，node 測試）。
import { attachmentNames } from "./images.ts";
import type { TranscriptEntry } from "./transcript.ts";

export interface TimelineItem {
  /** 在 entries 陣列的位置，捲動時用來找到對應的畫面元素。 */
  index: number;
  preview: string;
  /** 送出時間（毫秒）；還原的歷史沒有時間。 */
  at?: number;
}

export const TIMELINE_PREVIEW_MAX = 80;

/** 取第一個非空白行，壓縮空白後截斷。 */
export function timelinePreview(text: string, max = TIMELINE_PREVIEW_MAX): string {
  const line = text.split(/\r?\n/).map((part) => part.trim()).find(Boolean) ?? "";
  const flat = line.replace(/\s+/g, " ");
  const chars = Array.from(flat);
  return chars.length > max ? chars.slice(0, max - 1).join("") + "…" : flat;
}

/** 列出所有使用者訊息（含還原的歷史）；文字與附件標籤都是空的不列。 */
export function userTimeline(entries: readonly TranscriptEntry[]): TimelineItem[] {
  const items: TimelineItem[] = [];
  entries.forEach((entry, index) => {
    if (entry.kind !== "user") return;
    const preview = timelinePreview(entry.text) || timelinePreview((entry.fileNames ?? attachmentNames(entry.attachments)).join(" "));
    if (preview) items.push({ index, preview, at: entry.at });
  });
  return items;
}
