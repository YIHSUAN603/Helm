// Pure fleet-status helper tests (no GUI / Tauri needed).
// Run: node --experimental-strip-types tests/fleet.test.ts
import assert from "node:assert";
import {
  fleetStateOf,
  fleetStateOfSession,
  nextIdInState,
  statusDotClass,
} from "../src/store/fleet.ts";
import type { FleetState } from "../src/store/fleet.ts";

let passed = 0;
function check(name: string, cond: boolean) {
  assert.ok(cond, `FAIL: ${name}`);
  passed++;
}

// fleetStateOf: thinking/tool 合併為 busy，其餘一對一，undefined 穿透
{
  check("thinking → busy", fleetStateOf("thinking") === "busy");
  check("tool → busy", fleetStateOf("tool") === "busy");
  check("waiting 原樣", fleetStateOf("waiting") === "waiting");
  check("error 原樣", fleetStateOf("error") === "error");
  check("done 原樣", fleetStateOf("done") === "done");
  check("undefined 穿透", fleetStateOf(undefined) === undefined);
}

// nextIdInState: 依序輪替、環繞、active 不在候選中回第一個
{
  const states: Record<string, FleetState | undefined> = {
    a: "waiting",
    b: "busy",
    c: "waiting",
    d: undefined,
    e: "waiting",
  };
  const ids = ["a", "b", "c", "d", "e"];
  const stateOf = (id: string) => states[id];
  check("active 是候選 → 下一個", nextIdInState(ids, stateOf, "a", "waiting") === "c");
  check("尾端環繞回頭", nextIdInState(ids, stateOf, "e", "waiting") === "a");
  check("active 非候選 → 第一個", nextIdInState(ids, stateOf, "b", "waiting") === "a");
  check("active 為 null → 第一個", nextIdInState(ids, stateOf, null, "waiting") === "a");
  check("唯一候選點回自己", nextIdInState(ids, stateOf, "b", "busy") === "b");
  check("無候選 → undefined", nextIdInState(ids, stateOf, "a", "error") === undefined);
}

// 看過的 done 等同閒置：不計入 fleet、不參與跳轉、狀態燈降為灰
{
  check("未讀 done → done", fleetStateOfSession({ agentState: "done" }) === "done");
  check(
    "已讀 done → undefined",
    fleetStateOfSession({ agentState: "done", doneSeen: true }) === undefined,
  );
  check(
    "doneSeen 只影響 done",
    fleetStateOfSession({ agentState: "thinking", doneSeen: true }) === "busy",
  );
}

// 狀態燈 class
{
  check("agent 狀態優先", statusDotClass({ agentState: "tool", status: "busy" }) === "agent-tool");
  check("無 agent 用活動狀態", statusDotClass({ status: "exited" }) === "exited");
  check("未讀 done 綠燈", statusDotClass({ agentState: "done", status: "idle" }) === "agent-done");
  check(
    "已讀 done 灰燈",
    statusDotClass({ agentState: "done", doneSeen: true, status: "idle" }) === "agent-idle",
  );
}

console.log(`fleet: ${passed} checks passed`);
