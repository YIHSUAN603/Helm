// ACP pane 的 worker 列：agent 內的 subagent 與透過 helm-ctl 開出的 session。純函式，node 測試。
import type { Session } from "../store/sessions.ts";
import { childrenOf } from "../ctl/lineage.ts";
import { fleetStateOf, statusDotClass } from "../store/fleet.ts";
import { cleanAcpText, truncateDisplayText } from "./decode.ts";
import { isSubagent, isToolOpen, type ToolEntry, type Transcript } from "./transcript.ts";
import type { ToolCall } from "./types.ts";

export type WaitingTool = Pick<ToolCall, "toolCallId" | "parentToolUseId">;
export type WorkerGroup = "waiting" | "failed" | "running" | "other";

export interface SubagentWorker {
  id: string;
  /** agent 沒給標題時是 undefined。 */
  title?: string;
  status: "waiting" | "running" | "background" | "completed" | "failed";
  group: WorkerGroup;
  /** 目前或最後一個工具的標題。 */
  activity?: string;
  startedAt?: number;
  endedAt?: number;
}

export interface SessionWorker {
  id: string;
  title: string;
  group: WorkerGroup;
  dotClass: string;
  since?: number;
  prompt?: string;
}

const LINE_MAX = 200;
/** 需要使用者處理的排前面。 */
export const GROUP_ORDER: readonly WorkerGroup[] = ["waiting", "failed", "running", "other"];

function firstLine(text: string): string {
  const line = cleanAcpText(text).split("\n").find((part) => part.trim()) ?? "";
  return truncateDisplayText(line.trim(), LINE_MAX);
}

function byGroup<T extends { group: WorkerGroup }>(workers: T[]): T[] {
  return workers.sort((a, b) => GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group));
}

function subagentStatus(entry: ToolEntry, waiting: readonly WaitingTool[]): SubagentWorker["status"] {
  const ids = new Set([entry.tool.toolCallId]);
  for (const child of entry.children ?? []) if (child.kind === "tool") ids.add(child.tool.toolCallId);
  if (waiting.some((tool) => ids.has(tool.toolCallId) || (!!tool.parentToolUseId && ids.has(tool.parentToolUseId)))) {
    return "waiting";
  }
  if (isToolOpen(entry.tool)) return "running";
  if (entry.tool.status === "failed") return "failed";
  return entry.tool.background ? "background" : "completed";
}

/** 本輪有活動或正在等待核准的 subagent；只在回合進行中呼叫才有意義。 */
export function turnSubagents(
  { entries, liveSubagents = [] }: Pick<Transcript, "entries" | "liveSubagents">,
  waiting: readonly WaitingTool[] = [],
): SubagentWorker[] {
  return byGroup(entries.filter(isSubagent).flatMap((entry): SubagentWorker[] => {
    if (entry.archived) return [];
    const { toolCallId, title } = entry.tool;
    const status = subagentStatus(entry, waiting);
    if (status !== "waiting" && !liveSubagents.includes(toolCallId)) return [];
    const tools = (entry.children ?? []).flatMap((child) => child.kind === "tool" ? [child.tool] : []).reverse();
    const activity = tools.find(isToolOpen) ?? tools[0];
    return [{
      id: toolCallId,
      title: title === toolCallId ? undefined : firstLine(title) || undefined,
      status,
      group: status === "waiting" || status === "failed" ? status : status === "running" || status === "background" ? "running" : "other",
      activity: activity && firstLine(activity.title),
      startedAt: entry.startedAt,
      endedAt: entry.endedAt,
    }];
  }));
}

type WorkerSession = Pick<Session,
  "id" | "title" | "status" | "agentState" | "doneSeen" | "stateSince" | "pendingPrompt" | "pendingApproval">;

/** 這個 pane 用 helm-ctl 直接開出、還活著的 session。 */
export function sessionWorkers(
  sessions: readonly WorkerSession[],
  spawnedBy: ReadonlyMap<string, string>,
  parent: string,
  nameOf: (id: string) => string | null,
): SessionWorker[] {
  const children = new Set(childrenOf(spawnedBy, sessions.map(({ id }) => id), parent));
  return byGroup(sessions.filter(({ id }) => children.has(id)).map((session): SessionWorker => {
    // 沒有 agent 狀態的 shell 以活動狀態分組，和 statusDotClass 一致。
    const state = fleetStateOf(session.agentState) ?? (session.status === "busy" ? "busy" : undefined);
    const prompt = session.pendingPrompt?.text ?? session.pendingApproval;
    return {
      id: session.id,
      title: firstLine(nameOf(session.id) ?? session.title),
      group: state === "waiting" ? "waiting" : state === "error" ? "failed" : state === "busy" ? "running" : "other",
      dotClass: statusDotClass(session),
      since: session.agentState && session.stateSince,
      prompt: state === "waiting" && prompt ? firstLine(prompt) : undefined,
    };
  }));
}
