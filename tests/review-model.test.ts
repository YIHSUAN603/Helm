// 多檔審閱檢視的純函式：patch 切段、逐行 diff、檔案樹、比較範圍、已審閱標記
// 與「上一輪」的 ACP diff。
// 執行：node --experimental-strip-types tests/review-model.test.ts
import assert from "node:assert";
import { test } from "node:test";
import { splitPatch, unquoteGitPath } from "../src/diff/splitPatch.ts";
import { unifiedPatch } from "../src/diff/lineDiff.ts";
import { parseUnifiedDiff } from "../src/diff/parseUnifiedDiff.ts";
import {
  buildFileTree,
  cycleRange,
  hashText,
  lastTurnFiles,
  reconcileReviewed,
  relativeToCwd,
  reviewFilesFromGit,
  reviewFingerprint,
  reviewMarkKey,
  stepFile,
  treeAncestors,
  treeFileOrder,
  visibleTreeRows,
  type ReviewFile,
} from "../src/diff/review.ts";
import type { TranscriptEntry } from "../src/acp/transcript.ts";

const COMBINED = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1111111..2222222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,2 +1,2 @@",
  " keep",
  "-old",
  "+new",
  "diff --git a/with space.txt b/with space.txt",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/with space.txt\t",
  "@@ -0,0 +1 @@",
  "+hello",
  'diff --git "a/tab\\there" "b/tab\\there"',
  "deleted file mode 100644",
  '--- "a/tab\\there"',
  "+++ /dev/null",
  "@@ -1 +0,0 @@",
  "-bye",
  "diff --git a/img.png b/img.png",
  "Binary files a/img.png and b/img.png differ",
  "diff --git a/mode.sh b/mode.sh",
  "old mode 100644",
  "new mode 100755",
  "",
].join("\n");

test("unquoteGitPath 解開 C 風格引號與八進位 UTF-8", () => {
  assert.strictEqual(unquoteGitPath("plain"), "plain");
  assert.strictEqual(unquoteGitPath('"a/tab\\there"'), "a/tab\there");
  assert.strictEqual(unquoteGitPath('"a/\\303\\251.txt"'), "a/é.txt");
  assert.strictEqual(unquoteGitPath('"a/q\\"\\\\"'), 'a/q"\\');
  assert.strictEqual(unquoteGitPath('"broken'), undefined);
});

test("splitPatch 依 diff --git 切段並取出路徑", () => {
  const sections = splitPatch(COMBINED);
  assert.deepStrictEqual(sections.map((s) => s.path), [
    "src/a.ts",
    "with space.txt",
    "tab\there",
    "img.png",
    "mode.sh",
  ]);
  assert.ok(sections[0].patch.endsWith("+new\n"));
  assert.strictEqual(parseUnifiedDiff(sections[0].patch).added, 1);
  assert.strictEqual(parseUnifiedDiff(sections[1].patch).added, 1);
  assert.ok(parseUnifiedDiff(sections[3].patch).binary);
  assert.ok(sections[4].patch.endsWith("new mode 100755\n"));
  assert.deepStrictEqual(splitPatch(""), []);
});

test("unifiedPatch 產生可被 parseUnifiedDiff 讀回的 hunk", () => {
  const oldText = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"].join("\n") + "\n";
  const newText = ["a", "B", "c", "d", "e", "f", "g", "h", "i", "J", "k"].join("\n") + "\n";
  const patch = unifiedPatch("x.txt", oldText, newText);
  const parsed = parseUnifiedDiff(patch);
  assert.strictEqual(parsed.added, 3);
  assert.strictEqual(parsed.removed, 2);
  // 兩處變更之間隔了 7 行共同行（> 2×3），分成兩個 hunk，與 git 相同。
  assert.deepStrictEqual(parsed.hunks.map((h) => h.header), ["@@ -1,5 +1,5 @@", "@@ -7,4 +7,5 @@"]);
  const dels = parsed.hunks.flatMap((h) => h.lines).filter((l) => l.kind === "del").map((l) => [l.text, l.oldNo]);
  assert.deepStrictEqual(dels, [["b", 2], ["j", 10]]);
  // 間隔 6 行以內則合併成一個 hunk。
  const near = unifiedPatch("y", "a\nb\nc\nd\ne\nf\ng\nh\n", "A\nb\nc\nd\ne\nf\ng\nH\n");
  assert.strictEqual(parseUnifiedDiff(near).hunks.length, 1);
});

test("unifiedPatch：遠離的變更分成多個 hunk；新檔與無差異", () => {
  const lines = Array.from({ length: 30 }, (_, i) => `L${i}`);
  const changed = [...lines];
  changed[2] = "X";
  changed[25] = "Y";
  const parsed = parseUnifiedDiff(unifiedPatch("f", lines.join("\n"), changed.join("\n")));
  assert.strictEqual(parsed.hunks.length, 2);
  assert.strictEqual(parsed.hunks[1].header, "@@ -23,7 +23,7 @@");

  const created = unifiedPatch("new.ts", null, "one\ntwo\n");
  assert.ok(created.startsWith("--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1,2 @@\n"));
  assert.ok(parseUnifiedDiff(created).isNew);
  assert.strictEqual(unifiedPatch("same", "a\nb\n", "a\nb\n"), "");
});

test("unifiedPatch 的最小編輯：插入一行不會變成整段替換", () => {
  const oldText = "a\nb\nc\nd\n";
  const newText = "a\nb\nNEW\nc\nd\n";
  const parsed = parseUnifiedDiff(unifiedPatch("f", oldText, newText));
  assert.strictEqual(parsed.added, 1);
  assert.strictEqual(parsed.removed, 0);
});

test("reviewFilesFromGit 合併 numstat、patch 與未追蹤檔", () => {
  const files = reviewFilesFromGit({
    status: "ok",
    repoRoot: "/repo",
    hasHead: true,
    baseRef: "main",
    files: [
      { path: "src/a.ts", added: 1, removed: 1 },
      { path: "img.png" },
      { path: "zz/late.ts", added: 9, removed: 0 },
    ],
    untracked: [
      { path: "new.txt", patch: "--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,2 @@\n+a\n+b\n", truncated: false },
      { path: "big.bin", truncated: true },
    ],
    filesTruncated: false,
    patch: COMBINED,
    truncated: true,
  });
  assert.deepStrictEqual(files.map((f) => f.path), ["big.bin", "img.png", "new.txt", "src/a.ts", "zz/late.ts"]);
  const byPath = new Map(files.map((f) => [f.path, f]));
  assert.ok(byPath.get("src/a.ts")!.patch?.includes("+new"));
  assert.strictEqual(byPath.get("src/a.ts")!.truncated, false);
  // 被截掉而沒有 patch 段落的檔案
  assert.strictEqual(byPath.get("zz/late.ts")!.patch, undefined);
  assert.strictEqual(byPath.get("zz/late.ts")!.truncated, true);
  assert.deepStrictEqual([byPath.get("new.txt")!.added, byPath.get("new.txt")!.removed], [2, 0]);
  assert.strictEqual(byPath.get("new.txt")!.untracked, true);
  assert.strictEqual(byPath.get("big.bin")!.patch, undefined);
});

const file = (path: string, added = 1, removed = 0, patch = `p:${path}`): ReviewFile => ({
  path, added, removed, patch, truncated: false,
});

test("buildFileTree：目錄在前、合併單一子目錄鏈、彙總行數", () => {
  const tree = buildFileTree([
    file("src/components/A.tsx", 3, 1),
    file("src/components/B.tsx", 2, 2),
    file("README.md", 1, 0),
    file("src/main.ts", 5, 0),
    file("docs/guide/intro.md", 1, 1),
  ]);
  assert.deepStrictEqual(tree.map((n) => n.name), ["docs/guide", "src", "README.md"]);
  const src = tree[1];
  assert.ok(src.kind === "dir");
  assert.deepStrictEqual([src.added, src.removed], [10, 3]);
  assert.deepStrictEqual(src.children.map((n) => n.name), ["components", "main.ts"]);
  assert.deepStrictEqual(treeFileOrder(tree), [
    "docs/guide/intro.md",
    "src/components/A.tsx",
    "src/components/B.tsx",
    "src/main.ts",
    "README.md",
  ]);
  assert.deepStrictEqual(treeAncestors(tree, "src/components/B.tsx"), ["src", "src/components"]);
  assert.deepStrictEqual(treeAncestors(tree, "docs/guide/intro.md"), ["docs/guide"]);

  const rows = visibleTreeRows(tree, new Set(["src"]));
  assert.deepStrictEqual(rows.map((r) => [r.node.name, r.depth]), [
    ["docs/guide", 0],
    ["intro.md", 1],
    ["src", 0],
    ["README.md", 0],
  ]);
});

test("stepFile 頭尾循環", () => {
  const order = ["a", "b", "c"];
  assert.strictEqual(stepFile(order, "c", 1), "a");
  assert.strictEqual(stepFile(order, "a", -1), "c");
  assert.strictEqual(stepFile(order, "missing", 1), "a");
  assert.strictEqual(stepFile([], "a", 1), undefined);
});

test("cycleRange 依固定順序跳過不可用的範圍", () => {
  assert.strictEqual(cycleRange("uncommitted", ["uncommitted", "lastCommit", "base"]), "lastCommit");
  assert.strictEqual(cycleRange("base", ["uncommitted", "lastCommit", "base"]), "uncommitted");
  assert.strictEqual(cycleRange("uncommitted", ["lastTurn", "uncommitted", "base"]), "base");
  assert.strictEqual(cycleRange("base", ["lastTurn", "uncommitted", "base"]), "lastTurn");
  assert.strictEqual(cycleRange("uncommitted", ["uncommitted"]), "uncommitted");
  assert.strictEqual(cycleRange("lastTurn", ["uncommitted", "base"]), "uncommitted");
});

test("已審閱標記：patch 改變就取消，其他範圍與未列出的檔案不受影響", () => {
  assert.strictEqual(hashText("abc"), hashText("abc"));
  assert.notStrictEqual(hashText("abc"), hashText("abd"));
  const a = file("a.ts");
  const b = file("b.ts");
  const marks = new Map<string, string>();
  marks.set(reviewMarkKey("/repo", "uncommitted", "a.ts"), reviewFingerprint(a));
  marks.set(reviewMarkKey("/repo", "uncommitted", "b.ts"), reviewFingerprint(b));
  marks.set(reviewMarkKey("/repo", "base", "a.ts"), "stale");
  marks.set(reviewMarkKey("/repo", "uncommitted", "gone.ts"), "x");

  assert.strictEqual(reconcileReviewed(marks, "/repo", "uncommitted", [a, b]), false);
  const changed = { ...a, patch: "p:a.ts changed" };
  assert.strictEqual(reconcileReviewed(marks, "/repo", "uncommitted", [changed, b]), true);
  assert.strictEqual(marks.has(reviewMarkKey("/repo", "uncommitted", "a.ts")), false);
  assert.strictEqual(marks.has(reviewMarkKey("/repo", "uncommitted", "b.ts")), true);
  assert.strictEqual(marks.has(reviewMarkKey("/repo", "base", "a.ts")), true);
  assert.strictEqual(marks.has(reviewMarkKey("/repo", "uncommitted", "gone.ts")), true);
  // 沒載入 patch 的檔案以行數當指紋
  assert.notStrictEqual(
    reviewFingerprint({ path: "x", added: 1, truncated: true }),
    reviewFingerprint({ path: "x", added: 2, truncated: true }),
  );
});

const tool = (id: string, status: "completed" | "failed", content: unknown[]): TranscriptEntry => ({
  kind: "tool",
  tool: { toolCallId: id, title: id, status, content: content as never },
});
const user = (text: string): TranscriptEntry => ({ kind: "user", text, attachments: [] });

test("lastTurnFiles 只取最後一則使用者訊息之後、已完成的工具 diff", () => {
  const entries: TranscriptEntry[] = [
    user("first"),
    tool("t0", "completed", [{ type: "diff", path: "/repo/old.ts", oldText: "a\n", newText: "b\n" }]),
    user("second"),
    tool("t1", "completed", [{ type: "diff", path: "/repo/src/a.ts", oldText: "1\n2\n", newText: "1\nX\n" }]),
    tool("t2", "completed", [{ type: "diff", path: "/repo/src/a.ts", oldText: "1\nX\n", newText: "1\nX\nY\n" }]),
    tool("t3", "failed", [{ type: "diff", path: "/repo/failed.ts", oldText: "a\n", newText: "b\n" }]),
    tool("t4", "completed", [
      { type: "diff", path: "/repo/new.ts", oldText: null, newText: "hi\n" },
      { type: "diff", path: "/repo/placeholder.ts", oldText: "", newText: "" },
      { type: "content", content: { type: "text", text: "ok" } },
    ]),
    tool("t5", "completed", [{ type: "diff", path: "/elsewhere/z.ts", oldText: "q\n", newText: "r\n" }]),
  ];
  const files = lastTurnFiles(entries, "/repo");
  assert.deepStrictEqual(files.map((f) => f.path), ["/elsewhere/z.ts", "new.ts", "src/a.ts"]);
  const a = files.find((f) => f.path === "src/a.ts")!;
  // 第一次的 oldText 對最後一次的 newText
  assert.deepStrictEqual([a.added, a.removed], [2, 1]);
  assert.strictEqual(files.find((f) => f.path === "new.ts")!.untracked, true);
  assert.deepStrictEqual(lastTurnFiles([user("only")], "/repo"), []);
});

test("relativeToCwd：Windows 路徑不分大小寫、cwd 外保留原路徑", () => {
  assert.strictEqual(relativeToCwd("C:\\Repo\\src\\a.ts", "c:/repo"), "src/a.ts");
  assert.strictEqual(relativeToCwd("/repo/a.ts", "/repo/"), "a.ts");
  assert.strictEqual(relativeToCwd("/repository/a.ts", "/repo"), "/repository/a.ts");
  assert.strictEqual(relativeToCwd("/repo/a.ts"), "/repo/a.ts");
});

test("unifiedPatch：隨機輸入套用回去等於新內容", () => {
  // 固定種子的 LCG，讓失敗可以重現。
  let seed = 42;
  const rand = (n: number) => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  for (let round = 0; round < 200; round++) {
    const oldLines = Array.from({ length: rand(15) }, () => "abcde"[rand(5)]);
    const newLines = Array.from({ length: rand(15) }, () => "abcde"[rand(5)]);
    const text = (lines: string[]) => lines.map((line) => line + "\n").join("");
    const patch = unifiedPatch("f", text(oldLines), text(newLines), rand(3));
    const result = [...oldLines];
    // 由後往前套用，前面 hunk 的行號不受影響。
    for (const hunk of [...parseUnifiedDiff(patch).hunks].reverse()) {
      const before = hunk.lines.filter((l) => l.kind !== "add").map((l) => l.text);
      const after = hunk.lines.filter((l) => l.kind !== "del").map((l) => l.text);
      const m = /^@@ -(\d+)(?:,(\d+))?/.exec(hunk.header)!;
      const count = m[2] === undefined ? 1 : Number(m[2]);
      const start = count === 0 ? Number(m[1]) : Number(m[1]) - 1;
      assert.deepStrictEqual(result.slice(start, start + count), before);
      result.splice(start, count, ...after);
    }
    assert.deepStrictEqual(result, newLines, `round ${round}`);
  }
});
