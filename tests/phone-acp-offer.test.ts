// ACP 權限請求能不能給手機按鈕（純函式，不需 GUI / Tauri）。
// 執行：node --experimental-strip-types tests/phone-acp-offer.test.ts
import assert from "node:assert";
import type { PermissionOption, ToolCallUpdate } from "../src/acp/types.ts";
import { acpOffer, type AcpOfferRequest } from "../src/phone/acpOffer.ts";

let passed = 0;
function check(name: string, cond: boolean) {
  assert.ok(cond, `FAIL: ${name}`);
  passed++;
  console.log(`  ok - ${name}`);
}

const once: PermissionOption = { optionId: "yes", name: "Yes", kind: "allow_once" };
const always: PermissionOption = { optionId: "all", name: "Yes, always", kind: "allow_always" };
const no: PermissionOption = { optionId: "no", name: "No", kind: "reject_once" };
const shell: ToolCallUpdate = { toolCallId: "t", kind: "execute", rawInput: { command: "npm test", description: "Run tests" } };
const offer = (tool: Partial<ToolCallUpdate> = {}, patch: Partial<AcpOfferRequest> = {}) =>
  acpOffer({ tool: { ...shell, ...tool }, complete: true, options: [always, once, no], ...patch });
const none = (result: ReturnType<typeof offer>) => !result.plan && result.approve === undefined && result.reject === undefined;

// ---- shell 指令 ----
check("一般 shell 指令可以核准與拒絕", offer().approve === "yes" && offer().reject === "no");
{
  // 以下格式照抄 claude-agent-acp 0.119.2 與 codex-acp 2.18.0 送出的請求。
  const text = (value: string) => [{ type: "content" as const, content: { type: "text" as const, text: value } }];
  const claude = offer({ title: "npm test", content: text("Run tests") }, { options: [
    { optionId: "allow-once", name: "Yes", kind: "allow_once" },
    { optionId: "allow-with-updates", name: "Yes, and don't ask again for npm test commands", kind: "allow_always" },
    { optionId: "reject", name: "No", kind: "reject_once" },
  ] });
  check("Claude 的 Bash", claude.approve === "allow-once" && claude.reject === "reject");
  const decisions = (name: string): PermissionOption[] => [
    { optionId: "allow_once", name, kind: "allow_once" },
    { optionId: "allow_for_session", name: "Yes, and don't ask again for this command in this session", kind: "allow_always" },
    { optionId: "decline", name: "No, continue without running it", kind: "reject_once" },
    { optionId: "cancel", name: "No, and tell Codex what to do differently", kind: "reject_once" },
  ];
  const input = { command: "/bin/zsh -lc 'npm test'", cwd: "/repo" };
  const codex = offer({ title: "npm test", rawInput: input }, { options: decisions("Yes, proceed") });
  check("Codex 的指令", codex.approve === "allow_once" && codex.reject === "decline");
  const network = { options: decisions("Yes, just this once") };
  check("Codex 的網路授權", none(offer({ title: "https network access to a.com", rawInput: { ...input, url: "https://a.com" }, content: text("https access to a.com") }, network)));
  check("Codex 的 socks 授權只有 title 或文字能分辨", none(offer({ title: "socks5Tcp network access to a.com", rawInput: input }, network)) &&
    none(offer({ rawInput: input, content: text("socks5Tcp access to a.com") }, network)));
  check("Codex 的檔案變更沒有 rawInput", none(offer({ kind: "edit", title: "Edit files", rawInput: undefined }, { complete: false })));
  check("Codex 的 MCP 核准也是 execute", none(offer({ rawInput: { serverName: "db", description: "Run?", schema: {} } })));
}
check("沒有指令內容", [{}, { command: "" }, { command: " " }, { command: ["ls"] }, { cwd: "/" }, "ls", ["ls"], null, undefined]
  .every((rawInput) => none(offer({ rawInput }))));
check("內容缺少、改寫或過長", none(offer({}, { complete: false })));

// ---- kind ----
for (const kind of ["other", "think", "fetch", "read", "search", "delete", "move", undefined] as const) {
  check(`不在允許清單：${kind}`, none(offer({ kind })));
}
check("計畫確認改用 plan，沒有按鈕", [offer({ kind: "switch_mode" }), offer({ kind: undefined }, { known: { toolCallId: "t", kind: "switch_mode" } })]
  .every((result) => result.plan && result.approve === undefined && result.reject === undefined));
check("kind 由先前的紀錄補上", offer({ kind: undefined }, { known: shell }).approve === "yes");
check("請求自己的 kind 優先", none(offer({ kind: "other" }, { known: shell })));

// ---- 選項 ----
check("多個 allow_once", none(offer({}, { options: [once, { ...once, optionId: "turn" }, no] })));
check("沒有 allow_once", none(offer({}, { options: [always, no] })) && none(offer({}, { options: [no] })));
check("只有核准", offer({}, { options: [once] }).approve === "yes" && offer({}, { options: [once] }).reject === undefined);
check("optionId 重複", none(offer({}, { options: [once, { ...always, optionId: "yes" }] })));

// ---- 權限授予 ----
for (const name of ["Yes, grant these permissions for this turn", "Allow for this session", "Yes, and don't ask again", "Yes, manually approve edits in default mode"]) {
  check(`範圍超過一次：${name}`, none(offer({}, { options: [{ ...once, name }, no] })));
}
check("輸入帶有要授予的權限", none(offer({ rawInput: { command: "ls", additionalPermissions: { network: true } } })));

// ---- 編輯與 diff ----
const diff = (newText: string, oldText: string | null = "a", path = "/repo/x.ts") => ({ type: "diff" as const, path, oldText, newText });
const edit = { kind: "edit" as const, rawInput: { file_path: "/repo/x.ts", old_string: "a", new_string: "b" } };
check("編輯內容完整", offer(edit).approve === "yes" && offer({ ...edit, content: [diff("b")] }).approve === "yes");
check("相對與絕對路徑是同一個檔案", offer({ ...edit, content: [diff("b", "a", "x.ts")] }).approve === "yes");
check("編輯只有路徑", none(offer({ kind: "edit", rawInput: { path: "/repo/x.ts", description: "Fix" } })));
check("diff 的新內容不在輸入裡", none(offer({ ...edit, content: [diff("evil")] })));
check("diff 的舊內容不在輸入裡", none(offer({ ...edit, content: [diff("b", "other")] })));
check("diff 是另一個檔案", none(offer({ ...edit, content: [diff("b", "a", "/repo/y.ts")] })));
check("其中一個 diff 沒有包含", none(offer({ ...edit, content: [diff("b"), diff("c")] })));
check("先前回報的 diff 也要包含", none(offer(edit, { known: { toolCallId: "t", content: [diff("evil")] } })));
check("shell 請求附帶的 diff", none(offer({ content: [diff("evil")] })));

console.log(`\nphone-acp-offer: ${passed} checks passed`);
