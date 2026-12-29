// helm-ctl 的授權判斷（docs/scripting-design.md §4.4、§5）。純函式，node 測試。
//
// 三個等級：
// - 唯讀（list / get / wait / workspaces）：永遠允許 —— 總開關 ctlEnabled 只決定
//   新開的 PTY 拿不拿得到 token，拿到 token 的就能讀。
// - 控制（new / split / send / keys / rename / focus / close）：ctlAllowControl。
// - 審批（approve / reject）：ctlAllowApproval。
// 另外，讀取終端機內容（read、wait --output）要過 authorizeOutput：ctlAllowRead，而且
// 只限自己的子孫或以 `new --shared` 開出的終端機。
// 這些開關都在「收到請求時」才讀設定，所以改了立即生效。
//
// 另外一條不受設定影響的規則 self_influence：腳本不能透過 Helm 替自己所屬的
// agent 按 Approve（見 influence.ts）。
//
// send 對「正在等回答」（waiting）的 target 視同審批：對審批選單送一個 Enter 就
// 選中了預設選項（Claude Code 是 Yes；keys 還能用方向鍵選任何一項），只看控制開關的話，關掉審批開關也擋不住
// 腳本替 agent 按 Approve。所以這時 send 同時要求審批開關，並套用審批的
// self_influence 規則。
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
  keys: "control",
  read: "read",
  rename: "control",
  focus: "control",
  close: "control",
  approve: "approval",
  reject: "approval",
};

export interface CtlPermissions {
  ctlAllowControl: boolean;
  ctlAllowApproval: boolean;
  ctlAllowRead: boolean;
}

/** 授權需要知道的 target 資訊；沒有 target 的指令傳 null。 */
export interface AuthTarget {
  id: string;
  /** 有偵測到 agent 才擋 send：對純 shell 送指令不會讓任何 agent 替自己按核准。 */
  agentId: string | null;
  /** target 正在等回答（agentState === "waiting"）：此時 send 等同回應審批。 */
  waiting: boolean;
}

const APPROVALS_OFF =
  'Script approvals are off. Turn on "Allow scripts to answer approvals" in Settings > Agent integrations > Script control';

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
    return { code: "disabled", message: APPROVALS_OFF };
  }
  if (!target) return null;
  const types = cmd === "send" || cmd === "keys";
  // 對正在等回答的 session 輸入 = 回答它（見檔頭）。
  const answers = types && target.waiting;
  if (answers && !permissions.ctlAllowApproval) {
    return {
      code: "disabled",
      message: `The target is waiting for an answer, and sending input would answer it. ${APPROVALS_OFF}`,
    };
  }
  if ((level === "approval" || answers) && isSelfInfluenced(influence, callerId, target.id)) {
    return {
      code: "self_influence",
      message: "Cannot answer approvals for yourself or for a session that has influenced the caller",
    };
  }
  if (types && target.agentId !== null && isSelfInfluenced(influence, callerId, target.id)) {
    return {
      code: "self_influence",
      message: "Cannot send input to yourself or to a session running an agent that has influenced the caller",
    };
  }
  return null;
}

/**
 * 讀取終端機內容（read、wait --output）的授權。allowed：target 是呼叫者的子孫或 shared；
 * target 已關閉時沒有內容可讀，傳 true。wait --output 只回有沒有出現，但可以一再試探
 * 而拼出內容，所以規則與 read 相同。
 */
export function authorizeOutput(allowed: boolean, permissions: Pick<CtlPermissions, "ctlAllowRead">): CtlFailure | null {
  if (!permissions.ctlAllowRead) {
    return {
      code: "disabled",
      message:
        'Reading terminal output is off. Turn on "Allow scripts to read terminal output" in Settings > Agent integrations > Script control',
    };
  }
  if (!allowed) {
    return {
      code: "not_descendant",
      message: "Can only read sessions created by the caller, or sessions opened with new --shared",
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
