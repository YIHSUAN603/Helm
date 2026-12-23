// 子 agent（ACP child session）的登記、親代驗證與各自的對話紀錄。與 React／store 無關，node 測試。
//
// 只有「由本 session 或其子孫以 subagent_update 宣告過」的 child 才算數：更新、審批與提問都以
// `owns` 判斷，其他 session id 一律當成不認得。agent 送來的數量與內容都不可信，所以登記數、每個
// child 的紀錄與全部紀錄的總量各有上限；淘汰時先動最久沒活動、而且已經停下來的。
import { truncateDisplayText } from "./decode.ts";
import { capImages } from "./images.ts";
import { isAbsolutePath } from "../diff/diffTarget.ts";
import { applyUpdate, createTranscript, type Transcript, type TranscriptEntry } from "./transcript.ts";
import type { ConfigOption, SessionUpdate, SubagentUpdate, SubagentWorkState, ToolCall, ToolCallUpdate } from "./types.ts";

/** 登記數上限。身分要留得比內容久：規格允許之後再對同一個 child 派工，而且不會重新宣告。 */
export const MAX_SUBAGENTS = 256;
export const MAX_SUBAGENT_DEPTH = 16;
export const SUBAGENT_ENTRY_CAP = 100;
/** 單一 child 的紀錄大小（字元，含圖片 base64）。 */
export const SUBAGENT_SIZE_CAP = 8 * 1024 * 1024;
/** 所有 child 合計。 */
export const SUBAGENT_TOTAL_CAP = 32 * 1024 * 1024;
const PLAN_CAP = 50;
const TITLE_CAP = 200;
const DESCRIPTION_CAP = 1_000;

export interface Subagent {
  readonly id: string;
  readonly parentId: string;
  readonly depth: number;
  readonly title?: string;
  readonly description?: string;
  /** agent 回報的工作目錄；沒有就沿用親代的。 */
  readonly cwd?: string;
  /** 目前可以對它送 session/cancel。 */
  readonly cancel: boolean;
  /** 最近一次確認的狀態；undefined 表示沒有回報或已失效。 */
  readonly state?: SubagentWorkState;
  /** 有審批或阻塞型提問在等使用者。 */
  readonly waiting?: true;
  /** 使用者已要求取消，還沒收到新的狀態。 */
  readonly cancelling?: true;
  /** 前一個行程留下的紀錄：只能看，不再接受更新。 */
  readonly archived?: true;
  /** 較早的內容因上限被移除。 */
  readonly trimmed?: true;
  readonly model?: string;
  readonly transcript: Transcript;
  /** 最近活動的順序，越大越新。 */
  readonly touched: number;
}

export interface SubagentTree {
  readonly rootId?: string;
  readonly children: ReadonlyMap<string, Subagent>;
}

export type SubagentStatus = "running" | "waiting" | "done" | "stopped" | "cancelled" | "failed" | "unknown";

export function subagentStatus({ state, waiting }: Pick<Subagent, "state" | "waiting">): SubagentStatus {
  if (waiting) return "waiting";
  switch (state?.state) {
    case "running": return "running";
    case "requires_action": return "waiting";
    case "idle": break;
    default: return "unknown";
  }
  switch (state?.stopReason) {
    case "end_turn": return "done";
    case "cancelled": return "cancelled";
    case "error":
    case "refusal":
    case "max_tokens":
    case "max_turn_requests": return "failed";
    // 沒有原因或不認得的原因：只知道停了，不能說成功。
    default: return "stopped";
  }
}

export function isSubagentActive(child: Pick<Subagent, "state" | "waiting">): boolean {
  const status = subagentStatus(child);
  return status === "running" || status === "waiting";
}

export function subagentTitle(child: Subagent | undefined): string | undefined {
  return child?.title || child?.transcript.title || undefined;
}

/** 從 root 到這個 child 的 id，展開卡片時逐層打開。 */
export function subagentPath(tree: SubagentTree, id: string): string[] {
  const path: string[] = [];
  for (let child = tree.children.get(id); child && path.length <= MAX_SUBAGENT_DEPTH; child = tree.children.get(child.parentId)) {
    path.unshift(child.id);
  }
  return path;
}

/** 把相對路徑接到 cwd；`C:foo`、`\foo` 這類依磁碟機而定的路徑無法判斷，原樣留著。 */
export function resolveAgentPath(path: string, cwd: string | undefined): string {
  if (!cwd || isAbsolutePath(path) || /^(?:[A-Za-z]:|\\)/.test(path)) return path;
  const windows = !cwd.startsWith("/");
  const separator = windows ? "\\" : "/";
  const split = (value: string) => value.split(windows ? /[\\/]/ : "/");
  // 開頭的根（"/"、"C:\"、"\\server\share\"）不能被 .. 吃掉。
  const root = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+|\/)/.exec(cwd)?.[0] ?? "";
  const parts: string[] = [];
  for (const part of [...split(cwd.slice(root.length)), ...split(path)]) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  const base = windows ? root.replace(/\//g, "\\") : root;
  return base + (base.endsWith(separator) || !parts.length ? "" : separator) + parts.join(separator);
}

export function resolveToolPaths<T extends ToolCallUpdate>(tool: T, cwd: string | undefined): T {
  if (!tool.content && !tool.locations) return tool;
  return {
    ...tool,
    ...(tool.content && { content: tool.content.map((item) =>
      item.type === "diff" ? { ...item, path: resolveAgentPath(item.path, cwd) } : item) }),
    ...(tool.locations && { locations: tool.locations.map((item) => ({ ...item, path: resolveAgentPath(item.path, cwd) })) }),
  };
}

const sizes = new WeakMap<TranscriptEntry, number>();

/** 項目保留的字元數。項目不可變，所以每個只算一次；串流時只有新的那一筆要算。 */
function entrySize(entry: TranscriptEntry): number {
  const known = sizes.get(entry);
  if (known !== undefined) return known;
  let size = 0;
  if (entry.kind === "tool") size = JSON.stringify(entry.tool).length;
  else if (entry.kind !== "subagent" && entry.kind !== "shell") {
    size = entry.text.length;
    if (entry.attachments.length) size += JSON.stringify(entry.attachments).length;
  }
  sizes.set(entry, size);
  return size;
}

export function transcriptSize(transcript: Transcript): number {
  return transcript.entries.reduce((sum, entry) => sum + entrySize(entry), 0);
}

function boundTranscript(transcript: Transcript): { transcript: Transcript; trimmed: boolean } {
  const capped = capImages(transcript.entries, SUBAGENT_SIZE_CAP);
  let size = 0;
  let start = capped.length;
  // 最新的一筆一定保留，它本身已有上限。
  while (start > 0 && capped.length - start < SUBAGENT_ENTRY_CAP) {
    const next = entrySize(capped[start - 1]);
    if (start < capped.length && size + next > SUBAGENT_SIZE_CAP) break;
    size += next;
    start--;
  }
  if (!start && capped === transcript.entries) return { transcript, trimmed: false };
  return { transcript: { ...transcript, entries: start ? capped.slice(start) : capped }, trimmed: start > 0 };
}

/** 還沒結束的工具與壓縮標成已取消或狀態不明，不再顯示成進行中。 */
function settle(transcript: Transcript, stale: "cancelled" | "unknown"): Transcript {
  let changed = false;
  const entries = transcript.entries.map((entry): TranscriptEntry => {
    if (entry.kind === "tool" && entry.tool.status !== "completed" && entry.tool.status !== "failed" && entry.stale !== stale) {
      changed = true;
      return { ...entry, stale };
    }
    if (entry.kind === "compaction" && entry.status === "in_progress" && !entry.stale) {
      changed = true;
      return { ...entry, stale: true };
    }
    return entry;
  });
  return changed ? { ...transcript, entries } : transcript;
}

/** 狀態恢復確認：清掉「不明」的標記。 */
function unsettle(transcript: Transcript): Transcript {
  if (!transcript.entries.some((entry) => entry.kind === "tool" && entry.stale === "unknown")) return transcript;
  return { ...transcript, entries: transcript.entries.map((entry) =>
    entry.kind === "tool" && entry.stale === "unknown" ? { ...entry, stale: undefined } : entry) };
}

function modelName(options: readonly ConfigOption[]): string | undefined {
  const option = options.find((item) => item.type === "select" && item.category === "model");
  if (option?.type !== "select") return;
  const choice = option.options.flatMap((item) => "options" in item ? item.options : [item])
    .find(({ value }) => value === option.currentValue);
  return truncateDisplayText(choice?.name ?? option.currentValue, TITLE_CAP);
}

function oneLine(value: string, max: number): string | undefined {
  return truncateDisplayText(value.replace(/\s+/g, " ").trim(), max) || undefined;
}

function patched<T, R>(previous: R | undefined, value: T | null | undefined, map: (value: T) => R | undefined): R | undefined {
  return value === undefined ? previous : value === null ? undefined : map(value);
}

/** 失去連線或換了行程：不再確認狀態、不能取消，已知的結果保留。 */
function disconnected(child: Subagent): Subagent {
  return {
    ...child, cancel: false, waiting: undefined, cancelling: undefined,
    state: child.state?.state === "idle" ? child.state : undefined,
    transcript: settle(child.transcript, "unknown"),
  };
}

export interface AnnounceResult {
  /** 第一次出現：要在親代的對話裡放卡片。 */
  isNew: boolean;
  /** 現在確定在工作（或等使用者）。 */
  active: boolean;
  /** 剛回報「已取消」：它待處理的請求要以取消回覆。 */
  cancelled: boolean;
}

export class SubagentTracker {
  tree: SubagentTree;
  private readonly onChange: () => void;
  private clock = 0;

  constructor(onChange: () => void, previous?: SubagentTree) {
    this.onChange = onChange;
    this.tree = { children: new Map([...previous?.children ?? []].map(([id, child]) => [id, { ...disconnected(child), archived: true }])) };
    for (const child of this.tree.children.values()) this.clock = Math.max(this.clock, child.touched);
  }

  /** 開始一個 root session：丟掉目前的 child；前一個行程留下的紀錄只在 `keepArchived` 時保留。 */
  reset(rootId: string | undefined, keepArchived: boolean): void {
    const kept = keepArchived ? [...this.tree.children].filter(([, child]) => child.archived) : [];
    this.commit({ rootId, children: new Map(kept) });
  }

  get(id: string): Subagent | undefined {
    return this.tree.children.get(id);
  }

  /** 這個 session id 是不是本 session 宣告過、仍有效的 child。 */
  owns(id: string): boolean {
    const child = this.get(id);
    return !!child && !child.archived;
  }

  get hasChildren(): boolean {
    return [...this.tree.children.values()].some((child) => !child.archived);
  }

  /**
   * `subagent_update`。親代必須是 root 或已宣告的 child；已登記的 child 不能換親代，所以也不可能成環。
   * `historical`：session/load 回應之前的重播，狀態與能力都不算數。不接受時回 undefined。
   */
  announce(parentId: string, update: SubagentUpdate, historical = false): AnnounceResult | undefined {
    const { rootId } = this.tree;
    const id = update.sessionId;
    if (rootId === undefined || id === rootId || id === parentId) return;
    const parent = parentId === rootId ? undefined : this.owns(parentId) ? this.get(parentId) : null;
    if (parent === null) return;
    const known = this.get(id);
    const existing = known?.archived ? undefined : known;
    if (existing && existing.parentId !== parentId) return;
    const depth = (parent?.depth ?? 0) + 1;
    if (depth > MAX_SUBAGENT_DEPTH) return;

    const children = new Map(this.tree.children);
    if (known?.archived) children.delete(id);
    if (!existing && !makeRoom(children, parentId)) return;
    const previous: Subagent = existing ?? { id, parentId, depth, cancel: false, transcript: createTranscript(), touched: 0 };
    const state = historical ? previous.state : patched(previous.state, update.state, (value) => value);
    const next: Subagent = {
      ...previous,
      title: patched(previous.title, update.title, (value) => oneLine(value, TITLE_CAP)),
      description: patched(previous.description, update.description, (value) => oneLine(value, DESCRIPTION_CAP)),
      cwd: patched(previous.cwd, update.cwd, (value) => value),
      cancel: historical ? previous.cancel : patched(previous.cancel, update.capabilities, (value) => value.cancel) ?? false,
      state,
      cancelling: !historical && update.state !== undefined ? undefined : previous.cancelling,
      touched: ++this.clock,
    };
    const reported = !historical && update.state !== undefined;
    const cancelled = reported && state?.state === "idle" && state.stopReason === "cancelled";
    const active = state?.state === "running" || state?.state === "requires_action";
    children.set(id, !reported ? next : {
      ...next,
      transcript: cancelled ? settle(next.transcript, "cancelled")
        : active ? unsettle(next.transcript)
          : state?.state === "idle" ? next.transcript : settle(next.transcript, "unknown"),
    });
    this.commit({ rootId, children });
    return { isNew: !existing, active: !historical && active, cancelled };
  }

  /**
   * child 自己的 `session/update`。用量、計畫、標題都只留在它自己身上。
   * 工具更新時回傳合併後的工具呼叫（路徑已依 child 的 cwd 轉成絕對路徑）。
   */
  apply(id: string, update: SessionUpdate, options: { rootCwd?: string; revision?: number; historical?: boolean } = {}): Readonly<ToolCall> | undefined {
    const child = this.get(id);
    if (!child || child.archived) return;
    let { transcript, model } = child;
    switch (update.sessionUpdate) {
      case "available_commands_update":
      case "current_mode_update":
      case "notice":
        // 不能對 child 下指令，所以它的指令與模式沒有用處；通知由呼叫端處理。
        return;
      case "config_option_update":
        if (options.historical) return;
        model = modelName(update.configOptions);
        break;
      case "plan":
        transcript = { ...transcript, plan: update.entries.slice(0, PLAN_CAP).map((entry) => ({ ...entry, content: truncateDisplayText(entry.content, TITLE_CAP) })) };
        break;
      case "session_info_update":
        transcript = applyUpdate(transcript, { ...update, title: update.title && (oneLine(update.title, TITLE_CAP) ?? null) });
        break;
      case "tool_call":
      case "tool_call_update":
        transcript = applyUpdate(transcript, resolveToolPaths(update, this.cwd(id, options.rootCwd)));
        break;
      default:
        transcript = applyUpdate(transcript, update);
    }
    const last = transcript.entries[transcript.entries.length - 1];
    if (last && last.revision === undefined) {
      // 新項目一定在最後；重播的歷史記 0，不會被算進任何一輪。
      const revision = options.historical ? 0 : options.revision ?? 0;
      transcript = { ...transcript, entries: [...transcript.entries.slice(0, -1), { ...last, revision }] };
    }
    const bounded = boundTranscript(transcript);
    const children = new Map(this.tree.children);
    children.set(id, {
      ...child, model, transcript: bounded.transcript, touched: ++this.clock,
      ...(bounded.trimmed && { trimmed: true }),
    });
    enforceTotal(children, id);
    this.commit({ ...this.tree, children });
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
    return this.tool(id, update.toolCallId);
  }

  tool(id: string, toolCallId: string): Readonly<ToolCall> | undefined {
    const entry = this.get(id)?.transcript.entries.find((item) => item.kind === "tool" && item.tool.toolCallId === toolCallId);
    return entry?.kind === "tool" ? entry.tool : undefined;
  }

  /** 有效的工作目錄：自己沒有就往上找，最後是 root 的。 */
  cwd(id: string, rootCwd?: string): string | undefined {
    for (let child = this.get(id); child; child = this.get(child.parentId)) {
      if (child.cwd !== undefined) return child.cwd;
    }
    return rootCwd;
  }

  /** 標記使用者要求取消；不能取消時回 false，呼叫端不可送出 session/cancel。 */
  requestCancel(id: string): boolean {
    const child = this.get(id);
    if (!child || child.archived || !child.cancel || child.cancelling || !isSubagentActive(child)) return false;
    this.replace({ ...child, cancelling: true, transcript: settle(child.transcript, "cancelled") });
    return true;
  }

  /** 目前有審批或提問在等使用者的 child。每次狀態同步都會呼叫，沒有變動時不發佈。 */
  setWaiting(ids: ReadonlySet<string>): void {
    let children: Map<string, Subagent> | undefined;
    for (const [id, child] of this.tree.children) {
      const waiting = !child.archived && ids.has(id);
      if (waiting === !!child.waiting) continue;
      children ??= new Map(this.tree.children);
      children.set(id, { ...child, waiting: waiting || undefined });
    }
    if (children) this.commit({ ...this.tree, children });
  }

  /** 轉接器行程結束：不能再把任何 child 顯示成執行中，也不推測它的結果。 */
  disconnect(): void {
    if (!this.tree.children.size) return;
    this.commit({ ...this.tree, children: new Map([...this.tree.children].map(([id, child]) => [id, disconnected(child)])) });
  }

  private replace(child: Subagent): void {
    this.commit({ ...this.tree, children: new Map(this.tree.children).set(child.id, child) });
  }

  private commit(tree: SubagentTree): void {
    this.tree = tree;
    this.onChange();
  }
}

/** 騰出一個登記名額：移除最久沒活動、已停下、底下也沒有其他 child 的；騰不出來就拒絕新的。 */
function makeRoom(children: Map<string, Subagent>, keepId: string): boolean {
  while (children.size >= MAX_SUBAGENTS) {
    const parents = new Set([...children.values()].map((child) => child.parentId));
    let oldest: Subagent | undefined;
    for (const child of children.values()) {
      if (child.id === keepId || parents.has(child.id) || isSubagentActive(child)) continue;
      if (!oldest || child.touched < oldest.touched) oldest = child;
    }
    if (!oldest) return false;
    children.delete(oldest.id);
  }
  return true;
}

/** 紀錄總量超過上限時清空別的 child：先清已停下的，再清執行中的，各依最久沒活動排序。 */
function enforceTotal(children: Map<string, Subagent>, currentId: string): void {
  let total = 0;
  for (const child of children.values()) total += transcriptSize(child.transcript);
  if (total <= SUBAGENT_TOTAL_CAP) return;
  const order = [...children.values()].filter((child) => child.id !== currentId && child.transcript.entries.length > 0)
    .sort((a, b) => Number(isSubagentActive(a)) - Number(isSubagentActive(b)) || a.touched - b.touched);
  for (const child of order) {
    if (total <= SUBAGENT_TOTAL_CAP) return;
    // 巢狀子 agent 的卡片不佔空間，留著才找得到底下的紀錄。
    const entries = child.transcript.entries.filter((entry) => entry.kind === "subagent");
    total -= transcriptSize(child.transcript);
    children.set(child.id, { ...child, trimmed: true, transcript: { ...child.transcript, entries } });
  }
}

/**
 * 「上一輪」審閱用：把本輪各 child 的工具呼叫接在它的卡片後面。卡片在更早的回合（同一個 child
 * 再次派工）時接在最後一則使用者訊息之後。
 */
export function withSubagentTools(entries: readonly TranscriptEntry[], tree: SubagentTree | undefined, revision: number): readonly TranscriptEntry[] {
  if (!tree?.children.size) return entries;
  const used = new Set<string>();
  const toolsOf = (id: string): TranscriptEntry[] => {
    const child = tree.children.get(id);
    if (!child || child.archived || used.has(id)) return [];
    used.add(id);
    return child.transcript.entries.flatMap((entry) =>
      entry.kind === "subagent" ? toolsOf(entry.childId) : entry.kind === "tool" && entry.revision === revision ? [entry] : []);
  };
  let start = 0;
  entries.forEach((entry, index) => { if (entry.kind === "user") start = index + 1; });
  const tail = entries.slice(start).flatMap((entry) => entry.kind === "subagent" ? [entry, ...toolsOf(entry.childId)] : [entry]);
  const rest = [...tree.children.keys()].flatMap(toolsOf);
  return [...entries.slice(0, start), ...rest, ...tail];
}

export type SubagentActivity = { kind: "tool"; tool: Readonly<ToolCall> } | { kind: "text"; text: string };

/** 收合時顯示的最後動作。 */
export function lastSubagentActivity(transcript: Transcript): SubagentActivity | undefined {
  for (let i = transcript.entries.length - 1; i >= 0; i--) {
    const entry = transcript.entries[i];
    if (entry.kind === "tool") return { kind: "tool", tool: entry.tool };
    if (entry.kind !== "agent" && entry.kind !== "sessionMessage") continue;
    // 串流時每一格都會算，只看尾端。
    const text = entry.text.slice(-400).split("\n").map((line) => line.trim()).filter(Boolean).pop();
    if (text) return { kind: "text", text: truncateDisplayText(text, TITLE_CAP) };
  }
}
