// helm-ctl 協定驗證（§11.4）的純函式測試。
// 執行：node --experimental-strip-types tests/ctl-protocol.test.ts
import assert from "node:assert";
import {
  WAIT_POLL_MAX_MS,
  encodeSendData,
  enterMaxWaitMs,
  isAbsolutePath,
  targetOf,
  validateRequest,
} from "../src/ctl/protocol.ts";
import { encodeKeys } from "../src/ctl/keys.ts";

let passed = 0;
function check(name: string, cond: boolean) {
  assert.ok(cond, `FAIL: ${name}`);
  passed++;
  console.log(`  ok - ${name}`);
}

/** bad_request 時回訊息裡點名的欄位（訊息是固定英文 "Invalid argument: <field>"）。 */
function badField(cmd: unknown, args: unknown): string | null {
  const v = validateRequest(cmd, args);
  if (v.ok || v.failure.code !== "bad_request") return null;
  return /^Invalid argument: (\w+)$/.exec(v.failure.message)?.[1] ?? v.failure.message;
}

// 指令
check("不認得的指令 → bad_request", (() => {
  const v = validateRequest("explode", {});
  return !v.ok && v.failure.code === "bad_request" && v.failure.message === "Unknown command: explode";
})());
check("錯誤訊息是純 ASCII（PowerShell 以 cp950 擷取 stderr 也不會亂碼）", (() => {
  const v = validateRequest("get", {});
  return !v.ok && /^[\x20-\x7e]+$/.test(v.failure.message);
})());
check("cmd 不是字串 → bad_request", !validateRequest(42, {}).ok);
check("原型鍵不算指令", !validateRequest("toString", {}).ok);
check("args 是陣列 → bad_request", badField("list", []) === "args");
check("args 是字串 → bad_request", badField("get", "abcd") === "args");

// 唯讀指令
check("list 可省略 args", validateRequest("list", undefined).ok);
check("workspaces 可省略 args", validateRequest("workspaces", null).ok);
check("list workspace 型別錯 → bad_request", badField("list", { workspace: 3 }) === "workspace");
check("get 缺 target", badField("get", {}) === "target");
check("get 空 target", badField("get", { target: "" }) === "target");
check("get 過長 target", badField("get", { target: "x".repeat(300) }) === "target");
check("get 正常", (() => {
  const v = validateRequest("get", { target: "@self" });
  return v.ok && v.req.cmd === "get" && targetOf(v.req) === "@self";
})());

// wait
const waitOk = validateRequest("wait", { target: "abcd", until: "done", after: 3, pollMs: 1000 });
check("wait 正常", waitOk.ok && waitOk.req.cmd === "wait" && waitOk.req.after === 3);
check("wait until 不在列舉內", badField("wait", { target: "a", until: "soon", pollMs: 1 }) === "until");
check("wait 缺 pollMs", badField("wait", { target: "a", until: "done" }) === "pollMs");
check("wait 負的 pollMs", badField("wait", { target: "a", until: "done", pollMs: -1 }) === "pollMs");
check("wait after 不是整數", badField("wait", { target: "a", until: "done", pollMs: 1, after: 1.5 }) === "after");
check("wait after 負數", badField("wait", { target: "a", until: "done", pollMs: 1, after: -1 }) === "after");
check("wait 每種 until 都認得", ["done", "error", "finished", "waiting", "idle", "exit"].every(
  (until) => validateRequest("wait", { target: "a", until, pollMs: 0 }).ok,
));
check("wait pollMs 超過上限 → 夾在上限", (() => {
  const v = validateRequest("wait", { target: "a", until: "done", pollMs: 999_999 });
  return v.ok && v.req.cmd === "wait" && v.req.pollMs === WAIT_POLL_MAX_MS;
})());

// new
const newDefault = validateRequest("new", {});
check(
  "new 預設 recipe=true、focus=false",
  newDefault.ok && newDefault.req.cmd === "new" && newDefault.req.recipe && !newDefault.req.focus,
);
check("new focus 型別錯", badField("new", { focus: "yes" }) === "focus");
check("new recipe 型別錯", badField("new", { recipe: 1 }) === "recipe");
check("new 相對 cwd → bad_request", badField("new", { cwd: "./repo" }) === "cwd");
check("new name 型別錯", badField("new", { name: 3 }) === "name");
check("split name 型別錯", badField("split", { target: "a", dir: "down", name: true }) === "name");
const named = validateRequest("new", { name: "worker-1" });
check("new 帶 name", named.ok && named.req.cmd === "new" && named.req.name === "worker-1");
const listDefault = validateRequest("list", undefined);
check("list children 缺省 false", listDefault.ok && listDefault.req.cmd === "list" && !listDefault.req.children);
const listChildren = validateRequest("list", { children: true });
check("list children", listChildren.ok && listChildren.req.cmd === "list" && listChildren.req.children);
check("list children 型別錯", badField("list", { children: "yes" }) === "children");

// close --tree
const closeDefault = validateRequest("close", { target: "a" });
check("close tree 缺省 false", closeDefault.ok && closeDefault.req.cmd === "close" && !closeDefault.req.tree);
const closeTree = validateRequest("close", { target: "a", tree: true });
check("close tree", closeTree.ok && closeTree.req.cmd === "close" && closeTree.req.tree);

// wait --children
const wc = validateRequest("wait", { children: "any", until: "done", pollMs: 1000 });
check("wait children 不需要 target", wc.ok && wc.req.cmd === "wait" && "children" in wc.req && wc.req.children === "any");
check("wait children 不能同時帶 target", badField("wait", { children: "all", target: "a", until: "done", pollMs: 0 }) === "target");
check("wait children 模式錯", badField("wait", { children: "some", until: "done", pollMs: 0 }) === "children");
const wcAfter = validateRequest("wait", { children: "all", until: "done", after: { a: 3, b: 0 }, pollMs: 0 });
check(
  "wait children after 表",
  wcAfter.ok && wcAfter.req.cmd === "wait" && "children" in wcAfter.req && wcAfter.req.after?.a === 3,
);
check("after 表值為負 → bad_request", badField("wait", { children: "all", until: "done", after: { a: -1 }, pollMs: 0 }) === "after");
check("after 表不是物件", badField("wait", { children: "all", until: "done", after: 3, pollMs: 0 }) === "after");
check("單一 target 的 after 不能是表", badField("wait", { target: "a", until: "done", after: { a: 1 }, pollMs: 0 }) === "after");
check("until prompted", validateRequest("wait", { target: "a", until: "prompted", pollMs: 0 }).ok);

// new --command / --prompt
const withCmd = validateRequest("new", { command: "claude --model opus", prompt: "fix it", promptTimeoutMs: 5000 });
check(
  "new 帶 command / prompt",
  withCmd.ok && withCmd.req.cmd === "new" && withCmd.req.command === "claude --model opus" &&
    withCmd.req.prompt === "fix it" && withCmd.req.promptTimeoutMs === 5000,
);
check("command 與 launcher 互斥", badField("new", { command: "x", launcher: "claude-code" }) === "command");
check("空 command", badField("new", { command: "" }) === "command");
check("空 prompt", badField("new", { prompt: "" }) === "prompt");
check("promptTimeoutMs 沒有 prompt", badField("new", { promptTimeoutMs: 1000 }) === "promptTimeoutMs");
check("promptTimeoutMs 超過上限", badField("new", { prompt: "x", promptTimeoutMs: 31 * 60_000 }) === "promptTimeoutMs");
check("new 絕對 cwd（Windows）", validateRequest("new", { cwd: "C:\\repo" }).ok);
check("new 絕對 cwd（POSIX）", validateRequest("new", { cwd: "/home/me/repo" }).ok);
check("new 空 title → bad_request", badField("new", { title: "" }) === "title");

// split
check("split dir 必填", badField("split", { target: "abcd" }) === "dir");
check("split dir 只收 right/down", badField("split", { target: "abcd", dir: "left" }) === "dir");
check("split 正常", validateRequest("split", { target: "abcd", dir: "down" }).ok);

// send
check("send 缺 text", badField("send", { target: "abcd" }) === "text");
check("send text 非字串", badField("send", { target: "abcd", text: 1 }) === "text");
check("send 空字串合法（搭配 enter = 按 Enter）", validateRequest("send", { target: "a", text: "", enter: true }).ok);
check("send enter 型別錯", badField("send", { target: "a", text: "x", enter: "true" }) === "enter");

// rename
check("rename 空標題合法（解除鎖定）", validateRequest("rename", { target: "a", title: "" }).ok);
check("rename 缺 title", badField("rename", { target: "a" }) === "title");

// approve / reject
check("approve 不帶 seq 合法", validateRequest("approve", { target: "a" }).ok);
check("reject 帶 seq", (() => {
  const v = validateRequest("reject", { target: "a", seq: 7 });
  return v.ok && v.req.cmd === "reject" && v.req.seq === 7;
})());
check("approve seq 是字串", badField("approve", { target: "a", seq: "7" }) === "seq");

// 多餘欄位忽略（CLI 加新選項不必同步升版）
check("多餘欄位忽略", validateRequest("get", { target: "a", extra: true }).ok);

// isAbsolutePath
check("UNC 路徑算絕對", isAbsolutePath("\\\\server\\share"));
check("C: 不帶分隔符不算絕對", !isAbsolutePath("C:repo"));
check("相對路徑", !isAbsolutePath("repo/sub"));

// encodeSendData
check("原樣文字", encodeSendData("ls", false) === "ls");
check("paste 包 bracketed paste", encodeSendData("a\nb", true) === "\x1b[200~a\nb\x1b[201~");
check("按 Enter 前的等待上限隨長度增加", enterMaxWaitMs("x".repeat(4130)) > 10_000 && enterMaxWaitMs("x") < 2000);
check("等待上限不超過 Rust 的回覆期限", enterMaxWaitMs("x".repeat(100_000)) <= 25_000);
check(
  "paste 時清掉文字夾帶的起訖序列（不能提早結束貼上）",
  encodeSendData("a\x1b[201~rm -rf\n\x1b[200~b", true) === "\x1b[200~arm -rf\nb\x1b[201~",
);
check("非 paste 不動文字", encodeSendData("a\x1b[201~", false) === "a\x1b[201~");

// 多個條件、--since、--output
const wait = (args: Record<string, unknown>) => badField("wait", { pollMs: 1, ...args });
check("until 可用逗號給多個", (() => {
  const v = validateRequest("wait", { target: "a", until: "finished,waiting", pollMs: 1 });
  return v.ok && v.req.cmd === "wait" && "until" in v.req && v.req.until.join() === "finished,waiting";
})());
check("until 其中一個不認得就拒絕", wait({ target: "a", until: "finished,soon" }) === "until" && wait({ target: "a", until: "done," }) === "until");
check("since 可搭配 --any", validateRequest("wait", { children: "any", until: "finished", since: 5, pollMs: 1 }).ok);
check("since 不可搭配 --all、after、prompted 或單一 target 的 until",
  wait({ children: "all", until: "done", since: 5 }) === "since" &&
  wait({ children: "any", until: "done", since: 5, after: {} }) === "since" &&
  wait({ children: "any", until: "prompted", since: 5 }) === "since" &&
  wait({ target: "a", until: "done", since: 5 }) === "since");
check("output 正常", validateRequest("wait", { target: "a", output: "h - 顯示此說明", since: 0, pollMs: 1 }).ok);
check("output 不可空白、含換行，或和 until 併用",
  wait({ target: "a", output: "" }) === "output" &&
  wait({ target: "a", output: "a\nb" }) === "output" &&
  wait({ target: "a", output: "x", until: "done" }) === "until");

// keys / read
const keys = (...k: string[]) => encodeKeys(k, false);
check("具名按鍵", keys("Enter", "tab", "ctrl+C", "q", "R", "esc") === "\r\t\x03qR\x1b");
check("方向鍵依終端機模式", keys("up", "left") === "\x1b[A\x1b[D" && encodeKeys(["up"], true) === "\x1bOA");
check("單一非 ASCII 字元", keys("中") === "中");
check("不認得的鍵、控制字元、不在最後的 esc", [["f13"], ["ctrl+1"], ["\r"], [""], ["esc", "q"], ["toString"]].every((k) => keys(...k) === null));
check("keys 參數驗證", ["keys", [], ["nope"], [1], Array(65).fill("q")].every((k) => badField("keys", { target: "a", keys: k }) === "keys"));
check("read 行數", validateRequest("read", { target: "a" }).ok &&
  badField("read", { target: "a", lines: 0 }) === "lines" && badField("read", { target: "a", lines: 2001 }) === "lines");

console.log(`ctl-protocol: ${passed} checks passed`);
