// 審閱檢視按鍵表。
// 執行：node --experimental-strip-types tests/review-keymap.test.ts
import assert from "node:assert";
import { test } from "node:test";
import { REVIEW_TABLE, resolveReviewKey } from "../src/components/ReviewViewer/reviewKeymap.ts";
import { PREFIX_TABLE } from "../src/commands/prefix.ts";

test("審閱檢視的按鍵", () => {
  const cases: Array<[string, string]> = [
    ["j", "scroll-down"],
    ["k", "scroll-up"],
    ["n", "next-hunk"],
    ["p", "prev-hunk"],
    ["]", "next-file"],
    ["[", "prev-file"],
    ["d", "cycle-range"],
    ["v", "toggle-layout"],
    ["b", "toggle-tree"],
    ["m", "toggle-reviewed"],
  ];
  for (const [key, action] of cases) assert.strictEqual(resolveReviewKey({ key }), action, key);
});

test("帶 Ctrl／Alt／Meta 的按鍵不作用，Shift 編碼在字元裡", () => {
  assert.strictEqual(resolveReviewKey({ key: "d", ctrlKey: true }), null);
  assert.strictEqual(resolveReviewKey({ key: "m", altKey: true }), null);
  assert.strictEqual(resolveReviewKey({ key: "G", shiftKey: true }), "bottom");
  assert.strictEqual(resolveReviewKey({ key: "x" }), null);
});

test("鍵表內沒有重複按鍵", () => {
  const keys = REVIEW_TABLE.flatMap((b) => b.keys);
  assert.strictEqual(new Set(keys).size, keys.length);
});

test("Ctrl+A v 開啟審閱檢視，不佔用 d", () => {
  assert.strictEqual(PREFIX_TABLE.find((b) => b.key === "v")?.commandId, "view:review-changes");
  assert.notStrictEqual(PREFIX_TABLE.find((b) => b.key === "d")?.commandId, "view:review-changes");
});
