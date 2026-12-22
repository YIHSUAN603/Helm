import test from "node:test";
import assert from "node:assert/strict";
import {
  acpHandoffContext, acpLauncherKey, acpPromptWithHandoff, normalizeAcpConversation, restoreAcpHistory,
  saveAcpHistory, reconcileAcpReplay, updateAcpPeer, EMPTY_CONVERSATION,
} from "../src/acp/conversation.ts";
import { normalizeWorkspaceMcp, selectWorkspaceMcp } from "../src/acp/mcp.ts";

const prior = [
  { kind: "user" as const, text: "Original goal", peerKey: "a", revision: 1 },
  { kind: "agent" as const, text: "Initial work", agent: "A", peerKey: "a", revision: 1 },
  { kind: "agent" as const, text: "Work after switching", agent: "B", peerKey: "b", revision: 2 },
];

test("ACP history remains attributed and a peer receives only unseen handoff context", () => {
  assert.deepEqual(saveAcpHistory(restoreAcpHistory(prior)), prior.map((entry) => ({
    ...entry, agent: entry.kind === "user" ? undefined : entry.agent,
  })));
  const blocks = acpPromptWithHandoff("Next action", prior, 1);
  assert.deepEqual(blocks[1], { type: "text", text: "Next action" });
  assert.equal(blocks[0].type, "text");
  assert.match(blocks[0].text, /Work after switching/);
  assert.doesNotMatch(blocks[0].text, /Initial work/);
  assert.deepEqual(acpPromptWithHandoff("No handoff", prior, 2), [{ type: "text", text: "No handoff" }]);
});

test("ACP load recovers only newest replay after an existing same-peer message", () => {
  const replay = restoreAcpHistory([...prior.slice(0, 2), {
    kind: "agent", text: "Recovered reply", agent: "A", revision: 1,
  }]);
  assert.deepEqual(reconcileAcpReplay(restoreAcpHistory(prior), replay, "a"), { entries: [replay[2]], confirmedRevision: 1 });
  assert.deepEqual(reconcileAcpReplay(restoreAcpHistory(prior), replay.slice(0, 2), "a"), { entries: [], confirmedRevision: 1 });
  assert.deepEqual(reconcileAcpReplay([], replay, "a"), { entries: replay });
});

test("ACP snapshot bounds history and allows independently replacing peer sessions", () => {
  const conversation = updateAcpPeer(updateAcpPeer({ ...EMPTY_CONVERSATION, revision: 2 }, {
    key: "a", sessionId: "old-a", seenRevision: 1,
  }), {
    key: "b", sessionId: "b", seenRevision: 2,
  });
  const updated = updateAcpPeer(conversation, { key: "a", sessionId: "new-a", seenRevision: 0 });
  const result = normalizeAcpConversation({ ...updated, history: [
    ...prior, { kind: "agent", revision: 3, text: "Impossible revision" },
  ] });
  assert.deepEqual(result?.peers.map(({ sessionId }) => sessionId), ["b", "new-a"]);
  assert.deepEqual(result?.history.map(({ text }) => text), prior.map(({ text }) => text));
  assert.equal(normalizeAcpConversation(undefined), undefined);
});

test("ACP can defer a handoff while remembering the recipient's own turns", () => {
  const conversation = normalizeAcpConversation({
    ...EMPTY_CONVERSATION,
    revision: 3,
    history: [...prior, { kind: "user", text: "Local follow-up", peerKey: "a", revision: 3 }],
    peers: [{ key: "a", sessionId: "a1", seenRevision: 1, localRevision: 3 }],
  });
  assert.equal(conversation?.peers[0].localRevision, 3);
  const preview = acpHandoffContext(conversation?.history ?? [], 1, undefined, [], { key: "a", revision: 3 });
  assert.match(preview ?? "", /Work after switching/);
  assert.doesNotMatch(preview ?? "", /Local follow-up/);
});

test("ACP persists attachment names for a file-only prompt without including them in handoff", () => {
  const history = saveAcpHistory([{
    kind: "user", text: "", revision: 1,
    attachments: [{ type: "resource_link", uri: "file:///repo/notes.txt", name: "notes.txt" }],
  }]);
  assert.deepEqual(history.map(({ text, fileNames }) => ({ text, fileNames })), [{ text: "", fileNames: ["notes.txt"] }]);
  assert.equal(acpHandoffContext(history, 0), undefined);
  assert.deepEqual(saveAcpHistory(restoreAcpHistory(history)), history);
  assert.doesNotMatch(JSON.stringify(history), /file:\/\//);
});

test("configured ACP launcher IDs survive display-label and command changes", () => {
  assert.equal(acpLauncherKey({ label: "Old", command: "", profileId: null, acp: { id: "custom", command: "old" } }),
    acpLauncherKey({ label: "New", command: "", profileId: null, acp: { id: "custom", command: "new" } }));
});

test("workspace MCP normalizes approved app configuration and reports unsupported transports", () => {
  const result = normalizeWorkspaceMcp([
    { name: "local", command: "workspace-tools", args: ["--stdio"] },
    { name: "remote", type: "http", url: "https://example.test/mcp" },
    { name: "events", type: "sse", url: "https://example.test/sse" },
  ]);
  assert.equal(result.invalid, false);
  assert.deepEqual(selectWorkspaceMcp(result.servers, { http: true }).supported.map(({ name }) => name), ["local", "remote"]);
  assert.deepEqual(selectWorkspaceMcp(result.servers, { http: true }).unsupported, ["events"]);
  assert.equal(normalizeWorkspaceMcp([{ name: "bad", type: "http", url: "file:///tmp/test" }]).invalid, true);
});

test("ACP replay hides an echoed handoff and retains the actual user prompt", () => {
  const blocks = acpPromptWithHandoff("This is my next question", prior, 0);
  if (blocks[0].type !== "text") throw new Error("Expected handoff text");
  const replay = restoreAcpHistory([
    { kind: "user", text: blocks[0].text + "\n\nThis is my next question", revision: 1 },
  ]);
  assert.deepEqual(reconcileAcpReplay([], replay, "a").entries.map((entry) => entry.kind === "user" && entry.text),
    ["This is my next question"]);
});

test("ACP replay confirms interrupted peer turns without swallowing newer cross-agent context", () => {
  const interrupted = { kind: "user" as const, text: "Keep going", peerKey: "a", revision: 3 };
  const newer = { kind: "agent" as const, text: "New work elsewhere", agent: "B", peerKey: "b", revision: 4 };
  const local = restoreAcpHistory([...prior, interrupted, newer]);
  const handoff = acpPromptWithHandoff(interrupted.text, prior, 1)[0];
  if (handoff.type !== "text") throw new Error("Expected handoff text");
  const replay = restoreAcpHistory([
    ...prior.slice(0, 2),
    { ...interrupted, text: handoff.text + "\n\n" + interrupted.text },
  ]);
  const recovered = reconcileAcpReplay(local, replay, "a");
  assert.deepEqual(recovered, { entries: [], confirmedRevision: 3 });
  const next = acpPromptWithHandoff("Next", [...prior, interrupted, newer], recovered.confirmedRevision ?? 1);
  assert.equal(next[0].type, "text");
  assert.match(next[0].text, /New work elsewhere/);
  assert.doesNotMatch(next[0].text, /Keep going/);
  assert.equal(reconcileAcpReplay(local, replay.slice(0, 2), "a").confirmedRevision, 1);
});

test("ACP replay cannot use one repeated prompt as proof of two saved turns", () => {
  const repeated = { ...prior[0], revision: 3 };
  const local = restoreAcpHistory([...prior, repeated]);
  const replay = restoreAcpHistory(prior.slice(0, 2));
  assert.equal(reconcileAcpReplay(local, replay, "a").confirmedRevision, 1);
});

test("ACP replay anchors to the latest repeated reply when old turns fell out of local history", () => {
  const old = { kind: "agent" as const, text: "Done", agent: "A", peerKey: "a", revision: 1 };
  const current = { ...old, revision: 5 };
  const next = { ...old, text: "Recovered follow-up", revision: 6 };
  const local = restoreAcpHistory([current]);
  const replay = restoreAcpHistory([old, current, next]);
  assert.deepEqual(reconcileAcpReplay(local, replay, "a"), { entries: [replay[2]], confirmedRevision: 5 });
});

test("ACP replay does not confirm an interrupted prompt using a match before the previous identifiable turn", () => {
  const old = { kind: "user" as const, text: "Continue", peerKey: "a", revision: 1 };
  const confirmed = { kind: "agent" as const, text: "Previous work done", agent: "A", peerKey: "a", revision: 4 };
  const interrupted = { ...old, revision: 5 };
  const local = restoreAcpHistory([confirmed, interrupted]);
  const replay = restoreAcpHistory([old, confirmed]);
  assert.deepEqual(reconcileAcpReplay(local, replay, "a"), { entries: [], confirmedRevision: 4 });
});
