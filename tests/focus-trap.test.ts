// modal focus trap 的邊界判斷（假 DOM）。執行：node --experimental-strip-types tests/focus-trap.test.ts
import assert from "node:assert";
import { trapTabKey } from "../src/focus/focusUtils.ts";

const g = globalThis as Record<string, unknown>;
g.Node = { DOCUMENT_POSITION_PRECEDING: 2, DOCUMENT_POSITION_FOLLOWING: 4 };
const doc = { activeElement: null as unknown };
g.document = doc;

// 依 DOM 順序：radio(-1)、radio(0)、radio(-1)、關閉按鈕。
const items = ["-1", null, "-1", null].map((tabindex, index) => {
  const el = {
    index,
    offsetParent: {},
    getAttribute: () => tabindex,
    matches: () => false,
    focus: () => { doc.activeElement = el; },
    compareDocumentPosition: (other: { index: number }) => (other.index < index ? 2 : 4),
  };
  return el;
});
const container = {
  querySelectorAll: () => items,
  contains: (el: unknown) => (items as unknown[]).includes(el),
} as unknown as HTMLElement;

/** 回傳 trap 接手後的焦點位置；null = 交給瀏覽器。 */
function tab(from: number, shiftKey: boolean): number | null {
  doc.activeElement = items[from] ?? null;
  let prevented = false;
  trapTabKey({ shiftKey, preventDefault: () => { prevented = true; } }, container);
  return prevented ? (doc.activeElement as { index: number }).index : null;
}

let passed = 0;
function eq(name: string, actual: unknown, expected: unknown) {
  assert.strictEqual(actual, expected, `FAIL: ${name}`);
  passed++;
  console.log(`  ok - ${name}`);
}

eq("第一個停留點 Shift+Tab 繞到最後", tab(1, true), 3);
eq("最後一個 Tab 繞到第一個停留點", tab(3, false), 1);
eq("中間交給瀏覽器", tab(1, false), null);
eq("停留點之前的 -1 項目 Shift+Tab 不外漏", tab(0, true), 3);
eq("-1 項目往後交給瀏覽器", tab(2, false), null);
eq("焦點在外面拉回", tab(-1, false), 1);

console.log(`focus-trap: ${passed} checks passed`);
