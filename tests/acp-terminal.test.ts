import assert from "node:assert/strict";
import test from "node:test";
import { decodeSessionUpdate } from "../src/acp/decode.ts";
import {
  applyTerminalUpdate, PANE_OUTPUT_CAP, TERMINAL_COUNT_CAP, TERMINAL_OUTPUT_CAP, TerminalBuffer, terminalKey, TerminalOutputStore,
} from "../src/acp/terminalOutput.ts";
import type { TerminalEvent, ToolCallUpdate } from "../src/acp/types.ts";

function render(...chunks: string[]): string {
  const buffer = new TerminalBuffer();
  for (const chunk of chunks) buffer.write(chunk);
  return buffer.text();
}

const delta = (terminalId: string, data: string): TerminalEvent => ({ terminalId, data, replace: false });

test("\\r 覆寫、CRLF、退格與行內清除", () => {
  assert.equal(render("10%\r50%\r100%\ndone\r\n"), "100%\ndone\n");
  assert.equal(render("abcdef\rXY"), "XYcdef");
  assert.equal(render("downloading...\r\x1b[Kok"), "ok");
  assert.equal(render("abc\x1b[2K\rz"), "z");
  assert.equal(render("abc\x1b[1Gz"), "zbc");
  assert.equal(render("ab\bc"), "ac");
});

test("ANSI、OSC、DCS 一律移除，切在 chunk 中間也一樣", () => {
  assert.equal(render("\x1b[31mred\x1b[0m \x1b]0;title\x07ok \x1b]52;c;aGk=\x1b\\end \x1bPq\x1b\\!\x1b(B"), "red ok end !");
  assert.equal(render("a\x1b", "[3", "2mb\x1b]9;no", "tify\x07c"), "abc");
  assert.equal(render("\x9b31mx\x9d0;t\x9cy\u202ez\x00\x07"), "xyz");
  // 沒有結束的序列不會吞掉之後的行。
  assert.equal(render("\x1b]0;broken\nnext"), "\nnext");
});

test("terminal 上限保留尾端並標示截斷", () => {
  const buffer = new TerminalBuffer();
  for (let i = 0; i < 20_000; i++) buffer.write(`line ${i}\n`);
  assert.ok(buffer.size <= TERMINAL_OUTPUT_CAP);
  assert.ok(buffer.truncated);
  assert.ok(buffer.text().endsWith("line 19999\n"));
  assert.ok(!buffer.text().includes("line 0\n"));

  const wide = new TerminalBuffer();
  wide.write("中".repeat(100_000));
  assert.ok(wide.size <= TERMINAL_OUTPUT_CAP);
  assert.ok(wide.truncated);
  assert.ok(wide.text().endsWith("中"));
});

test("快照取代、附加、exit 與節流通知", () => {
  const store = new TerminalOutputStore();
  let notified = 0;
  store.subscribe("a", () => notified++);
  store.apply([delta("a", "one\n")]);
  store.apply([delta("a", "two\n")]);
  assert.equal(notified, 0);
  store.flush();
  assert.equal(notified, 1);
  assert.equal(store.get("a")?.text, "one\ntwo\n");
  assert.equal(store.get("a"), store.get("a"));
  store.apply([{ terminalId: "a", data: "all\n", replace: true }, { terminalId: "a", exit: { code: 3, signal: null } }]);
  store.flush();
  assert.deepEqual(store.get("a"), { text: "all\n", truncated: false, exit: { code: 3, signal: null } });
  // exit 之後仍可能有背景輸出。
  store.apply([delta("a", "late")]);
  store.flush();
  assert.equal(store.get("a")?.text, "all\nlate");
});

test("pane 上限從最久沒寫的 terminal 裁起，數量也有上限", () => {
  const store = new TerminalOutputStore();
  const chunk = "x".repeat(1_000) + "\n";
  for (let i = 0; i < 20; i++) store.apply([delta("t" + i, chunk.repeat(64))]);
  store.flush();
  let total = 0;
  for (let i = 0; i < 20; i++) total += store.get("t" + i)!.text.length;
  assert.ok(total <= PANE_OUTPUT_CAP);
  assert.equal(store.get("t0")?.truncated, true);
  assert.ok(store.get("t19")!.text.length > 60_000);
  for (let i = 0; i <= TERMINAL_COUNT_CAP; i++) store.apply([delta("n" + i, "y")]);
  store.flush();
  assert.equal(store.get("t19"), undefined);
});

test("重播取代同一個 terminal，不重複附加", () => {
  const store = new TerminalOutputStore();
  store.apply([delta("a", "live")]);
  const replay = new TerminalOutputStore();
  replay.apply([delta("a", "replayed")]);
  store.adopt(replay);
  assert.equal(store.get("a")?.text, "replayed");
});

test("decode _meta.terminal_* 並判斷只有輸出的更新", () => {
  const decode = (update: object) => decodeSessionUpdate({ sessionId: "s", update })!.update as ToolCallUpdate & { sessionUpdate: "tool_call_update" };
  const update = decode({ sessionUpdate: "tool_call_update", toolCallId: "c", _meta: {
    terminal_output: { terminal_id: "c", data: "\x1b[1mA" },
    terminal_output_delta: { terminal_id: "c", data: "B" },
    terminal_exit: { terminal_id: "c", exit_code: null, signal: "SIGKILL" },
    terminal_info: { terminal_id: "c" }, claudeCode: { toolName: "Bash" },
  } });
  assert.deepEqual(update.terminal, [
    { terminalId: "c", data: "\x1b[1mA", replace: true },
    { terminalId: "c", data: "B", replace: false },
    { terminalId: "c", exit: { code: null, signal: "SIGKILL" } },
  ]);
  const store = new TerminalOutputStore();
  assert.equal(applyTerminalUpdate(store, [], update), true);
  assert.equal(applyTerminalUpdate(store, [], { ...update, status: "completed" }), false);
  store.flush();
  assert.equal(store.get("c")?.text, "AB");
  // 新的工具呼叫重用 ID 時不接在舊輸出後面。
  applyTerminalUpdate(store, [], { sessionUpdate: "tool_call", toolCallId: "c", title: "again" } as never);
  assert.equal(store.get("c"), undefined);

  const bad = decode({ sessionUpdate: "tool_call_update", toolCallId: "c", status: "failed", _meta: {
    terminal_output: { terminal_id: "c", data: 5 }, terminal_output_delta: "x", terminal_exit: { terminal_id: "", exit_code: 1 },
  } });
  assert.equal(bad.terminal, undefined);
  assert.equal(bad.status, "failed");
});

test("不同子 agent 重用同一個 toolCallId 時輸出不會混在一起", () => {
  const store = new TerminalOutputStore();
  const send = (data: string, scope?: string) => applyTerminalUpdate(store, [],
    { sessionUpdate: "tool_call_update", toolCallId: "t", terminal: [delta("t", data)] }, scope);
  send("main");
  send("one", "child-1");
  send("two", "child-2");
  applyTerminalUpdate(store, [], { sessionUpdate: "tool_call", toolCallId: "t", title: "again" }, "child-1");
  store.flush();
  assert.deepEqual([undefined, "child-1", "child-2"].map((scope) => store.get(terminalKey(scope, "t"))?.text), ["main", undefined, "two"]);
});
