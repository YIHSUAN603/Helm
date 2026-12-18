// 同一個 session 換 agent 的身分判斷純函式測試（不需 GUI / Tauri）。
// 執行：node --experimental-strip-types tests/agent-switch.test.ts
import assert from "node:assert";
import { test } from "node:test";
import { shouldAdoptAgent, type AgentSwitchContext } from "../src/agents/agentSwitch.ts";

const base: AgentSwitchContext = {
  current: "claude-code",
  incoming: "codex",
  source: "screen",
  programActive: false,
  agentState: undefined,
  currentEnded: false,
};

test("an undetected session adopts any source", () => {
  for (const source of ["program", "notify", "hook", "screen"] as const) {
    assert.ok(shouldAdoptAgent({ ...base, current: null, source }), source);
  }
});

test("the same agent is never re-adopted", () => {
  assert.ok(!shouldAdoptAgent({ ...base, incoming: "claude-code", source: "program" }));
});

test("an OSC 7501 app always replaces the current agent", () => {
  assert.ok(shouldAdoptAgent({ ...base, current: "codex", incoming: "claude-code", source: "program", agentState: "done" }));
});

test("OSC 9 replaces the agent unless OSC 7501 says the current one is still running", () => {
  assert.ok(shouldAdoptAgent({ ...base, source: "notify", agentState: "done" }));
  assert.ok(!shouldAdoptAgent({ ...base, source: "notify", programActive: true }));
});

test("a hook from a child process never replaces an existing agent", () => {
  assert.ok(!shouldAdoptAgent({ ...base, source: "hook" }));
  assert.ok(!shouldAdoptAgent({ ...base, source: "hook", currentEnded: true }));
});

test("screen detection replaces the agent only once it has gone quiet", () => {
  assert.ok(shouldAdoptAgent(base));
  assert.ok(!shouldAdoptAgent({ ...base, agentState: "thinking" }));
  assert.ok(!shouldAdoptAgent({ ...base, agentState: "done" }));
  assert.ok(!shouldAdoptAgent({ ...base, programActive: true }));
});

test("screen detection replaces an agent that announced its exit, whatever state is left", () => {
  assert.ok(shouldAdoptAgent({ ...base, currentEnded: true, agentState: "done" }));
  assert.ok(shouldAdoptAgent({ ...base, currentEnded: true, agentState: "waiting" }));
});
