import { truncateDisplayText } from "./decode.ts";
import { boundImage, capImages } from "./images.ts";
import type { ChangedFile } from "../agents/extract.ts";
import { TASK_TEXT_MAX } from "../agents/hookEvents.ts";
import type { BriefTask } from "../agents/hookEvents.ts";
import type {
  AvailableCommand, ConfigOption, ContentBlock, NewSessionResult, PlanEntry, SessionModeState,
  SessionUpdate, ToolCall, ToolCallContent, ToolCallUpdate, UsageCost,
} from "./types.ts";

export const TRANSCRIPT_ENTRY_CAP = 200;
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
  readonly messageId?: string;
  readonly local?: true;
  /** 使用者送出的時間（毫秒，只有本機送出的訊息有；還原的歷史沒有）。 */
  readonly at?: number;
  readonly text: string;
  readonly attachments: readonly Attachment[];
  readonly fileNames?: readonly string[];
}

interface ToolEntry extends EntryOrigin {
  readonly kind: "tool";
  readonly tool: Readonly<ToolCall>;
  /** 只在本機標記：所屬的子 agent 已取消，或活動狀態不明時還沒結束的工具。之後的更新會清掉。 */
  readonly stale?: "cancelled" | "unknown";
}

/**
 * `!` shell 模式在本機執行的指令。只顯示在對話紀錄，不送給 agent、也不存進歷史
 * （saveAcpHistory 只保留 user／agent）。結果另外以附件的形式附在下一則訊息。
 */
export interface ShellEntry extends EntryOrigin {
  readonly kind: "shell";
  readonly shellId: string;
  readonly command: string;
  readonly cwd: string;
  readonly status: "running" | "done" | "failed";
  readonly exitCode?: number | null;
  readonly output?: string;
  readonly truncated?: boolean;
  readonly timedOut?: boolean;
}

/** session 之間的訊息（主 agent 交辦子 agent、子 agent 回報）；不是使用者訊息。 */
export interface SessionMessageEntry extends EntryOrigin {
  readonly kind: "sessionMessage";
  readonly messageId: string;
  readonly from?: string;
  readonly to?: string;
  readonly text: string;
  readonly attachments: readonly Attachment[];
}

export interface CompactionEntry extends EntryOrigin {
  readonly kind: "compaction";
  readonly compactionId: string;
  /** in_progress／completed／failed／cancelled；其他值照規格保留，只顯示通用文字。 */
  readonly status: string;
  readonly text: string;
  readonly attachments: readonly Attachment[];
  readonly error?: string;
  /** 還沒收到結果行程就結束了：不能再顯示成進行中。 */
  readonly stale?: true;
}

/** 子 agent 卡片的位置；內容在 SubagentTree，這裡只留 id。 */
export interface SubagentEntry extends EntryOrigin {
  readonly kind: "subagent";
  readonly childId: string;
}

export type TranscriptEntry = MessageEntry | ToolEntry | ShellEntry | SessionMessageEntry | CompactionEntry | SubagentEntry;

export interface Transcript {
  readonly entries: readonly TranscriptEntry[];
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
      // 圖片不佔文字預算：另有單張上限與整份紀錄的圖片預算（capImages）。
      return boundImage(block);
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
      return 0;
    case "audio":
      return block.data.length;
    case "resource":
      return "text" in block.resource ? block.resource.text.length : block.resource.blob.length;
    case "resource_link":
      return 0;
  }
}

interface FoldedContent {
  readonly text: string;
  readonly attachments: readonly Attachment[];
}

const EMPTY_CONTENT: FoldedContent = { text: "", attachments: [] };

/** 把一個內容區塊接到既有內容後面，文字與附件共用同一個上限。 */
function foldBlock({ text, attachments }: FoldedContent, block: ContentBlock): FoldedContent {
  const remaining = TRANSCRIPT_TEXT_CAP - text.length - attachments.reduce((sum, item) => sum + attachmentSize(item), 0);
  if (block.type === "text") return { text: truncateDisplayText(text + block.text, text.length + remaining), attachments };
  const bounded = attachments.length >= BLOCK_CAP ? undefined : boundedBlock(block, { remaining });
  return { text, attachments: bounded && bounded.type !== "text" ? [...attachments, bounded] : attachments };
}

/** patch 語意：省略＝不變，null 或空陣列＝清除，其他＝整個取代。 */
function patchContent(previous: FoldedContent, content: readonly ContentBlock[] | null | undefined): FoldedContent {
  return content === undefined ? previous : (content ?? []).reduce(foldBlock, EMPTY_CONTENT);
}

function patched<T>(previous: T | undefined, value: T | null | undefined): T | undefined {
  return value === undefined ? previous : value ?? undefined;
}

/** 以 id 定位的項目：第一次出現決定位置，之後在原地更新。 */
function upsertEntry(t: Transcript, index: number, entry: SessionMessageEntry | CompactionEntry): Transcript {
  const next = index < 0 ? append(t, entry) : { ...t, entries: t.entries.map((item, i) => i === index ? entry : item) };
  return entry.attachments.some((block) => block.type === "image") ? withImageBudget(next) : next;
}

type SessionMessageUpdate = Extract<SessionUpdate, { sessionUpdate: "session_message" | "session_message_chunk" }>;

function upsertSessionMessage(t: Transcript, update: SessionMessageUpdate): Transcript {
  const index = t.entries.findIndex((entry) => entry.kind === "sessionMessage" && !entry.archived && entry.messageId === update.messageId);
  const found = t.entries[index];
  const previous: SessionMessageEntry = found?.kind === "sessionMessage" ? found
    : { kind: "sessionMessage", messageId: update.messageId, ...EMPTY_CONTENT };
  return upsertEntry(t, index, update.sessionUpdate === "session_message_chunk"
    ? { ...previous, ...foldBlock(previous, update.content) }
    : {
      ...previous, ...patchContent(previous, update.content),
      from: patched(previous.from, update.senderSessionId), to: patched(previous.to, update.recipientSessionId),
    });
}

type CompactionPatch = Extract<SessionUpdate, { sessionUpdate: "compaction_update" | "compaction_summary_chunk" }>;

function upsertCompaction(t: Transcript, update: CompactionPatch): Transcript {
  const index = t.entries.findIndex((entry) => entry.kind === "compaction" && !entry.archived && entry.compactionId === update.compactionId);
  const found = t.entries[index];
  const previous: CompactionEntry = found?.kind === "compaction" ? { ...found, stale: undefined }
    : { kind: "compaction", compactionId: update.compactionId, status: "in_progress", ...EMPTY_CONTENT };
  return upsertEntry(t, index, update.sessionUpdate === "compaction_summary_chunk"
    ? { ...previous, ...foldBlock(previous, update.content) }
    : {
      ...previous, ...patchContent(previous, update.summary),
      status: update.status, error: patched(previous.error, update.error),
    });
}

export function hasSubagentCard(t: Transcript, childId: string): boolean {
  return t.entries.some((entry) => entry.kind === "subagent" && entry.childId === childId);
}

/** 行程結束後還停在 in_progress 的壓縮不會再有結果。 */
export function settleCompactions(t: Transcript): Transcript {
  if (!t.entries.some((entry) => entry.kind === "compaction" && entry.status === "in_progress" && !entry.stale)) return t;
  return { ...t, entries: t.entries.map((entry) =>
    entry.kind === "compaction" && entry.status === "in_progress" ? { ...entry, stale: true } : entry) };
}

function appendChunk(t: Transcript, kind: MessageKind, block: ContentBlock, messageId?: string): Transcript {
  const last = t.entries[t.entries.length - 1];
  const merge = last?.kind === kind && !last.local && !last.archived && last.messageId === messageId;
  const previous = merge ? last : undefined;
  const entry: MessageEntry = {
    kind, messageId, agent: previous?.agent, peerKey: previous?.peerKey, revision: previous?.revision,
    ...foldBlock(previous ?? EMPTY_CONTENT, block),
  };
  const next = merge ? { ...t, entries: [...t.entries.slice(0, -1), entry] } : append(t, entry);
  return block.type === "image" ? withImageBudget(next) : next;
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

function upsertTool(t: Transcript, update: ToolCallUpdate): Transcript {
  const index = t.entries.findIndex((entry) => entry.kind === "tool" && !entry.archived && entry.tool.toolCallId === update.toolCallId);
  const previous = t.entries[index];
  const tool: ToolCall = previous?.kind === "tool"
    ? { ...previous.tool }
    : { toolCallId: update.toolCallId, title: update.toolCallId };
  if (update.title !== undefined) tool.title = truncateDisplayText(update.title, TRANSCRIPT_TEXT_CAP);
  if (update.kind !== undefined) tool.kind = update.kind;
  if (update.status !== undefined) tool.status = update.status;
  if (update.content !== undefined) tool.content = boundedToolContent(update.content);
  if (update.locations !== undefined) tool.locations = update.locations.slice(0, BLOCK_CAP);
  if ("rawInput" in update) tool.rawInput = boundedRaw(update.rawInput);
  if ("rawOutput" in update) tool.rawOutput = boundedRaw(update.rawOutput);
  const entry: ToolEntry = { kind: "tool", tool, agent: previous?.agent, peerKey: previous?.peerKey, revision: previous?.revision };
  const next = index < 0 ? append(t, entry) : { ...t, entries: t.entries.map((item, i) => i === index ? entry : item) };
  return update.content?.some((item) => item.type === "content" && item.content.type === "image") ? withImageBudget(next) : next;
}

function withImageBudget(t: Transcript): Transcript {
  const entries = capImages(t.entries);
  return entries === t.entries ? t : { ...t, entries };
}

export function applyUpdate(t: Transcript, update: SessionUpdate): Transcript {
  switch (update.sessionUpdate) {
    case "user_message_chunk":
      return appendChunk(t, "user", update.content, update.messageId);
    case "agent_message_chunk":
      return appendChunk(t, "agent", update.content, update.messageId);
    case "agent_thought_chunk":
      return appendChunk(t, "thought", update.content, update.messageId);
    case "tool_call":
    case "tool_call_update":
      return upsertTool(t, update);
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
    case "session_message":
    case "session_message_chunk":
      return upsertSessionMessage(t, update);
    case "compaction_update":
    case "compaction_summary_chunk":
      return upsertCompaction(t, update);
    case "subagent_update":
      // 只放卡片；標題、狀態與內容由 SubagentTracker 保存。
      return hasSubagentCard(t, update.sessionId) ? t : append(t, { kind: "subagent", childId: update.sessionId });
    case "notice":
      // 即時通知不是對話歷史（見 notices.ts）。
      return t;
  }
}

export function appendUserPrompt(
  t: Transcript,
  text: string,
  attachments: readonly Attachment[] = [],
  labels: readonly string[] = [],
): Transcript {
  const next = append(t, {
    kind: "user", local: true, at: Date.now(), text: truncateDisplayText(text, TRANSCRIPT_TEXT_CAP), attachments: [...attachments],
    // 行範圍與 shell 結果這類附件送出的是內容，對話紀錄只顯示標籤。
    ...(labels.length && { fileNames: labels.map((label) => truncateDisplayText(label, 512)) }),
  });
  return attachments.some((block) => block.type === "image") ? withImageBudget(next) : next;
}

/** 加入一筆執行中的本機 shell 項目。 */
export function appendShellEntry(t: Transcript, entry: Omit<ShellEntry, "kind" | "status">): Transcript {
  return append(t, {
    ...entry, kind: "shell", status: "running", command: truncateDisplayText(entry.command, 4_096),
  });
}

/** 更新本機 shell 項目的結果；項目已被裁掉時不變。 */
export function finishShellEntry(
  t: Transcript,
  shellId: string,
  result: Pick<ShellEntry, "exitCode" | "output" | "truncated" | "timedOut"> & { failed?: boolean },
): Transcript {
  const index = t.entries.findIndex((entry) => entry.kind === "shell" && entry.shellId === shellId);
  const previous = t.entries[index];
  if (previous?.kind !== "shell") return t;
  const { failed, ...rest } = result;
  const entry: ShellEntry = {
    ...previous, ...rest, status: failed ? "failed" : "done",
    output: rest.output === undefined ? undefined : truncateDisplayText(rest.output, TRANSCRIPT_TEXT_CAP),
  };
  return { ...t, entries: t.entries.map((item, i) => i === index ? entry : item) };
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
