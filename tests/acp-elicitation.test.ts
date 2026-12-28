import assert from "node:assert/strict";
import { test as check } from "node:test";
import { AcpClient } from "../src/acp/client.ts";
import {
  decodeElicitationRequest, elicitationUrlParts, initialInputs, validateElicitation,
  type ElicitationField, type ElicitationRequest, type ElicitationResponse,
} from "../src/acp/elicitation.ts";
import { elicitationPrompt, ElicitationQueue } from "../src/acp/elicitationQueue.ts";

function form(properties: Record<string, unknown>, extra: object = {}, params: object = {}) {
  return { sessionId: "s", mode: "form", message: "Pick", requestedSchema: { type: "object", properties, ...extra }, ...params };
}

function fieldsOf(params: unknown): ElicitationField[] {
  const request = decodeElicitationRequest(params);
  assert.ok(request?.mode === "form");
  return request.fields;
}

const one = (schema: object, required = false) => fieldsOf(form({ f: schema }, required ? { required: ["f"] } : {}));
/** 單一欄位驗證：回傳送出的值，或錯誤的 key。 */
function answer(schema: object, input: Parameters<typeof validateElicitation>[1][number], required = false) {
  const result = validateElicitation(one(schema, required), [input]);
  return result.errors ? result.errors[0]?.key.replace("acp.elicitation.error.", "") : result.content.f;
}

check("decodes every field type of the schema with defaults", () => {
  const fields = fieldsOf(form({
    text: { type: "string", title: "Text", description: "d", minLength: 1, maxLength: 5, pattern: "^a", format: "email", default: "a@b" },
    one: { type: "string", enum: ["a", "b"], default: "b" },
    titled: { type: "string", oneOf: [{ const: "x", title: "X", description: "about x" }], default: "gone" },
    num: { type: "number", minimum: 0.5, maximum: 2, default: 1 },
    int: { type: "integer", minimum: -9223372036854775808, default: 3 },
    flag: { type: "boolean", default: true },
    many: { type: "array", items: { type: "string", enum: ["a", "b"] }, minItems: 1, maxItems: 2, default: ["b", 4, "zzz"] },
    manyTitled: { type: "array", items: { anyOf: [{ const: "x", title: "X" }] } },
  }, { required: ["text"] }));
  assert.deepEqual(fields.map(({ type }) => type), ["string", "select", "select", "number", "integer", "boolean", "multi", "multi"]);
  assert.deepEqual(fields.map(({ required }) => required), [true, false, false, false, false, false, false, false]);
  assert.equal(fields[1].title, "one", "the property name stands in for a missing title");
  assert.deepEqual(initialInputs(fields), ["a@b", "b", undefined, "1", "3", true, ["b"], undefined]);
});

check("rejects malformed, unsupported and oversized requests", () => {
  const option = (value: string) => ({ const: value, title: value });
  const bad: unknown[] = [
    null, {}, { ...form({}), mode: "future" }, { ...form({}), mode: undefined }, { ...form({}), message: 1 },
    { ...form({}), sessionId: undefined }, { ...form({}), sessionId: "a\nb" }, { ...form({}), requestedSchema: undefined },
    form({ f: { type: "object" } }), form({ f: {} }), form({ f: { type: "string", format: "password" } }),
    form({ f: { type: "string", enum: [] } }), form({ f: { type: "string", enum: [1] } }),
    form({ f: { type: "string", oneOf: [{ const: "a" }] } }), form({ f: { type: "string", minLength: -1 } }),
    form({ f: { type: "string", minLength: 3, maxLength: 2 } }), form({ f: { type: "integer", minimum: 0.5 } }),
    form({ f: { type: "array" } }), form({ f: { type: "array", items: { type: "number", enum: ["a"] } } }),
    form({ f: { type: "array", items: { anyOf: [option("a")] }, minItems: 2 } }),
    form({}, { required: ["missing"] }), form({}, { type: "array" }),
    form(Object.fromEntries(Array.from({ length: 65 }, (_, i) => ["f" + i, { type: "string" }]))),
    form({ f: { type: "string", enum: Array.from({ length: 513 }, (_, i) => "o" + i) } }),
    form({ f: { type: "string", enum: ["x".repeat(5000)] } }),
    { sessionId: "s", mode: "url", message: "m", url: "https://a.example" },
    ...["javascript:alert(1)", "file:///etc/passwd", "vscode://x", "not a url", "https://a.example/" + "x".repeat(9000)]
      .map((url) => ({ sessionId: "s", mode: "url", message: "m", elicitationId: "e", url })),
  ];
  for (const params of bad) assert.equal(decodeElicitationRequest(params), null, JSON.stringify(params)?.slice(0, 200));
});

check("tolerates invalid optional presentation fields and cleans displayed text", () => {
  const request = decodeElicitationRequest(form({
    f: { type: "string", title: 5, description: "\x1b[31mred\x1b[0m\u202e", default: 9 },
  }, { title: [] }, { message: "\x1b]0;x\x07Hello", toolCallId: 7, _meta: "bad" }));
  assert.ok(request?.mode === "form");
  assert.equal(request.message, "Hello");
  assert.equal(request.title, undefined);
  assert.equal(request.blocking, true);
  assert.equal(request.fields[0].title, "f");
  assert.equal(request.fields[0].description, "red");
  assert.equal(request.fields[0].default, undefined);
});

check("records when the shown text differs from what the agent sent", () => {
  const altered = (params: unknown) => decodeElicitationRequest(params)?.altered;
  assert.equal(altered(form({ f: { type: "string", title: "Name", enum: ["a", "b"] } })), undefined);
  assert.equal(altered(form({ f: { type: "string", enum: ["sa\u202efe", "safe"] } })), true);
  assert.equal(altered(form({ f: { type: "string", title: "\x1b[31mName" } })), true);
  assert.equal(altered(form({ f: { type: "string", oneOf: [{ const: "x", title: "y".repeat(2001) }] } })), true);
  assert.equal(altered({ ...form({}), message: "x\u200e" }), true);
  assert.equal(altered(form({ f: { type: "string", oneOf: [{ const: "x", title: "Keep" }, { const: "x", title: "Delete" }] } })), true);
  assert.equal(altered(form({ f: { type: "string", description: { text: "public" } } })), true);
  assert.equal(altered(form({})), undefined, "does not carry over to the next request");
});

check("reads Codex async delivery, secret fields and request scope", () => {
  const request = decodeElicitationRequest(form(
    { q: { type: "string", _meta: { codex: { isSecret: true } } } }, {}, { _meta: { codex: { delivery: "async" } } }));
  assert.equal(request?.blocking, false);
  assert.ok(request?.mode === "form" && request.fields[0].type === "string" && request.fields[0].secret);
  const secret = { _meta: { codex: { isSecret: true } } };
  for (const field of [{ type: "integer", default: 1234 }, { type: "number" }, { type: "boolean" }, { type: "string", enum: ["a"] },
    { type: "array", items: { type: "string", enum: ["a"] } }]) {
    assert.equal(one({ ...field, ...secret })[0].secret, true, JSON.stringify(field));
    assert.equal(one(field)[0].secret, undefined);
  }
  const scoped = decodeElicitationRequest({ ...form({}), sessionId: null, requestId: 12 });
  assert.equal(scoped?.requestId, 12);
  assert.equal(scoped?.sessionId, undefined);
});

check("validates strings by length and format, and never runs the agent's pattern", () => {
  assert.equal(answer({ type: "string" }, ""), undefined);
  assert.equal(answer({ type: "string" }, "", true), "required");
  assert.equal(answer({ type: "string", minLength: 2 }, "𝒳"), "minLength");
  assert.equal(answer({ type: "string", maxLength: 1 }, "𝒳"), "𝒳");
  assert.equal(answer({ type: "string", maxLength: 1 }, "ab"), "maxLength");
  const formats: [string, string[], string[]][] = [
    ["email", ["a@b.c"], ["a", "a b@c", "a@b@c"]],
    ["uri", ["https://x.example/a", "mailto:a@b"], ["example.com"]],
    ["date", ["2028-02-29"], ["2026-02-29", "2026-1-1", "2026-13-01"]],
    ["date-time", ["2026-01-31T09:30:00+08:00", "2026-01-31T09:30:00.5Z"], ["2026-01-31T09:30:00", "2026-02-30T00:00:00Z", "2026-01-31 09:30:00Z"]],
  ];
  for (const [format, good, bad] of formats) {
    for (const text of good) assert.equal(answer({ type: "string", format }, text), text);
    for (const text of bad) assert.equal(answer({ type: "string", format }, text), "format." + format, text);
  }
  const started = Date.now();
  const text = "a".repeat(60) + "!";
  assert.equal(answer({ type: "string", pattern: "^(a+)+$" }, text), text);
  assert.ok(Date.now() - started < 1_000);
});

check("validates numbers, booleans and choices", () => {
  assert.equal(answer({ type: "number" }, " 1.5e1 "), 15);
  assert.equal(answer({ type: "number" }, "0x10"), "number");
  assert.equal(answer({ type: "number" }, "1e999"), "number");
  assert.equal(answer({ type: "number" }, "9".repeat(100_000) + "x"), "number");
  assert.equal(answer({ type: "integer" }, "1.5"), "integer");
  assert.equal(answer({ type: "integer", minimum: 2 }, "1"), "minimum");
  assert.equal(answer({ type: "integer", maximum: 2 }, "3"), "maximum");
  assert.equal(answer({ type: "integer" }, "", true), "required");
  assert.equal(answer({ type: "boolean" }, false, true), false);
  assert.equal(answer({ type: "boolean" }, undefined), undefined);
  assert.equal(answer({ type: "boolean" }, undefined, true), "required");
  assert.equal(answer({ type: "string", enum: ["", "a"] }, "", true), "");
  assert.equal(answer({ type: "string", enum: ["a"] }, undefined, true), "required");
  const many = { type: "array", items: { type: "string", enum: ["a", "b", "c"] }, minItems: 1, maxItems: 2 };
  assert.equal(answer(many, []), undefined);
  assert.equal(answer(many, [], true), "minItems");
  assert.equal(answer(many, ["a", "b", "c"]), "maxItems");
  assert.deepEqual(answer(many, ["a", "c"]), ["a", "c"]);
});

check("a __proto__ field stays an ordinary property", () => {
  const fields = fieldsOf(JSON.parse('{"sessionId":"s","mode":"form","message":"m","requestedSchema":{"properties":{"__proto__":{"type":"string"}}}}'));
  const { content } = validateElicitation(fields, ["x"]);
  assert.equal(JSON.stringify(content), '{"__proto__":"x"}');
});

check("splits a URL around its real domain and warns about suspicious ones", () => {
  const parts = (url: string) => {
    const request = decodeElicitationRequest({ sessionId: "s", mode: "url", message: "m", elicitationId: "e", url });
    assert.ok(request?.mode === "url");
    const result = elicitationUrlParts(request.url);
    assert.equal(result.before + result.host + result.after, request.url);
    return result;
  };
  assert.deepEqual(parts("https://agent.example:8443/a?b=@c"), {
    before: "https://", host: "agent.example", after: ":8443/a?b=@c", warnings: [],
  });
  assert.deepEqual(parts("http://localhost:3000").warnings, ["insecure"]);
  assert.deepEqual(parts("https://аpple.com/login").warnings, ["punycode"]);
  const spoof = parts("https://bank.example@evil.example/x");
  assert.equal(spoof.host, "evil.example");
  assert.deepEqual(spoof.warnings, ["credentials"]);
  assert.equal(parts("http://[::1]:80/").host, "[::1]");
});

// ───────────────────────── client ─────────────────────────

function fake() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sent: Record<string, any>[] = [];
  const completed: string[] = [];
  const asked: { request: ElicitationRequest; answer(response: ElicitationResponse): void; signal: AbortSignal }[] = [];
  const client = new AcpClient((line) => void sent.push(JSON.parse(line)), {
    onSessionUpdate() {},
    onPermissionRequest: async () => ({ outcome: "cancelled" }),
    onElicitation: (request, signal) => new Promise((answer) => asked.push({ request, answer, signal })),
    onElicitationComplete: (id) => completed.push(id),
  });
  const receive = (message: object) => client.receive(JSON.stringify({ jsonrpc: "2.0", ...message }));
  const ask = (id: string | number, params: object) => receive({ id, method: "elicitation/create", params });
  return { client, sent, asked, completed, receive, ask };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

check("advertises both modes only when the client can answer", () => {
  const { client, sent } = fake();
  void client.initialize().catch(() => {});
  assert.deepEqual(sent[0].params.clientCapabilities.elicitation, { form: {}, url: {} });
});

check("answers each request once and rejects invalid parameters", async () => {
  const { sent, asked, ask, receive } = fake();
  ask(1, form({ f: { type: "string" } }));
  ask(2, { mode: "form" });
  assert.equal(sent[0].error.code, -32602);
  ask(1, form({}));
  assert.equal(asked.length, 1, "a duplicate id is not a second question");
  asked[0].answer({ action: "accept", content: { f: "x" } });
  await tick();
  assert.deepEqual(sent[1], { jsonrpc: "2.0", id: 1, result: { action: "accept", content: { f: "x" } } });
  receive({ method: "$/cancel_request", params: { requestId: 1 } });
  assert.equal(sent.length, 2);
  const url = { sessionId: "s", mode: "url", message: "m", elicitationId: "e", url: "https://a.example" };
  ask(3, url);
  ask(4, url);
  assert.equal(sent[2].id, 4);
  assert.equal(sent[2].error.code, -32602);
});

check("session/cancel releases blocking questions of that session only", async () => {
  const { client, sent, asked, ask } = fake();
  ask("block", form({}));
  ask("async", form({}, {}, { _meta: { codex: { delivery: "async" } } }));
  ask("other", form({}, {}, { sessionId: "t" }));
  client.cancel("s");
  assert.deepEqual(sent.slice(1), [{ jsonrpc: "2.0", id: "block", result: { action: "cancel" } }]);
  assert.deepEqual(asked.map(({ signal }) => signal.aborted), [true, false, false]);
  asked[0].answer({ action: "accept" });
  await tick();
  assert.equal(sent.length, 2, "a late answer is not sent twice");
});

check("$/cancel_request, the end of the owning request, and disposal leave no orphan", async () => {
  const { client, sent, asked, ask, receive } = fake();
  ask("a", form({}));
  receive({ method: "$/cancel_request", params: { requestId: "a" } });
  assert.deepEqual(sent[0], { jsonrpc: "2.0", id: "a", error: { code: -32800, message: "Request cancelled" } });
  assert.equal(asked[0].signal.aborted, true);

  const login = client.authenticate("account");
  const requestId = sent[1].id;
  ask("b", { ...form({}), sessionId: undefined, requestId });
  receive({ id: requestId, result: {} });
  await login;
  assert.deepEqual(sent[2], { jsonrpc: "2.0", id: "b", result: { action: "cancel" } });

  ask("c", form({}));
  client.dispose();
  assert.equal(asked[2].signal.aborted, true);
  asked[2].answer({ action: "accept" });
  await tick();
  assert.equal(sent.length, 3);
});

check("limits how many questions can wait and forwards completion", () => {
  const { sent, ask, receive, completed } = fake();
  for (let i = 0; i < 17; i++) ask(i, form({}));
  assert.deepEqual(sent.map(({ id, error }) => [id, error.code]), [[16, -32603]]);
  receive({ method: "elicitation/complete", params: { elicitationId: "e" } });
  receive({ method: "elicitation/complete", params: {} });
  assert.deepEqual(completed, ["e"]);
});

// ───────────────────────── queue ─────────────────────────

const request = (params: object) => {
  const decoded = decodeElicitationRequest({ ...form({ f: { type: "string", title: "Name" } }), ...params });
  assert.ok(decoded);
  return decoded;
};

check("the queue keeps async questions across turns and drops blocking ones asked in the turn", async () => {
  let changes = 0;
  const queue = new ElicitationQueue(() => { changes++; });
  const signal = new AbortController().signal;
  const later = queue.ask(request({ _meta: { codex: { delivery: "async" } } }), signal, true);
  assert.equal(queue.blocking, undefined);
  const inTurn = queue.ask(request({ message: "now?" }), signal, true);
  const background = queue.ask(request({ message: "idle" }), signal, false);
  assert.equal(queue.blocking?.request.message, "now?");
  queue.endTurn();
  assert.deepEqual(await inTurn, { action: "cancel" });
  assert.equal(queue.views.length, 2);
  assert.equal(queue.respond(queue.views[0].id, { action: "accept", content: {} }), true);
  assert.deepEqual(await later, { action: "accept", content: {} });
  queue.keepSession("fresh");
  assert.deepEqual(await background, { action: "cancel" });
  assert.equal(queue.views.length, 0);
  assert.ok(changes >= 6);
});

check("an accepted URL is tracked until its completion, and unknown ids are ignored", () => {
  const queue = new ElicitationQueue(() => {});
  const ask = (elicitationId: string) => {
    void queue.ask(request({ mode: "url", elicitationId, url: "https://a.example/x" }), new AbortController().signal, true);
    return queue.views[0].id;
  };
  const id = ask("e");
  queue.complete("e");
  assert.deepEqual(queue.opened, [], "consent has not been given yet");
  queue.respond(id, { action: "accept" });
  assert.equal(queue.respond(id, { action: "accept" }), false);
  queue.complete("unknown");
  assert.deepEqual(queue.opened, [{ elicitationId: "e", host: "a.example", completed: false }]);
  queue.complete("e");
  assert.equal(queue.opened[0].completed, true);
  queue.dismissOpened("e");
  assert.deepEqual(queue.opened, []);
  queue.respond(ask("f"), { action: "decline" });
  assert.deepEqual(queue.opened, []);
});

check("the waiting prompt uses the message, then the field, then the host", () => {
  assert.equal(elicitationPrompt(request({ message: "Which one?" })), "Which one?");
  assert.equal(elicitationPrompt(request({ message: "" })), "Name");
  assert.equal(elicitationPrompt(request({ message: "", mode: "url", elicitationId: "e", url: "https://a.example" })), "a.example");
});
