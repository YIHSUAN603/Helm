import assert from "node:assert/strict";
import { test as check } from "node:test";
import {
  decodeConfigResult, decodeInitializeResult, decodeLine, decodeNewSessionResult, decodePermissionRequest, decodeSessionUpdate,
} from "../src/acp/decode.ts";

const update = (item: unknown) => decodeSessionUpdate({ sessionId: "session", update: item })?.update ?? null;

check("rejects malformed JSON-RPC envelopes and accepts valid message shapes", () => {
  for (const line of [
    "{", "[]", '{"id":1,"result":null}', '{"jsonrpc":"1.0","id":1,"result":null}',
    '{"jsonrpc":"2.0","id":1,"result":null,"error":{}}',
    '{"jsonrpc":"2.0","method":"test","params":4}',
    '{"jsonrpc":"2.0","id":1,"method":"test","result":0}',
    '{"jsonrpc":"2.0","id":1,"error":{"code":"bad","message":"bad"}}',
    '{"jsonrpc":"2.0","id":1,"result":null}\n',
  ]) {
    const decoded = decodeLine(line);
    assert.ok(decoded && "error" in decoded && !("kind" in decoded), line);
  }
  assert.deepEqual(decodeLine('{"jsonrpc":"2.0","id":1,"result":null}'), { kind: "result", id: 1, result: null });
  assert.equal(decodeLine('{"jsonrpc":"2.0","method":"session/update"}').kind, "notification");
  assert.equal(decodeLine('{"jsonrpc":"2.0","id":"id","method":"session/request_permission"}').kind, "request");
});

check("truncates display strings, strips controls and preserves newlines and tabs", () => {
  const long = update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x".repeat(1024 ** 2 + 1) } });
  assert.ok(long?.sessionUpdate === "agent_message_chunk" && long.content.type === "text");
  assert.equal(long.content.text.length, 1024 ** 2);
  assert.match(long.content.text, /\[truncated\]$/);
  const tool = update({ sessionUpdate: "tool_call", toolCallId: "x", title: "x".repeat(4097) });
  assert.ok(tool?.sessionUpdate === "tool_call");
  assert.equal(tool.title.length, 4096);
  assert.match(tool.title, /\[truncated\]$/);
  assert.equal(update({ sessionUpdate: "tool_call_update", toolCallId: "x".repeat(257) }), null);
  assert.equal(update({ sessionUpdate: "tool_call_update", toolCallId: "x\x1b" }), null);
  const chunk = update({
    sessionUpdate: "agent_message_chunk", messageId: "message",
    content: { type: "text", text: "a\x00\x1b\x7f\x9fb\n\t\r" },
  });
  assert.deepEqual(chunk, {
    sessionUpdate: "agent_message_chunk", messageId: "message", content: { type: "text", text: "ab\n\t" },
  });
});

check("ignores unknown updates and rejects malformed nested fields", () => {
  assert.equal(update({ sessionUpdate: "future_update", content: true }), null);
  assert.equal(update({ sessionUpdate: "tool_call", toolCallId: "x" }), null);
  assert.equal(update({ sessionUpdate: "usage_update", used: -1, size: 100 }), null);
  assert.equal(update({ sessionUpdate: "usage_update", used: 10, size: 100, cost: { amount: Infinity, currency: "USD" } }), null);
  assert.equal(update({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "go", description: "Go", input: {} }] }), null);
  assert.deepEqual(update({ sessionUpdate: "tool_call_update", toolCallId: "x", title: null }), {
    sessionUpdate: "tool_call_update", toolCallId: "x",
  });
});

check("decodes content blocks and session metadata", () => {
  const content = [
    { type: "image", data: "eA==", mimeType: "image/png" },
    { type: "audio", data: "eA==", mimeType: "audio/wav" },
    { type: "resource", resource: { uri: "file:///x", text: "hi" } },
    { type: "resource", resource: { uri: "file:///x", blob: "eA==" } },
    { type: "resource_link", uri: "file:///x", name: "x", size: 2 },
  ];
  for (const block of content) {
    assert.ok(update({ sessionUpdate: "user_message_chunk", content: block }));
  }
  const session = decodeNewSessionResult({
    sessionId: "s",
    modes: { currentModeId: "a", availableModes: [{ id: "a", name: "A" }] },
    configOptions: [
      { id: "flag", type: "boolean", name: "Flag", currentValue: false },
      { id: "mode", type: "select", name: "Mode", currentValue: "a",
        options: [{ group: "g", name: "Group", options: [{ value: "a", name: "A" }] }] },
    ],
  });
  assert.equal(session?.modes?.currentModeId, "a");
  assert.equal(session?.configOptions?.length, 2);
  assert.equal(decodeInitializeResult({ protocolVersion: 1, agentCapabilities: { loadSession: "yes" } }), null);
});

check("decodes permission options with exact IDs and sanitized labels", () => {
  const request = {
    sessionId: "session", toolCall: { toolCallId: "call" },
    options: [{ optionId: "yes", name: "A\x9b31mllow", kind: "allow_once" }],
  };
  assert.deepEqual(decodePermissionRequest(request)?.options, [{ optionId: "yes", name: "Allow", kind: "allow_once" }]);
  assert.equal(decodePermissionRequest({ ...request, options: [...request.options, ...request.options] }), null);
  assert.equal(decodePermissionRequest({ ...request, options: [{ ...request.options[0], kind: "future-kind" }] })?.options[0].kind, "future-kind");
  assert.equal(decodePermissionRequest({ ...request, options: [{ ...request.options[0], kind: 1 }] }), null);
});

check("normalizes omitted diff old text and preserves explicit title clearing", () => {
  const tool = update({
    sessionUpdate: "tool_call_update", toolCallId: "a",
    content: [{ type: "diff", path: "/a", newText: "new" }],
  });
  assert.ok(tool?.sessionUpdate === "tool_call_update");
  assert.deepEqual(tool.content, [{ type: "diff", path: "/a", oldText: null, newText: "new" }]);
  assert.equal(update({ sessionUpdate: "session_info_update", title: null })?.title, null);
});

check("retains completion and useful diff metadata when opaque data or display text is too large", () => {
  const oversized = "x".repeat(1024 ** 2 + 1);
  const decoded = decodeLine(JSON.stringify({
    jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: {
      sessionUpdate: "tool_call_update", toolCallId: "x", status: "completed",
      rawInput: { output: oversized }, rawOutput: oversized,
      content: [{ type: "diff", path: "/a", oldText: oversized, newText: oversized }],
    } },
  }) + "\r");
  assert.ok(decoded && "kind" in decoded && decoded.kind === "notification");
  const tool = decodeSessionUpdate(decoded.params)?.update;
  assert.ok(tool?.sessionUpdate === "tool_call_update");
  assert.equal(tool.status, "completed");
  assert.equal(tool.rawInput, undefined);
  assert.equal(tool.rawOutput, undefined);
  const diff = tool.content?.[0];
  assert.ok(diff?.type === "diff" && diff.oldText !== null);
  assert.equal(diff.path, "/a");
  for (const content of [diff.oldText, diff.newText]) {
    assert.equal(content.length, 1024 ** 2);
    assert.match(content, /\[truncated\]$/);
  }
});

check("maps new tool kinds to other and skips unsupported statuses and content items", () => {
  const tool = update({
    sessionUpdate: "tool_call_update", toolCallId: "x", kind: "future_kind", status: "future_status",
    content: [
      { type: "future_content" },
      { type: "content", content: { type: "future_block" } },
      { type: "terminal", terminalId: "term" },
    ],
  });
  assert.deepEqual(tool, {
    sessionUpdate: "tool_call_update", toolCallId: "x", kind: "other",
    content: [{ type: "terminal", terminalId: "term" }],
  });
});

check("preserves completion, file info and permission requests beside invalid content and locations", () => {
  const validDiff = { type: "diff", path: "/keep", oldText: null, newText: "file" };
  const validLocation = { path: "/keep", line: 12 };
  const tool = {
    toolCallId: "x", status: "completed",
    content: [
      { type: "content", content: { type: "image", data: "A".repeat(1024 ** 2 + 1), mimeType: "image/png" } },
      { type: "content", content: { type: "resource", resource: { uri: "file:///a", blob: "A".repeat(1024 ** 2 + 1) } } },
      { type: "content", content: { type: "resource_link", uri: "x".repeat(4097), name: "large" } },
      { ...validDiff, path: "x".repeat(4097) },
      { type: "terminal", terminalId: 1 },
      validDiff,
    ],
    locations: [
      { path: "x".repeat(4097) }, { path: "/bad", line: -1 },
      { path: "/bad", line: 2.5 }, null, validLocation,
    ],
  };
  const result = { toolCallId: "x", status: "completed", content: [validDiff], locations: [validLocation] };
  assert.deepEqual(update({ sessionUpdate: "tool_call_update", ...tool }), { sessionUpdate: "tool_call_update", ...result });
  assert.deepEqual(decodePermissionRequest({
    toolCall: tool, sessionId: "s", options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }],
  })?.toolCall, result);
});

check("keeps supported config and mode entries and allows empty select values", () => {
  const options = [
    { type: "text", id: "future", name: "Future", currentValue: "x" },
    { type: "boolean", id: "broken", name: "Broken", currentValue: "yes" },
    { type: "select", id: "bad", name: "Bad", currentValue: "\x00", options: [] },
    { type: "select", id: "model", name: "Model", currentValue: "", options: [{ value: "", name: "Default" }] },
  ];
  const result = decodeNewSessionResult({
    sessionId: "s", configOptions: options,
    modes: { currentModeId: "ask", availableModes: [{ id: 1, name: "Bad" }, { id: "ask", name: "Ask" }] },
  });
  assert.equal(result?.sessionId, "s");
  assert.deepEqual(result?.modes?.availableModes.map(({ id }) => id), ["ask"]);
  const config = result?.configOptions?.[0];
  assert.ok(config?.type === "select" && config.options.length === 1);
  assert.equal(config.currentValue, "");
  assert.equal(config.options[0].value, "");
  assert.equal(result?.configOptions?.length, 1);
  assert.deepEqual(decodeConfigResult({ configOptions: options })?.configOptions, result.configOptions);
  assert.deepEqual(update({ sessionUpdate: "config_option_update", configOptions: options })?.configOptions, result.configOptions);
  assert.deepEqual(decodeNewSessionResult({ sessionId: "s", configOptions: {}, modes: [] }), {
    sessionId: "s", configOptions: undefined, modes: undefined,
  });
});

check("keeps usable plan entries when priority or status grows new values", () => {
  assert.deepEqual(update({ sessionUpdate: "plan", entries: [
    { content: "First", priority: "critical", status: "pending" },
    { content: "Future status", priority: "medium", status: "future" },
    { content: "Last", priority: "low", status: "completed" },
  ] }), { sessionUpdate: "plan", entries: [
    { content: "First", priority: "medium", status: "pending" },
    { content: "Last", priority: "low", status: "completed" },
  ] });
});

check("decodes prompt suggestions, dropping bad ones and keeping the rest", () => {
  const text = (value: unknown) => ({ type: "text", text: value });
  const link = { type: "resource_link", uri: "file:///a", name: "a" };
  const decode = (suggestions: unknown) => update({ sessionUpdate: "prompt_suggestions_update", suggestions });
  const decoded = decode([
    { prompt: [text("Run\x1b[31m the\x00 tests"), link] },
    null,
    { prompt: "no" },
    { prompt: [text("ok"), { type: "image", data: "x", mimeType: "image/png" }] },
    { prompt: [text("ok"), text(3)] },
    { prompt: [text("ok"), { type: "future" }] },
    { prompt: [text("  \n\t")] },
    { prompt: [] },
    { prompt: [text("second")] },
  ]);
  assert.ok(decoded?.sessionUpdate === "prompt_suggestions_update");
  assert.deepEqual(decoded.suggestions.map((item) => [item.text, item.files.map((f) => f.uri)]), [
    ["Run the tests", ["file:///a"]], ["second", []],
  ]);
  const bounded = decode(Array.from({ length: 20 }, () => ({ prompt: [text("x".repeat(4096))] })));
  assert.ok(bounded?.sessionUpdate === "prompt_suggestions_update");
  assert.equal(bounded.suggestions.length, 8);
  assert.equal(bounded.suggestions[0].text.length, 4096);
  const combined = decode([
    { prompt: [text("x".repeat(4097))] },
    { prompt: [text("x".repeat(4000)), text("y".repeat(97))] },
    { prompt: [text("x".repeat(4097)), link] },
    { prompt: [text(" "), text("\n\t")] },
    { prompt: [text(" "), text("\n"), link] },
    { prompt: [text("  "), text("kept")] },
  ]);
  assert.ok(combined?.sessionUpdate === "prompt_suggestions_update");
  assert.deepEqual(combined.suggestions.map((item) => [item.text, item.files.length]), [["", 1], ["  kept", 0]]);
  assert.deepEqual(decode([]), { sessionUpdate: "prompt_suggestions_update", suggestions: [] });
  for (const invalid of [undefined, null, {}, "x"]) assert.equal(decode(invalid), null);
});

check("reduces suggested links to visible fields, deduplicates and caps them", () => {
  const link = (n: number | string, extra: object = {}) =>
    ({ type: "resource_link", uri: `file:///${n}`, name: `f${n}`, ...extra });
  const hidden = { title: "t", description: "d", mimeType: "text/plain", size: 1, annotations: {}, _meta: { x: 1 } };
  const decoded = update({ sessionUpdate: "prompt_suggestions_update", suggestions: [
    { prompt: [link(1, hidden), link(1, { name: "again" })] },
    { prompt: [{ type: "text", text: "blank name" }, link(2, { name: " \u200b\x00\u202e " })] },
    { prompt: Array.from({ length: 21 }, (_, i) => link(i)) },
    { prompt: Array.from({ length: 40 }, (_, i) => link(i % 20)) },
  ] });
  assert.ok(decoded?.sessionUpdate === "prompt_suggestions_update");
  assert.equal(decoded.suggestions.length, 2);
  assert.deepEqual(decoded.suggestions[0].files, [{ type: "resource_link", uri: "file:///1", name: "f1" }]);
  assert.equal(decoded.suggestions[1].files.length, 20);
});
