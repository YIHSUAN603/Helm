// 終端機複製模式的游標、選取與連結（純函式）。
// 執行：node --experimental-strip-types tests/copy-mode.test.ts
import assert from "node:assert";
import { test } from "node:test";
import {
  COPY_TABLE, clampPos, linkAt, moveCursor, resolveCopyKey, selectionRange, type CopyBuffer,
} from "../src/components/Terminal/copyMode.ts";

/** 每列一個字串；開頭的 "+" 表示接續上一列，全形字自動補上第二格。 */
function buffer(cols: number, rows: string[]): CopyBuffer {
  const lines = rows.map((row) => {
    const wrapped = row.startsWith("+");
    const cells = [...(wrapped ? row.slice(1) : row)].flatMap((c) => (c > "\u2e80" ? [c, ""] : [c]));
    while (cells.length < cols) cells.push(" ");
    return { wrapped, cells };
  });
  return {
    cols, rows: 4, length: lines.length,
    cells: (y) => lines[y].cells,
    wrapped: (y) => lines[y].wrapped,
  };
}

test("按鍵：Ctrl 嚴格比對，沒有重複綁定", () => {
  assert.equal(resolveCopyKey({ key: "j" }), "down");
  assert.equal(resolveCopyKey({ key: "u", ctrlKey: true }), "half-up");
  assert.equal(resolveCopyKey({ key: "u" }), null);
  assert.equal(resolveCopyKey({ key: "j", ctrlKey: true }), null);
  assert.equal(resolveCopyKey({ key: "y", altKey: true }), null);
  const slots = COPY_TABLE.flatMap((b) => b.keys.map((k) => `${b.ctrl ?? false}:${k}`));
  assert.equal(new Set(slots).size, slots.length);
});

test("移動：邊界夾住，跳過全形字的第二格", () => {
  const buf = buffer(8, ["a中b", "xy"]);
  assert.deepEqual(moveCursor(buf, { x: 1, y: 0 }, "right"), { x: 3, y: 0 });
  assert.deepEqual(moveCursor(buf, { x: 3, y: 0 }, "left"), { x: 1, y: 0 });
  assert.deepEqual(moveCursor(buf, { x: 7, y: 0 }, "right"), { x: 7, y: 0 });
  assert.deepEqual(moveCursor(buf, { x: 0, y: 0 }, "up"), { x: 0, y: 0 });
  assert.deepEqual(moveCursor(buf, { x: 0, y: 1 }, "page-down"), { x: 0, y: 1 });
  assert.deepEqual(moveCursor(buf, { x: 0, y: 0 }, "line-end"), { x: 3, y: 0 });
  assert.deepEqual(clampPos(buf, { x: 2, y: 9 }), { x: 2, y: 1 });
});

test("單字：跨列，折行接續處不算新單字", () => {
  const buf = buffer(6, ["ab cde", "+fg h", "", "z"]);
  assert.deepEqual(moveCursor(buf, { x: 0, y: 0 }, "word-next"), { x: 3, y: 0 });
  assert.deepEqual(moveCursor(buf, { x: 3, y: 0 }, "word-next"), { x: 3, y: 1 });
  assert.deepEqual(moveCursor(buf, { x: 3, y: 1 }, "word-next"), { x: 0, y: 3 });
  assert.deepEqual(moveCursor(buf, { x: 0, y: 3 }, "word-next"), { x: 0, y: 3 });
  assert.deepEqual(moveCursor(buf, { x: 3, y: 1 }, "word-prev"), { x: 3, y: 0 });
});

test("選取範圍：正反向相同，整行涵蓋折行，結尾涵蓋全形字", () => {
  const buf = buffer(6, ["abcdef", "+gh", "中"]);
  const forward = selectionRange(buf, { x: 1, y: 1 }, { x: 2, y: 0 }, false);
  assert.deepEqual(forward, { x: 2, y: 0, length: 6 });
  assert.deepEqual(selectionRange(buf, { x: 2, y: 0 }, { x: 1, y: 1 }, false), forward);
  assert.deepEqual(selectionRange(buf, { x: 1, y: 1 }, null, true), { x: 0, y: 0, length: 12 });
  assert.deepEqual(selectionRange(buf, { x: 0, y: 2 }, null, false), { x: 0, y: 2, length: 2 });
});

test("連結：接回折行，依游標位置挑選，去掉句尾標點", () => {
  const buf = buffer(20, ["see https://a.dev/lo", "+ng, or  (http://b.io", "+/x). end", "none"]);
  assert.equal(linkAt(buf, { x: 0, y: 0 }), "https://a.dev/long");
  assert.equal(linkAt(buf, { x: 6, y: 1 }), "http://b.io/x");
  assert.equal(linkAt(buf, { x: 8, y: 2 }), "http://b.io/x");
  assert.equal(linkAt(buf, { x: 0, y: 3 }), null);
  assert.equal(linkAt(buffer(40, ["https://w.org/a_(b)"]), { x: 0, y: 0 }), "https://w.org/a_(b)");
});
