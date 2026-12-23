import assert from "node:assert/strict";
import { test as check } from "node:test";
import { archiveAcpEntries } from "../src/acp/conversation.ts";
import { decodeSessionUpdate } from "../src/acp/decode.ts";
import {
  appendUserPrompt, applyUpdate, changedFilesFromTool, createTranscript, findTool, lastAgentReply,
  TRANSCRIPT_CHILD_CAP, TRANSCRIPT_ENTRY_CAP, type Transcript,
} from "../src/acp/transcript.ts";
import type { ToolCallStatus } from "../src/acp/types.ts";
import { sessionWorkers, turnSubagents, type WaitingTool } from "../src/acp/workers.ts";

/** 從線上格式開始，解碼與分組一起測。 */
function decode(update: object) {
  const result = decodeSessionUpdate({ sessionId: "s", update });
  assert.ok(result);
  return result.update;
}

function play(t: Transcript, updates: object[], now = 1000): Transcript {
  return updates.reduce<Transcript>((state, update) => applyUpdate(state, decode(update), now), t);
}

const meta = (claudeCode: object) => ({ _meta: { claudeCode } });
const launch = (id: string, extra: object = {}) => ({
  sessionUpdate: "tool_call", toolCallId: id, title: "Task " + id, status: "pending", ...meta({ toolName: "Agent" }), ...extra,
});
const child = (id: string, parent: string, status: ToolCallStatus = "in_progress", extra: object = {}) => ({
  sessionUpdate: "tool_call", toolCallId: id, title: "Read " + id, status,
  ...meta({ toolName: "Read", parentToolUseId: parent }), ...extra,
});
const update = (id: string, extra: object) => ({ sessionUpdate: "tool_call_update", toolCallId: id, ...extra });
const say = (text: string, parent?: string, kind = "agent_message_chunk") => ({
  sessionUpdate: kind, content: { type: "text", text }, ...(parent && meta({ parentToolUseId: parent })),
});
const start = () => appendUserPrompt(createTranscript(), "go");
const statuses = (t: Transcript, waiting: WaitingTool[] = []) => turnSubagents(t, waiting).map(({ id, status }) => [id, status]);

check("malformed _meta never invalidates the update", () => {
  for (const _meta of [null, 1, "x", [], {}, { claudeCode: 3 }, { claudeCode: { toolName: 5, parentToolUseId: "" } },
    { claudeCode: { toolName: "a\u0000", parentToolUseId: "x".repeat(300), toolResponse: 1 } }]) {
    assert.deepEqual(decode({ sessionUpdate: "tool_call", toolCallId: "a", title: "A", _meta }),
      { sessionUpdate: "tool_call", toolCallId: "a", title: "A" });
    const chunk = decode({ ...say("hi"), _meta });
    assert.equal("parentToolUseId" in chunk, false);
  }
  assert.deepEqual(decode({ sessionUpdate: "tool_call", toolCallId: "a", title: "A", ...meta({ toolName: 1, parentToolUseId: "p" }) }),
    { sessionUpdate: "tool_call", toolCallId: "a", title: "A", parentToolUseId: "p" });
});

check("recognizes background launches only from the Claude adapter's payloads", () => {
  const background = (first: object, ...later: object[]) =>
    findTool(play(start(), [launch("a", first), ...later.map((extra) => update("a", extra))]), "a")?.background;
  assert.equal(background({ rawInput: { run_in_background: true } }), true);
  assert.equal(background(meta({ toolName: "Agent", toolResponse: { status: "async_launched" } })), true);
  assert.equal(background(meta({ toolName: "Agent", toolResponse: { isAsync: true } })), true);
  assert.equal(background({ rawInput: { run_in_background: "true" }, rawOutput: "done" }), undefined);
  // 沒有 _meta 的更新：工具已知是 Agent 才認得文字標記。
  const text = "\n  Async agent launched successfully.";
  assert.equal(background({}, { status: "completed", rawOutput: text }), true);
  assert.equal(background({}, { status: "completed", rawOutput: [{ type: "text", text }] }), true);
  assert.equal(background({}, { rawOutput: "Async agent launchedX" }), undefined);
  assert.equal(background({}, { rawOutput: "It said: Async agent launched" }), undefined);
  for (const other of [{ _meta: undefined }, meta({ toolName: "Bash" })]) {
    assert.equal(background({ ...other, rawInput: { run_in_background: true } }, { status: "completed", rawOutput: text }), undefined);
  }
});

check("a tool moves under its launch when the parent arrives late", () => {
  const permission = [{ toolCallId: "x" }];
  const diff = [{ type: "diff", path: "/repo/x", oldText: null, newText: "x" }];
  let t = play(start(), [launch("a"), say("reply"), {
    sessionUpdate: "tool_call", toolCallId: "x", title: "Write x", status: "in_progress", content: diff,
  }]);
  assert.deepEqual(turnSubagents(t, permission).map(({ status }) => status), ["running"]);
  t = play(t, [update("x", meta({ toolName: "Write", parentToolUseId: "a" }))]);
  assert.deepEqual(t.entries.map((entry) => entry.kind === "tool" ? entry.tool.toolCallId : entry.text), ["go", "a", "reply"]);
  assert.deepEqual(findTool(t, "x"), {
    toolCallId: "x", title: "Write x", status: "in_progress", content: diff, toolName: "Write", parentToolUseId: "a",
  });
  const [worker] = turnSubagents(t, permission);
  assert.deepEqual([worker.status, worker.activity], ["waiting", "Write x"]);
  t = play(t, [update("x", { status: "completed" })]);
  assert.equal(changedFilesFromTool(findTool(t, "x")!).length, 1);

  // 晚到的歸屬不是新活動，不能把已完成的 subagent 改判成背景執行。
  const done = play(start(), [launch("a"), { ...child("y", "a", "completed"), _meta: undefined },
    update("a", { status: "completed" }), update("y", meta({ parentToolUseId: "a" }))]);
  assert.deepEqual(statuses(done), [["a", "completed"]]);
});

check("a late parent flattens a nested launch and ignores cycles", () => {
  const t = play(start(), [launch("a"), launch("n"), child("n1", "n"), update("n", meta({ parentToolUseId: "a" }))]);
  assert.deepEqual(statuses(t), [["a", "running"]]);
  assert.ok(findTool(t, "n1"));
  const cyclic = play(t, [update("a", meta({ parentToolUseId: "n1" })), update("a", meta({ parentToolUseId: "a" }))]);
  assert.deepEqual(statuses(cyclic), [["a", "running"]]);
});

check("a worker resumed in a later turn shows again, timed from the resume", () => {
  const first = play(start(), [launch("a"), child("a1", "a", "completed"), update("a", { status: "completed" }), launch("b")]);
  const next = appendUserPrompt(first, "next");
  assert.deepEqual(turnSubagents(next), []);
  // 還沒有新活動就先要求核准，也要看得到。
  assert.deepEqual(statuses(next, [{ toolCallId: "a2", parentToolUseId: "a" }]), [["a", "waiting"]]);
  const resumed = play(next, [child("a2", "a")], 9000);
  assert.deepEqual(turnSubagents(resumed).map(({ id, status, startedAt, endedAt }) => [id, status, startedAt, endedAt]),
    [["a", "background", 9000, undefined]]);
  const archived = { ...resumed, entries: archiveAcpEntries(resumed.entries) };
  assert.deepEqual(statuses(archived, [{ toolCallId: "a2", parentToolUseId: "a" }]), []);
});

check("groups child activity under its launch and keeps it out of the main conversation", () => {
  const t = play(start(), [
    say("Main "), launch("a"), launch("b"), child("a1", "a"), say("reply"),
    say("from a", "a"), say("from b", "b"), say(" again", "a"), say("prompt", "a", "user_message_chunk"),
    say("hmm", "b", "agent_thought_chunk"), child("nested", "a1"),
    // 後續更新沒有 _meta，不能弄丟已知的 parent。
    update("a1", { status: "completed", content: [{ type: "diff", path: "/repo/x", oldText: null, newText: "x" }] }),
  ]);
  assert.deepEqual(t.entries.map((entry) => entry.kind === "tool" ? entry.tool.toolCallId : entry.text),
    ["go", "Main ", "a", "b", "reply"]);
  const [, , a, b] = t.entries;
  assert.ok(a.kind === "tool" && b.kind === "tool");
  assert.deepEqual(a.children?.map((entry) => entry.kind === "tool" ? entry.tool.toolCallId : entry.text),
    ["a1", "from a again", "nested"]);
  assert.deepEqual(b.children?.map((entry) => entry.kind), ["agent", "thought"]);
  assert.equal(lastAgentReply(t), "Main \n\nreply");
  const tool = findTool(t, "a1");
  assert.equal(tool?.parentToolUseId, "a");
  assert.equal(tool?.toolName, "Read");
  assert.deepEqual(changedFilesFromTool(tool!), [{ path: "/repo/x", op: "create", source: "acp" }]);
});

check("an update without _meta keeps the launch recognizable", () => {
  const t = play(start(), [launch("a"), update("a", { status: "in_progress" })]);
  assert.deepEqual(statuses(t), [["a", "running"]]);
});

check("tracks parallel foreground subagents with time, activity and waiting state", () => {
  let t = play(start(), [launch("a"), launch("b"), launch("c")], 1000);
  t = play(t, [child("a1", "a", "completed"), child("a2", "a"), child("a3", "a", "completed"), child("b1", "b", "completed")], 2000);
  t = play(t, [update("c", { status: "completed" })], 5000);
  t = play(t, [update("c", { title: "Task c" })], 9000);
  const workers = turnSubagents(t, [{ toolCallId: "b9", parentToolUseId: "b" }]);
  assert.deepEqual(workers, [
    { id: "b", title: "Task b", status: "waiting", group: "waiting", activity: "Read b1", startedAt: 1000, endedAt: undefined },
    { id: "a", title: "Task a", status: "running", group: "running", activity: "Read a2", startedAt: 1000, endedAt: undefined },
    { id: "c", title: "Task c", status: "completed", group: "other", activity: undefined, startedAt: 1000, endedAt: 5000 },
  ]);
  assert.equal(turnSubagents(t, [{ toolCallId: "a2" }])[0].id, "a");
  assert.deepEqual(statuses(play(t, [update("a", { status: "failed" })])), [["a", "failed"], ["b", "running"], ["c", "completed"]]);
});

check("a launched background subagent is never shown as completed", () => {
  const response = meta({ toolName: "Agent", toolResponse: { status: "async_launched" } });
  // 標記可能比 completed 先到或後到。
  for (const updates of [
    [update("a", { status: "completed" }), update("a", response)],
    [update("a", response), update("a", { status: "completed" })],
    [update("a", { status: "completed" }), child("a1", "a")],
  ]) {
    const t = play(start(), [launch("a"), ...updates]);
    assert.deepEqual(statuses(t), [["a", "background"]]);
    assert.equal(turnSubagents(t)[0].endedAt, undefined);
  }
  // 已知子工具的遲到更新不是新活動。
  const done = play(start(), [launch("a"), child("a1", "a"), update("a", { status: "completed" }), update("a1", { status: "completed" })]);
  assert.deepEqual(statuses(done), [["a", "completed"]]);
});

check("only the current turn's live launches count as workers", () => {
  const t = play(start(), [launch("a")]);
  assert.deepEqual(turnSubagents(appendUserPrompt(t, "next")), []);
  assert.deepEqual(turnSubagents({ ...t, entries: archiveAcpEntries(t.entries) }), []);
});

check("agents without _meta produce flat entries and no workers", () => {
  const t = play(start(), [{ sessionUpdate: "tool_call", toolCallId: "x", title: "Run", status: "in_progress",
    rawInput: { run_in_background: true } }]);
  const [, entry] = t.entries;
  assert.deepEqual(Object.keys(entry).sort(), ["agent", "kind", "peerKey", "revision", "tool"]);
  assert.deepEqual(turnSubagents(t), []);
});

check("activity for an unseen launch gets one untitled worker", () => {
  const t = play(start(), [child("x1", "x"), child("x2", "x")]);
  assert.equal(t.entries.length, 2);
  assert.equal(turnSubagents(t)[0].title, undefined);
  assert.equal(turnSubagents(play(t, [launch("x")]))[0].title, "Task x");
});

check("child activity is bounded and evicts neither launches nor the conversation", () => {
  const many = Array.from({ length: TRANSCRIPT_ENTRY_CAP + TRANSCRIPT_CHILD_CAP }, (_, i) => child("b" + i, "b", "completed"));
  const t = play(start(), [launch("a"), launch("b"), child("a1", "a"), child("open", "b"), ...many]);
  assert.deepEqual(t.entries.map((entry) => entry.kind === "tool" ? entry.tool.toolCallId : entry.text), ["go", "a", "b"]);
  const [, a, b] = t.entries;
  assert.ok(a.kind === "tool" && b.kind === "tool");
  assert.equal((a.children?.length ?? 0) + (b.children?.length ?? 0), TRANSCRIPT_CHILD_CAP);
  assert.ok(findTool(t, "a1"));
  assert.ok(findTool(t, "open"));
  assert.ok(findTool(t, "b" + (many.length - 1)));
});

check("groups helm-ctl children without an agent by their activity", () => {
  const shell = (id: string, status: "idle" | "busy" | "exited") => ({ id, title: id, status });
  const rows = sessionWorkers([shell("a", "idle"), shell("b", "busy"), shell("c", "exited")],
    new Map([["a", "me"], ["b", "me"], ["c", "me"]]), "me", () => null);
  assert.deepEqual(rows.map(({ id, group, dotClass }) => [id, group, dotClass]),
    [["b", "running", "busy"], ["a", "other", "idle"], ["c", "other", "exited"]]);
});

check("lists direct helm-ctl children with waiting ones first", () => {
  const session = (id: string, extra: object = {}) => ({ id, title: "Title " + id, status: "idle" as const, ...extra });
  const rows = sessionWorkers([
    session("me"), session("other"),
    session("idle", { agentState: "done", doneSeen: true, stateSince: 3 }),
    session("busy", { agentState: "tool", stateSince: 5 }),
    session("ask", { agentState: "waiting", stateSince: 7, pendingApproval: "\u001b[1mBash: ls\nmore" }),
    session("grandchild", { agentState: "tool" }),
  ], new Map([["idle", "me"], ["busy", "me"], ["ask", "me"], ["grandchild", "busy"], ["closed", "me"]]), "me",
  (id) => id === "ask" ? "reviewer" : null);
  assert.deepEqual(rows, [
    { id: "ask", title: "reviewer", group: "waiting", dotClass: "agent-waiting", since: 7, prompt: "Bash: ls" },
    { id: "busy", title: "Title busy", group: "running", dotClass: "agent-tool", since: 5, prompt: undefined },
    { id: "idle", title: "Title idle", group: "other", dotClass: "agent-idle", since: 3, prompt: undefined },
  ]);
});

check("failed workers get their own group, ahead of running ones", () => {
  const session = (id: string, agentState: "error" | "thinking" | "waiting") =>
    ({ id, title: id, status: "busy" as const, agentState });
  const rows = sessionWorkers(
    [session("run", "thinking"), session("bad", "error"), session("ask", "waiting")],
    new Map([["run", "me"], ["bad", "me"], ["ask", "me"]]), "me", () => null,
  );
  assert.deepEqual(rows.map(({ id, group }) => [id, group]), [["ask", "waiting"], ["bad", "failed"], ["run", "running"]]);

  const transcript = applyUpdate(createTranscript(), {
    sessionUpdate: "tool_call", toolCallId: "x", title: "Broken", toolName: "Agent", status: "failed",
  });
  assert.equal(turnSubagents(transcript)[0].group, "failed");
});
