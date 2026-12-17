// OSC 7501 解碼的純函式測試（不需 GUI / Tauri）。
// 執行：node --experimental-strip-types tests/osc7501.test.ts
import assert from "node:assert";
import { test } from "node:test";
import { decodeOsc7501, OSC7501_PROBE_REPLY } from "../src/components/Terminal/osc7501.ts";

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");

test("recognizes the support probe", () => {
  assert.strictEqual(decodeOsc7501("?"), "probe");
});

test("probe reply echoes the sequence terminated by ST", () => {
  assert.strictEqual(OSC7501_PROBE_REPLY, "\x1b]7501;?\x1b\\");
});

// 以下 payload 都是 Claude Code 2.1.351 實際送出的原文。
test("decodes a Claude Code tool approval", () => {
  assert.deepStrictEqual(
    decodeOsc7501(
      "state=blocked:app=claude-code:kind=permission:msg=YXBwcm92ZSBCYXNoOiBlY2hvIGhpID4gcHJvYmUudHh0",
    ),
    {
      state: "blocked",
      kind: "permission",
      app: "claude-code",
      msg: "approve Bash: echo hi > probe.txt",
    },
  );
});

test("decodes a UTF-8 question message", () => {
  assert.deepStrictEqual(
    decodeOsc7501(
      "state=blocked:app=claude-code:kind=question:msg=YW5zd2VyOiDkvaDmr5TovIPllpzmraHntIXoibLpgoTmmK/ol43oibLvvJ8gKOe0heiJsiDCtyDol43oibIp",
    ),
    {
      state: "blocked",
      kind: "question",
      app: "claude-code",
      msg: "answer: 你比較喜歡紅色還是藍色？ (紅色 · 藍色)",
    },
  );
});

test("decodes working, done, idle and clear", () => {
  assert.deepStrictEqual(decodeOsc7501("state=working:app=claude-code"), {
    state: "working",
    app: "claude-code",
  });
  assert.deepStrictEqual(decodeOsc7501("state=done:app=claude-code"), {
    state: "done",
    app: "claude-code",
  });
  assert.deepStrictEqual(decodeOsc7501("state=idle:app=claude-code"), {
    state: "idle",
    app: "claude-code",
  });
  assert.deepStrictEqual(decodeOsc7501("state=clear"), { state: "clear" });
});

test("accepts base64 without padding", () => {
  const padded = b64("ab");
  assert.ok(padded.endsWith("="));
  const status = decodeOsc7501(`state=working:msg=${padded.replace(/=+$/, "")}`);
  assert.ok(status && status !== "probe");
  assert.strictEqual(status.msg, "ab");
});

test("keeps the task id so callers can ignore sub-task reports", () => {
  const status = decodeOsc7501("state=working:id=build/test");
  assert.ok(status && status !== "probe");
  assert.strictEqual(status.id, "build/test");
});

test("drops a report without a valid state", () => {
  assert.strictEqual(decodeOsc7501("app=claude-code"), null);
  assert.strictEqual(decodeOsc7501("state=sleeping"), null);
  assert.strictEqual(decodeOsc7501(""), null);
});

test("kind only applies to blocked", () => {
  const status = decodeOsc7501("state=working:kind=permission");
  assert.ok(status && status !== "probe");
  assert.strictEqual(status.kind, undefined);
});

test("ignores an unknown kind value", () => {
  const status = decodeOsc7501("state=blocked:kind=coffee");
  assert.ok(status && status !== "probe");
  assert.strictEqual(status.kind, undefined);
});

test("skips malformed pairs but keeps the rest", () => {
  assert.deepStrictEqual(decodeOsc7501("state=done:BAD=x:noequals:app=a b:app=ok"), {
    state: "done",
    app: "ok",
  });
});

// 規格：解碼後不是合法 UTF-8 或含控制字元 → 整則丟棄。
test("drops a report whose message is not valid UTF-8", () => {
  const invalid = Buffer.from([0xff, 0xfe]).toString("base64");
  assert.strictEqual(decodeOsc7501(`state=blocked:msg=${invalid}`), null);
});

test("drops a report whose message contains control characters", () => {
  assert.strictEqual(decodeOsc7501(`state=blocked:msg=${b64("a\x1b[2Jb")}`), null);
});

test("drops an oversized report", () => {
  assert.strictEqual(decodeOsc7501(`state=done:app=${"a".repeat(5000)}`), null);
});
