import assert from "node:assert/strict";
import test from "node:test";
import {
  formatTraffic, recordTraffic, setTrafficRecording, TRAFFIC_BYTE_CAP, TRAFFIC_ENTRY_CAP, TrafficLog, trafficLog,
} from "../src/acp/traffic.ts";

const line = (message: object) => JSON.stringify({ jsonrpc: "2.0", ...message });

test("MCP env／headers、token 欄位與字串裡的密鑰一律遮蔽", () => {
  const log = new TrafficLog();
  log.add("out", line({ id: 1, method: "session/new", params: { cwd: "/w", mcpServers: [
    { name: "a", command: "x", args: ["--api-key", "PLAIN-1", "--token=PLAIN-2"], env: [{ name: "KEY", value: "PLAIN-3" }] },
    { type: "http", name: "b", url: "https://u:PLAIN-4@host/p?access_token=PLAIN-5", headers: [{ name: "X-K", value: "PLAIN-6" }] },
    { name: "c", env: { A: "PLAIN-7" } },
  ], _meta: { apiKey: "PLAIN-8", session_token: { nested: "PLAIN-9" }, password: "PLAIN-10" } } }));
  log.add("in", line({ method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "Authorization: Bearer PLAINabcdefgh and sk-PLAINabcdefghijklmnop ghp_PLAINabcdefghijklmnopqrst" } } } }));
  log.add("in", "not json token=PLAIN-11");
  log.add("out", line({ id: 9, result: { outputTokens: 42 } }));
  const all = formatTraffic(log.entries());
  assert.ok(!all.includes("PLAIN"), all);
  assert.ok(all.includes('"name":"KEY"'));
  assert.ok(all.includes('"outputTokens":42'));
});

test("大型 base64 以佔位取代、超大行不解析", () => {
  const log = new TrafficLog();
  log.add("out", line({ id: 1, method: "session/prompt", params: { prompt: [{ type: "image", data: "A".repeat(5_000), mimeType: "image/png" }] } }));
  log.add("in", line({ method: "session/update", params: { data: "B".repeat(2 * 1024 * 1024) } }));
  const [image, huge] = log.entries();
  assert.ok(image.text.includes("[base64 5000 chars]") && !image.text.includes("AAAA"));
  assert.ok(image.bytes > 5_000);
  assert.equal(huge.method, "session/update");
  assert.ok(huge.text.startsWith("[omitted:"));
});

test("方法名稱、回應對應與環狀上限", () => {
  const log = new TrafficLog();
  log.add("out", line({ id: 1, method: "initialize" }));
  log.add("in", line({ id: 1, method: "session/request_permission" }));
  log.add("in", line({ id: 1, result: {} }));
  log.add("out", line({ id: 1, error: { code: 1, message: "no" } }));
  log.add("in", line({ method: "session/update", params: { update: { sessionUpdate: "plan" } } }));
  assert.deepEqual(log.entries().map((entry) => entry.method), [
    "initialize", "session/request_permission", "initialize (response)", "session/request_permission (error)", "session/update · plan",
  ]);
  for (let i = 0; i < TRAFFIC_ENTRY_CAP + 10; i++) log.add("in", line({ method: "m" }));
  assert.equal(log.entries().length, TRAFFIC_ENTRY_CAP);
  const big = line({ method: "m", params: { list: Array(10).fill("word ".repeat(600)) } });
  for (let i = 0; i < 300; i++) log.add("in", big);
  assert.ok(log.entries().reduce((sum, entry) => sum + entry.text.length, 0) <= TRAFFIC_BYTE_CAP);
});

test("預設關閉；關閉記錄即清除", () => {
  recordTraffic("p", "in", line({ method: "m" }));
  assert.equal(trafficLog("p"), undefined);
  setTrafficRecording("p", true);
  recordTraffic("p", "in", line({ method: "m" }));
  assert.equal(trafficLog("p")?.entries().length, 1);
  setTrafficRecording("p", false);
  setTrafficRecording("p", true);
  assert.equal(trafficLog("p")?.entries().length, 0);
  setTrafficRecording("p", false);
});
