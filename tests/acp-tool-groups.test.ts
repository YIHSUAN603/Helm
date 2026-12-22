import assert from "node:assert/strict";
import { test as check } from "node:test";
import { groupTranscript, summarizeToolGroup, toolGroupMustOpen } from "../src/acp/toolGroups.ts";
import { appendUserPrompt, applyUpdate, createTranscript } from "../src/acp/transcript.ts";
import type { SessionUpdate, ToolCallStatus } from "../src/acp/types.ts";

const tool = (toolCallId: string, status?: ToolCallStatus): SessionUpdate =>
  ({ sessionUpdate: "tool_call", toolCallId, title: toolCallId, status });
const text = (sessionUpdate: "agent_message_chunk" | "agent_thought_chunk", messageId: string): SessionUpdate =>
  ({ sessionUpdate, messageId, content: { type: "text", text: messageId } });

function build(...updates: SessionUpdate[]) {
  return updates.reduce(applyUpdate, createTranscript()).entries;
}

check("a single tool call stays a plain entry", () => {
  const items = groupTranscript(build(tool("a", "completed")));
  assert.deepEqual(items.map((item) => item.type), ["entry"]);
});

check("two or more consecutive tool calls form one group", () => {
  const items = groupTranscript(build(tool("a", "completed"), tool("b", "completed"), tool("c", "failed")));
  assert.equal(items.length, 1);
  const [group] = items;
  assert.equal(group.type, "toolGroup");
  assert.equal(group.type === "toolGroup" && group.entries.length, 3);
  assert.equal(group.type === "toolGroup" && group.startIndex, 0);
});

check("user, agent and thought text split groups; runs of one stay single", () => {
  let t = [tool("a"), tool("b"), text("agent_message_chunk", "m1"), tool("c"), text("agent_thought_chunk", "th"), tool("d"), tool("e")]
    .reduce(applyUpdate, createTranscript());
  t = appendUserPrompt(t, "next");
  t = applyUpdate(applyUpdate(t, tool("f")), tool("g"));
  const items = groupTranscript(t.entries);
  assert.deepEqual(items.map((item) => item.type), ["toolGroup", "entry", "entry", "entry", "toolGroup", "entry", "toolGroup"]);
  const starts = items.map((item) => item.type === "toolGroup" ? item.startIndex : item.index);
  assert.deepEqual(starts, [0, 2, 3, 4, 5, 7, 8]);
});

check("summary counts statuses and unknown status counts as active", () => {
  const entries = groupTranscript(build(tool("a", "completed"), tool("b", "failed"), tool("c"), tool("d", "in_progress")));
  const group = entries[0];
  assert.equal(group.type, "toolGroup");
  if (group.type !== "toolGroup") return;
  const summary = summarizeToolGroup(group.entries);
  assert.deepEqual({ total: summary.total, completed: summary.completed, failed: summary.failed, active: summary.active },
    { total: 4, completed: 1, failed: 1, active: 2 });
  assert.equal(summary.last.toolCallId, "d");
});

check("a group must stay open for a running tool or a pending permission, never when the turn is over", () => {
  const done = groupTranscript(build(tool("a", "completed"), tool("b", "completed")))[0];
  const running = groupTranscript(build(tool("a", "completed"), tool("b", "in_progress")))[0];
  const pending = groupTranscript(build(tool("a", "pending"), tool("b", "completed")))[0];
  if (done.type !== "toolGroup" || running.type !== "toolGroup" || pending.type !== "toolGroup") assert.fail("expected groups");
  assert.equal(toolGroupMustOpen(done.entries, undefined, true), false);
  assert.equal(toolGroupMustOpen(running.entries, undefined, true), true);
  assert.equal(toolGroupMustOpen(pending.entries, undefined, true), true);
  // 本輪已結束（例如被取消）：沒收到完成回報的工具不再強制展開。
  assert.equal(toolGroupMustOpen(running.entries, undefined, false), false);
  // 等審批的工具即使狀態是 completed 之外的任何值，也一定展開。
  assert.equal(toolGroupMustOpen(done.entries, "b", false), true);
  assert.equal(toolGroupMustOpen(done.entries, "zzz", false), false);
});
