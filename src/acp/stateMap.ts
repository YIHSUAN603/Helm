import type { AgentState } from "../agents/types.ts";
import type { PromptResult, SessionUpdate } from "./types.ts";

export interface TurnState {
  readonly phase: "idle" | "running" | "done" | "error" | "interrupted";
  readonly activeTools: ReadonlySet<string>;
  readonly permissions: ReadonlySet<string | number>;
  readonly errorMessage?: string;
}

export type TurnEvent =
  | { type: "prompt-sent" }
  | { type: "update"; update: SessionUpdate }
  | { type: "permission-requested" | "permission-resolved"; id: string | number }
  | { type: "prompt-finished"; stopReason: PromptResult["stopReason"] }
  | { type: "prompt-failed"; message: string }
  | { type: "process-exited" };

function emptyTurn(phase: TurnState["phase"]): TurnState {
  return { phase, activeTools: new Set(), permissions: new Set() };
}

export const initialTurnState = emptyTurn("idle");

export function shouldMarkInterrupted(state: TurnState): boolean {
  return state.phase === "running";
}

export function reduceTurn(state: TurnState, event: TurnEvent): TurnState {
  switch (event.type) {
    case "prompt-sent":
      return emptyTurn("running");
    case "update": {
      const { update } = event;
      if (state.phase !== "running") return state;
      if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return state;
      const status = update.status ?? (update.sessionUpdate === "tool_call" ? "pending" : undefined);
      if (status === undefined) return state;
      const activeTools = new Set(state.activeTools);
      if (status === "pending" || status === "in_progress") activeTools.add(update.toolCallId);
      else activeTools.delete(update.toolCallId);
      return { ...state, activeTools };
    }
    case "permission-requested":
      return { ...state, permissions: new Set([...state.permissions, event.id]) };
    case "permission-resolved": {
      const permissions = new Set(state.permissions);
      permissions.delete(event.id);
      return { ...state, permissions };
    }
    case "prompt-finished":
      if (state.phase === "interrupted") return state;
      switch (event.stopReason) {
        case "end_turn":
          return emptyTurn("done");
        case "cancelled":
          return emptyTurn("idle");
        case "refusal":
          return { ...emptyTurn("error"), errorMessage: "The agent refused the prompt." };
        case "max_tokens":
          return { ...emptyTurn("error"), errorMessage: "The agent reached its token limit." };
        case "max_turn_requests":
          return { ...emptyTurn("error"), errorMessage: "The agent reached its turn request limit." };
        default:
          return { ...emptyTurn("error"), errorMessage: "The agent returned an unknown stop reason." };
      }
    case "prompt-failed":
      if (state.phase === "interrupted") return state;
      return { ...emptyTurn("error"), errorMessage: event.message };
    case "process-exited":
      if (state.phase === "interrupted") return state;
      return emptyTurn(shouldMarkInterrupted(state) ? "interrupted" : "idle");
  }
}

/** `working`：回合已正常結束，但 agent 還在等 worker 或自己接著做（見 runtime 的 isWorking）。 */
export function deriveAcpAgentState(state: TurnState, working = false): AgentState | undefined {
  if (state.permissions.size > 0) return "waiting";
  switch (state.phase) {
    case "running":
      return state.activeTools.size > 0 ? "tool" : "thinking";
    case "done":
      return working ? "thinking" : "done";
    case "error":
      return "error";
    default:
      return undefined;
  }
}
