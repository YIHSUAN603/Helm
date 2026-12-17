// helm-ctl 的授權判斷（docs/scripting-design.md §4.4、§5）。純函式，node 測試。
//
// 三個等級：
// - 唯讀（list / get / wait / workspaces）：永遠允許 —— 總開關 ctlEnabled 只決定
//   新開的 PTY 拿不拿得到 token，拿到 token 的就能讀。
// - 控制（new / split / send / rename / focus / close）：ctlAllowControl。
// - 審批（approve / reject）：ctlAllowApproval。
// 後兩者在「收到請求時」才讀設定，所以改了立即生效。
//
// 另外一條不受設定影響的規則 self_influence：腳本不能透過 Helm 替自己所屬的
// agent 按 Approve（見 influence.ts）。
import type { CtlCommand, CtlFailure } from "./protocol.ts";
import { isSelfInfluenced, type InfluenceMap } from "./influence.ts";

export type CtlLevel = "read" | "control" | "approval";

export const COMMAND_LEVELS: Record<CtlCommand, CtlLevel> = {
  list: "read",
  get: "read",
  workspaces: "read",
  wait: "read",
  new: "control",
  split: "control",
  send: "control",
  rename: "control",
  focus: "control",
  close: "control",
  approve: "approval",
  reject: "approval",
};

export interface CtlPermissions {
  ctlAllowControl: boolean;
  ctlAllowApproval: boolean;
}

/** 授權需要知道的 target 資訊；沒有 target 的指令傳 null。 */
export interface AuthTarget {
  id: string;
  /** 有偵測到 agent 才擋 send：對純 shell 送指令不會讓任何 agent 替自己按核准。 */
  agentId: string | null;
}

/** 允許時回 null；拒絕時回失敗原因。 */
export function authorize(
  cmd: CtlCommand,
  callerId: string,
  target: AuthTarget | null,
  permissions: CtlPermissions,
  influence: InfluenceMap,
): CtlFailure | null {
  const level = COMMAND_LEVELS[cmd];
  if (level === "control" && !permissions.ctlAllowControl) {
    return {
      code: "disabled",
      message:
        'Script control is off. Turn on "Allow scripts to control sessions" in Settings > Agent integrations > Script control',
    };
  }
  if (level === "approval" && !permissions.ctlAllowApproval) {
    return {
      code: "disabled",
      message:
        'Script approvals are off. Turn on "Allow scripts to answer approvals" in Settings > Agent integrations > Script control',
    };
  }
  if (!target) return null;
  if (level === "approval" && isSelfInfluenced(influence, callerId, target.id)) {
    return {
      code: "self_influence",
      message: "Cannot answer approvals for yourself or for a session that has influenced the caller",
    };
  }
  if (cmd === "send" && target.agentId !== null && isSelfInfluenced(influence, callerId, target.id)) {
    return {
      code: "self_influence",
      message: "Cannot send text to yourself or to a session running an agent that has influenced the caller",
    };
  }
  return null;
}

/** approve / reject 執行前的狀態檢查需要的欄位。 */
export interface ApprovalState {
  agentState?: string;
  pendingApproval?: string;
}

/**
 * approve / reject 的前置條件，全部不符就回錯誤，不「盡量試試看」：
 * - 不在 waiting → no_approval。
 * - waiting 但不是工具審批（question / plan）→ not_approval：一鍵回應會直接選中
 *   第一個選項，理由同 ApprovalPanel 不給這兩種 Approve 按鈕。
 * - 帶了 seq 但提示已經換了 → stale。
 */
export function checkApprovalState(
  s: ApprovalState,
  seq: number | undefined,
  currentSeq: number,
): CtlFailure | null {
  if (s.agentState !== "waiting") {
    return { code: "no_approval", message: "This session has no pending approval" };
  }
  if (!s.pendingApproval) {
    return {
      code: "not_approval",
      message: "The current prompt is not a tool approval (question or plan); answer it in Helm",
    };
  }
  if (seq !== undefined && seq !== currentSeq) {
    return {
      code: "stale",
      message: `The prompt has changed (you saw #${seq}, current is #${currentSeq}); read it again`,
    };
  }
  return null;
}
