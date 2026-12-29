// 側欄「這個狀態多久了」的純函式與共用計時器。
// 無 React/Zustand 依賴，node 測試可直接載入（tests/state-elapsed.test.ts）。
import type { AgentState } from "../agents/types";
import type { Session } from "./sessions";
import { fleetStateOf } from "./fleet.ts";
import { elapsedParts } from "./sessionBrief.ts";

export interface ElapsedSource {
  agentState?: AgentState;
  stateSince?: number;
}

/**
 * 計時起點：只有忙碌與等待需要計時。`stateSince` 在 thinking／tool 互換時會
 * 重設，忙碌中要沿用前一次的起點（`prev`），否則顯示的是「上次切換多久了」。
 * 起點只記在記憶體裡，不持久化。
 */
export function elapsedSince(
  next: ElapsedSource,
  prev?: { agentState?: AgentState; since?: number },
): number | undefined {
  const state = fleetStateOf(next.agentState);
  if (state === "waiting") return next.stateSince;
  if (state !== "busy") return undefined;
  return fleetStateOf(prev?.agentState) === "busy" && prev?.since !== undefined
    ? prev.since
    : next.stateSince;
}

/** 狀態名稱的 i18n key，列與摘要卡共用。看過的 done 和燈號一樣當成閒置。 */
export function stateLabelKey(s: {
  agentState?: AgentState;
  status: Session["status"];
  doneSeen?: boolean;
  pendingApproval?: string;
}) {
  if (s.agentState === "waiting") {
    return s.pendingApproval ? "sidebar.spaceApproval" : "sidebar.spaceReply";
  }
  const state = s.agentState === "done" && s.doneSeen ? "idle" : s.agentState ?? s.status;
  return `sidebar.state.${state}` as const;
}

/** 精簡寫法（3m、2h、1d）；未滿一分鐘不顯示。 */
export function elapsedLabel(since: number, now: number): string | undefined {
  const { unit, n } = elapsedParts(now - since);
  return unit === "s" ? undefined : `${n}${unit}`;
}

/** 所有訂閱者共用一個 interval，第一個訂閱時啟動、最後一個退訂時停止。 */
export function createTicker(intervalMs: number, clock: () => number = Date.now) {
  const listeners = new Set<() => void>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let now = clock();
  return {
    now: () => now,
    subscribe(listener: () => void): () => void {
      // 新訂閱者會帶動 `now` 前進；一併通知既有的，列與摘要卡才不會差一分鐘。
      now = clock();
      listeners.forEach((l) => l());
      listeners.add(listener);
      timer ??= setInterval(() => {
        now = clock();
        listeners.forEach((l) => l());
      }, intervalMs);
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        clearInterval(timer);
        timer = undefined;
      };
    },
  };
}
