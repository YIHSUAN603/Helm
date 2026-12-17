// helm-ctl 稽核文字處理的純函式測試。
// 執行：node --experimental-strip-types tests/ctl-audit-format.test.ts
import assert from "node:assert";
import { SEND_PREVIEW_MAX, previewSentText } from "../src/ctl/auditFormat.ts";

let passed = 0;
function check(name: string, cond: boolean) {
  assert.ok(cond, `FAIL: ${name}`);
  passed++;
  console.log(`  ok - ${name}`);
}

check("一般文字原樣", previewSentText("npm test") === "npm test");
check("換行顯示成 ⏎", previewSentText("a\nb\r\nc\r") === "a⏎b⏎c⏎");
check("控制字元（含 ESC）拿掉", previewSentText("a\x1b[31mred\x07") === "a[31mred");
check("bracketed paste 起訖序列拿掉", previewSentText("\x1b[200~hi\x1b[201~") === "hi");
check(
  "超過上限截斷加 …",
  previewSentText("x".repeat(SEND_PREVIEW_MAX + 10)) === `${"x".repeat(SEND_PREVIEW_MAX)}…`,
);
check("剛好上限不截斷", previewSentText("y".repeat(SEND_PREVIEW_MAX)).length === SEND_PREVIEW_MAX);
check("中文照常", previewSentText("跑測試") === "跑測試");

console.log(`ctl-audit-format: ${passed} checks passed`);
