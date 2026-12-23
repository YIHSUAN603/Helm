import { plainFileLink } from "./decode.ts";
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

/** 先前的使用者提示，由舊到新。還原的紀錄只留附件檔名，所以只叫回文字。 */
export function promptHistory(entries: readonly TranscriptEntry[]): RecalledPrompt[] {
  const prompts: RecalledPrompt[] = [];
  for (const entry of entries) {
    if (entry.kind !== "user" || truncated(entry.text)) continue;
    // 重播的附件來自 agent：清成只剩看得見的欄位，並以 uri 去重。
    const links = new Map<string, AcpFileLink>();
    for (const block of entry.attachments) {
      const link = block.type === "resource_link" ? plainFileLink(block) : undefined;
      if (link && !links.has(link.uri)) links.set(link.uri, link);
    }
    const files = [...links.values()].slice(0, MAX_ACP_FILES);
    const prompt = { text: entry.text.trim() ? entry.text : "", files };
    if (!prompt.text && !files.length) continue;
    const previous = prompts[prompts.length - 1];
    if (!previous || !samePrompt(previous, prompt)) prompts.push(prompt);
  }
  return prompts;
}
