// 複製訊息的範圍（純函式，node 測試）。一則 agent 回覆常被工具呼叫切成多段：
// 每段可單獨複製，最後一段另外提供「複製整則回覆」。
import type { TranscriptEntry } from "./transcript.ts";

export type ReplySegment = "single" | "part" | "last";

type AgentEntry = Extract<TranscriptEntry, { kind: "user" | "agent" | "thought" }>;

/** 有文字的 agent 段落依回覆分組：遇到使用者訊息或換了 agent 就是另一則回覆。 */
function replies(entries: readonly TranscriptEntry[]): number[][] {
  const result: number[][] = [];
  let current: number[] = [];
  let owner: AgentEntry | undefined;
  entries.forEach((entry, index) => {
    if (entry.kind === "user") owner = undefined;
    else if (entry.kind === "agent" && entry.text) {
      if (!owner || owner.agent !== entry.agent || owner.peerKey !== entry.peerKey) result.push(current = []);
      current.push(index);
      owner = entry;
    }
  });
  return result;
}

export function replySegments(entries: readonly TranscriptEntry[]): Map<number, ReplySegment> {
  const segments = new Map<number, ReplySegment>();
  for (const reply of replies(entries)) {
    reply.forEach((index, position) => segments.set(index,
      reply.length === 1 ? "single" : position === reply.length - 1 ? "last" : "part"));
  }
  return segments;
}

/** `index` 所在回覆的全部文字（Markdown 原文，段落間空一行）。 */
export function replyText(entries: readonly TranscriptEntry[], index: number): string {
  const reply = replies(entries).find((indexes) => indexes.includes(index)) ?? [];
  return reply.map((i) => (entries[i] as AgentEntry).text).join("\n\n");
}
