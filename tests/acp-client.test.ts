import assert from "node:assert/strict";
import { test as check } from "node:test";
import { AcpClient, AcpRequestError } from "../src/acp/client.ts";
import type { PermissionContext } from "../src/acp/client.ts";
import type { PermissionOutcome, PermissionRequest, SessionUpdate } from "../src/acp/types.ts";

function fake(
  onPermissionRequest: (request: PermissionRequest, context: PermissionContext) => Promise<PermissionOutcome> = async () => ({ outcome: "cancelled" }),
  onSessionUpdate?: (sessionId: string, update: SessionUpdate) => void,
) {
  const sent: Record<string, unknown>[] = [];
  const updates: { sessionId: string; update: SessionUpdate }[] = [];
  const errors: string[] = [];
  const client = new AcpClient((line) => {
    assert.ok(!line.includes("\n"));
    sent.push(JSON.parse(line));
  }, {
    onSessionUpdate: (sessionId, update) => {
      updates.push({ sessionId, update });
      onSessionUpdate?.(sessionId, update);
    },
    onPermissionRequest,
    onProtocolError: (reason) => errors.push(reason),
  });
  const receive = (message: object) => client.receive(JSON.stringify({ jsonrpc: "2.0", ...message }));
  const reply = (result: unknown, id = sent.at(-1)?.id) => receive({ id, result });
  return { client, sent, reply, receive, updates, errors };
}

function permission(id: string | number, sessionId: string) {
  return {
    id, method: "session/request_permission", params: {
      sessionId, toolCall: { toolCallId: "tool" },
      options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }],
    },
  };
}

check("initialize, new session and prompt round trip with capability restrictions", async () => {
  const { client, sent, receive, reply, updates, errors } = fake();
  const initializing = client.initialize();
  assert.equal(sent[0].method, "initialize");
  const params = sent[0].params as Record<string, unknown>;
  assert.equal(params.protocolVersion, 1);
  assert.equal(params.clientInfo.name, "helm");
  assert.deepEqual(params.clientCapabilities, {
    fs: { readTextFile: false, writeTextFile: false }, terminal: false,
    session: { configOptions: { boolean: {} }, compaction: {}, notices: {} },
    _meta: { terminal_output: true, terminal_output_delta: true },
  });
  reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  assert.equal((await initializing).agentCapabilities.loadSession, true);

  const opening = client.newSession("/repo");
  assert.equal(sent[1].method, "session/new");
  assert.deepEqual(sent[1].params, { cwd: "/repo", mcpServers: [] });
  reply({ sessionId: "s" });
  assert.equal((await opening).sessionId, "s");

  const blocks = [{ type: "text", text: "first\nsecond" }] as const;
  const prompting = client.prompt("s", blocks);
  assert.equal(sent[2].method, "session/prompt");
  assert.deepEqual(sent[2].params, { sessionId: "s", prompt: blocks });
  receive({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "future" } } });
  receive({ method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: blocks[0] } } });
  reply({ stopReason: "end_turn" });
  assert.deepEqual(await prompting, { stopReason: "end_turn" });
  assert.equal(updates.length, 1);
  assert.equal(updates[0].sessionId, "s");
  assert.deepEqual(errors, []);
});

check("matches out-of-order replies and rejects structured errors and invalid results", async () => {
  const { client, sent, receive, reply } = fake();
  const first = client.newSession("/first");
  const second = client.newSession("/second");
  reply({ sessionId: "second" }, sent[1].id);
  receive({ id: sent[0].id, error: { code: -32000, message: "Denied", data: { reason: "test" } } });
  assert.equal((await second).sessionId, "second");
  await assert.rejects(first, (error: unknown) => {
    assert.ok(error instanceof AcpRequestError);
    assert.equal(error.code, -32000);
    assert.equal(error.message, "Denied");
    assert.deepEqual(error.data, { reason: "test" });
    return true;
  });
  const unsupported = client.initialize();
  reply({ protocolVersion: 2 });
  await assert.rejects(unsupported, /Unsupported ACP protocol version/);
  const malformed = client.prompt("s", []);
  reply({ stopReason: 42 });
  await assert.rejects(malformed, /Invalid ACP result/);
  const future = client.prompt("s", []);
  reply({ stopReason: "future_stop_reason" });
  assert.deepEqual(await future, { stopReason: "unknown" });
});

check("sets config and mode with ACP field names", async () => {
  const { client, sent, reply } = fake();
  const config = client.setConfigOption("s", "flag", true);
  assert.equal(sent[0].method, "session/set_config_option");
  assert.deepEqual(sent[0].params, { sessionId: "s", configId: "flag", type: "boolean", value: true });
  reply({ configOptions: [] });
  assert.deepEqual(await config, { configOptions: [] });
  const mode = client.setMode("s", "ask");
  assert.equal(sent[1].method, "session/set_mode");
  assert.deepEqual(sent[1].params, { sessionId: "s", modeId: "ask" });
  reply({});
  assert.deepEqual(await mode, {});
  const nullMode = client.setMode("s", "code");
  reply(null);
  assert.deepEqual(await nullMode, {});
  const select = client.setConfigOption("s", "model", "m2");
  assert.deepEqual(sent[3].params, { sessionId: "s", configId: "model", value: "m2" });
  reply({ configOptions: [] });
  await select;
});

check("rejects unknown methods, including fs, and reports invalid input", () => {
  const { client, sent, receive, errors } = fake();
  receive({ method: "fs/read_text_file", id: "fs" });
  assert.deepEqual(sent[0], { jsonrpc: "2.0", id: "fs", error: { code: -32601, message: "Method not found" } });
  receive({ method: "session/request_permission", id: 7, params: {} });
  assert.equal(sent[1].error.code, -32602);
  client.receive("bad");
  assert.equal(errors.length, 1);
});

check("cancel immediately answers only its session's permissions once, including reused IDs", async () => {
  const settle: ((choice: PermissionOutcome) => void)[] = [];
  const contexts: PermissionContext[] = [];
  const { client, sent, receive } = fake((_request, context) => {
    contexts.push(context);
    return new Promise((resolve) => settle.push(resolve));
  });
  const selected = { outcome: "selected", optionId: "yes" } as const;
  receive(permission("same", "s"));
  receive(permission(8, "s"));
  receive(permission(9, "other"));
  const aborted: (string | number)[] = [];
  for (const context of contexts) {
    context.signal.addEventListener("abort", () => aborted.push(context.id));
  }
  assert.deepEqual(contexts.map(({ id }) => id), ["same", 8, 9]);
  client.cancel("s");
  assert.deepEqual(aborted, ["same", 8]);
  assert.equal(contexts[2].signal.aborted, false);
  assert.deepEqual(sent, [
    { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: "s" } },
    { jsonrpc: "2.0", id: "same", result: { outcome: { outcome: "cancelled" } } },
    { jsonrpc: "2.0", id: 8, result: { outcome: { outcome: "cancelled" } } },
  ]);
  receive(permission("same", "other"));
  settle[0](selected);
  settle[1](selected);
  await Promise.resolve();
  assert.equal(sent.length, 3);
  settle[2](selected);
  settle[3](selected);
  await Promise.resolve();
  assert.equal(contexts[3].signal.aborted, false);
  assert.deepEqual(sent.slice(3).map(({ id, result }) => [id, result]), [
    [9, { outcome: selected }], ["same", { outcome: selected }],
  ]);
});

check("permission rejection is cancelled and disposal releases pending requests", async () => {
  const { client, sent, receive, errors } = fake(async () => { throw new Error("failed"); });
  receive(permission(1, "s"));
  await Promise.resolve();
  assert.deepEqual(sent[0].result, { outcome: { outcome: "cancelled" } });
  const first = client.newSession("/one");
  const second = client.prompt("s", []);
  client.dispose("transport closed");
  await Promise.all([assert.rejects(first, /transport closed/), assert.rejects(second, /transport closed/)]);
  receive(permission(2, "s"));
  client.receive("bad");
  await assert.rejects(client.newSession("/two"), /transport closed/);
  assert.equal(sent.length, 3);
  assert.deepEqual(errors, []);
});

check("rejects long agent errors and malformed responses without leaving the request pending", async () => {
  const { client, sent, receive, reply, errors } = fake();
  const faulty = client.prompt("s", []);
  receive({ id: sent[0].id, error: { code: -32603, message: "x".repeat(5000), data: "y".repeat(1024 ** 2 + 1) } });
  await assert.rejects(faulty, (error: unknown) => {
    assert.ok(error instanceof AcpRequestError);
    assert.equal(error.code, -32603);
    assert.equal(error.message.length, 4096);
    assert.match(error.message, /\[truncated\]$/);
    assert.equal(error.data, undefined);
    return true;
  });

  const malformed = client.prompt("s", []);
  const valid = client.newSession("/repo");
  receive({ id: sent[1].id, error: { code: "bad", message: "bad" } });
  await assert.rejects(malformed, /Invalid ACP response/);
  reply({ sessionId: "s" }, sent[2].id);
  assert.equal((await valid).sessionId, "s");
  assert.deepEqual(errors, ["Invalid ACP JSON-RPC message"]);
});

check("accepts CRLF lines and keeps dispatching after an update handler throws", async () => {
  let throwOnce = true;
  const { client, reply, updates, errors } = fake(undefined, () => {
    if (throwOnce) {
      throwOnce = false;
      throw new Error("handler error");
    }
  });
  const message = JSON.stringify({
    jsonrpc: "2.0", method: "session/update",
    params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } },
  });
  client.receive("");
  client.receive("\r");
  client.receive(message + "\r");
  client.receive(message);
  const prompt = client.prompt("s", []);
  reply({ stopReason: "end_turn" });
  assert.deepEqual(await prompt, { stopReason: "end_turn" });
  assert.equal(updates.length, 2);
  assert.deepEqual(errors, ["ACP session update handler failed"]);
});

check("dispose aborts pending approval signals without writing a reply", async () => {
  let context: PermissionContext | undefined;
  const { client, sent, receive } = fake((_request, received) => {
    context = received;
    return new Promise((resolve) => received.signal.addEventListener("abort", () => resolve({ outcome: "cancelled" })));
  });
  receive(permission(7, "s"));
  assert.ok(context);
  assert.equal(context.id, 7);
  assert.equal(context.signal.aborted, false);
  client.dispose("transport closed");
  assert.equal(context.signal.aborted, true);
  await Promise.resolve();
  assert.deepEqual(sent, []);
});

check("answers malformed incoming request envelopes without consuming an outgoing ID", async () => {
  const { client, sent, receive, reply, errors } = fake();
  const session = client.newSession("/repo");
  const id = sent[0].id;
  receive({ id, method: "session/request_permission", params: "bad" });
  assert.deepEqual(sent[1], { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request" } });
  receive({ id: 1.5, method: "session/request_permission", params: {} });
  assert.equal(sent.length, 2);
  reply({ sessionId: "s" }, id);
  assert.equal((await session).sessionId, "s");
  assert.equal(errors.length, 2);
});

check("ACP load and resume reuse saved IDs and workspace MCP transport settings", async () => {
  const { client, sent, reply } = fake();
  const mcpServers = [{ name: "shared", command: "/app/stdio-tools", env: [], args: [] }];
  for (const method of ["session/load", "session/resume"] as const) {
    const reconnecting = client.reconnectSession(method, "existing", "/repo", mcpServers);
    assert.equal(sent.at(-1)?.method, method);
    assert.deepEqual(sent.at(-1)?.params, { sessionId: "existing", cwd: "/repo", mcpServers });
    reply({});
    assert.equal((await reconnecting).sessionId, "existing");
  }
});

check("exposes only protocol-driven authentication methods and authenticates an explicit selection", async () => {
  const { client, sent, reply } = fake();
  const initialize = client.initialize();
  reply({
    protocolVersion: 1,
    authMethods: [
      { id: "legacy", name: "Legacy sign-in" },
      { id: "account", name: "Provider account", description: "Opens the browser", type: "agent" },
      { id: "terminal", name: "Terminal", type: "terminal", args: ["--login"] },
      { id: "future", name: "Future", type: "future" },
    ],
  });
  assert.deepEqual((await initialize).authMethods, [
    { id: "legacy", name: "Legacy sign-in", description: undefined },
    { id: "account", name: "Provider account", description: "Opens the browser" },
  ]);

  const authenticating = client.authenticate("account");
  assert.equal(sent[1].method, "authenticate");
  assert.deepEqual(sent[1].params, { methodId: "account" });
  reply({});
  assert.deepEqual(await authenticating, {});
});

check("initialize advertises prompt suggestions only when enabled", () => {
  const base = { configOptions: { boolean: {} }, compaction: {}, notices: {} };
  for (const [promptSuggestions, session] of [[true, { ...base, promptSuggestions: {} }], [false, base]] as const) {
    const { client, sent } = fake();
    void client.initialize({ promptSuggestions }).catch(() => {});
    const params = sent[0].params as { clientCapabilities: { session?: object } };
    assert.deepEqual(params.clientCapabilities.session, session);
    client.dispose();
  }
});
