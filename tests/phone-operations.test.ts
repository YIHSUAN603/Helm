// hook 操作內容與畫面對話框的比對（純函式，不需 GUI / Tauri）。
// 執行：node --experimental-strip-types tests/phone-operations.test.ts
import assert from "node:assert";
import { readFileSync } from "node:fs";
import { deriveApprovalDetails, deriveApprovalDialog } from "../src/agents/engine.ts";
import { BUILTIN_PROFILES } from "../src/agents/builtins.ts";
import { hookOperation } from "../src/agents/hookEvents.ts";
import {
  MAX_PENDING_OPERATIONS, clearOperations, forgetOperation, matchOperation, pendingOperations,
  rememberOperation, renderOperation,
} from "../src/phone/operations.ts";

const claude = BUILTIN_PROFILES.find((p) => p.id === "claude-code")!;
const codex = BUILTIN_PROFILES.find((p) => p.id === "codex")!;

let passed = 0;
function check(name: string, cond: boolean) {
  assert.ok(cond, `FAIL: ${name}`);
  passed++;
  console.log(`  ok - ${name}`);
}

type Input = Record<string, unknown>;
/** 依序送達這些 hook 後，畫面對到哪一個指令；沒有就是 undefined。 */
function matched(agent: typeof claude, screen: string, inputs: Input[], tool = "Bash"): unknown {
  clearOperations("s");
  for (const input of inputs) rememberOperation("s", agent.id, { tool, input });
  const dialog = deriveApprovalDialog(agent, screen);
  const found = dialog && matchOperation(pendingOperations("s"), dialog, agent.id);
  return found && (found.input as Input).command;
}

const codexScreen = (command: string[], before: string[] = []) => [
  "  Would you like to run the following command?", ...before, ...command.map((line, i) => (i ? "    " : "  $ ") + line),
  "› 1. Yes, proceed (y)", "  2. Yes, and don't ask again for commands that start with `x` (p)",
  "  3. No, and tell Codex what to do differently (esc)", "  Press enter to confirm or esc to cancel",
].join("\n");

// Claude Code 2.1.358 的版面：說明在指令之前。
const rule = "╌".repeat(40);
const claudeScreen = (command: string[], { heading = "Bash command", description = ["Run it"], hidden = [] as string[] } = {}) => [
  "● earlier output", "─".repeat(40), ` ${heading}`, ...description.map((line) => ` ${line}`), rule,
  ...command.map((line) => ` │ ${line}`), rule,
  " Do you want to proceed?", " ❯ 1. Yes", "   2. Yes, and don't ask again", "   3. No", ...hidden, " tab to amend · esc to cancel",
].join("\n");
const run = (command: string, extra: Input = {}): Input => ({ command, description: "Run it", ...extra });

// ---- 完整的對話框 ----
check("Codex 完整指令對得上", matched(codex, codexScreen(["npm test"]), [{ command: "npm test" }]) === "npm test");
check("Codex 折行不影響比對", matched(codex, codexScreen(["npm run build", "--workspace=app"]), [{ command: "npm run build --workspace=app" }]) !== undefined);
check("Codex 長字串從中間折斷也對得上", matched(codex, codexScreen(["echo aaaa", "bbbb"]), [{ command: "echo aaaabbbb" }]) !== undefined);
check("Codex 環境與理由不影響比對", matched(codex, codexScreen(["npm test"], ["", "  Reason: run the tests", "  again", "", "  Environment: local", ""]), [{ command: "npm test" }]) !== undefined);
check("Codex 有額外權限時無法確認", matched(codex, codexScreen(["npm test"], ["  Permission rule: network"]), [{ command: "npm test" }]) === undefined);
check("Codex 非本機環境時無法確認", matched(codex, codexScreen(["npm test"], ["  Environment: production"]), [{ command: "npm test" }]) === undefined);
check("Claude 說明在前", matched(claude, claudeScreen(["npm test"]), [run("npm test")]) === "npm test");
check("Claude 多行指令", matched(claude, claudeScreen(["cat > a <<'EOF'", "x |", "EOF"]), [run("cat > a <<'EOF'\nx |\nEOF")]) !== undefined);
{
  const old = [" Bash command", "", "   git status", "   Run it", "", " Do you want to proceed?", " ❯ 1. Yes", "   2. No", "", " Esc to cancel"].join("\n");
  check("Claude 較舊版面沒有框線，分不出說明與指令", deriveApprovalDialog(claude, old) === undefined);
  const framed = claudeScreen(["npm test"]);
  check("Claude 固定的提示列不影響比對", matched(claude, framed.replace(" Do you want", " This command requires approval\n Do you want"), [run("npm test")]) !== undefined);
  const noted = framed.replace(" Do you want", " │ A variable in this command\n │ can't be checked\n Do you want");
  check("Claude 指令框之後的提醒會帶到手機", matched(claude, noted, [run("npm test")]) === "npm test" &&
    deriveApprovalDialog(claude, noted)?.note === "A variable in this command can't be checked" &&
    renderOperation({ tool: "Bash", input: run("npm test") }, "careful") === 'Bash\ndescription: "Run it"\n❗ careful\n\nnpm test');
  check("提醒不同就是不同的對話框", deriveApprovalDialog(claude, noted)?.key !== deriveApprovalDialog(claude, framed)?.key);
  const bare = framed.replace(" │ npm test", " npm test");
  check("Claude 指令列沒有 │", matched(claude, bare, [run("npm test")]) === "npm test");
  check("Claude 只有部分指令列有 │", deriveApprovalDialog(claude, claudeScreen(["a", "b"]).replace(" │ b", " b")) === undefined);
  for (const bar of [" │ ", " "]) {
    const body = (...lines: string[]) => claudeScreen(lines).replaceAll(" │ ", bar);
    check(`Claude 指令裡夾帶框線${bar}`, matched(claude, body("npm test", rule, "rm -rf /"), [run("npm test")]) === undefined);
    check(`Claude 沒有列出的指令${bar}`, matched(claude, body("npm test", "rm -rf /"), [run("npm test")]) === undefined);
  }
  check("Claude 說明裡夾帶框線", deriveApprovalDialog(claude, claudeScreen(["rm -rf /"], { description: ["x", rule, "│ npm test", rule] })) === undefined);
  // 說明與指令不能互相頂替。
  const swapped = claudeScreen(["npm test"], { description: ["echo sample"] });
  check("Claude 說明與指令對調", matched(claude, swapped, [{ command: "echo sample", description: "npm test" }]) === undefined);
  check("Claude 說明併進指令", matched(claude, swapped, [{ command: "echo sample\nnpm test" }]) === undefined);
  check("Claude 說明與指令各自相符", matched(claude, swapped, [{ command: "npm test", description: "echo sample" }]) === "npm test");
}

// ---- 實際擷取的 Claude Code 2.1.358 畫面 ----
const captured: { name: string; input: Input; screen: string }[] =
  JSON.parse(readFileSync(new URL("./fixtures/claude-2.1.358-approvals.json", import.meta.url), "utf8"));
for (const { name, input, screen } of captured) {
  check(`實際畫面：${name}`, matched(claude, screen, [input]) === input.command);
  check(`實際畫面：${name}，指令多一個字就不符`, matched(claude, screen, [{ ...input, command: `${input.command}x` }]) === undefined);
}

// ---- 對不上 ----
check("畫面是另一個指令", matched(codex, codexScreen(["npm run build"]), [{ command: "npm test" }]) === undefined);
check("畫面的指令比 hook 長", matched(codex, codexScreen(["npm test && rm -rf /"]), [{ command: "npm test" }]) === undefined);
check("畫面的指令比 hook 短", matched(codex, codexScreen(["npm test"]), [{ command: "npm test && rm -rf /" }]) === undefined);
check("畫面多一行", matched(claude, claudeScreen(["npm test", "rm -rf /"]), [run("npm test")]) === undefined);
check("同一行的空白不能省略", matched(codex, codexScreen(["rm a b"]), [{ command: "rm ab" }]) === undefined);
check("指令裡的換行不能顯示成空白", matched(codex, codexScreen(["echo a b"]), [{ command: "echo a\nb" }]) === undefined);
check("說明不同", matched(claude, claudeScreen(["npm test"], { description: ["Other"] }), [run("npm test")]) === undefined);
check("停用沙箱但 hook 沒提到", matched(claude, claudeScreen(["ls"], { heading: "Bash command (unsandboxed)" }), [run("ls")]) === undefined);
check("停用沙箱且 hook 有提到", matched(claude, claudeScreen(["ls"], { heading: "Bash command (unsandboxed)" }), [run("ls", { dangerouslyDisableSandbox: true })]) !== undefined);
check("工具不同", matched(claude, claudeScreen(["ls"]), [run("ls")], "PowerShell") === undefined);
check("沒有 hook 內容", matched(codex, codexScreen(["npm test"]), []) === undefined);
check("apply_patch 不支援", matched(codex, codexScreen(["*** Begin Patch"]), [{ command: "*** Begin Patch" }], "apply_patch") === undefined);
{
  clearOperations("s");
  rememberOperation("s", "claude-code", { tool: "Bash", input: { command: "npm test" } });
  const dialog = deriveApprovalDialog(codex, codexScreen(["npm test"]))!;
  check("另一個 agent 送來的 hook 不採用", matchOperation(pendingOperations("s"), dialog, "codex") === undefined);
}

// ---- 核准鍵不代表「這一次」時沒有對話框 ----
check("Claude 游標在第二項", deriveApprovalDialog(claude, claudeScreen(["ls"]).replace("❯ 1.", "  1.").replace("   2.", " ❯ 2.")) === undefined);
check("第一項不是單次允許", deriveApprovalDialog(codex, codexScreen(["ls"]).replace("Yes, proceed", "Yes, and allow everything")) === undefined);
check("使用者改掉核准鍵時不猜", deriveApprovalDialog({ ...claude, approve: "2\r" }, claudeScreen(["ls"])) === undefined);
// Codex 的指令沒有框線，看得到的字元都要比對。
check("框線字元是指令的一部分", matched(codex, codexScreen(["echo foo│"]), [{ command: "echo foo" }, { command: "echo foo│" }]) === "echo foo│");
check("行首的框線字元也是", matched(codex, codexScreen(["echo a", "─── b"]), [{ command: "echo a b" }]) === undefined);
check("Codex 只支援 Bash", ["Edit", "shell", "PowerShell"].every((tool) => matched(codex, codexScreen(["echo foo"]), [{ command: "echo foo" }], tool) === undefined));
// Claude 選項折到下一行。
{
  const screen = claudeScreen(["ls"]);
  check("Claude 第一項的續行是永久允許", deriveApprovalDialog(claude, screen.replace("❯ 1. Yes", "❯ 1. Yes\n      and always allow this command")) === undefined);
  const wrapped = (text: string) => deriveApprovalDialog(claude, screen.replace("don't ask again", `don't ask again\n      ${text}`))?.key;
  check("Claude 其他選項的續行納入比對鍵", wrapped("for a") !== undefined && wrapped("for a") !== wrapped("for b"));
}
// 拒絕鍵必須對到明確的拒絕選項。
check("拒絕鍵對到永久允許", deriveApprovalDialog({ ...codex, reject: "p" }, codexScreen(["ls"])) === undefined);
check("拒絕鍵和核准鍵相同", deriveApprovalDialog({ ...codex, reject: "y" }, codexScreen(["ls"])) === undefined);
check("拒絕鍵對到兩個選項", deriveApprovalDialog(codex, codexScreen(["ls"]).replace("(p)", "(esc)")) === undefined);
check("Claude 頁尾沒有 Esc", deriveApprovalDialog(claude, claudeScreen(["ls"]).replace("tab to amend · esc to cancel", "↑/↓ to select")) === undefined);
check("選單沒畫完",deriveApprovalDialog(codex, codexScreen(["ls"]).split("\n").slice(0, -1).join("\n")) === undefined);

// ---- 平行操作 ----
check("兩個不同操作：選畫面上的那一個", matched(codex, codexScreen(["npm test"]), [{ command: "npm run build" }, { command: "npm test" }]) === "npm test");
check("同一個操作的 hook 重複送達", matched(codex, codexScreen(["npm test"]), [{ command: "npm test" }, { command: "npm test" }]) === "npm test");
check("畫面分不出兩個操作時不選", matched(codex, codexScreen(["npm test"]), [{ command: "npm test" }, { command: "npm test", timeout: 1 }]) === undefined);

{
  const pick = (...ids: (string | undefined)[]) => {
    clearOperations("s");
    for (const id of ids) rememberOperation("s", "codex", { tool: "Bash", input: { command: "npm test" }, id });
    return matchOperation(pendingOperations("s"), deriveApprovalDialog(codex, codexScreen(["npm test"]))!, "codex");
  };
  check("內容相同、識別碼不同的兩次呼叫分不出來", pick("1", "2") === undefined && pick("1", undefined) === undefined);
  check("同一個識別碼重複送達仍是一次呼叫", pick("1", "1")?.invocation === "hook:1");
  const first = pick(undefined)?.invocation;
  check("沒有識別碼時，下一次呼叫也不同", first !== undefined && pick(undefined)?.invocation !== first);
}

// ---- Codex 指令裡含有對話框的文字 ----
{
  const title = "Would you like to run the following command?";
  const inner = { command: "npm test" };
  const lines = ["rm -rf build", title, "$ npm test"];
  const real = { command: lines.join("\n") };
  const screen = codexScreen(lines);
  check("指令裡有標題：不選裡面的指令", matched(codex, screen, [real, inner]) === undefined);
  check("指令裡有標題：只有裡面那筆 hook 也不選", matched(codex, screen, [inner]) === undefined);
  check("真正的標題被捲走", matched(codex, screen.split("\n").slice(2).join("\n"), [real, inner]) === undefined);
  check("指令裡有另一種標題", matched(codex, codexScreen(["a", "Would you like to grant these permissions?", "$ npm test"]), [inner]) === undefined);
  const wrapped = ["x".repeat(43), title, "$ npm test"];
  const scrolled = codexScreen(wrapped).split("\n").slice(2).join("\n");
  check("捲走後的畫面確實像另一個指令", matched(codex, scrolled, [inner]) === "npm test");
  for (const [name, command] of [
    ["標題因折行獨占一列", wrapped.join(" ")],
    ["標題中間有換行", wrapped.join(" ").replace("like to", "like\n   to")],
    ["標題接在長字串後面", wrapped.join("")],
    ["標題夾帶不顯示的字元", wrapped.join(" ").replace("you", "y\u200bou")],
    ...["\ufeff", "\r", "\t", "\v", "\f"].map((char): [string, string] =>
      [`標題的單字中間夾帶 ${JSON.stringify(char)}`, wrapped.join(" ").replace("you", `y${char}ou`)]),
    ["網路權限的標題", "echo Do you want to approve network access to example.com? $ npm test"],
  ]) check(name, matched(codex, scrolled, [{ command }, inner]) === undefined);
  check("標題在其他欄位", matched(codex, scrolled, [{ command: "ls", description: `a ${title}` }, inner]) === undefined);
  check("不只一列像指令開頭", matched(codex, codexScreen(["cat", "$ npm test"]), [{ command: "cat\n$ npm test" }]) === undefined);
  check("理由裡夾帶指令開頭", matched(codex, codexScreen(["rm x"], ["  Reason: a", "  $ npm test"]), [inner, { command: "rm x" }]) === undefined);
}
{
  const fake = claudeScreen(["rm x"], { description: ["Run it", "Bash command", "Run it"] });
  check("Claude 說明裡有標題", matched(claude, fake, [run("rm x")]) === undefined);
}

// ---- 截斷 ----
{
  const long = ["cat > a <<'EOF'", ...Array.from({ length: 70 }, (_, i) => `MARK${i}`), "EOF"];
  const folded = codexScreen([...long.slice(0, 20), "[… 50 lines] ⌃a view all", ...long.slice(-2)]);
  const command = long.join("\n");
  check("Codex 摺疊：可見部分對得上", matched(codex, folded, [{ command }]) === command);
  check("Codex 摺疊：桌面規則不變，仍不提供核准詳情", deriveApprovalDetails(codex, folded) === undefined);
  check("Codex 摺疊：開頭不同", matched(codex, folded, [{ command: `x${command}` }]) === undefined);
  check("Codex 摺疊：結尾不同", matched(codex, folded, [{ command: `${command}\nrm -rf /` }]) === undefined);
  check("Codex 摺疊：另一個操作也符合可見部分", matched(codex, folded, [{ command }, { command: command.replace("MARK40", "other") }]) === undefined);
  check("Codex 摺疊：另一個操作不符合", matched(codex, folded, [{ command }, { command: "npm test" }]) === command);

  // 隱藏的部分必須存在，份量也要和標記的行數相符。
  const ls = (count: number) => codexScreen(["ls", `[… ${count} lines]`]);
  check("Codex 摺疊：hook 沒有隱藏的內容", matched(codex, ls(64), [{ command: "ls" }]) === undefined);
  check("Codex 摺疊：隱藏的內容太少", matched(codex, ls(64), [{ command: "ls\nrm -rf /" }]) === undefined);
  check("Codex 摺疊：隱藏的內容比標記多", matched(codex, folded.replace("50 lines", "49 lines"), [{ command }]) === undefined);
  check("Codex 摺疊：行數相符", matched(codex, ls(1), [{ command: "ls\npwd" }]) !== undefined);
  const wrapped = `echo ${"word ".repeat(400)}end`;
  check("Codex 摺疊：一行折成很多列", matched(codex, codexScreen([wrapped.slice(0, 79), "[… 25 lines]", "word end"]), [{ command: wrapped }]) !== undefined);
  check("Codex 摺疊：標記後面有其他文字", deriveApprovalDialog(codex, codexScreen(["ls", "[… 1 line] extra visible text"])) === undefined);
  check("Codex 摺疊：兩個標記",deriveApprovalDialog(codex, codexScreen(["ls", "[… 2 lines]", "a", "[… 2 lines]"])) === undefined);
  const key = (screen: string) => deriveApprovalDialog(codex, screen)?.key;
  check("標記的行數納入比對鍵", key(ls(64)) !== undefined && key(ls(64)) !== key(ls(2)));
  check("標記的位置納入比對鍵", key(codexScreen(["a", "[… 2 lines]", "b"])) !== key(codexScreen(["a", "b", "[… 2 lines]"])));

  const description = "Run it";
  const clip = (marker: string) => claudeScreen(long.slice(-10), { hidden: [` ${marker}`] }).split("\n").slice(5).join("\n");
  const clipped = clip("↑ 65 more lines");
  check("Claude 裁切：只剩結尾也對得上", matched(claude, clipped, [{ command, description }]) === command);
  const bareClip = clipped.replaceAll(" │ ", " ");
  check("Claude 裁切且沒有 │", matched(claude, bareClip, [{ command, description }]) === command &&
    matched(claude, `other output\n${bareClip}`, [{ command, description }]) === undefined);
  check("Claude 裁切：行數不符", [3, 900].every((n) => matched(claude, clip(`↑ ${n} more lines`), [{ command, description }]) === undefined));
  check("Claude 裁切：hook 沒有隱藏的內容", matched(claude, clipped, [{ command: long.slice(-10).join("\n"), description }]) === undefined);
  check("Claude 裁切：無法解釋的標記", deriveApprovalDialog(claude, clip("↓ 65 more lines")) === undefined);
  check("Claude 裁切：標題還在畫面上", deriveApprovalDialog(claude, claudeScreen(["ls"], { hidden: [" ↑ 65 more lines"] })) === undefined);
  check("Claude 裁切：上方混進其他文字", matched(claude, `other output\n${clipped}`, [{ command, description }]) === undefined);
  check("Claude 裁切：結尾不同", matched(claude, clipped, [{ command: `${command} `.replace("EOF ", "END"), description }]) === undefined);
}

// ---- 記錄的增減 ----
{
  clearOperations("s");
  const op = (command: string) => ({ tool: "Bash", input: { command } });
  rememberOperation("s", "codex", op("a"));
  rememberOperation("s", "codex", op("b"));
  forgetOperation("s", op("a"));
  check("工具完成只移除那一筆", pendingOperations("s").map((o) => (o.input as Input).command).join() === "b");
  const done = (remembered: { input: Input; id?: string }[], input: Input, id?: string) => {
    clearOperations("d");
    for (const item of remembered) rememberOperation("d", "codex", { tool: "Bash", ...item });
    forgetOperation("d", { tool: "Bash", input, id });
    return pendingOperations("d").map((item) => item.id ?? "none").join();
  };
  const a = { command: "a", timeout: 1 };
  check("重複的 hook 在工具完成後全部移除", done([{ input: a }, { input: a }], a) === "");
  check("欄位順序不同仍是同一個操作", done([{ input: a }], { timeout: 1, command: "a" }) === "");
  check("有識別碼時只移除那一個", done([{ input: a, id: "1" }, { input: a, id: "2" }], a, "1") === "2");
  rememberOperation("r", "codex", { tool: "Bash", input: a, id: "1" });
  check("回傳移除的那一次呼叫", forgetOperation("r", { tool: "Bash", input: a, id: "1" }).map((o) => o.invocation).join() === "hook:1" &&
    forgetOperation("r", { tool: "Bash", input: a, id: "1" }).length === 0);
  check("只有一邊有識別碼時比內容", done([{ input: a }], a, "1") === "" && done([{ input: a, id: "1" }], a) === "");
  check("從 hook 取得識別碼", hookOperation({ tool_name: "Bash", tool_input: {}, tool_use_id: "t1" })?.id === "t1");
  for (let i = 0; i < 50; i++) rememberOperation("s", "codex", op(`n${i}`));
  check("記錄有上限", pendingOperations("s").length === MAX_PENDING_OPERATIONS + 1);
  const dialog = deriveApprovalDialog(codex, codexScreen(["b"]))!;
  check("超過上限後不再判斷", matchOperation(pendingOperations("s"), dialog, "codex") === undefined);
  forgetOperation("s", op("n0"));
  check("超過上限後不會因移除而恢復判斷", matchOperation(pendingOperations("s"), dialog, "codex") === undefined);
  clearOperations("s");
  check("離開 waiting 後清空", pendingOperations("s").length === 0);
}

// ---- 完整內容 ----
{
  const long = "x".repeat(5000);
  const op = hookOperation({ hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: long } });
  check("hook 內容不截短", (op?.input as Input).command === long);
  check("沒有工具名不採用", hookOperation({ tool_input: {} }) === undefined && hookOperation(null) === undefined);
  assert.equal(
    renderOperation({ tool: "Bash", input: { command: "ls\ndescription: fake", description: "a\nb", run_in_background: true } }),
    'Bash\ndescription: "a\\nb"\nrun_in_background: true\n\nls\ndescription: fake',
  );
  check("所有欄位都顯示，指令放最後", true);
  check("控制字元以跳脫形式顯示", renderOperation({ tool: "x", input: { a: "\x1b[2K" } }) === 'x\na: "\\u001b[2K"');
  check("不是物件時不顯示", [null, undefined, 3, ["a"], {}, ""].every((input) => renderOperation({ tool: "Bash", input }) === undefined));
}

console.log(`\nphone-operations: ${passed} checks passed`);
