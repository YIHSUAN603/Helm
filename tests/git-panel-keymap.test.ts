// 執行：node --experimental-strip-types tests/git-panel-keymap.test.ts
import assert from "node:assert";
import { test } from "node:test";
import {
  GIT_DIFF_TABLE,
  GIT_PANEL_TABLE,
  resolveGitDiffKey,
  resolveGitPanelKey,
} from "../src/components/ChangedFilesPanel/gitPanelKeymap.ts";
import {
  dispatchGitPanelCommand,
  onGitPanelCommand,
  PENDING_TTL_MS,
  resetGitPanelBus,
} from "../src/components/ChangedFilesPanel/gitPanelBus.ts";

test("列上的暫存鍵只在檔案列作用", () => {
  assert.strictEqual(resolveGitPanelKey({ key: "s" }, "row"), "stage");
  assert.strictEqual(resolveGitPanelKey({ key: "s" }, "panel"), null);
  assert.strictEqual(resolveGitPanelKey({ key: "}" }, "row"), "next-section");
});

test("面板鍵在任何非文字欄位作用，文字欄位一律不作用", () => {
  assert.strictEqual(resolveGitPanelKey({ key: "c" }, "panel"), "focus-commit");
  assert.strictEqual(resolveGitPanelKey({ key: "c" }, "row"), "focus-commit");
  assert.strictEqual(resolveGitPanelKey({ key: "c" }, "text"), null);
  assert.strictEqual(resolveGitPanelKey({ key: "F5" }, "panel"), "refresh");
});

test("帶 Ctrl／Alt／Meta 的按鍵不屬於區域層", () => {
  assert.strictEqual(resolveGitPanelKey({ key: "s", ctrlKey: true }, "row"), null);
  assert.strictEqual(resolveGitDiffKey({ key: "j", metaKey: true }), null);
});

test("Git 面板的 g 開啟 LazyGit，差異檢視的 g 仍回到頂部", () => {
  assert.strictEqual(resolveGitPanelKey({ key: "g" }, "row"), "open-lazygit");
  assert.strictEqual(resolveGitPanelKey({ key: "g" }, "panel"), "open-lazygit");
  assert.strictEqual(resolveGitPanelKey({ key: "g" }, "text"), null);
  assert.strictEqual(resolveGitPanelKey({ key: "g", ctrlKey: true }, "row"), null);
  assert.strictEqual(resolveGitDiffKey({ key: "g" }), "top");
});

test("小寫 r 保留給重新命名詞彙，不觸發重新整理", () => {
  assert.strictEqual(resolveGitPanelKey({ key: "r" }, "panel"), null);
  assert.strictEqual(resolveGitDiffKey({ key: "r" }), null);
});

test("Diff 鍵表", () => {
  assert.strictEqual(resolveGitDiffKey({ key: "ArrowDown" }), "scroll-down");
  assert.strictEqual(resolveGitDiffKey({ key: " " }), "page-down");
  assert.strictEqual(resolveGitDiffKey({ key: "G" }), "bottom");
  assert.strictEqual(resolveGitDiffKey({ key: "]" }), "next-file");
  assert.strictEqual(resolveGitDiffKey({ key: "v" }), "toggle-layout");
  assert.strictEqual(resolveGitDiffKey({ key: "v", ctrlKey: true }), null);
});

test("同一張表內沒有重複的按鍵", () => {
  for (const table of [GIT_DIFF_TABLE]) {
    const keys = table.flatMap((b) => b.keys);
    assert.strictEqual(new Set(keys).size, keys.length);
  }
  const keys = GIT_PANEL_TABLE.flatMap((b) => b.keys);
  assert.strictEqual(new Set(keys).size, keys.length);
});

test("bus：有 listener 時直接送達，沒有時保留給下一個訂閱者", () => {
  resetGitPanelBus();
  const got: string[] = [];
  const off = onGitPanelCommand(["refresh"], (c) => got.push(c));
  dispatchGitPanelCommand("refresh");
  assert.deepStrictEqual(got, ["refresh"]);
  dispatchGitPanelCommand("commit", 1000);
  assert.deepStrictEqual(got, ["refresh"]);
  onGitPanelCommand(["commit"], (c) => got.push(c), 1000 + PENDING_TTL_MS);
  assert.deepStrictEqual(got, ["refresh", "commit"]);
  off();
});

test("bus：過期的 pending 指令不會在之後觸發", () => {
  resetGitPanelBus();
  const got: string[] = [];
  dispatchGitPanelCommand("commit", 0);
  onGitPanelCommand(["commit"], (c) => got.push(c), PENDING_TTL_MS + 1);
  assert.deepStrictEqual(got, []);
  onGitPanelCommand(["commit"], (c) => got.push(c), PENDING_TTL_MS + 2);
  assert.deepStrictEqual(got, []);
});
