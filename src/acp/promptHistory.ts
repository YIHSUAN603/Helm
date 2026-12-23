import { MAX_ACP_FILES, type AcpFileLink } from "./promptInput.ts";
import type { TranscriptEntry } from "./transcript.ts";

/** 可以放回輸入框的提示。 */
export interface RecalledPrompt {
  readonly text: string;
  readonly files: readonly AcpFileLink[];
}

const TRUNCATION_MARKER = "… [truncated]";

// 歷史額度極小時，可能只剩截斷標記的一部分。
function truncated(text: string): boolean {
  return text.endsWith(TRUNCATION_MARKER) || (text !== "" && TRUNCATION_MARKER.startsWith(text));
}

function samePrompt(a: RecalledPrompt, b: RecalledPrompt): boolean {
  return a.text === b.text && a.files.length === b.files.length &&
    a.files.every((file, index) => file.uri === b.files[index].uri);
}

/** 先前的使用者提示，由舊到新。還原與重播的紀錄只叫回文字。 */
export function promptHistory(entries: readonly TranscriptEntry[]): RecalledPrompt[] {
  const prompts: RecalledPrompt[] = [];
  for (const entry of entries) {
    if (entry.kind !== "user" || truncated(entry.text)) continue;
    // 只叫回本機送出的附件；重播的附件由 agent 提供，名稱可能和實際檔案不符。
    const files = entry.local
      ? entry.attachments.filter((block) => block.type === "resource_link").slice(0, MAX_ACP_FILES)
      : [];
    const prompt = { text: entry.text.trim() ? entry.text : "", files };
    if (!prompt.text && !files.length) continue;
    const previous = prompts[prompts.length - 1];
    if (!previous || !samePrompt(previous, prompt)) prompts.push(prompt);
  }
  return prompts;
}
