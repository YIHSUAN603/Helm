// helm-ctl 授權（等級 × 設定 × self_influence，§4.4、§5）的純函式測試。
// 執行：node --experimental-strip-types tests/ctl-authorize.test.ts
import assert from "node:assert";
import { COMMAND_LEVELS, authorize, checkApprovalState } from "../src/ctl/authorize.ts";
import { withSendInfluence, withSpawnInfluence, type InfluenceMap } from "../src/ctl/influence.ts";
import type { CtlCommand } from "../src/ctl/protocol.ts";

let passed = 0;
function check(name: string, cond: boolean) {
  assert.ok(cond, `FAIL: ${name}`);
  passed++;
  console.log(`  ok - ${name}`);
}

const allOn = { ctlAllowControl: true, ctlAllowApproval: true, ctlAllowRead: true };
const allOff = { ctlAllowControl: false, ctlAllowApproval: false, ctlAllowRead: false };
const none: InfluenceMap = new Map();
const agentTarget = { id: "T", agentId: "claude-code" };
const shellTarget = { id: "T", agentId: null };

function code(
  cmd: CtlCommand,
  perms = allOn,
  target: { id: string; agentId: string | null; waiting?: boolean } | null = agentTarget,
  influence: InfluenceMap = none,
  caller = "C",
): string | null {
  const t = target ? { waiting: false, ...target } : null;
  return authorize(cmd, caller, t, perms, influence)?.code ?? null;
}

// 等級
const reads: CtlCommand[] = ["list", "get", "wait", "workspaces", "read"];
const controls: CtlCommand[] = ["new", "split", "send", "keys", "rename", "focus", "close"];
const approvals: CtlCommand[] = ["approve", "reject"];
check("唯讀指令等級", reads.every((c) => COMMAND_LEVELS[c] === "read"));
check("控制指令等級", controls.every((c) => COMMAND_LEVELS[c] === "control"));
check("審批指令等級", approvals.every((c) => COMMAND_LEVELS[c] === "approval"));

// 設定
check("唯讀指令在開關全關時仍允許", reads.every((c) => code(c, allOff) === null));
check("控制指令：開關關閉 → disabled", controls.every((c) => code(c, allOff) === "disabled"));
check("審批指令：開關關閉 → disabled", approvals.every((c) => code(c, allOff) === "disabled"));
check(
  "只開控制：審批仍 disabled",
  code("approve", { ctlAllowControl: true, ctlAllowApproval: false, ctlAllowRead: false }) === "disabled",
);
check(
  "只開審批：控制仍 disabled",
  code("send", { ctlAllowControl: false, ctlAllowApproval: true, ctlAllowRead: true }) === "disabled",
);
check("disabled 訊息指出是哪個開關", (() => {
  const c = authorize("send", "C", agentTarget, allOff, none);
  const a = authorize("approve", "C", agentTarget, allOff, none);
  return (
    !!c?.message.includes("Allow scripts to control sessions") &&
    !!a?.message.includes("Allow scripts to answer approvals")
  );
})());
check("開關全開、沒有影響關係 → 允許", [...controls, ...approvals].every((c) => code(c) === null));

// self_influence：審批
check("核准自己 → self_influence", code("approve", allOn, { id: "C", agentId: "x" }) === "self_influence");
check("拒絕自己 → self_influence", code("reject", allOn, { id: "C", agentId: "x" }) === "self_influence");
const parentMade = withSpawnInfluence(none, "P", "C"); // P 開出 C
check("子核准父 → self_influence", code("approve", allOn, { id: "P", agentId: "x" }, parentMade) === "self_influence");
check(
  "父核准子 → 允許（orchestrator 管理 worker）",
  code("approve", allOn, { id: "C", agentId: "x" }, parentMade, "P") === null,
);
const sentTo = withSendInfluence(none, "A", "C"); // A 對 C 送過文字
check("被送過話的 session 核准送話者 → self_influence", code("approve", allOn, { id: "A", agentId: "x" }, sentTo) === "self_influence");

// self_influence：send 只在 target 有 agent 時擋
check("對自己的 agent 送文字 → self_influence", code("send", allOn, { id: "C", agentId: "x" }) === "self_influence");
check("對自己的純 shell 送文字 → 允許", code("send", allOn, { id: "C", agentId: null }) === null);
check("對影響過自己的 agent session 送文字 → self_influence", code("send", allOn, { id: "P", agentId: "x" }, parentMade) === "self_influence");
check("對影響過自己的純 shell 送文字 → 允許", code("send", allOn, { id: "P", agentId: null }, parentMade) === null);
check("對無關的 agent session 送文字 → 允許", code("send", allOn, agentTarget) === null);
check("純 shell target 不影響審批規則以外的指令", code("rename", allOn, shellTarget) === null);
check("其他控制指令不套 self_influence（close @self 允許）", code("close", allOn, { id: "C", agentId: "x" }) === null);
check("設定先於 self_influence 判斷", code("approve", allOff, { id: "C", agentId: "x" }) === "disabled");

// checkApprovalState
check("不在 waiting → no_approval", checkApprovalState({ agentState: "thinking" }, undefined, 0)?.code === "no_approval");
check("沒有狀態 → no_approval", checkApprovalState({}, undefined, 0)?.code === "no_approval");
check("waiting 但不是 approval → not_approval", checkApprovalState({ agentState: "waiting" }, undefined, 1)?.code === "not_approval");
check("seq 不符 → stale", checkApprovalState({ agentState: "waiting", pendingApproval: "Bash: ls" }, 3, 4)?.code === "stale");
check("seq 相符 → 通過", checkApprovalState({ agentState: "waiting", pendingApproval: "Bash: ls" }, 4, 4) === null);
check("不帶 seq → 通過", checkApprovalState({ agentState: "waiting", pendingApproval: "Bash: ls" }, undefined, 4) === null);

// send 進正在等回答的 session 視同審批（Enter 會選中選單的預設選項）
const controlOnly = { ctlAllowControl: true, ctlAllowApproval: false, ctlAllowRead: false };
const waitingWorker = { id: "W", agentId: "claude-code", waiting: true };
check("只開控制開關：對等回答的 session 送文字 → disabled", code("send", controlOnly, waitingWorker) === "disabled");
check(
  "訊息指出要開審批開關",
  authorize("send", "C", waitingWorker, controlOnly, none)?.message.includes("Allow scripts to answer approvals") === true,
);
check("只開控制開關：對沒在等的 session 送文字 → 允許", code("send", controlOnly, { id: "W", agentId: "claude-code" }) === null);
check(
  "兩個開關都開：P 對自己開出、正在等回答的 C 送文字 → 允許",
  code("send", allOn, { id: "C", agentId: "claude-code", waiting: true }, parentMade, "P") === null,
);
check(
  "審批的 self_influence 也套用：子對等回答的父（純 shell 也算）送文字 → self_influence",
  code("send", allOn, { id: "P", agentId: null, waiting: true }, parentMade) === "self_influence",
);
check("控制開關關閉時仍先回控制的 disabled", authorize("send", "C", waitingWorker, allOff, none)?.message.includes("Script control is off") === true);
check("其他控制指令不受 waiting 影響（close 允許）", code("close", controlOnly, waitingWorker) === null);

console.log(`ctl-authorize: ${passed} checks passed`);
