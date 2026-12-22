import assert from "node:assert/strict";
import { test as check } from "node:test";
import { highlightDiff } from "../src/components/DiffViewer/highlightDiff.ts";
import { layoutRows } from "../src/components/DiffViewer/layoutRows.ts";
import { parseUnifiedDiff } from "../src/diff/parseUnifiedDiff.ts";

const { hunks } = parseUnifiedDiff([
  "@@ -4,4 +7,3 @@",
  "-before",
  "-more",
  "+after",
  " same",
  "+extra",
  "-end",
  "@@ -20,0 +22,1 @@",
  "+new",
].join("\n"));

check("左右對照按區塊配對，保留落單的增刪行和原始行號", () => {
  const { rows, capped } = layoutRows(hunks, true, Infinity);
  assert.equal(capped, false);
  assert.deepEqual(rows.map((row) => {
    if ("header" in row) return row.header;
    assert.ok(!("line" in row));
    return [row.left?.oldNo, row.right?.newNo];
  }), [
    hunks[0].header,
    [4, 7], [5, undefined], [6, 8], [undefined, 9], [7, undefined],
    hunks[1].header,
    [undefined, 22],
  ]);
});

check("單欄依 patch 原順序顯示，左右對照也沿用相同的行數上限", () => {
  const shown = layoutRows(hunks, false, 4);
  assert.equal(shown.capped, true);
  assert.deepEqual(shown.rows, [{ header: hunks[0].header }, ...hunks[0].lines.slice(0, 3).map((line) => ({ line }))]);
  const split = layoutRows(hunks, true, 4);
  assert.equal(split.capped, true);
  assert.equal(split.rows.length, 3);
  assert.equal(layoutRows(hunks, true, 9).capped, false);
});

check("語法上色獨立處理增刪兩側的多行註解，保留原始文字", () => {
  const patch = parseUnifiedDiff("@@ -1,2 +1,2 @@\n-/* old\n-const x */\n+const x = '<b>你好</b>';\n+// test\n");
  const lines = patch.hunks[0].lines;
  const highlighted = highlightDiff("C:\\project\\DEMO.TSX", patch.hunks);
  for (const line of lines) {
    assert.equal(highlighted.get(line)?.map((token) => token.text).join(""), line.text);
  }
  assert.equal(highlighted.get(lines[1])?.[0].className, "hljs-comment");
  assert.equal(highlighted.get(lines[2])?.[0].className, "hljs-keyword");
});

check("未知格式與超長行退回純文字", () => {
  assert.equal(highlightDiff("test.unknown", hunks).size, 0);
  const generated = parseUnifiedDiff(`@@ -0,0 +1 @@\n+${"x".repeat(5000)}`);
  assert.equal(highlightDiff("generated.js", generated.hunks).size, 0);
});
