// Sidebar pointer geometry tests (no GUI / Tauri needed).
// Run: node --experimental-strip-types tests/sidebar-drop-position.test.ts
import assert from "node:assert";
import { blockInsertIndex, pointerHalf } from "../src/components/SessionSidebar/dropPosition.ts";

let passed = 0;
function check(name: string, cond: boolean) {
  assert.ok(cond, `FAIL: ${name}`);
  passed++;
  console.log(`  ok - ${name}`);
}

// --- pointerHalf ----------------------------------------------------------
const row = { top: 100, height: 20 };
check("上半部是 before", pointerHalf(104, row) === "before");
check("下半部是 after", pointerHalf(116, row) === "after");
// The halves must partition the row, or a pointer resting on the boundary
// flickers between two insertion positions.
check("正中間算 before", pointerHalf(110, row) === "before");
check("剛好在頂端算 before", pointerHalf(100, row) === "before");
check("剛好在底端算 after", pointerHalf(120, row) === "after");
check("零高度的 rect 不會爆掉", pointerHalf(100, { top: 100, height: 0 }) === "before");

// --- blockInsertIndex -----------------------------------------------------
// 第二個區塊較高（Space 加上等待列），中間留 4px 空隙。
const blocks = [{ top: 0, height: 20 }, { top: 24, height: 60 }, { top: 84, height: 20 }];
check("清單頂端之上 → 最前", blockInsertIndex(-5, blocks) === 0);
check("區塊上半 → 該區塊之前", blockInsertIndex(30, blocks) === 1);
check("高區塊下半（等待列上）→ 該區塊之後", blockInsertIndex(70, blocks) === 2);
check("區塊之間的空隙 → 兩者之間", blockInsertIndex(22, blocks) === 1);
check("清單尾端之下 → 最後", blockInsertIndex(500, blocks) === 3);
check("沒有區塊 → 0", blockInsertIndex(10, []) === 0);

console.log(`\nsidebar-drop-position: ${passed} checks passed`);
