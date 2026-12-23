import assert from "node:assert/strict";
import { test as check } from "node:test";
import { AcpClient } from "../src/acp/client.ts";
import { placeReplayedSubagents } from "../src/acp/conversation.ts";
import { decodeSessionUpdate } from "../src/acp/decode.ts";
import { MAX_SESSION_NOTICES, pushSessionNotice, type SessionNotice } from "../src/acp/notices.ts";
import {
  isSubagentActive, lastSubagentActivity, MAX_SUBAGENT_DEPTH, MAX_SUBAGENTS, resolveAgentPath, SUBAGENT_ENTRY_CAP,
  SUBAGENT_SIZE_CAP, SUBAGENT_TOTAL_CAP, subagentPath, subagentStatus, SubagentTracker, transcriptSize, withSubagentTools,
} from "../src/acp/subagents.ts";
import {
  applyUpdate, changedFilesFromTool, createTranscript, settleCompactions, type Transcript, type TranscriptEntry,
} from "../src/acp/transcript.ts";
import type { SessionUpdate, SubagentUpdate } from "../src/acp/types.ts";
import { lastTurnFiles } from "../src/diff/review.ts";

const decode = (update: object, sessionId: unknown = "root") => decodeSessionUpdate({ sessionId, update })?.update;
const text = (value: string) => ({ type: "text", text: value }) as const;
const say = (value: string, messageId = "m"): SessionUpdate => ({ sessionUpdate: "agent_message_chunk", messageId, content: text(value) });
const running = { state: "running" };

function tracker(rootId = "root") {
  const result = new SubagentTracker(() => {});
  result.reset(rootId, false);
  return result;
}

function entriesOf(t: SubagentTracker, id: string) {
  return t.get(id)!.transcript.entries;
}

// ── 解碼 ──

check("subagent_update keeps patch semantics and rejects missing IDs", () => {
  assert.deepEqual(decode({
    sessionUpdate: "subagent_update", sessionId: "c", title: "A\u001b[31mB", description: null,
    capabilities: { cancel: {} }, state: { state: "idle", stopReason: "error", error: { code: -1, message: "boom" } }, cwd: "C:\\wt",
  }), {
    sessionUpdate: "subagent_update", sessionId: "c", title: "AB", description: null,
    capabilities: { cancel: true }, state: { state: "idle", stopReason: "error", error: "boom" }, cwd: "C:\\wt",
  });
  const omitted = decode({ sessionUpdate: "subagent_update", sessionId: "c" });
  assert.equal(omitted?.sessionUpdate === "subagent_update" && omitted.title, undefined);
  for (const sessionId of [undefined, null, "", 3, "a\nb", "x".repeat(257)]) {
    assert.equal(decode({ sessionUpdate: "subagent_update", sessionId }), undefined);
  }
  // 選填欄位格式不對：當成沒有送，不能讓宣告整個失效，也不能因此得到能力。
  const lenient = decode({
    sessionUpdate: "subagent_update", sessionId: "c", title: 3, state: { state: 1 }, cwd: "relative/dir", capabilities: { cancel: true },
  });
  assert.ok(lenient?.sessionUpdate === "subagent_update");
  assert.deepEqual([lenient.title, lenient.state, lenient.cwd, lenient.capabilities], [undefined, undefined, undefined, { cancel: false }]);
});

check("session messages, compactions, notices and session references are validated", () => {
  assert.equal(decode({ sessionUpdate: "session_message" }), undefined);
  assert.equal(decode({ sessionUpdate: "session_message_chunk", messageId: "m" }), undefined);
  assert.equal(decode({ sessionUpdate: "session_message_chunk", messageId: "m", content: { type: "future" } }), undefined);
  assert.deepEqual(decode({ sessionUpdate: "session_message", messageId: "m", senderSessionId: null, content: [text("a"), { type: "future" }] }), {
    sessionUpdate: "session_message", messageId: "m", senderSessionId: null, recipientSessionId: undefined, content: [text("a")],
  });
  assert.equal(decode({ sessionUpdate: "compaction_update", compactionId: "c" }), undefined);
  assert.equal(decode({ sessionUpdate: "compaction_update", status: "completed" }), undefined);
  assert.equal(decode({ sessionUpdate: "compaction_summary_chunk", compactionId: "c" }), undefined);
  assert.equal(decode({ sessionUpdate: "notice", severity: "info", title: " " }), undefined);
  assert.equal(decode({ sessionUpdate: "notice", title: "x" }), undefined);
  assert.deepEqual(decode({ sessionUpdate: "notice", severity: "_custom", title: "x", description: 1 }), {
    sessionUpdate: "notice", severity: "_custom", title: "x", description: undefined,
  });
  const tool = decode({ sessionUpdate: "tool_call", toolCallId: "t", title: "Wait", content: [{ type: "session", sessionId: "c" }, { type: "session" }] });
  assert.ok(tool?.sessionUpdate === "tool_call");
  assert.deepEqual(tool.content, [{ type: "session", sessionId: "c" }]);
});

// ── 登記與親代驗證 ──

check("only a known parent can announce a child, and a child never moves", () => {
  const t = tracker();
  assert.equal(t.announce("stranger", { sessionId: "a" }), undefined);
  assert.equal(t.announce("root", { sessionId: "root" }), undefined);
  assert.equal(t.owns("a"), false);
  assert.deepEqual(t.announce("root", { sessionId: "a", title: " Test\nrunner " }), { isNew: true, active: false, cancelled: false });
  assert.equal(t.get("a")!.title, "Test runner");
  assert.equal(t.announce("a", { sessionId: "a" }), undefined);
  assert.equal(t.announce("a", { sessionId: "b" })?.isNew, true);
  // 換親代與成環都不接受。
  assert.equal(t.announce("root", { sessionId: "b", title: "moved" }), undefined);
  assert.equal(t.announce("b", { sessionId: "a" }), undefined);
  assert.equal(t.announce("b", { sessionId: "root" }), undefined);
  assert.equal(t.get("b")!.title, undefined);
  assert.deepEqual(subagentPath(t.tree, "b"), ["a", "b"]);
  assert.equal(new SubagentTracker(() => {}).announce("root", { sessionId: "a" }), undefined);
});

check("nesting depth is bounded", () => {
  const t = tracker();
  let parent = "root";
  for (let i = 0; i < MAX_SUBAGENT_DEPTH; i++) {
    assert.ok(t.announce(parent, { sessionId: "d" + i }));
    parent = "d" + i;
  }
  assert.equal(t.announce(parent, { sessionId: "too-deep" }), undefined);
});

check("fields patch, null clears, and state is replaced as a whole", () => {
  const t = tracker();
  t.announce("root", { sessionId: "a", title: "A", capabilities: { cancel: true }, state: { state: "idle", stopReason: "end_turn" }, cwd: "/wt" });
  assert.equal(subagentStatus(t.get("a")!), "done");
  t.announce("root", { sessionId: "a", state: running });
  assert.deepEqual([t.get("a")!.state, t.get("a")!.title, t.get("a")!.cancel], [running, "A", true]);
  t.announce("root", { sessionId: "a", title: null, capabilities: null, state: null, cwd: null });
  const child = t.get("a")!;
  assert.deepEqual([child.title, child.cancel, child.state, child.cwd], [undefined, false, undefined, undefined]);
  assert.equal(subagentStatus(child), "unknown");
});

check("work states map to labels without inventing an outcome", () => {
  const status = (state: string, stopReason?: string) => subagentStatus({ state: { state, stopReason } });
  assert.deepEqual([
    status("running"), status("requires_action"), status("idle", "end_turn"), status("idle"), status("idle", "_new"),
    status("idle", "cancelled"), status("idle", "error"), status("idle", "refusal"), status("unknown"), status("_future"),
  ], ["running", "waiting", "done", "stopped", "stopped", "cancelled", "failed", "failed", "unknown", "unknown"]);
  assert.equal(subagentStatus({ waiting: true, state: { state: "idle" } }), "waiting");
});

check("replayed state and capabilities are history, not current", () => {
  const t = tracker();
  const result = t.announce("root", { sessionId: "a", title: "A", capabilities: { cancel: true }, state: running }, true);
  assert.deepEqual(result, { isNew: true, active: false, cancelled: false });
  assert.deepEqual([t.get("a")!.state, t.get("a")!.cancel], [undefined, false]);
  assert.equal(t.requestCancel("a"), false);
  t.apply("a", say("old"), { historical: true });
  assert.equal(entriesOf(t, "a").length, 1);
  t.announce("root", { sessionId: "a", state: { state: "idle", stopReason: "end_turn" } });
  assert.equal(subagentStatus(t.get("a")!), "done");
});

// ── child 自己的更新 ──

check("child updates stay on the child and paths resolve against its directory", () => {
  const t = tracker();
  t.announce("root", { sessionId: "a", cwd: "/wt/a" });
  t.announce("a", { sessionId: "b" });
  assert.equal(t.cwd("b", "/repo"), "/wt/a");
  const edit = (path: string): SessionUpdate => ({
    sessionUpdate: "tool_call", toolCallId: path, title: "Edit", kind: "edit", status: "completed",
    content: [{ type: "diff", path, oldText: "a", newText: "b" }], locations: [{ path }],
  });
  assert.deepEqual(changedFilesFromTool(t.apply("b", edit("src/../x.ts"), { rootCwd: "/repo" })!).map((file) => file.path), ["/wt/a/x.ts"]);
  assert.deepEqual(changedFilesFromTool(t.apply("b", edit("/abs/y.ts"))!).map((file) => file.path), ["/abs/y.ts"]);
  t.announce("root", { sessionId: "a", cwd: null });
  assert.equal(t.cwd("b", "/repo"), "/repo");
  // 換目錄不改寫先前的紀錄。
  const first = entriesOf(t, "b")[0];
  assert.equal(first.kind === "tool" && first.tool.locations?.[0].path, "/wt/a/x.ts");
  assert.equal(t.apply("stranger", say("x")), undefined);
  t.apply("a", { sessionUpdate: "plan", entries: Array.from({ length: 500 }, () => ({ content: "p", priority: "low", status: "pending" })) });
  assert.equal(t.get("a")!.transcript.plan.length, 50);
  t.apply("a", { sessionUpdate: "available_commands_update", availableCommands: [{ name: "go", description: "" }] });
  assert.deepEqual(t.get("a")!.transcript.availableCommands, []);
});

check("resolves agent paths on both platforms", () => {
  assert.equal(resolveAgentPath("a/b.ts", "C:\\wt\\x"), "C:\\wt\\x\\a\\b.ts");
  assert.equal(resolveAgentPath("..\\..\\..\\b.ts", "C:/wt/x"), "C:\\b.ts");
  assert.equal(resolveAgentPath("../../../b.ts", "/wt"), "/b.ts");
  assert.equal(resolveAgentPath("./b.ts", "/"), "/b.ts");
  assert.equal(resolveAgentPath("..\\..\\b.ts", "\\\\srv\\share\\d"), "\\\\srv\\share\\b.ts");
  assert.equal(resolveAgentPath("D:b.ts", "C:\\wt"), "D:b.ts");
  assert.equal(resolveAgentPath("\\b.ts", "C:\\wt"), "\\b.ts");
  assert.equal(resolveAgentPath("b.ts", undefined), "b.ts");
});

check("cancel needs the capability and unfinished tools stop looking active", () => {
  const t = tracker();
  t.announce("root", { sessionId: "a", state: running });
  t.apply("a", { sessionUpdate: "tool_call", toolCallId: "t", title: "Run", status: "in_progress" });
  assert.equal(t.requestCancel("a"), false);
  t.announce("root", { sessionId: "a", capabilities: { cancel: true } });
  assert.equal(t.requestCancel("a"), true);
  assert.equal(t.requestCancel("a"), false);
  const stale = () => { const entry = entriesOf(t, "a")[0]; return entry.kind === "tool" && entry.stale; };
  assert.equal(stale(), "cancelled");
  assert.equal(t.announce("root", { sessionId: "a", state: { state: "idle", stopReason: "cancelled" } })?.cancelled, true);
  assert.equal(t.get("a")!.cancelling, undefined);
  t.apply("a", { sessionUpdate: "tool_call_update", toolCallId: "t", status: "completed" });
  assert.equal(stale(), undefined);
  t.announce("root", { sessionId: "a", state: running });
  t.apply("a", { sessionUpdate: "tool_call", toolCallId: "t2", title: "Run" });
  t.announce("root", { sessionId: "a", state: { state: "unknown" } });
  assert.equal(entriesOf(t, "a").some((entry) => entry.kind === "tool" && entry.stale === "unknown"), true);
  t.announce("root", { sessionId: "a", state: running });
  assert.equal(entriesOf(t, "a").some((entry) => entry.kind === "tool" && entry.stale), false);
});

check("an ended process leaves no confirmed activity and a new one only archives the history", () => {
  const t = tracker();
  t.announce("root", { sessionId: "a", capabilities: { cancel: true }, state: running });
  t.announce("root", { sessionId: "b", state: { state: "idle", stopReason: "end_turn" } });
  t.setWaiting(new Set(["a"]));
  assert.equal(subagentStatus(t.get("a")!), "waiting");
  t.disconnect();
  assert.deepEqual([subagentStatus(t.get("a")!), subagentStatus(t.get("b")!), t.get("a")!.cancel], ["unknown", "done", false]);
  const next = new SubagentTracker(() => {}, t.tree);
  assert.equal(next.owns("a"), false);
  assert.equal(next.hasChildren, false);
  next.reset("root", true);
  assert.equal(next.apply("a", say("late")), undefined);
  assert.equal(next.announce("a", { sessionId: "z" }), undefined);
  assert.equal(next.announce("root", { sessionId: "a" })?.isNew, true);
  assert.equal(next.owns("a"), true);
  next.reset("fresh", false);
  assert.equal(next.tree.children.size, 0);
});

// ── 上限 ──

check("the registry evicts the oldest settled child and refuses new ones when all are busy", () => {
  const t = tracker();
  t.announce("root", { sessionId: "busy", state: running });
  t.announce("root", { sessionId: "parent" });
  t.announce("parent", { sessionId: "leaf", state: running });
  for (let i = 0; t.tree.children.size < MAX_SUBAGENTS; i++) t.announce("root", { sessionId: "c" + i, state: { state: "idle" } });
  t.apply("c0", say("recent"));
  t.announce("root", { sessionId: "extra", state: running });
  assert.equal(t.tree.children.size, MAX_SUBAGENTS);
  assert.deepEqual(["busy", "parent", "leaf", "c0", "c1", "extra"].map((id) => t.owns(id)), [true, true, true, true, false, true]);
  const full = tracker();
  for (let i = 0; i < MAX_SUBAGENTS; i++) full.announce("root", { sessionId: "r" + i, state: running });
  assert.equal(full.announce("root", { sessionId: "one-more" }), undefined);
  assert.equal(full.tree.children.size, MAX_SUBAGENTS);
});

check("each transcript is bounded by entry count and size", () => {
  const t = tracker();
  t.announce("root", { sessionId: "a" });
  for (let i = 0; i < SUBAGENT_ENTRY_CAP + 5; i++) t.apply("a", say(String(i), "m" + i));
  assert.equal(entriesOf(t, "a").length, SUBAGENT_ENTRY_CAP);
  assert.equal(t.get("a")!.trimmed, true);
  const image = { type: "image", mimeType: "image/png", data: "A".repeat(5_000_000) } as const;
  for (let i = 0; i < 3; i++) t.apply("a", { sessionUpdate: "agent_message_chunk", messageId: "i" + i, content: image });
  assert.ok(transcriptSize(t.get("a")!.transcript) <= SUBAGENT_SIZE_CAP);
});

check("the total size drops settled transcripts first but keeps their identity", () => {
  const t = tracker();
  const image = { type: "image", mimeType: "image/png", data: "A".repeat(6_000_000) } as const;
  t.announce("root", { sessionId: "busy", state: running });
  for (const id of ["busy", "s1", "s2", "s3", "s4", "s5"]) {
    t.announce("root", { sessionId: id });
    t.apply(id, { sessionUpdate: "agent_message_chunk", messageId: id, content: image });
  }
  const total = [...t.tree.children.values()].reduce((sum, child) => sum + transcriptSize(child.transcript), 0);
  assert.ok(total <= SUBAGENT_TOTAL_CAP);
  assert.deepEqual(["busy", "s1", "s5"].map((id) => entriesOf(t, id).length), [1, 0, 1]);
  assert.equal(t.owns("s1"), true);
  assert.equal(t.get("s1")!.trimmed, true);
});

// ── 對話紀錄項目 ──

check("session messages upsert by ID and patch participants", () => {
  let t = applyUpdate(createTranscript(), { sessionUpdate: "session_message_chunk", messageId: "m", content: text("a") });
  t = applyUpdate(t, say("between"));
  t = applyUpdate(t, { sessionUpdate: "session_message", messageId: "m", senderSessionId: "root" });
  t = applyUpdate(t, { sessionUpdate: "session_message_chunk", messageId: "m", content: text("b") });
  const first = t.entries[0];
  assert.ok(first.kind === "sessionMessage");
  assert.deepEqual([first.text, first.from, first.to], ["ab", "root", undefined]);
  t = applyUpdate(t, { sessionUpdate: "session_message", messageId: "m", senderSessionId: null, content: [] });
  assert.ok(t.entries[0].kind === "sessionMessage");
  assert.deepEqual([t.entries[0].text, t.entries[0].from, t.entries.length], ["", undefined, 2]);
});

check("a compaction keeps its place and follows patch semantics", () => {
  const chunk = (value: string): SessionUpdate => ({ sessionUpdate: "compaction_summary_chunk", compactionId: "c", content: text(value) });
  const update = (patch: object): SessionUpdate => ({ sessionUpdate: "compaction_update", compactionId: "c", status: "in_progress", ...patch });
  let t = applyUpdate(createTranscript(), chunk("part"));
  t = applyUpdate(applyUpdate(t, say("after")), chunk("ial"));
  const entry = (from: Transcript) => { const item = from.entries[0]; assert.ok(item.kind === "compaction"); return item; };
  assert.deepEqual([entry(t).status, entry(t).text], ["in_progress", "partial"]);
  assert.equal(entry(settleCompactions(t)).stale, true);
  t = applyUpdate(t, update({ status: "completed" }));
  assert.equal(entry(t).text, "partial");
  assert.equal(settleCompactions(t), t);
  t = applyUpdate(applyUpdate(t, update({ status: "completed", summary: [text("full")], error: "e" })), chunk("+"));
  assert.deepEqual([entry(t).text, entry(t).error], ["full+", "e"]);
  t = applyUpdate(t, update({ status: "_custom", summary: null, error: null }));
  assert.deepEqual([entry(t).text, entry(t).error, entry(t).status, t.entries.length], ["", undefined, "_custom", 2]);
});

check("a child gets one card, at the position of its announcement", () => {
  const announce: SessionUpdate = { sessionUpdate: "subagent_update", sessionId: "a" };
  const t = applyUpdate(applyUpdate(createTranscript(), announce), say("x"));
  assert.equal(applyUpdate(t, announce), t);
  assert.deepEqual(t.entries.map((entry) => entry.kind), ["subagent", "agent"]);
});

check("replayed cards return to their place in the saved history", () => {
  const row = (kind: "user" | "agent", value: string): TranscriptEntry => ({ kind, text: value, attachments: [], archived: true });
  const card = (childId: string): TranscriptEntry => ({ kind: "subagent", childId });
  const prior = [row("user", "one"), row("agent", "ok"), row("user", "two")];
  const placed = placeReplayedSubagents(prior, [card("lost"), row("user", "one"), card("a"), row("agent", "ok"), row("user", "two"), card("b"), row("agent", "new"), card("tail")]);
  assert.deepEqual(placed.map((entry) => entry.kind === "subagent" ? entry.childId : entry.kind === "user" || entry.kind === "agent" ? entry.text : ""),
    ["one", "a", "ok", "two", "b"]);
  assert.equal(placeReplayedSubagents(placed, [row("user", "one"), card("a")]), placed);
});

check("the last-turn review includes this turn's subagent edits", () => {
  const t = tracker();
  const edit = (id: string, oldText: string, newText: string): SessionUpdate => ({
    sessionUpdate: "tool_call", toolCallId: id, title: id, status: "completed", content: [{ type: "diff", path: "/repo/" + id, oldText, newText }],
  });
  t.announce("root", { sessionId: "a" });
  t.announce("a", { sessionId: "b" });
  t.apply("a", edit("old", "1", "2"), { revision: 1 });
  t.apply("a", { sessionUpdate: "subagent_update", sessionId: "b" }, { revision: 2 });
  t.apply("b", edit("nested", "1", "2"), { revision: 2 });
  const entries: TranscriptEntry[] = [
    { kind: "subagent", childId: "a" }, { kind: "user", text: "go", attachments: [] }, { kind: "agent", text: "x", attachments: [] },
  ];
  assert.deepEqual(lastTurnFiles(withSubagentTools(entries, t.tree, 2), "/repo").map((file) => file.path), ["nested"]);
  assert.equal(withSubagentTools(entries, undefined, 2), entries);
});

check("the collapsed card summarizes the latest action", () => {
  const t = applyUpdate(createTranscript(), say("first\nsecond line\n"));
  assert.deepEqual(lastSubagentActivity(t), { kind: "text", text: "second line" });
  assert.equal(lastSubagentActivity(applyUpdate(t, { sessionUpdate: "tool_call", toolCallId: "t", title: "Run" }))?.kind, "tool");
  assert.equal(lastSubagentActivity(createTranscript()), undefined);
  assert.equal(isSubagentActive({ state: undefined }), false);
});

// ── 通知 ──

check("notices coalesce, stay bounded and drop info first", () => {
  const notice = (severity: string, title: string) => ({ sessionUpdate: "notice", severity, title }) as const;
  let list: readonly SessionNotice[] = [];
  list = pushSessionNotice(list, notice("error", "bad"));
  list = pushSessionNotice(list, notice("info", "fyi"));
  list = pushSessionNotice(list, notice("info", "fyi"));
  assert.deepEqual(list.map(({ title, count }) => [title, count]), [["bad", 1], ["fyi", 2]]);
  assert.equal(pushSessionNotice([], notice("_odd", "x"))[0].tone, "other");
  for (let i = 0; i < 3; i++) list = pushSessionNotice(list, notice("warning", "w" + i));
  assert.equal(list.length, MAX_SESSION_NOTICES);
  assert.deepEqual(list.map(({ title }) => title), ["bad", "w0", "w1", "w2"]);
  assert.equal(new Set(list.map(({ id }) => id)).size, list.length);
});

// ── 請求收尾 ──

check("a stopped child's requests are answered once, without cancelling its parent", async () => {
  const sent: { id?: unknown; method?: string; result?: unknown; params?: unknown }[] = [];
  const client = new AcpClient((line) => sent.push(JSON.parse(line)), {
    onSessionUpdate() {}, onPermissionRequest: () => new Promise(() => {}),
  });
  const receive = (message: object) => client.receive(JSON.stringify({ jsonrpc: "2.0", ...message }));
  const ask = (id: string, sessionId: string) => receive({ id, method: "session/request_permission", params: {
    sessionId, toolCall: { toolCallId: "t" }, options: [{ optionId: "y", name: "Y", kind: "allow_once" }] } });
  ask("root-1", "root");
  ask("child-1", "child");
  ask("child-2", "child");
  receive({ method: "$/cancel_request", params: { requestId: "child-1" } });
  client.withdraw("child");
  client.withdraw("child");
  assert.deepEqual(sent.map(({ id, result }) => [id, result]), ["child-1", "child-2"].map((id) => [id, { outcome: { outcome: "cancelled" } }]));
  client.cancel("root");
  assert.deepEqual(sent.slice(2).map(({ id, method }) => id ?? method), ["session/cancel", "root-1"]);
});

check("the load response is the boundary for updates delivered right after it", async () => {
  const seen: string[] = [];
  let id: unknown;
  const client = new AcpClient((line) => { id = JSON.parse(line).id; }, {
    onSessionUpdate: (_, update) => seen.push((update as SubagentUpdate).title ?? ""), onPermissionRequest: async () => ({ outcome: "cancelled" }),
  });
  const receive = (message: object) => client.receive(JSON.stringify({ jsonrpc: "2.0", ...message }));
  const announce = (title: string) => receive({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "subagent_update", sessionId: "c", title } } });
  const loading = client.reconnectSession("session/load", "s", "/", [], () => seen.push("|"));
  announce("before");
  receive({ id, result: {} });
  announce("after");
  await loading;
  assert.deepEqual(seen, ["before", "|", "after"]);
});
