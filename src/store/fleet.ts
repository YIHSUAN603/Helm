// Toolbar 艦隊狀態列的純函式：agent 狀態分類、「跳到下一個」輪替，以及
// 所有狀態燈共用的 CSS class。
// 無 React/Zustand 依賴，node 測試可直接載入（tests/fleet.test.ts）。
import type { AgentState } from "../agents/types";

/** chip 的狀態分類：thinking/tool 合併為 busy，其餘一對一。 */
export type FleetState = "busy" | "waiting" | "error" | "done";

/** 讀狀態所需的最小 session 形狀（Session / SidebarSession 都符合）。 */
export interface FleetSessionLike {
  agentState?: AgentState;
  /** done 已經被使用者看過（見 doneSeen.ts）。 */
  doneSeen?: boolean;
}

export function fleetStateOf(agentState?: AgentState): FleetState | undefined {
  if (agentState === undefined) return undefined;
  return agentState === "thinking" || agentState === "tool" ? "busy" : agentState;
}

/**
 * 以 session 為單位的分類：看過的 done 不再算 done —— 它已經不需要使用者
 * 注意，等同閒置。fleet chip、跳轉與 Space 導覽都走這一個定義。
 */
export function fleetStateOfSession(s: FleetSessionLike): FleetState | undefined {
  if (s.agentState === "done" && s.doneSeen) return undefined;
  return fleetStateOf(s.agentState);
}

/**
 * 單一 session 的狀態燈 class：agent 狀態優先，否則活動狀態。看過的 done 降為
 * agent-idle（灰），讓綠燈只代表「做完了、你還沒看」。
 */
export function statusDotClass(
  s: FleetSessionLike & { status: string },
): string {
  if (s.agentState === "done" && s.doneSeen) return "agent-idle";
  return s.agentState ? `agent-${s.agentState}` : s.status;
}

/**
 * 以 orderedIds（sidebar 視覺順序）輪替：回傳 activeId 之後下一個處於該狀態的
 * id（環繞）；activeId 不在候選中則回第一個；沒有候選回 undefined。
 */
export function nextIdInState(
  orderedIds: string[],
  stateOf: (id: string) => FleetState | undefined,
  activeId: string | null,
  state: FleetState,
): string | undefined {
  const candidates = orderedIds.filter((id) => stateOf(id) === state);
  if (candidates.length === 0) return undefined;
  const idx = candidates.indexOf(activeId ?? "");
  return candidates[(idx + 1) % candidates.length];
}
