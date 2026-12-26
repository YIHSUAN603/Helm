// ACP 圖片附件的純函式（node-tested）：允許的格式、大小上限、訊息大小檢查與對話紀錄的圖片記憶體預算。
import type { TranscriptEntry } from "./transcript.ts";
import type { ContentBlock } from "./types.ts";

export type ImageBlock = Extract<ContentBlock, { type: "image" | "audio" }> & { type: "image" };

/** 輸入框裡的一張待送出圖片。`data` 是不含 data URL 前綴的 base64。 */
export interface AcpImage {
  id: string;
  mimeType: string;
  data: string;
}

/** 只接受點陣格式；SVG 可帶腳本與外部參照，一律不收、不顯示。 */
export const IMAGE_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
/** 單張圖片解碼後的上限。 */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGES = 5;

export function base64Length(bytes: number): number {
  return Math.ceil(bytes / 3) * 4;
}

export const MAX_IMAGE_BASE64 = base64Length(MAX_IMAGE_BYTES);
/** 一則訊息所有圖片的 base64 合計上限：ACP 單行上限是 16 MiB，剩下的留給文字與其他附件。 */
export const MAX_IMAGE_TOTAL_BASE64 = 14 * 1024 * 1024;
/** session/prompt 內容序列化後的上限（16 MiB 扣掉 JSON-RPC 外框的餘裕）。 */
export const MAX_PROMPT_BYTES = 16 * 1024 * 1024 - 64 * 1024;
/** 每個 pane 的對話紀錄最多保留多少圖片 base64；超過時從最舊的開始丟。 */
export const IMAGE_MEMORY_BUDGET = 48 * 1024 * 1024;

export type ImageRejection = "type" | "tooLarge" | "tooMany" | "total";

/** 能不能在既有附件之外再加一張 `bytes` 大小的圖片。 */
export function imageRejection(
  existing: readonly Pick<AcpImage, "data">[],
  mimeType: string,
  bytes: number,
): ImageRejection | undefined {
  if (!IMAGE_TYPES.has(mimeType)) return "type";
  if (bytes > MAX_IMAGE_BYTES) return "tooLarge";
  if (existing.length >= MAX_IMAGES) return "tooMany";
  const total = existing.reduce((sum, image) => sum + image.data.length, 0);
  if (total + base64Length(bytes) > MAX_IMAGE_TOTAL_BASE64) return "total";
}

/** 送出前的整批檢查：「放回草稿」可能讓附件超過上限。 */
export function imageLimitError(images: readonly Pick<AcpImage, "data">[]): ImageRejection | undefined {
  if (images.length > MAX_IMAGES) return "tooMany";
  if (images.reduce((sum, image) => sum + image.data.length, 0) > MAX_IMAGE_TOTAL_BASE64) return "total";
}

export function imageBlock({ data, mimeType }: AcpImage): ImageBlock {
  return { type: "image", data, mimeType };
}

export function promptTooLarge(blocks: readonly ContentBlock[], max = MAX_PROMPT_BYTES): boolean {
  return new TextEncoder().encode(JSON.stringify(blocks)).length > max;
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** 可以安全放進 `<img src>` 的 data URL；格式不符時回 undefined。永遠不使用區塊的 uri。 */
export function imageDataUrl(block: { mimeType: string; data: string }): string | undefined {
  if (!IMAGE_TYPES.has(block.mimeType) || block.data.length > MAX_IMAGE_BASE64 || !BASE64.test(block.data)) return;
  return `data:${block.mimeType};base64,${block.data}`;
}

/** 超過單張上限的圖片只留下佔位（`data` 為空字串）。 */
export function boundImage<T extends { data: string }>(block: T): T {
  return block.data.length > MAX_IMAGE_BASE64 ? { ...block, data: "" } : block;
}

/**
 * 附件在歷史紀錄裡的名稱：resource_link 用檔名，圖片只留 `image-N.副檔名` 標籤（不存位元組）。
 */
export function attachmentNames(blocks: readonly ContentBlock[]): string[] {
  let images = 0;
  return blocks.flatMap((block) => {
    if (block.type === "resource_link") return [block.name];
    if (block.type !== "image") return [];
    const extension = IMAGE_TYPES.has(block.mimeType) ? block.mimeType.slice("image/".length) : "bin";
    return [`image-${++images}.${extension}`];
  });
}

/**
 * 圖片記憶體預算（與文字上限各自獨立）：由新到舊累計，超出之後的圖片（含更舊的全部）
 * 清掉 `data` 成為佔位。沒有超出時回傳原陣列。
 */
export function capImages(entries: readonly TranscriptEntry[], budget = IMAGE_MEMORY_BUDGET): readonly TranscriptEntry[] {
  let remaining = budget;
  let changed = false;
  const keep = <T extends ContentBlock>(block: T): T => {
    if (block.type !== "image" || !block.data) return block;
    if (block.data.length <= remaining) {
      remaining -= block.data.length;
      return block;
    }
    remaining = 0;
    changed = true;
    return { ...block, data: "" };
  };
  // 由新到舊處理，再轉回原順序。
  const newestFirst = <T, R>(list: readonly T[], map: (item: T) => R): R[] => [...list].reverse().map(map).reverse();
  const result = newestFirst(entries, (entry): TranscriptEntry => {
    if (entry.kind === "shell" || entry.kind === "subagent") return entry;
    if (entry.kind !== "tool") {
      if (!entry.attachments.some((block) => block.type === "image")) return entry;
      return { ...entry, attachments: newestFirst(entry.attachments, keep) };
    }
    const content = entry.tool.content;
    if (!content?.some((item) => item.type === "content" && item.content.type === "image")) return entry;
    return {
      ...entry,
      tool: {
        ...entry.tool,
        content: newestFirst(content, (item) => item.type === "content" ? { ...item, content: keep(item.content) } : item),
      },
    };
  });
  return changed ? result : entries;
}
