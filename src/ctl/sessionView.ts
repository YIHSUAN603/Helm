// helm-ctl 對外公開的 session 欄位（docs/scripting-design.md §4.2、§11.4）。
//
// **白名單**：輸出物件逐欄重建，絕不展開（spread）Session。任何 session 裡的程式
// 都能呼叫 `list`，所以這裡輸出的東西等於公開給所有 pane：
// - env：workspace recipe 可能放了密鑰。
// - note / goal / lastReply：使用者寫的備註、agent 的回覆內容，可能含其他專案的
//   程式碼或機密（理由同 §9 不做 capture-pane）。
// - changedFiles：同上。
// Session 之後加了新欄位，也不會因為忘了改這裡就自動外洩。
//
// 純函式，node 測試。
import type { AgentState, PromptKind } from "../agents/types";
import type { FirstMessageState } from "./firstMessage";

export interface PublicSession {
  id: string;
  kind: "pty" | "acp";
  /** helm-ctl 建立時給的穩定名稱（§12.3 ①）；沒有時為 null。 */
  name: string | null;
  /** 用 new／split 建立它的 session id（§12.3 ③）；不是腳本開的為 null。 */
  spawnedBy: string | null;
  /** `new --prompt` 的第一句狀態（§12.3 ②）；沒給 --prompt 時為 null。 */
  firstMessage: FirstMessageState | null;
  title: string;
  active: boolean;
  restored: boolean;
  /** 以 `new --shared` 開出：其他 session 也能讀它的輸出。 */
  shared: boolean;
  /** 程式是否已結束（窗格還在）；exitCode 不明時為 null。 */
  exited: boolean;
  exitCode: number | null;
  workspace: { id: string; name: string };
  cwd: string | null;
  agent: { id: string; label: string } | null;
  state: AgentState | null;
  stateSince: number | null;
  stateSeq: number;
  stalled: boolean;
  /** ACP 上一輪以錯誤結束的原因（例如額度用盡）；沒有錯誤或不是 ACP 時為 null。 */
  error: string | null;
  prompt: { kind: PromptKind; text: string; seq: number } | null;
  usage: {
    cost: number | null;
    tokensIn: number | null;
    tokensOut: number | null;
    contextLeftPercent: number | null;
  };
}

/** toPublicSession 讀得到的欄位（結構型別：store 的 Session 可直接傳進來）。 */
export interface ViewableSession {
  id: string;
  kind?: PublicSession["kind"];
  title: string;
  status?: string;
  workspaceId: string;
  cwd?: string;
  restored?: boolean;
  agentId: string | null;
  agentLabel?: string;
  agentState?: AgentState;
  stateSince?: number;
  stalled?: boolean;
  pendingApproval?: string;
  pendingPrompt?: { kind: "question" | "plan"; text: string };
  cost?: number;
  tokensIn?: number;
  tokensOut?: number;
  contextLeftPercent?: number;
}

export interface ViewContext {
  activeId: string | null;
  workspaces: readonly { id: string; name: string }[];
  /** 執行期記帳（見 ctl/runtime.ts），不在 Session 上；name／spawnedBy 也是。 */
  stateSeq: number;
  promptSeq: number;
  name: string | null;
  spawnedBy: string | null;
  firstMessage: FirstMessageState | null;
  error: string | null;
  shared: boolean;
  exitCode: number | null;
}

/**
 * 目前待回應的提示；只有 waiting 時才算。pendingApproval 與 pendingPrompt 在
 * setAgentState 裡互斥，approval 優先只是保險。
 */
export function currentPrompt(
  s: Pick<ViewableSession, "agentState" | "pendingApproval" | "pendingPrompt">,
): { kind: PromptKind; text: string } | null {
  if (s.agentState !== "waiting") return null;
  if (s.pendingApproval) return { kind: "approval", text: s.pendingApproval };
  if (s.pendingPrompt) return { kind: s.pendingPrompt.kind, text: s.pendingPrompt.text };
  return null;
}

function numOrNull(v: number | undefined): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function toPublicSession(s: ViewableSession, ctx: ViewContext): PublicSession {
  const ws = ctx.workspaces.find((w) => w.id === s.workspaceId);
  const prompt = currentPrompt(s);
  return {
    id: s.id,
    kind: s.kind ?? "pty",
    name: ctx.name,
    spawnedBy: ctx.spawnedBy,
    firstMessage: ctx.firstMessage,
    title: s.title,
    active: ctx.activeId === s.id,
    restored: s.restored === true,
    shared: ctx.shared,
    exited: s.status === "exited",
    exitCode: ctx.exitCode,
    // workspace 理論上一定找得到（刪 workspace 會連帶關 session）；找不到時用 id
    // 當名稱，總比讓腳本拿到 undefined 好。
    workspace: { id: s.workspaceId, name: ws?.name ?? s.workspaceId },
    cwd: s.cwd || null,
    agent: s.agentId ? { id: s.agentId, label: s.agentLabel ?? s.agentId } : null,
    state: s.agentState ?? null,
    stateSince: numOrNull(s.stateSince),
    stateSeq: ctx.stateSeq,
    stalled: s.stalled === true,
    error: ctx.error,
    prompt: prompt ? { kind: prompt.kind, text: prompt.text, seq: ctx.promptSeq } : null,
    usage: {
      cost: numOrNull(s.cost),
      tokensIn: numOrNull(s.tokensIn),
      tokensOut: numOrNull(s.tokensOut),
      contextLeftPercent: numOrNull(s.contextLeftPercent),
    },
  };
}
