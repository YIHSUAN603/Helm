import { test } from "node:test";
import assert from "node:assert/strict";
import { receiveText, renderInterval } from "../src/acp/renderInterval.ts";

test("短回覆不延後", () => {
  assert.equal(renderInterval(0), 0);
  assert.equal(renderInterval(2_000), 0);
});

test("長回覆的間隔隨長度放大，上限仍在一秒內", () => {
  assert.equal(renderInterval(30 * 1024), 307.2);
  assert.ok(renderInterval(64 * 1024) < 1_000);
});

test("接續的長文字延後，替換上次收到的原文立即顯示", () => {
  const shown = "a".repeat(3_000);
  const pending = receiveText({ received: shown, shown }, shown + "B");
  assert.deepEqual(pending, { received: shown + "B", shown });
  // 仍以已顯示的內容開頭，但取代了尚未顯示的部分。
  assert.deepEqual(receiveText(pending, shown + "C"), { received: shown + "C", shown: shown + "C" });
  assert.equal(receiveText(pending, "short").shown, "short");
  assert.equal(receiveText(pending, pending.received), pending);
});
