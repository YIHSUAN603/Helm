// 新 worktree 的 slug 與預設值。
// 執行：node --experimental-strip-types tests/worktree-naming.test.ts
import assert from "node:assert";
import {
  WORKTREE_SLUG_MAX,
  defaultWorktreeBranch,
  defaultWorktreePath,
  worktreeSlug,
} from "../src/worktree/naming.ts";

const slugs: [string, string][] = [
  ["Fix login", "fix-login"],
  ["  修正 登入流程！ ", "修正-登入流程"],
  ["ＡＢＣ　１２３", "abc-123"],
  ["a/b\\c:d*e?f\"g<h>i|j", "a-b-c-d-e-f-g-h-i-j"],
  ["--force", "force"],
  ["..hidden..", "hidden"],
  ["a..b", "a.b"],
  ["x@{-1}~^", "x-1"],
  ["topic.lock", "topic"],
  ["a.lock.lock", "a"],
  ["CON", "wt-con"],
  ["nul.txt", "wt-nul.txt"],
  ["com1", "wt-com1"],
  ["console", "console"],
  ["！？ // ..", ""],
  ["", ""],
];
for (const [input, want] of slugs) assert.strictEqual(worktreeSlug(input), want, input);

const long = worktreeSlug("長".repeat(100));
assert.strictEqual([...long].length, WORKTREE_SLUG_MAX);
// 截斷不能切開代理對，也不能留下結尾的分隔符號。
assert.strictEqual([...worktreeSlug("𠮷".repeat(100))].length, WORKTREE_SLUG_MAX);
assert.strictEqual(worktreeSlug(`${"a".repeat(WORKTREE_SLUG_MAX - 1)} b`), "a".repeat(WORKTREE_SLUG_MAX - 1));

assert.strictEqual(defaultWorktreeBranch("x"), "feature/x");
assert.strictEqual(defaultWorktreeBranch(""), "");
assert.strictEqual(defaultWorktreePath("C:/code/repo", "x"), "C:/code/repo-x");
assert.strictEqual(defaultWorktreePath("/home/a/repo.git/", "x"), "/home/a/repo-x");
assert.strictEqual(defaultWorktreePath("C:\\code\\my repo", "中文"), "C:\\code\\my repo-中文");
assert.strictEqual(defaultWorktreePath("C:/code/repo", ""), "");
console.log("  ok - worktree naming");
