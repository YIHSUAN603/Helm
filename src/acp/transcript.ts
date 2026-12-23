import { isAsyncLaunch, runsInBackground, truncateDisplayText } from "./decode.ts";
import type { ChangedFile } from "../agents/extract.ts";
import { TASK_TEXT_MAX } from "../agents/hookEvents.ts";
import type { BriefTask } from "../agents/hookEvents.ts";
import type {
  AvailableCommand, ConfigOption, ContentBlock, NewSessionResult, PlanEntry, SessionModeState,
  SessionUpdate, ToolCall, ToolCallContent, ToolCallUpdate, UsageCost,
} from "./types.ts";

export const TRANSCRIPT_ENTRY_CAP = 200;
/** 所有 subagent 活動的合計上限；與主對話分開計算，才不會擠掉使用者的對話。 */
export const TRANSCRIPT_CHILD_CAP = 200;
export const TRANSCRIPT_TEXT_CAP = 64 * 1024;
const BLOCK_CAP = 16;
const RAW_CAP = 8 * 1024;

type MessageKind = "user" | "agent" | "thought";
type Attachment = Exclude<ContentBlock, { type: "text" }>;

interface EntryOrigin {
  readonly archived?: true;
  readonly agent?: string;
  readonly peerKey?: string;
  readonly revision?: number;
}

interface MessageEntry extends EntryOrigin {
  readonly kind: MessageKind;
  readonly parentToolUseId?: string;
  readonly messageId?: string;
  readonly local?: true;
  readonly text: string;
  readonly attachments: readonly Attachment[];
  readonly fileNames?: readonly string[];
}

export interface ToolEntry extends EntryOrigin {
  readonly kind: "tool";
  readonly tool: Readonly<ToolCall>;
  /** subagent 的訊息與工具呼叫；巢狀 subagent 攤平在同一層。 */
  readonly children?: readonly TranscriptEntry[];
  /** 只有 subagent 的啟動項目才記錄時間。 */
  readonly startedAt?: number;
  readonly endedAt?: number;
}

export type TranscriptEntry = MessageEntry | ToolEntry;

export interface Transcript {
  readonly entries: readonly TranscriptEntry[];
  /** 本輪收到過活動的 subagent（啟動 id）；啟動項目可能在更早的回合。 */
  readonly liveSubagents?: readonly string[];
  readonly plan: readonly PlanEntry[];
  readonly availableCommands: readonly AvailableCommand[];
  readonly modes?: SessionModeState;
  readonly currentModeId?: string;
  readonly configOptions?: readonly ConfigOption[];
  readonly usage?: { readonly used: number; readonly size: number; readonly cost?: UsageCost };
  readonly title?: string;
}

export function createTranscript(session?: Pick<NewSessionResult, "modes" | "configOptions">): Transcript {
  return {
    entries: [], plan: [], availableCommands: [],
    modes: session?.modes, currentModeId: session?.modes?.currentModeId,
    configOptions: session?.configOptions,
  };
}

function append(t: Transcript, entry: TranscriptEntry): Transcript {
  return { ...t, entries: [...t.entries.slice(1 - TRANSCRIPT_ENTRY_CAP), entry] };
}

function replaceAt<T>(items: readonly T[], index: number, item: T): T[] {
  return items.map((current, i) => i === index ? item : current);
}

function isLaunchTool({ toolName }: Readonly<ToolCall>): boolean {
  return toolName === "Agent" || toolName === "Task";
}

export function isSubagent(entry: TranscriptEntry): entry is ToolEntry {
  return entry.kind === "tool" && (isLaunchTool(entry.tool) || !!entry.children);
}

export function isToolOpen(tool: Readonly<ToolCall>): boolean {
  return tool.status !== "completed" && tool.status !== "failed";
}

function isTool(entry: TranscriptEntry, toolCallId: string): boolean {
  return entry.kind === "tool" && entry.tool.toolCallId === toolCallId;
}

/** 工具所在的主對話項目：它自己，或收著它的 subagent。 */
function rootIndex(t: Transcript, toolCallId: string): number {
  return t.entries.findIndex((entry) => entry.kind === "tool" && !entry.archived &&
    (isTool(entry, toolCallId) || !!entry.children?.some((child) => isTool(child, toolCallId))));
}

export function findTool(t: Transcript, toolCallId: string): Readonly<ToolCall> | undefined {
  const root = t.entries[rootIndex(t, toolCallId)];
  const found = root && [root, ...childrenOf(root)].find((entry) => isTool(entry, toolCallId));
  return found?.kind === "tool" ? found.tool : undefined;
}

function childrenOf(entry: TranscriptEntry): readonly TranscriptEntry[] {
  return entry.kind === "tool" ? entry.children ?? [] : [];
}

/** 一次只會多一筆，所以超過上限時移除一筆就夠。 */
function boundChildren(entries: readonly TranscriptEntry[]): readonly TranscriptEntry[] {
  if (entries.reduce((sum, entry) => sum + childrenOf(entry).length, 0) <= TRANSCRIPT_CHILD_CAP) return entries;
  // 從活動最多的 subagent 移除最舊的已結束項目，安靜的 worker 才不會被擠掉。
  const largest = entries.reduce((a, b) => childrenOf(b).length > childrenOf(a).length ? b : a);
  const children = childrenOf(largest);
  const drop = Math.max(0, children.findIndex((child) => child.kind !== "tool" || !isToolOpen(child.tool)));
  return entries.map((entry) => entry === largest && entry.kind === "tool"
    ? { ...entry, children: children.filter((_, index) => index !== drop) }
    : entry);
}

/** 記下本輪有活動的 subagent；跨回合恢復的 worker 從這次恢復開始計時。 */
function markLive(t: Transcript, entry: ToolEntry, now: number): { entry: ToolEntry; liveSubagents: readonly string[] } {
  const live = t.liveSubagents ?? [];
  const id = entry.tool.toolCallId;
  return live.includes(id)
    ? { entry, liveSubagents: live }
    : { entry: { ...entry, startedAt: now }, liveSubagents: [...live, id].slice(-TRANSCRIPT_ENTRY_CAP) };
}

/** 更新某個 subagent 的活動；index 為 -1 代表啟動項目沒出現過，先補一筆。 */
function updateChildren(
  t: Transcript,
  index: number,
  parentId: string,
  now: number,
  change: (children: readonly TranscriptEntry[]) => readonly TranscriptEntry[],
  isActivity = true,
): Transcript {
  const base = index < 0
    ? append(t, { kind: "tool", tool: { toolCallId: parentId, title: parentId }, startedAt: now })
    : t;
  const at = index < 0 ? base.entries.length - 1 : index;
  const root = base.entries[at] as ToolEntry;
  const children = change(childrenOf(root));
  // 啟動回報完成後還有新活動，表示它其實在背景執行。
  const stillActive = isActivity && root.tool.status === "completed" && children.length > childrenOf(root).length;
  const { entry, liveSubagents } = markLive(t, {
    ...root, children,
    ...(stillActive && { tool: { ...root.tool, background: true }, endedAt: undefined }),
  }, now);
  return { ...base, liveSubagents, entries: boundChildren(replaceAt(base.entries, at, entry)) };
}

interface ContentBudget {
  remaining: number;
}

function takeText(budget: ContentBudget, text: string): string {
  const bounded = truncateDisplayText(text, budget.remaining);
  budget.remaining -= bounded.length;
  return bounded;
}

function retainBinary(budget: ContentBudget, data: string): boolean {
  if (data.length > budget.remaining) return false;
  budget.remaining -= data.length;
  return true;
}

function boundedBlock(block: ContentBlock, budget: ContentBudget): ContentBlock | undefined {
  switch (block.type) {
    case "text":
      return { ...block, text: takeText(budget, block.text) };
    case "image":
    case "audio":
      return retainBinary(budget, block.data) ? block : undefined;
    case "resource":
      if ("text" in block.resource) {
        return { ...block, resource: { ...block.resource, text: takeText(budget, block.resource.text) } };
      }
      return retainBinary(budget, block.resource.blob) ? block : undefined;
    case "resource_link":
      return block;
  }
}

function attachmentSize(block: Attachment): number {
  switch (block.type) {
    case "image":
    case "audio":
      return block.data.length;
    case "resource":
      return "text" in block.resource ? block.resource.text.length : block.resource.blob.length;
    case "resource_link":
      return 0;
  }
}

type MessageChunk = Extract<SessionUpdate, { content: ContentBlock }>;

function withChunk(
  entries: readonly TranscriptEntry[], kind: MessageKind, { content: block, messageId, parentToolUseId }: MessageChunk,
): { entry: MessageEntry; merge: boolean } {
  const last = entries[entries.length - 1];
  const merge = last?.kind === kind && !last.local && !last.archived && last.messageId === messageId &&
    last.parentToolUseId === parentToolUseId;
  const previous = merge ? last : undefined;
  const attachments = previous?.attachments ?? [];
  const text = previous?.text ?? "";
  const remaining = TRANSCRIPT_TEXT_CAP - text.length - attachments.reduce((sum, item) => sum + attachmentSize(item), 0);
  const bounded = block.type === "text" || attachments.length >= BLOCK_CAP
    ? undefined
    : boundedBlock(block, { remaining });
  const entry: MessageEntry = {
    kind, messageId, ...(parentToolUseId && { parentToolUseId }),
    agent: previous?.agent, peerKey: previous?.peerKey, revision: previous?.revision,
    text: block.type === "text" ? truncateDisplayText(text + block.text, text.length + remaining) : text,
    attachments: bounded && bounded.type !== "text"
      ? [...attachments, bounded]
      : attachments,
  };
  return { entry, merge };
}

function appendChunk(t: Transcript, kind: MessageKind, chunk: MessageChunk, now: number): Transcript {
  const parentId = chunk.parentToolUseId;
  if (parentId) {
    // 給 subagent 的提示不是使用者說的話，啟動項目的 rawInput 已經有了。
    if (kind === "user") return t;
    return updateChildren(t, rootIndex(t, parentId), parentId, now, (children) => {
      const { entry, merge } = withChunk(children, kind, chunk);
      return [...merge ? children.slice(0, -1) : children, entry];
    });
  }
  const { entry, merge } = withChunk(t.entries, kind, chunk);
  return merge ? { ...t, entries: [...t.entries.slice(0, -1), entry] } : append(t, entry);
}

function boundedToolContent(content: ToolCallContent[]): ToolCallContent[] {
  const budget = { remaining: TRANSCRIPT_TEXT_CAP };
  return content.flatMap((item, index): ToolCallContent[] => {
    if (index >= BLOCK_CAP) {
      // File tracking needs every decoded diff path and the create/edit marker.
      return item.type === "diff"
        ? [{ type: "diff", path: item.path, oldText: item.oldText === null ? null : "", newText: "" }]
        : [];
    }
    if (item.type === "diff") {
      return [{
        ...item,
        newText: takeText(budget, item.newText),
        oldText: item.oldText === null ? null : takeText(budget, item.oldText),
      }];
    }
    if (item.type === "content") {
      const block = boundedBlock(item.content, budget);
      return block ? [{ type: "content", content: block }] : [];
    }
    return [item];
  });
}

function boundedRaw(value: unknown): unknown {
  // Decoded raw values are JSON. Keep small payloads for tool details.
  const serialized = JSON.stringify(value);
  return serialized !== undefined && serialized.length <= RAW_CAP ? value : undefined;
}

function mergeTool(previous: Readonly<ToolCall> | undefined, update: ToolCallUpdate): ToolCall {
  const tool: ToolCall = previous
    ? { ...previous }
    : { toolCallId: update.toolCallId, title: update.toolCallId };
  if (update.title !== undefined) tool.title = truncateDisplayText(update.title, TRANSCRIPT_TEXT_CAP);
  if (update.kind !== undefined) tool.kind = update.kind;
  if (update.status !== undefined) tool.status = update.status;
  if (update.content !== undefined) tool.content = boundedToolContent(update.content);
  if (update.locations !== undefined) tool.locations = update.locations.slice(0, BLOCK_CAP);
  if ("rawInput" in update) tool.rawInput = boundedRaw(update.rawInput);
  if ("rawOutput" in update) tool.rawOutput = boundedRaw(update.rawOutput);
  if (update.toolName !== undefined) tool.toolName = update.toolName;
  if (update.background || (isLaunchTool(tool) && (
    runsInBackground(update.rawInput ?? tool.rawInput) || isAsyncLaunch(update.rawOutput ?? tool.rawOutput)
  ))) tool.background = true;
  return tool;
}

function upsertTool(t: Transcript, update: ToolCallUpdate, now: number): Transcript {
  const { toolCallId } = update;
  const index = rootIndex(t, toolCallId);
  const root = t.entries[index];
  const known = findTool(t, toolCallId);
  const parentId = known?.parentToolUseId ?? update.parentToolUseId;
  const isRoot = !!root && isTool(root, toolCallId);
  // parent 若收在這個工具底下就是循環，忽略。
  if (parentId && parentId !== toolCallId && !(isRoot && rootIndex(t, parentId) === index)) {
    const entry: ToolEntry = { kind: "tool", tool: { ...mergeTool(known, update), parentToolUseId: parentId } };
    if (!isRoot) {
      return updateChildren(t, known ? index : rootIndex(t, parentId), parentId, now, (children) =>
        known ? children.map((child) => isTool(child, toolCallId) ? entry : child) : [...children, entry]);
    }
    // parent 可能比工具晚到（例如先送核准請求）：連同底下的活動從主對話移過去。
    const rest = {
      ...t, entries: t.entries.filter((_, i) => i !== index),
      liveSubagents: t.liveSubagents?.filter((id) => id !== toolCallId),
    };
    return updateChildren(rest, rootIndex(rest, parentId), parentId, now,
      (children) => [...children, entry, ...childrenOf(root)], isToolOpen(entry.tool));
  }
  const previous = root?.kind === "tool" ? root : undefined;
  const entry: ToolEntry = {
    agent: undefined, peerKey: undefined, revision: undefined,
    ...previous, kind: "tool", tool: mergeTool(previous?.tool, update),
  };
  const put = (item: ToolEntry) => index < 0 ? append(t, item) : { ...t, entries: replaceAt(t.entries, index, item) };
  if (!isSubagent(entry)) return put(entry);
  const { status, background } = entry.tool;
  const ended = status === "failed" || (status === "completed" && !background);
  const live = markLive(t, { ...entry, endedAt: ended ? entry.endedAt ?? now : undefined }, now);
  return { ...put(live.entry), liveSubagents: live.liveSubagents };
}

export function applyUpdate(t: Transcript, update: SessionUpdate, now = Date.now()): Transcript {
  switch (update.sessionUpdate) {
    case "user_message_chunk":
      return appendChunk(t, "user", update, now);
    case "agent_message_chunk":
      return appendChunk(t, "agent", update, now);
    case "agent_thought_chunk":
      return appendChunk(t, "thought", update, now);
    case "tool_call":
    case "tool_call_update":
      return upsertTool(t, update, now);
    case "plan":
      return { ...t, plan: update.entries.map((entry) => ({ ...entry, content: truncateDisplayText(entry.content, TRANSCRIPT_TEXT_CAP) })) };
    case "available_commands_update":
      return { ...t, availableCommands: update.availableCommands };
    case "current_mode_update":
      return {
        ...t,
        currentModeId: update.currentModeId,
        modes: t.modes && { ...t.modes, currentModeId: update.currentModeId },
      };
    case "config_option_update":
      return { ...t, configOptions: update.configOptions };
    case "usage_update":
      return { ...t, usage: { used: update.used, size: update.size, cost: update.cost } };
    case "session_info_update":
      return update.title === undefined ? t : { ...t, title: update.title ?? undefined };
    case "prompt_suggestions_update":
      // 只屬於輸入框的即時狀態；重播的建議在此丟棄。
      return t;
  }
}

export function appendUserPrompt(t: Transcript, text: string, attachments: readonly Attachment[] = []): Transcript {
  return {
    ...append(t, { kind: "user", local: true, text: truncateDisplayText(text, TRANSCRIPT_TEXT_CAP), attachments: [...attachments] }),
    liveSubagents: undefined,
  };
}

export function lastAgentReply(t: Transcript): string {
  const messages: string[] = [];
  for (let i = t.entries.length - 1; i >= 0; i--) {
    const entry = t.entries[i];
    if (entry.kind === "user") break;
    if (entry.kind === "agent" && entry.text) messages.push(entry.text);
  }
  return messages.reverse().join("\n\n");
}

export function planToTasks(entries: readonly PlanEntry[]): BriefTask[] {
  return entries.flatMap((entry, index) => {
    const text = entry.content.trim().slice(0, TASK_TEXT_MAX);
    return text ? [{ id: String(index), text, status: entry.status }] : [];
  });
}

/**
 * Use the completed ToolCall from the transcript after merging its updates.
 * P0 omits relative diff paths and deletes that only provide locations.
 */
export function changedFilesFromTool(tool: Readonly<ToolCall>): ChangedFile[] {
  if (tool.status !== "completed") return [];
  const files: ChangedFile[] = [];
  for (const item of tool.content ?? []) {
    if (item.type !== "diff" || !/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(item.path)) continue;
    const op = tool.kind === "delete" || tool.kind === "move" ? tool.kind : item.oldText === null ? "create" : "edit";
    files.push({ path: item.path, op, source: "acp" });
  }
  return files;
}

export function contextLeftPercent(used: number, size: number): number | undefined {
  if (!Number.isFinite(used) || used < 0 || !Number.isFinite(size) || size <= 0) return undefined;
  return 100 * (1 - Math.min(used / size, 1));
}

export function usdCost(cost?: UsageCost): number | undefined {
  return cost?.currency.toUpperCase() === "USD" && Number.isFinite(cost.amount) && cost.amount >= 0
    ? cost.amount
    : undefined;
}
