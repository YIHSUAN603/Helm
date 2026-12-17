// helm-ctl 稽核內容的純函式測試：send 只記長度，送出的文字不能留下來。
// 執行：node --experimental-strip-types tests/ctl-audit-format.test.ts
import assert from "node:assert";
import {
  auditText,
  sendAuditEntry,
  sentCharCount,
  type AuditEntry,
  type Translate,
} from "../src/ctl/auditFormat.ts";
import { en } from "../src/i18n/translations/en.ts";
import { zhTW } from "../src/i18n/translations/zh-TW.ts";

let passed = 0;
function check(name: string, cond: boolean) {
  assert.ok(cond, `FAIL: ${name}`);
  passed++;
  console.log(`  ok - ${name}`);
}

/** 直接查字典的 translate：不經過 language store（它載入時會讀 localStorage）。 */
function translator(dict: Record<string, string>): Translate {
  return (key, vars) =>
    (dict[key] ?? key).replace(/\{(\w+)\}/g, (m, k) => (vars && k in vars ? String(vars[k]) : m));
}
const toEn = translator(en);
const toZh = translator(zhTW);

const worker = { id: "9c0d3333-cccc", title: "worker-2" };

// sentCharCount
check("一般文字算字元數", sentCharCount("npm test", false) === 8);
check("按 Enter 多算一個", sentCharCount("npm test", true) === 9);
check("中文一字算一個", sentCharCount("跑測試", false) === 3);
check("emoji（代理對）算一個", sentCharCount("ok👍", false) === 3);
check("空字串 + Enter = 1", sentCharCount("", true) === 1);

// send 的稽核項只帶長度
const secret = "hunter2-SECRET-token";
const entry = sendAuditEntry({ text: secret, enter: true }, "api", worker);
check("稽核項帶字元數", entry.action === "send" && entry.chars === secret.length + 1);
check("稽核項本身不含送出的文字", !JSON.stringify(entry).includes("hunter2"));
check("稽核項沒有 detail 欄位", !("detail" in entry));

const enLine = auditText(entry, toEn);
const zhLine = auditText(entry, toZh);
check("en：只寫長度", enLine === `api sent ${secret.length + 1} characters to worker-2 via helm-ctl`);
check("zh-TW：只寫長度", zhLine === `api 透過 helm-ctl 送出 ${secret.length + 1} 個字元到 worker-2`);
check(
  "兩種語言的稽核文字都不含送出的內容",
  [enLine, zhLine].every((line) => !line.includes("hunter2") && !line.includes("SECRET")),
);
check("沒有殘留的佔位符", [enLine, zhLine].every((line) => !/\{\w+\}/.test(line)));

// 多行貼上同樣只記長度
const pasted = sendAuditEntry({ text: "line1\nline2", enter: false }, "api", worker);
check("多行文字不洩漏任何一行", !auditText(pasted, toEn).includes("line"));

// 其他動作照舊帶 detail
const approve: AuditEntry = { action: "approve", callerTitle: "api", target: worker, detail: "Bash: npm test" };
check("approve 仍記提示", auditText(approve, toEn) === "api approved worker-2: Bash: npm test");
const rename: AuditEntry = { action: "rename", callerTitle: "api", target: worker, detail: "Session 3" };
check("rename 仍記舊名稱", auditText(rename, toZh) === "api 將 Session 3 改名為 worker-2");
const close: AuditEntry = { action: "close", callerTitle: "api", target: worker };
check("close 沒有 detail", auditText(close, toEn) === "api closed worker-2");

console.log(`ctl-audit-format: ${passed} checks passed`);
