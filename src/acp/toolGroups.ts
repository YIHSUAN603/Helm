// 對話紀錄的工具分組（純函式，node 測試）。
// 連續 ≥2 個工具呼叫（中間沒有使用者、agent、思考或本機 shell 項目）收成一組。
import type { TranscriptEntry } from "./transcript.ts";
import type { ToolCall } from "./types.ts";

export const TOOL_GROUP_MIN = 2;

type ToolTranscriptEntry = Extract<TranscriptEntry, { kind: "tool" }>;

export interface ToolGroupItem {
  type: "toolGroup";
  /** 組內第一個項目在原陣列的位置（當作 React key 與捲動錨點）。 */
  startIndex: number;
  entries: readonly ToolTranscriptEntry[];
}

export interface SingleItem {
  type: "entry";
  index: number;
  entry: TranscriptEntry;
}

export type TranscriptItem = SingleItem | ToolGroupItem;

/** 只有一個工具呼叫時不成組，維持原本的單張卡片。 */
export function groupTranscript(entries: readonly TranscriptEntry[]): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  let run: { start: number; tools: ToolTranscriptEntry[] } | undefined;
  const flush = () => {
    if (!run) return;
    if (run.tools.length >= TOOL_GROUP_MIN) {
      items.push({ type: "toolGroup", startIndex: run.start, entries: run.tools });
    } else {
      run.tools.forEach((entry, offset) => items.push({ type: "entry", index: run!.start + offset, entry }));
    }
    run = undefined;
  };
  entries.forEach((entry, index) => {
    if (entry.kind === "tool") {
      if (!run) run = { start: index, tools: [] };
      run.tools.push(entry);
      return;
    }
    flush();
    items.push({ type: "entry", index, entry });
  });
  flush();
  return items;
}

export interface ToolGroupSummary {
  total: number;
  completed: number;
  failed: number;
  /** pending（含尚未回報狀態）與 in_progress。 */
  active: number;
  last: Readonly<ToolCall>;
}

export function summarizeToolGroup(entries: readonly ToolTranscriptEntry[]): ToolGroupSummary {
  let completed = 0;
  let failed = 0;
  let active = 0;
  for (const { tool } of entries) {
    if (tool.status === "completed") completed++;
    else if (tool.status === "failed") failed++;
    else active++;
  }
  return { total: entries.length, completed, failed, active, last: entries[entries.length - 1].tool };
}

/**
 * 收合的組不能藏住需要使用者注意的工具：正在等審批的工具所在的組一律展開；
 * 本輪還在跑時，還沒結束（pending／in_progress／狀態未知）的工具所在的組也展開。
 * 一輪結束後（被取消或轉接器漏回報完成）不再強制，免得永遠收不起來。
 */
export function toolGroupMustOpen(
  entries: readonly ToolTranscriptEntry[],
  permissionToolCallId: string | undefined,
  turnBusy: boolean,
): boolean {
  return entries.some(({ tool }) =>
    (permissionToolCallId !== undefined && tool.toolCallId === permissionToolCallId) ||
    (turnBusy && tool.status !== "completed" && tool.status !== "failed"));
}
