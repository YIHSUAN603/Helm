import test from "node:test";
import assert from "node:assert/strict";
import { AcpClient, AcpRequestError } from "../src/acp/client.ts";
import { attributeAcpEntries, archiveAcpEntries, reconcileAcpReplay } from "../src/acp/conversation.ts";
import {
  decodeSessionListResult, droppedOldest, EMPTY_SESSION_LIST, filterSessionInfos, findOpenConversation, mergeSessionPage,
  SESSION_LIST_CAP, sessionFromHistory, supportsSessionHistory,
} from "../src/acp/sessionList.ts";
import { AcpHistoryMissing, classifyAcpStartupFailure } from "../src/acp/startup.ts";
import { applyUpdate, createTranscript, TRANSCRIPT_ENTRY_CAP } from "../src/acp/transcript.ts";
import type { SessionUpdate } from "../src/acp/types.ts";
import type { Session } from "../src/store/sessions.ts";

const info = (sessionId: string, extra = {}) => ({ sessionId, cwd: "/repo", ...extra });
const page = (ids: string[], nextCursor?: string) => ({ sessions: ids.map((id) => info(id)), nextCursor, truncated: false });

test("the history needs session/list plus a way to reconnect", () => {
  const list = {};
  assert.equal(supportsSessionHistory({ loadSession: true, sessionCapabilities: { list } }), true);
  assert.equal(supportsSessionHistory({ sessionCapabilities: { list, resume: {} } }), true);
  assert.equal(supportsSessionHistory({ sessionCapabilities: { list } }), false);
  assert.equal(supportsSessionHistory({ loadSession: true, sessionCapabilities: { resume: {} } }), false);
  assert.equal(supportsSessionHistory({ loadSession: true }), false);
});

test("a page keeps valid rows, cleans titles and ignores _meta", () => {
  assert.deepEqual(decodeSessionListResult({
    sessions: [
      info("a", { title: "Fix \u001b[31mred\u001b[0m\n  \u202ebug", updatedAt: "2025-10-29T14:22:15Z", _meta: { x: 1 } }),
      info("b", { title: null, updatedAt: "not a date" }),
      info("c", { title: 5, updatedAt: 7, cwd: "C:\\repo" }),
      info("d", { cwd: "\\\\server\\share" }),
      info("relative", { cwd: "repo" }), info("", {}), info("bad\u0007id"), info("bad-cwd", { cwd: "/a\nb" }),
      { sessionId: "no-cwd" }, null, "text",
    ],
    nextCursor: "opaque ==",
    _meta: {},
  }), {
    sessions: [
      { sessionId: "a", cwd: "/repo", title: "Fix red bug", updatedAt: Date.UTC(2025, 9, 29, 14, 22, 15) },
      { sessionId: "b", cwd: "/repo" }, { sessionId: "c", cwd: "C:\\repo" }, { sessionId: "d", cwd: "\\\\server\\share" },
    ],
    nextCursor: "opaque ==", truncated: false,
  });
  assert.deepEqual(decodeSessionListResult({ sessions: [], nextCursor: null }), { sessions: [], nextCursor: undefined, truncated: false });
  for (const bad of [null, {}, { sessions: {} }, { sessions: [], nextCursor: 3 }, { sessions: [], nextCursor: "x".repeat(70_000) }]) {
    assert.equal(decodeSessionListResult(bad), null);
  }
  const huge = decodeSessionListResult({ sessions: Array.from({ length: SESSION_LIST_CAP + 5 }, (_, i) => info("s" + i, { title: "t".repeat(9_000) })) });
  assert.equal(huge?.sessions.length, SESSION_LIST_CAP);
  assert.equal(huge?.truncated, true);
  assert.ok((huge?.sessions[0].title?.length ?? 0) <= 200);
});

test("pages append in agent order without duplicates and end safely", () => {
  let list = mergeSessionPage(EMPTY_SESSION_LIST, page(["a", "b", "a"], "p2"));
  assert.equal(list.nextCursor, "p2");
  list = mergeSessionPage(list, page(["b", "c"], "p3"), "p2");
  assert.deepEqual(list.items.map((item) => item.sessionId), ["a", "b", "c"]);
  assert.equal(list.nextCursor, "p3");
  // 重複給用過的 cursor：視為結束，不會一直載入同一頁。
  assert.equal(mergeSessionPage(list, page(["d"], "p2"), "p3").nextCursor, undefined);
  assert.equal(mergeSessionPage(list, page(["d"], "p3"), "p3").nextCursor, undefined);
  assert.equal(mergeSessionPage(list, page(["d"]), "p3").nextCursor, undefined);

  const ids = Array.from({ length: SESSION_LIST_CAP }, (_, i) => "s" + i);
  const exact = mergeSessionPage(EMPTY_SESSION_LIST, page(ids));
  assert.equal(exact.capped, false);
  const full = mergeSessionPage(EMPTY_SESSION_LIST, page(ids, "more"));
  assert.deepEqual([full.capped, full.nextCursor], [true, undefined]);
  const over = mergeSessionPage(mergeSessionPage(EMPTY_SESSION_LIST, page(["x"], "n")), page(ids), "n");
  assert.deepEqual([over.items.length, over.capped], [SESSION_LIST_CAP, true]);
});

test("search matches every word across title, folder and id", () => {
  const items = [info("a1", { title: "Fix Login" }), info("b2", { title: "Docs", cwd: "/work/login-page" }), info("c3")];
  const ids = (query: string) => filterSessionInfos(items, query).map((item) => item.sessionId);
  assert.deepEqual(ids("LOGIN"), ["a1", "b2"]);
  assert.deepEqual(ids("login work"), ["b2"]);
  assert.deepEqual(ids("C3"), ["c3"]);
  assert.deepEqual(ids("nothing"), []);
  assert.equal(filterSessionInfos(items, "  "), items);
});

test("the client sends only the given params and passes the cursor back unchanged", async () => {
  const sent: { id: number; method: string; params: unknown }[] = [];
  const client = new AcpClient((line) => sent.push(JSON.parse(line)), {
    onSessionUpdate() {}, onPermissionRequest: async () => ({ outcome: "cancelled" }),
  });
  const answer = (message: object) => client.receive(JSON.stringify({ jsonrpc: "2.0", id: sent.at(-1)?.id, ...message }));
  const first = client.listSessions({});
  assert.deepEqual([sent[0].method, sent[0].params], ["session/list", {}]);
  answer({ result: { sessions: [info("a")], nextCursor: "c==" } });
  assert.equal((await first).nextCursor, "c==");
  const second = client.listSessions({ cwd: "/repo", cursor: "c==" });
  assert.deepEqual(sent[1].params, { cwd: "/repo", cursor: "c==" });
  answer({ error: { code: -32602, message: "Invalid cursor" } });
  await assert.rejects(second, AcpRequestError);
  const third = client.listSessions({});
  answer({ result: { nope: [] } });
  await assert.rejects(third, /Invalid ACP result for session\/list/);
});

const source: Session = {
  id: "pane", kind: "acp", title: "My pane", titleLocked: true, status: "busy", createdAt: 1, workspaceId: "space",
  cwd: "/other", env: { RECIPE: "1" }, agentId: "codex", agentLabel: "Codex", goal: { text: "g", at: 1 }, pinned: true,
  acp: { command: "codex-acp", args: ["--x"], env: { A: "1" }, sessionId: "current" },
  acpConversation: { activeKey: "launcher:codex", revision: 4, history: [{ kind: "user", text: "mine", revision: 4 }], peers: [] },
};

test("continuing a conversation uses a clean session and leaves the source alone", () => {
  const before = structuredClone(source);
  const next = sessionFromHistory(source, "launcher:codex", { ...info("old"), title: "Fix login" }, "new-id", 9);
  assert.deepEqual(next, {
    id: "new-id", kind: "acp", acp: { command: "codex-acp", args: ["--x"], env: { A: "1" }, sessionId: "old" },
    acpConversation: { activeKey: "launcher:codex", revision: 0, history: [], peers: [] },
    title: "Fix login", status: "idle", createdAt: 9, workspaceId: "space", cwd: "/repo", env: { RECIPE: "1" },
    agentId: "codex", agentLabel: "Codex", agentRunning: true, agentSessionIds: ["old"],
  });
  assert.deepEqual(source, before);
  assert.equal(sessionFromHistory(source, "k", info("old"), "n", 9)?.title, "Codex");
  assert.equal(sessionFromHistory({ ...source, acp: undefined }, "k", info("old"), "n", 9), undefined);
});

test("an open conversation is found by launcher and session id together", () => {
  const other: Session = { ...source, id: "claude", acpConversation: { activeKey: "launcher:claude", revision: 0, history: [], peers: [] } };
  const pty: Session = { ...source, id: "pty", kind: "pty" };
  const keyOf = (session: Session) => session.acpConversation?.activeKey ?? "";
  const find = (key: string, id: string) => findOpenConversation([pty, other, source], key, id, keyOf);
  assert.equal(find("launcher:codex", "current"), "pane");
  assert.equal(find("launcher:claude", "current"), "claude");
  assert.equal(find("launcher:codex", "old"), undefined);
});

test("a replay into an empty pane keeps tools and images and reports what it dropped", () => {
  const image = { type: "image" as const, mimeType: "image/png", data: "iVBORw0KGgo=" };
  const updates: SessionUpdate[] = [];
  for (let i = 0; i < TRANSCRIPT_ENTRY_CAP / 2; i++) {
    updates.push({ sessionUpdate: "user_message_chunk", messageId: "u" + i, content: { type: "text", text: "ask " + i } });
    updates.push({ sessionUpdate: "tool_call", toolCallId: "t" + i, title: "Read", status: "pending" });
    updates.push({ sessionUpdate: "tool_call_update", toolCallId: "t" + i, status: "completed", content: [{ type: "content", content: image }] });
  }
  let transcript = createTranscript();
  let dropped = false;
  const play = (update: SessionUpdate) => {
    const next = applyUpdate(transcript, update);
    dropped ||= droppedOldest(transcript.entries, next.entries);
    transcript = next;
  };
  updates.forEach(play);
  assert.equal(transcript.entries.length, TRANSCRIPT_ENTRY_CAP);
  // 剛好滿、以及滿了之後只更新既有項目，都不算裁掉。
  play({ sessionUpdate: "tool_call_update", toolCallId: "t0", title: "Read again" });
  play({ sessionUpdate: "tool_call_update", toolCallId: "t99", title: "Read again" });
  assert.equal(dropped, false);
  play({ sessionUpdate: "agent_message_chunk", messageId: "a", content: { type: "text", text: "done" } });
  assert.equal(dropped, true);
  assert.equal(transcript.entries.length, TRANSCRIPT_ENTRY_CAP);

  const recovered = reconcileAcpReplay([], transcript.entries, "k");
  const entries = archiveAcpEntries(attributeAcpEntries({ ...transcript, entries: recovered.entries }, "Codex", "k", 1).entries);
  assert.equal(entries.length, TRANSCRIPT_ENTRY_CAP);
  assert.ok(entries.every((entry) => entry.archived && entry.revision === 1));
  const tool = entries.findLast((entry) => entry.kind === "tool");
  assert.deepEqual(tool?.kind === "tool" && tool.tool.content, [{ type: "content", content: image }]);
});

test("a conversation that cannot be reconnected has its own failure kind", () => {
  assert.deepEqual(classifyAcpStartupFailure({
    error: new AcpHistoryMissing("session not found; sign in"), details: "session not found; sign in",
  }), { kind: "historyMissing" });
});
