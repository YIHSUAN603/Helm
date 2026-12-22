import assert from "node:assert/strict";
import { test } from "node:test";
import {
  activeMention, addShellContext, completeMention, cycleValue, fuzzyMatchFiles, joinCwd, mentionLabel,
  nextRecentModel, normalizeEditedText, parseMentions, parseRecentModels, pushRecent, queueReleaseAfterTurn,
  rangedResource, rangedText, shellContextBlock, shellOutputText, type ShellRun,
} from "../src/acp/composer.ts";

test("@ completion only starts at a word boundary and stops at ranges", () => {
  assert.deepEqual(activeMention("@", 1), { start: 0, end: 1, query: "" });
  assert.deepEqual(activeMention("see @src/ma", 11), { start: 4, end: 11, query: "src/ma" });
  assert.deepEqual(activeMention("see @src/main.rs later", 8), { start: 4, end: 16, query: "src" });
  assert.equal(activeMention("mail@example.com", 16), undefined);
  assert.equal(activeMention("@a.ts#20", 8), undefined);
  assert.equal(activeMention("@a b", 4), undefined);
  assert.equal(activeMention("no mention", 5), undefined);
});

test("@ completion replaces the token and quotes paths with spaces", () => {
  const token = activeMention("look @ma please", 8)!;
  assert.deepEqual(completeMention("look @ma please", token, "src/main.rs"), {
    draft: "look @src/main.rs please", caret: 18,
  });
  const end = activeMention("@my", 3)!;
  assert.deepEqual(completeMention("@my", end, "my file.txt"), { draft: "@\"my file.txt\" ", caret: 15 });
});

test("mentions resolve only known files, with optional line ranges", () => {
  const known = new Set(["src/a.ts", "my file.txt", "README.md"]);
  assert.deepEqual(parseMentions("fix @src/a.ts#20-45 and @README.md.", known), [
    { path: "src/a.ts", start: 20, end: 45 },
    { path: "README.md" },
  ]);
  assert.deepEqual(parseMentions("@src/a.ts#7 @\"my file.txt\"#2-3 @src/a.ts#7", known), [
    { path: "src/a.ts", start: 7, end: 7 },
    { path: "my file.txt", start: 2, end: 3 },
  ]);
  assert.deepEqual(parseMentions("ask @someone, mail a@src/a.ts, bad @src/a.ts#9-3", known), []);
  assert.equal(mentionLabel({ path: "a.ts", start: 3, end: 3 }), "a.ts#3");
  assert.equal(mentionLabel({ path: "a.ts", start: 3, end: 9 }), "a.ts#3-9");
  assert.equal(joinCwd("C:\\repo\\", "src/a.ts"), "C:\\repo/src/a.ts");
});

test("ranged file content becomes an embedded resource or a text block", () => {
  assert.deepEqual(rangedResource("file:///r/a.ts", 2, 3, "x\ny\n"), {
    type: "resource", resource: { uri: "file:///r/a.ts#L2-3", mimeType: "text/plain", text: "x\ny\n" },
  });
  assert.deepEqual(rangedText("a.ts", 2, 3, "x\ny", true), {
    type: "text", text: "File: a.ts (lines 2-3, truncated)\n```\nx\ny\n```",
  });
});

test("fuzzy file matching ranks basename hits first", () => {
  const files = ["docs/main-notes.md", "src/main.rs", "src/app/domain.ts", "README.md", "src/mx/a/in.ts"];
  assert.deepEqual(fuzzyMatchFiles("main", files), ["src/main.rs", "docs/main-notes.md", "src/app/domain.ts", "src/mx/a/in.ts"]);
  assert.ok(fuzzyMatchFiles("smr", files).includes("src/main.rs"));
  assert.deepEqual(fuzzyMatchFiles("zzz", files), []);
  assert.deepEqual(fuzzyMatchFiles("", files, 2), files.slice(0, 2));
  assert.equal(fuzzyMatchFiles("MAIN", files)[0], "src/main.rs");
});

const run: ShellRun = {
  id: "1", command: "npm test", cwd: "/repo", exitCode: 1,
  stdout: "\x1b[31mfail\x1b[0m\n", stderr: "boom\n", truncated: true, timedOut: false,
};

test("shell results become a reference block with command, exit code and output", () => {
  assert.equal(shellOutputText(run), "fail\n[stderr]\nboom");
  const block = shellContextBlock(run);
  assert.equal(block.type, "text");
  const text = block.type === "text" ? block.text : "";
  assert.match(text, /\$ npm test/);
  assert.match(text, /Exit code: 1/);
  assert.match(text, /fail\n\[stderr\]\nboom/);
  assert.match(text, /truncated/);
  const timedOut = shellContextBlock({ ...run, timedOut: true, exitCode: null });
  assert.match(timedOut.type === "text" ? timedOut.text : "", /timed out after 60s/);
});

test("shell contexts keep only the newest entries", () => {
  let list: ShellRun[] = [];
  for (let i = 0; i < 7; i++) list = addShellContext(list, { ...run, id: String(i) });
  assert.deepEqual(list.map(({ id }) => id), ["2", "3", "4", "5", "6"]);
});

test("edited text normalizes line endings and drops the editor's final newline", () => {
  assert.equal(normalizeEditedText("a\r\nb\r\n"), "a\nb");
  assert.equal(normalizeEditedText("a\n\n"), "a\n");
});

test("cycling wraps in both directions", () => {
  assert.equal(cycleValue(["a", "b", "c"], "c"), "a");
  assert.equal(cycleValue(["a", "b", "c"], "a", -1), "c");
  assert.equal(cycleValue(["a", "b"], "x"), "a");
  assert.equal(cycleValue([], "a"), undefined);
});

test("recent models drive F2 and fall back to every model", () => {
  assert.deepEqual(pushRecent(["a", "b", "c", "d", "e"], "f"), ["f", "a", "b", "c", "d"]);
  assert.deepEqual(pushRecent(["a", "b"], "b"), ["b", "a"]);
  const all = ["opus", "sonnet", "haiku"];
  assert.equal(nextRecentModel(["sonnet", "opus"], all, "sonnet"), "opus");
  assert.equal(nextRecentModel(["sonnet", "opus"], all, "opus"), "sonnet");
  assert.equal(nextRecentModel(["sonnet"], all, "sonnet"), "haiku");
  assert.equal(nextRecentModel(["gone", "sonnet"], all, "sonnet"), "haiku");
  assert.equal(nextRecentModel([], ["only"], "only"), undefined);
});

test("stored recent models are validated", () => {
  assert.deepEqual(parseRecentModels("{\"k\":[\"a\",1,\"a\",\"b\"],\"bad\":\"x\"}"), { k: ["a", "b"] });
  assert.deepEqual(parseRecentModels("[]"), {});
  assert.deepEqual(parseRecentModels("not json"), {});
  assert.deepEqual(parseRecentModels(null), {});
});

test("a queued message is sent only after a turn that ended normally", () => {
  const finished = (stopReason: string) => ({ type: "finished" as const, stopReason });
  assert.deepEqual(queueReleaseAfterTurn(false, finished("end_turn"), false), { release: true });
  // 使用者按 Esc／Ctrl+C／■ 取消：adapter 回 cancelled 或仍回 end_turn 都要保留。
  assert.deepEqual(queueReleaseAfterTurn(false, finished("cancelled"), true), { release: false, reason: "cancelled" });
  assert.deepEqual(queueReleaseAfterTurn(false, finished("end_turn"), true), { release: false, reason: "cancelled" });
  assert.deepEqual(queueReleaseAfterTurn(false, finished("cancelled"), false), { release: false, reason: "cancelled" });
  for (const stopReason of ["refusal", "max_tokens", "max_turn_requests", "unknown"]) {
    assert.deepEqual(queueReleaseAfterTurn(false, finished(stopReason), false), { release: false, reason: "failed" });
  }
  assert.deepEqual(queueReleaseAfterTurn(false, { type: "failed" }, false), { release: false, reason: "failed" });
});

test("an interjection is sent however the cancelled turn ends, unless the request failed", () => {
  for (const stopReason of ["cancelled", "end_turn", "refusal", "max_tokens"]) {
    assert.deepEqual(queueReleaseAfterTurn(true, { type: "finished", stopReason }, true), { release: true });
  }
  assert.deepEqual(queueReleaseAfterTurn(true, { type: "failed" }, true), { release: false, reason: "failed" });
});
