// 手機權限的可用性規則。執行：node --experimental-strip-types tests/phone-access.test.ts
import assert from "node:assert";
import { allowsOperate, autoApproveBlock, chatBlock, needsIntegration, operateBlock, PHONE_ERROR_KEYS, phoneErrorCode } from "../src/phone/access.ts";
import { en } from "../src/i18n/translations/en.ts";
import { zhTW } from "../src/i18n/translations/zh-TW.ts";

let passed = 0;
function eq(name: string, actual: unknown, expected: unknown) {
  assert.strictEqual(actual, expected, `FAIL: ${name}`);
  passed++;
  console.log(`  ok - ${name}`);
}

const none = {
  claudeHooks: true, claudePermissionHook: false, claudeStatusline: "none" as const,
  codexHooks: false, codexHooksDisabled: false,
};
const all = { ...none, claudePermissionHook: true, codexHooks: true };

const running = (agentId: string | null) => ({ agentId, agentRunning: true, status: "running" as const });

eq("ACP 一律可操作", operateBlock({ ...running(null), kind: "acp", agentRunning: false }, null), null);
eq("沒有 agent", operateBlock(running(null), all), "noAgent");
eq("agent 已退回 shell", operateBlock({ ...running("claude-code"), agentRunning: false }, all), "noAgent");
eq("快照還原後尚未執行", operateBlock({ agentId: "codex", status: "running" }, all), "noAgent");
eq("PTY 已結束", operateBlock({ ...running("codex"), status: "exited" }, all), "noAgent");
eq("其他 agent", operateBlock(running("generic"), all), "unsupported");
eq("查詢中", operateBlock(running("codex"), undefined), "checking");
eq("查詢失敗視同沒裝", operateBlock(running("claude-code"), null), "claudeHook");
eq("Claude 缺 PermissionRequest", operateBlock(running("claude-code"), none), "claudeHook");
eq("Claude 有 hook", operateBlock(running("claude-code"), all), null);
eq("Codex 缺 hook", operateBlock(running("codex"), none), "codexHook");
eq("Codex hook 停用", operateBlock(running("codex"), { ...all, codexHooksDisabled: true }), "codexDisabled");
eq("Codex 有 hook", operateBlock(running("codex"), all), null);
eq("對話包含可操作", [undefined, "notify", "operate", "chat"].map((a) => allowsOperate(a as never)).join(), "false,false,true,true");
eq("一般終端不能對話", chatBlock({ kind: undefined }, false), "chatAcpOnly");
eq("自動核准時不能對話", chatBlock({ kind: "acp" }, true), "chatAutoApprove");
eq("ACP 可以對話", chatBlock({ kind: "acp" }, false), null);
eq("對話中不能開啟自動核准", autoApproveBlock({ phoneAccess: "chat" }), "autoApproveChat");
eq("其他權限可開啟自動核准", [undefined, "notify", "operate"].every((a) => autoApproveBlock({ phoneAccess: a as never }) === null), true);
eq("缺 hook 才指向整合頁", needsIntegration("noAgent"), false);

for (const key of Object.values(PHONE_ERROR_KEYS)) eq(`${key} 有兩種語言`, key in en && key in zhTW, true);
eq("已知代碼", phoneErrorCode("conflict"), "conflict");
eq("未知內容不外露", phoneErrorCode("boom 123:token"), "internal");
eq("原型屬性不是代碼", phoneErrorCode("toString"), "internal");

console.log(`phone-access: ${passed} checks passed`);
