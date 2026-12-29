// Agent 狀態引擎的純函式測試（不需 GUI / Tauri）。
// 執行：node --experimental-strip-types tests/agent-engine.test.ts
import assert from "node:assert";
import { PROMPT_MAX, approvalDetailsFor, deriveApprovalDetails, derivePromptMenu, deriveState, deriveTitleSignal, stripAnsi } from "../src/agents/engine.ts";
import { BUILTIN_PROFILES, GENERIC_PROFILE } from "../src/agents/builtins.ts";
import {
  TITLE_BUSY_TTL_MS,
  clearScanState,
  getTitleSignal,
  setTitleSignal,
} from "../src/store/scanState.ts";

const claude = BUILTIN_PROFILES.find((p) => p.id === "claude-code")!;
const codex = BUILTIN_PROFILES.find((p) => p.id === "codex")!;

let passed = 0;
function check(name: string, cond: boolean) {
  assert.ok(cond, `FAIL: ${name}`);
  passed++;
  console.log(`  ok - ${name}`);
}

// stripAnsi 移除跳脫序列
check(
  "stripAnsi 移除 CSI 色碼",
  stripAnsi("\x1b[31mred\x1b[0m text") === "red text",
);
check(
  "stripAnsi 移除 OSC 標題序列",
  stripAnsi("\x1b]0;title\x07hello") === "hello",
);
{
  // Fast path: no control chars → the exact same string comes back (\n \t kept).
  const clean = "plain text\nwith\ttabs and ❯ unicode";
  check("stripAnsi 乾淨文字原樣返回", stripAnsi(clean) === clean);
}

// generic：常見審批字樣
{
  const d = deriveState(GENERIC_PROFILE, "thinking...\nDo you want to proceed? (y/n) ");
  check("generic 偵測 waiting", d.state === "waiting");
  check("generic 擷取 prompt", !!d.prompt && d.prompt.includes("(y/n)"));
}
check(
  "generic 偵測 thinking",
  deriveState(GENERIC_PROFILE, "thinking about it").state === "thinking",
);
check(
  "generic 偵測 error",
  deriveState(GENERIC_PROFILE, "fatal error: boom").state === "error",
);
check("generic 無匹配回空", deriveState(GENERIC_PROFILE, "just a prompt $").state === undefined);

// claude：數字選單核准 UI
check(
  "claude 偵測 waiting (❯ 1. Yes)",
  deriveState(claude, "  ❯ 1. Yes\n    2. No").state === "waiting",
);
check(
  "claude 偵測 thinking (✻ Thinking)",
  deriveState(claude, "✻ Thinking...").state === "thinking",
);
// 以下對照 claude 2.1.x 實際 TUI 擷取的字串
check(
  "claude thinking 星號 gerund (✽ Recombobulating…)",
  deriveState(claude, "✽ Recombobulating… (esc to interrupt)").state === "thinking",
);
check(
  "claude tool (⏺ Running 1 shell command)",
  deriveState(claude, "⏺ Running 1 shell command…").state === "tool",
);
check(
  "claude tool (⏺ Update(demo.txt))",
  deriveState(claude, "⏺ Update(demo.txt)").state === "tool",
);
check(
  "claude done (Worked for 5s)",
  deriveState(claude, "Worked for 5s").state === "done",
);
check(
  "claude 輸入框 ❯ 不誤判為 waiting",
  deriveState(claude, '❯ Try "edit <filepath> to..."').state !== "waiting",
);

// 反例：平常畫面上的字詞不應誤判為 waiting（修正 false positive）
check(
  "claude 不因 'Do you want' 誤判",
  deriveState(claude, "Tip: Do you want faster edits? Try plan mode.").state !== "waiting",
);
check(
  "claude 不因 'proceed?' 誤判",
  deriveState(claude, "Let me know how to proceed?").state !== "waiting",
);
check(
  "generic 不因裸 'Allow' 誤判",
  deriveState(GENERIC_PROFILE, "Allow list updated.").state !== "waiting",
);

// claude 啟動的「信任資料夾」對話框應被 ignore 排除（使用者實際回報的文字）
check(
  "claude ignore 信任資料夾對話框",
  deriveState(claude, "✳ Claude Code\nSecurity guide\n❯ 1. Yes, I trust this folder\n  2. No")
    .state !== "waiting",
);
check(
  "claude 仍偵測真正的動作核准 (Bash 命令)",
  deriveState(claude, "Run this command?\n❯ 1. Yes\n  2. No, tell Claude").state === "waiting",
);

// 反例：跨行 / 大小寫 / 已回答提示不應誤判為 waiting（修正通知風暴的 false positive）
check(
  "claude 行尾 ❯ + 後行編號清單不跨行誤判",
  deriveState(claude, "some text ❯\n\n1. Run the build").state !== "waiting",
);
check(
  "claude shell 提示符 ❯ + 編號散文不誤判",
  deriveState(claude, "~/project ❯\ngit log\n 2. Create a branch").state !== "waiting",
);
check(
  "claude 小寫散文 (❯ 1. yes ...) 不誤判",
  deriveState(claude, "❯ 1. yes we could do that").state !== "waiting",
);
check(
  "generic 已回答的 (y/n): y 不再視為 waiting",
  deriveState(GENERIC_PROFILE, "Overwrite? (y/n): y").state !== "waiting",
);
check(
  "codex 已回答的 (y/n): n 不再視為 waiting",
  deriveState(codex, "Delete file? (y/n): n").state !== "waiting",
);

// y/n 各種活提示形式仍須偵測為 waiting（行尾錨定不可造成 false negative）
check(
  "generic 偵測 (Y/n)",
  deriveState(GENERIC_PROFILE, "Continue? (Y/n)").state === "waiting",
);
check(
  "generic 偵測 [y/N] 含尾端空白",
  deriveState(GENERIC_PROFILE, "Replace? [y/N] ").state === "waiting",
);
check(
  "generic 偵測 (y/n): 冒號結尾",
  deriveState(GENERIC_PROFILE, "Proceed? (y/n):").state === "waiting",
);

// codex
check(
  "codex 偵測 waiting (Allow command)",
  deriveState(codex, "Allow command to run? (y/n)").state === "waiting",
);
// 選單式審批（現行 Codex TUI）：› 箭頭指向編號肯定選項
{
  const screen = [
    "Would you like to run the following command?",
    "",
    "  $ git add AGENTS.md",
    "",
    "› 1. Yes, proceed (y)",
    "  2. Yes, and don't ask again for commands that start with `git add` (p)",
    "  3. No, and tell Codex what to do differently (esc)",
  ].join("\n");
  const derived = deriveState(codex, screen);
  check("codex 偵測選單式審批 (› 1. Yes, proceed)", derived.state === "waiting");
  check("codex 選單式審批 kind 為 approval", derived.kind === "approval");
  check(
    "codex 選單審批的提示取上方問題行",
    derived.prompt === "Would you like to run the following command?",
  );
  const complete = `${screen}\nPress enter to confirm or esc to cancel`;
  const menu = derivePromptMenu(codex, complete);
  check("Codex 通知附上實際的指令與各選項", menu?.body.includes("$ git add AGENTS.md") === true);
  assert.deepEqual(menu?.choices, [
    { label: "Yes, proceed", input: "y" },
    { label: "Yes, and don't ask again for commands that start with `git add`", input: "p" },
    { label: "No, and tell Codex what to do differently", input: "\x1b" },
  ]);
  check("Codex 核准詳情優先顯示指令", deriveApprovalDetails(codex, complete) === "$ git add AGENTS.md");
  check(
    "Codex 多行指令保留管線與縮排",
    deriveApprovalDetails(codex, complete.replace("git add AGENTS.md", "echo hello |\n    cat")) === "$ echo hello |\n    cat",
  );
  check("Codex 只有通用提示時不提供核准詳情", !deriveApprovalDetails(codex, complete.replace("  $ git add AGENTS.md", "")));
  check("Codex 未完整重繪選單時不提供核准詳情", !deriveApprovalDetails(codex, screen));
}
// 回答後殘留的 Codex 選單不得讓右下角核准面板重新出現。
{
  const menu = "Would you like to run this command?\n› 1. Yes, proceed (y)";
  check(
    "codex 回答後 composer 下方出現，不再將殘留選單當成 waiting",
    deriveState(codex, `${menu}\n› `).state === "done",
  );
  check(
    "codex 繼續工作時，舊選單不能讓核准面板重新出現",
    deriveState(codex, `${menu}\nWorking\n› `, "busy").state !== "waiting",
  );
  check(
    "codex 舊 composer 在有效選單上方時，仍須等待核准",
    deriveState(codex, `› previous input\n${menu}`).state === "waiting",
  );
  check(
    "codex 後續編號選項不能誤認為 composer 而隱藏有效選單",
    deriveState(codex, `${menu}\n› 2. No`).state === "waiting",
  );
}
// Question 選單（任意選項文字，AskUserQuestion 風格）：靠 menuOption + 上方問題行
{
  const screen = [
    " Question 1/1 (1 unanswered)",
    "  Codex 的 context 剩餘率要如何放進現有統計列？",
    "",
    "  › 1. 取代箭頭數字 (Recommended)  Codex 顯示「Context 72% left」",
    "    2. 額外並列                    保留箭頭欄位的空值，再加一個 context 指標",
    "    3. 統一成百分比                所有 agent 都優先顯示 context 百分比",
    "    4. None of the above           Optionally, add details in notes (tab).",
    "",
    "  tab to add notes | enter to submit answer | esc to interrupt",
  ].join("\n");
  const derived = deriveState(codex, screen);
  check("codex 偵測 Question 選單（任意選項）為 waiting", derived.state === "waiting");
  check("codex Question 選單 kind 為 question", derived.kind === "question");
  check(
    "codex Question 選單的提示取上方問題行",
    derived.prompt?.includes("context 剩餘率") === true,
  );
  const menu = derivePromptMenu(codex, screen);
  check("Codex 單選題的第三個按鈕往下移動兩次再送出", menu?.choices[2].input === "\x1b[B\x1b[B\r");
  check("Codex 保留自由輸入給原終端", menu?.choices.length === 3);
  check("Codex 肯定選項的問答也不顯示成可核准指令", !deriveApprovalDetails(codex, screen.replace("取代箭頭數字", "Yes")));
  check("Codex 多頁問題不會從通知送出", !derivePromptMenu(codex, screen.replace("1/1", "1/2")));
  check("Codex 開啟備註時只顯示普通通知", !derivePromptMenu(codex, screen.replace("tab to add notes", "tab or esc to clear notes")));
  check("Codex 輸入框已恢復時不提供選項", !derivePromptMenu(codex, `${screen}\n› Write a message`));
}
{
  // Codex 0.163.0 實測畫面（headless xterm 重播擷取）。開場說明裡的 "reasoning"
  // 與使用者自己打的提示，都曾被舊 pattern 當成「思考中」。
  const banner = [
    "  >_ OpenAI Codex (v0.163.0)",
    "  To get started, describe a task or try one of these commands:",
    "  /model - choose what model and reasoning effort to use",
    "› List the first 15 primes above 10000 with one line of reasoning each, no commands.",
  ].join("\n");
  const footer = [
    "› Ask Codex to do anything",
    "  GPT-6.1-Sol medium · ~\\scratchpad\\emptydir",
    "  ← for agents · ? for shortcuts",
  ].join("\n");
  check(
    "codex 工作中的狀態列 → thinking（不依賴標題）",
    deriveState(codex, `${banner}\n• Working (5s • esc to interrupt)\n${footer}`).state ===
      "thinking",
  );
  check(
    "codex 回合結束後，畫面上的 reasoning / Working 字樣不再讓燈號回到思考中",
    deriveState(codex, `${banner}\n• 10007 is prime.\n  Worked for 11s • 5:15 PM\n${footer}`)
      .state === "done",
  );
}
check(
  "codex 無箭頭的編號清單不誤判為 waiting",
  deriveState(codex, "Next steps:\n  1. Yes, review the diff\n  2. Run the tests").state !==
    "waiting",
);
// detectOutput 收緊：不因一般文字提到 codex 而誤標 session
{
  const detect = new RegExp(codex.detectOutput!, "i");
  check("codex detectOutput 命中 CLI banner", detect.test("Codex CLI v1.0"));
  check(
    "codex detectOutput 不因檔名提及誤判",
    !detect.test("downloading codex-notes.md from git log"),
  );
}

// waiting 優先於其他狀態
check(
  "waiting 優先序高於 error",
  deriveState(GENERIC_PROFILE, "error happened\nProceed? (y/n)").state === "waiting",
);

// stale-menu veto：選單「下方」出現輸入框列 ⇒ 已回答的殘影，不判 waiting。
// 作用中的審批對話框會取代輸入框，兩者不會同框出現在選單下方。
check(
  "claude 已回答殘影（下方有輸入框）不判 waiting",
  deriveState(
    claude,
    "Do you want to proceed?\n❯ 1. Yes\n  2. No\n╭──────────╮\n│ >        │\n╰──────────╯\n  ? for shortcuts",
  ).state !== "waiting",
);
check(
  "claude 已回答殘影（僅 ? for shortcuts 提示）不判 waiting",
  deriveState(claude, "❯ 1. Yes\n  2. No\n  ? for shortcuts").state !== "waiting",
);
check(
  "claude 殘影不遮蔽真實狀態（下方 thinking 判 thinking）",
  deriveState(
    claude,
    "❯ 1. Yes\n  2. No\n✻ Pondering… (esc to interrupt)\n│ > │",
  ).state === "thinking",
);
check(
  "claude 輸入框殘影在選單上方不影響作用中審批",
  deriveState(
    claude,
    "│ > │\nDo you want to proceed?\n❯ 1. Yes\n  2. No",
  ).state === "waiting",
);
check(
  "claude 作用中對話框（框底線下無輸入框）仍判 waiting",
  deriveState(
    claude,
    "│ Do you want to proceed?  │\n│ ❯ 1. Yes                 │\n│   2. No                  │\n╰──────────────────────────╯",
  ).state === "waiting",
);
check(
  "generic 無 inputBox pattern 行為不變",
  deriveState(GENERIC_PROFILE, "Proceed? (y/n)\n│ > │").state === "waiting",
);

// composer 閒置規則：輸入框可見且無 spinner ⇒ done。viewport 殘留的
// ⏺ 工具行 / "failed" 散文不得把燈號釘在 tool/error；工作中（含工具執行）
// spinner／esc to interrupt 恆在，thinking 命中即否決此規則。
check(
  "claude 完成後殘留 ⏺ 行 + 閒置輸入框判 done",
  deriveState(
    claude,
    "⏺ Update(demo.txt)\n╭──────────╮\n│ >        │\n╰──────────╯\n  ? for shortcuts",
  ).state === "done",
);
check(
  "claude 工具執行中（spinner 在場）仍判 tool",
  deriveState(
    claude,
    "⏺ Running 1 shell command…\n✻ Pondering… (esc to interrupt)\n│ > │",
  ).state === "tool",
);
check(
  "claude 思考中（spinner + 輸入框同框）仍判 thinking",
  deriveState(claude, "✻ Thinking…\n│ > │").state === "thinking",
);
check(
  "claude 全新 composer（無任何殘影）判 done",
  deriveState(claude, "│ > \n  ? for shortcuts").state === "done",
);
check(
  "claude 閒置畫面殘留裝飾星號 ✻ + 輸入框判 done（不再誤判 thinking）",
  deriveState(claude, "✻ Ready\n│ > \n  ? for shortcuts").state === "done",
);
check(
  "claude 閒置輸入框旁殘留 failed 散文判 done（不釘 error）",
  deriveState(
    claude,
    "⏺ Bash(npm test)\n1 test failed\n│ > │\n  ? for shortcuts",
  ).state === "done",
);
check(
  "generic 無 inputBox pattern 不受 composer 規則影響（無匹配回空）",
  deriveState(GENERIC_PROFILE, "│ > │").state === undefined,
);

// 純文字提問：composer 閒置 + 上方最後一句為問句 ⇒ waiting / kind = question
// （只發桌面通知，不進 ApprovalPanel）。
{
  const d = deriveState(
    claude,
    "⏺ Which approach do you prefer?\n╭──────────╮\n│ >        │\n╰──────────╯\n  ? for shortcuts",
  );
  check("claude 純文字提問判 waiting", d.state === "waiting");
  check("claude 純文字提問 kind = question", d.kind === "question");
}
{
  const d = deriveState(
    claude,
    "⏺ 你想用哪一個方案？\n╭──────────╮\n│ >        │\n╰──────────╯\n  ? for shortcuts",
  );
  check("claude 全形問號提問判 waiting", d.state === "waiting");
  check("claude 全形問號提問 kind = question", d.kind === "question");
}
check(
  "claude 完成非問句訊息 + 閒置輸入框仍判 done（不誤判提問）",
  deriveState(
    claude,
    "⏺ Updated the config as requested.\n╭──────────╮\n│ >        │\n╰──────────╯\n  ? for shortcuts",
  ).state === "done",
);
check(
  "claude 提問後印非問句結尾行（只看最後一條內容行）不判提問",
  deriveState(
    claude,
    "⏺ Which do you prefer?\n  - Option A\n  - Option B\n│ > │\n  ? for shortcuts",
  ).state === "done",
);

// prompt 擷取：選單式審批應回報上方的問題行（每筆審批可辨識），
// 而不是各審批都相同的選項列「❯ 1. Yes」。
{
  const d = deriveState(
    claude,
    "Do you want to make this edit to demo.txt?\n❯ 1. Yes\n  2. No, tell Claude",
  );
  check("claude 選單 prompt 用上方問題行", d.prompt === "Do you want to make this edit to demo.txt?");
}
{
  const d = deriveState(
    claude,
    "╭──────────────────────────╮\n│ Bash command             │\n│ Do you want to proceed?  │\n│ ❯ 1. Yes                 │\n│   2. No                  │\n╰──────────────────────────╯",
  );
  check("claude 有邊框的審批框 prompt 去除邊框", d.prompt === "Do you want to proceed?");
}
{
  const d = deriveState(claude, "❯ 1. Yes\n  2. No");
  check("選單上方無問題行時 fallback 用選項列", d.prompt === "❯ 1. Yes");
}
{
  const d = deriveState(GENERIC_PROFILE, "Overwrite config? (y/n) ");
  check("y/n 式提示行為不變（本身就是問題行）", !!d.prompt && d.prompt.includes("Overwrite config?"));
}

// 提示類型（kind）：問題選單（AskUserQuestion，任意選項文字）與 plan 執行確認。
{
  const d = deriveState(
    claude,
    "Which approach do you prefer?\n❯ 1. Use axios\n  2. Use fetch",
  );
  check("claude 問題選單（任意選項）判 waiting", d.state === "waiting");
  check("claude 問題選單 kind = question", d.kind === "question");
  check("claude 問題選單 prompt 用問題行", d.prompt === "Which approach do you prefer?");
}
{
  // findQuestionAbove 需與 question pattern 一致地認全形問號「？」，否則中文
  // 團隊的 AskUserQuestion 選單（問題行以「？」結尾）會被當散文清單忽略。
  const d = deriveState(
    claude,
    "座標要怎麼進到 R_TOWN？\n❯ 1. DB 之後會補欄位\n  2. 我出 migration",
  );
  check("claude 全形問號問題選單判 waiting", d.state === "waiting");
  check("claude 全形問號問題選單 kind = question", d.kind === "question");
  check("claude 全形問號問題選單 prompt 用問題行", d.prompt === "座標要怎麼進到 R_TOWN？");
}
{
  const d = deriveState(
    claude,
    "│ Which library should we use?  │\n│ ❯ 1. axios                    │\n│   2. fetch                    │\n╰───────────────────────────────╯",
  );
  check("claude 有邊框的問題選單判 waiting", d.state === "waiting");
  check("claude 有邊框的問題選單 kind = question", d.kind === "question");
}
check(
  "claude 任意選單上方無問題行不判 waiting",
  deriveState(claude, "Some intro text\n❯ 1. Use axios\n  2. Use fetch").state !== "waiting",
);
check(
  "claude 問題選單下方有輸入框（殘影）不判 waiting",
  deriveState(
    claude,
    "Which approach do you prefer?\n❯ 1. Use axios\n  2. Use fetch\n  ? for shortcuts",
  ).state !== "waiting",
);
check(
  "claude ignore 對問題選單同樣生效（選主題）",
  deriveState(claude, "Select theme?\n❯ 1. Dark\n  2. Light").state !== "waiting",
);
{
  const d = deriveState(
    claude,
    "Here is Claude's plan:\n│ Add two notification kinds │\nWould you like to proceed?\n❯ 1. Yes, and auto-accept edits\n  2. Yes, and manually approve edits\n  3. No, keep planning",
  );
  check("claude plan 執行確認判 waiting", d.state === "waiting");
  check("claude plan 執行確認 kind = plan", d.kind === "plan");
  check("claude plan 確認 prompt 用問題行", d.prompt === "Would you like to proceed?");
}
check(
  "claude plan 標記無選單時不判 waiting",
  deriveState(claude, "Would you like to proceed?").state !== "waiting",
);
{
  const d = deriveState(
    claude,
    "Do you want to make this edit to demo.txt?\n❯ 1. Yes\n  2. No, tell Claude",
  );
  check("claude 動作核准 kind = approval（回歸）", d.kind === "approval");
}
{
  const screen = [
    "│ Which output format？      │",
    "│   1. JSON                  │",
    "│ ❯ 2. Plain text            │",
    "│   3. Type something.       │",
    "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
  ].join("\n");
  const menu = derivePromptMenu(claude, screen, true);
  assert.deepEqual(menu?.choices, [
    { label: "JSON", input: "\x1bOA\r" },
    { label: "Plain text", input: "\r" },
  ]);
  check("Claude 有選項但沒有操作提示時只顯示普通通知", !derivePromptMenu(claude, screen.split("\n").slice(0, -1).join("\n")));
}
// Claude 審批卡片內容：解析不到完整對話框時，退回 hook／OSC 7501 的提示，
// 但畫面上必須仍看得到審批選單。
{
  const footer = " Esc to cancel · Tab to amend · ctrl+e to explain";
  const dialog = (body: string[], options = ["   2. Yes, and don't ask again", "   3. No"]) =>
    [" > earlier prompt", "────────────────", ...body, "", " Do you want to proceed?", " ❯ 1. Yes", ...options, "", footer].join("\n");
  const bash = dialog([" Bash command", "", "   git status", "   Show status"]);
  check(
    "Claude Bash 對話框取標題到問題行",
    deriveApprovalDetails(claude, bash) === "Bash command\n\n   git status\n   Show status\n\n Do you want to proceed?",
  );
  check(
    "Claude Bash 標題帶後綴（unsandboxed）仍可解析",
    deriveApprovalDetails(claude, bash.replace("Bash command", "Bash command (unsandboxed)"))?.startsWith("Bash command (unsandboxed)") === true,
  );
  const mcp = dialog([" Tool use", "", "   figma - get_screenshot(nodeId: \"1:2\") (MCP)"]);
  check(
    "Claude MCP 工具對話框從頂端分隔線開始取內容",
    deriveApprovalDetails(claude, mcp) === "Tool use\n\n   figma - get_screenshot(nodeId: \"1:2\") (MCP)\n\n Do you want to proceed?",
  );
  check("Claude MCP 對話框也提供通知選單", derivePromptMenu(claude, mcp)?.body.startsWith("Tool use") === true);
  const scrolled = ["   tail of a long script", "", " Do you want to proceed?", " ❯ 1. Yes", "   2. No", "", footer].join("\n");
  check("Claude 標題與分隔線都被捲走時不從畫面猜指令", !deriveApprovalDetails(claude, scrolled));
  check("退回 hook 提示：畫面仍有審批選單", approvalDetailsFor(claude, scrolled, "Bash: npm test") === "Bash: npm test");
  const noFooter = bash.split("\n").slice(0, -2).join("\n");
  check("退回 hook 提示：footer 不在畫面上", approvalDetailsFor(claude, noFooter, "Bash: git status") === "Bash: git status");
  check("畫面解析得到時優先於 hook 提示", approvalDetailsFor(claude, bash, "Bash: git status")?.startsWith("Bash command") === true);
  check("對話框已消失時不退回 hook 提示", approvalDetailsFor(claude, "● Bash(git status)\n> ", "Bash: git status") === undefined);
  check(
    "提問選單不退回 hook 提示",
    approvalDetailsFor(claude, "│ Which output format？ │\n│ ❯ 1. JSON │\n│   2. Plain │", "Bash: git status") === undefined,
  );
  check("沒有 hook 提示時維持原本的解析結果", approvalDetailsFor(claude, scrolled) === undefined);

  // Claude Code 2.1.358 實測畫面。
  const rule = "╌".repeat(60);
  const current = (hidden: string[] = []) => [
    "─".repeat(60), " Bash command", " Write a file", rule, " │ cat > spike.txt <<'EOF'", " │ MARK001", " │ EOF", rule,
    " Do you want to proceed?", " ❯ 1. Yes", "   2. Yes, and switch to auto mode · auto mode handles these prompts for you", "   3. No",
    ...hidden, " tab to amend · esc to cancel",
  ].join("\n");
  check("Claude 新版頁尾（tab to amend 在前）可解析完整指令", deriveApprovalDetails(claude, current())?.includes("MARK001") === true);
  check("Claude 新版頁尾保留所有選項", derivePromptMenu(claude, current())?.choices.length === 3);
  const clipped = current([" ↑ 46 more lines"]);
  check("Claude 對話框被裁切時不提供核准詳情", !deriveApprovalDetails(claude, clipped));
  check("Claude 對話框被裁切時通知不帶按鈕", !derivePromptMenu(claude, clipped));
  check("裁切時不退回提示", approvalDetailsFor(claude, clipped, "approve Bash: npm test") === undefined);
  // 游標移動後：選單會改判成 question，但截斷仍要擋下；Enter 會選中反白的選項。
  const select = (screen: string, n: number) => screen.replace("❯ 1.", "  1.").replace(`   ${n}.`, ` ❯ ${n}.`);
  check("Claude 裁切且游標在 No 時通知不帶按鈕", !derivePromptMenu(claude, select(clipped, 3)));
  const noTop = (screen: string) => screen.split("\n").slice(4).join("\n");
  check("Claude 指令標題捲出畫面且游標在 No 時通知不帶按鈕", !derivePromptMenu(claude, select(noTop(current()), 3)));
  check("Claude 截斷標記在問題上方且游標在 No 時通知不帶按鈕", !derivePromptMenu(claude, select(current().replace(" │ MARK001", " ↑ 46 more lines"), 3)));
  const edit = clipped.replace(" │ MARK001", " ↑ 46 more lines").replace("\n ↑ 46 more lines\n tab", "\n tab").replace("Do you want to proceed?", "Do you want to make this edit to demo.txt?");
  check("Claude 檔案編輯被裁切時不提供核准", !deriveApprovalDetails(claude, edit) && !derivePromptMenu(claude, select(edit, 3)));
  check("Claude 檔案編輯未裁切時可核准", deriveApprovalDetails(claude, edit.replace(" ↑ 46 more lines", " 1 + x")) === "Do you want to make this edit to demo.txt?");
  check("Claude 游標在自動模式時不提供一鍵核准", approvalDetailsFor(claude, select(current(), 2), "approve Bash: npm test") === undefined);
  check("Claude 游標在自動模式時通知仍可逐項選擇", derivePromptMenu(claude, select(current(), 2))?.choices[0].input === "\x1b[A\r");
  check("達長度上限的提示可能被截短，不能用來核准", approvalDetailsFor(claude, scrolled, "x".repeat(PROMPT_MAX)) === undefined);
  check("以刪節號結尾的提示不能用來核准", ["…", "..."].every((end) => approvalDetailsFor(claude, scrolled, `Approval requested: cat > a${end}`) === undefined));
  check("沒有指令內容的提示不能用來核准", ["permission prompt", "Approval requested"].every((p) => approvalDetailsFor(claude, scrolled, p) === undefined));
}
// Codex 0.180.0 實測：長指令會摺疊，選單仍完整。
{
  const screen = (tail: string[]) => [
    "  Would you like to run the following command?", "  Environment: local", "  $ cat > spike.txt <<'EOF'", "  MARK001", ...tail,
    "› 1. Yes, proceed (y)", "  2. No, and tell Codex what to do differently (esc)", "  Press enter to confirm or esc to cancel",
  ].join("\n");
  check("通知內文保留行尾的 shell 運算子", derivePromptMenu(codex, screen(["  printf hello ||", "    printf bye |", "  | cat"]))?.body.endsWith("printf hello ||\nprintf bye |\n| cat") === true);
  check("Codex 完整指令可核准", deriveApprovalDetails(codex, screen(["  EOF"]))?.endsWith("EOF") === true);
  const folded = screen(["  [… 78 lines] ⌃a view all"]);
  check("Codex 摺疊的指令仍判 waiting", deriveState(codex, folded).state === "waiting");
  check("Codex 摺疊的指令不提供核准詳情", !deriveApprovalDetails(codex, folded));
  check("Codex 摺疊的指令通知不帶按鈕", !derivePromptMenu(codex, folded));
  check("Codex 摺疊且游標在 No 時通知不帶按鈕", !derivePromptMenu(codex, folded.replace("› 1.", "  1.").replace("  2.", "› 2.")));
  check("Codex 摺疊時不退回提示", approvalDetailsFor(codex, folded, "Bash: npm test") === undefined);
}
check(
  "generic 無新 pattern 時 kind 一律 approval",
  deriveState(GENERIC_PROFILE, "Proceed? (y/n)").kind === "approval",
);

// 過時 pattern 校準（2.1.206 實測）：bullet 改 ●、完成動詞隨機化。
check(
  "claude tool 支援 ● bullet (● Write(hello.txt))",
  deriveState(claude, "● Write(hello.txt)").state === "tool",
);
check(
  "claude done 隨機動詞完成行 (✻ Crunched for 12s)",
  deriveState(claude, "✻ Crunched for 12s").state === "done",
);

// 終端標題 → 忙/靜止訊號（deriveTitleSignal，pattern 依 2026-07-10 實測校準）。
check(
  "claude 盲文 spinner 標題 → busy",
  deriveTitleSignal(claude, "⠐ Create hello.txt file with hi content") === "busy",
);
// 2.1.351（Windows 實測）的 spinner 改成圓形四分字元，舊的只認盲文會漏掉。
check("claude ◐ spinner 標題 → busy", deriveTitleSignal(claude, "◐ Claude Code") === "busy");
check("claude ◑ spinner 標題 → busy", deriveTitleSignal(claude, "◑ Bash probe.txt write test") === "busy");
check("claude ◓ spinner 標題 → busy", deriveTitleSignal(claude, "◓ task") === "busy");
check("claude 實心圓 ● 不是 spinner", deriveTitleSignal(claude, "● task") === undefined);
check("claude ✳ 標題 → rest", deriveTitleSignal(claude, "✳ Claude Code") === "rest");
check("claude 空標題（退出）→ 無訊號", deriveTitleSignal(claude, "") === undefined);
check(
  "claude shell 標題 → 無訊號",
  deriveTitleSignal(claude, "~/project — zsh") === undefined,
);
check("codex 盲文 spinner 標題 → busy", deriveTitleSignal(codex, "⠹ work") === "busy");
check(
  "codex Action Required 標題 → waiting",
  deriveTitleSignal(codex, "[ ! ] Action Required — Helm") === "waiting",
);
check(
  "codex Action Required 閃爍相位 → waiting",
  deriveTitleSignal(codex, "[ . ] Action Required — Helm") === "waiting",
);
check("codex 靜止標題（純目錄名）→ 無訊號", deriveTitleSignal(codex, "work") === undefined);
check(
  "generic 無 title pattern → 無訊號",
  deriveTitleSignal(GENERIC_PROFILE, "⠐ anything") === undefined,
);

// deriveState + title 訊號：只重分類，scan 的 waiting 永遠優先。
check(
  "busy 否決 composer 完成判定（串流中殘留完成行）→ thinking",
  deriveState(claude, "✻ Crunched for 12s\n│ > │\n  ? for shortcuts", "busy").state ===
    "thinking",
);
check(
  "busy + 純散文（無任何 pattern 命中）→ thinking",
  deriveState(claude, "Streaming some prose output here.", "busy").state === "thinking",
);
check(
  "busy 否決殘留 error 散文 → thinking",
  deriveState(claude, "1 test failed earlier\nmore prose", "busy").state === "thinking",
);
check(
  "busy + 工具行仍判 tool（比 busy 更具體）",
  deriveState(claude, "● Running 1 shell command…", "busy").state === "tool",
);
check(
  "busy + 審批選單仍判 waiting（scan 優先）",
  deriveState(claude, "Do you want to proceed?\n❯ 1. Yes\n  2. No", "busy").state ===
    "waiting",
);
check(
  "waiting title 否決殘留完成文字 → waiting",
  deriveState(codex, "completed an earlier task", "waiting").state === "waiting",
);
check(
  "rest 否決殘留 spinner 行（composer 可見）→ done",
  deriveState(claude, "✻ Pondering… (esc to interrupt)\n│ > │\n  ? for shortcuts", "rest")
    .state === "done",
);
check(
  "無訊號時行為不變（殘留 spinner 判 thinking）",
  deriveState(claude, "✻ Pondering… (esc to interrupt)\n│ > │\n  ? for shortcuts").state ===
    "thinking",
);

// scanState：busy 訊號 TTL（殘留 spinner 標題不得永久釘住燈號），rest 不過期。
{
  const id = "test-title-signal";
  setTitleSignal(id, "busy", 1000);
  check("busy 於 TTL 內有效", getTitleSignal(id, 1000 + TITLE_BUSY_TTL_MS - 1) === "busy");
  check(
    "busy 超過 TTL 過期",
    getTitleSignal(id, 1000 + TITLE_BUSY_TTL_MS + 1) === undefined,
  );
  setTitleSignal(id, "rest", 1000);
  check("rest 不過期", getTitleSignal(id, 1000 + TITLE_BUSY_TTL_MS * 100) === "rest");
  setTitleSignal(id, undefined, 2000);
  check("undefined 清除訊號", getTitleSignal(id, 2000) === undefined);
  setTitleSignal(id, "busy", 3000);
  clearScanState(id);
  check("clearScanState 清除 title 訊號", getTitleSignal(id, 3000) === undefined);
}

console.log(`\n${passed} checks passed.`);

{
  const screen = "• 你希望使用哪個方案？\n\n› \n  gpt-5 · 90% context left · ? for shortcuts";
  const result = deriveState(codex, screen);
  check("Codex 純文字決策問題包含 footer 時仍進入 waiting", result.state === "waiting" && result.kind === "question");
  check("Codex 工作中不把尚未完成的問題當成 pending", deriveState(codex, screen, "busy").state !== "waiting");
  check("Codex 一般完成訊息不進入 pending", deriveState(codex, "• 已完成。\n› \n90% context left").state === "done");
}
