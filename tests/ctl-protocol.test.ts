// helm-ctl 協定驗證（§11.4）的純函式測試。
// 執行：node --experimental-strip-types tests/ctl-protocol.test.ts
import assert from "node:assert";
import {
  WAIT_POLL_MAX_MS,
  encodeSendData,
  isAbsolutePath,
  targetOf,
  validateRequest,
} from "../src/ctl/protocol.ts";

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
check("原樣文字", encodeSendData("ls", false, false) === "ls");
check("enter 補 \\r", encodeSendData("ls", false, true) === "ls\r");
check("paste 包 bracketed paste", encodeSendData("a\nb", true, false) === "\x1b[200~a\nb\x1b[201~");
check("paste + enter：\\r 在貼上區段之外", encodeSendData("x", true, true) === "\x1b[200~x\x1b[201~\r");
check(
  "paste 時清掉文字夾帶的起訖序列（不能提早結束貼上）",
  encodeSendData("a\x1b[201~rm -rf\n\x1b[200~b", true, false) === "\x1b[200~arm -rf\nb\x1b[201~",
);
check("非 paste 不動文字", encodeSendData("a\x1b[201~", false, false) === "a\x1b[201~");

console.log(`ctl-protocol: ${passed} checks passed`);
