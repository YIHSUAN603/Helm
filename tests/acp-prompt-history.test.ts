import assert from "node:assert/strict";
import { test as check } from "node:test";
import { restoreAcpHistory, saveAcpHistory } from "../src/acp/conversation.ts";
import { promptHistory } from "../src/acp/promptHistory.ts";
import { appendUserPrompt, applyUpdate, createTranscript, TRANSCRIPT_TEXT_CAP } from "../src/acp/transcript.ts";
import type { TranscriptEntry } from "../src/acp/transcript.ts";

check("skips the one or two characters left of a prompt cut by the saved history budget", () => {
  // 歷史總額 96000、每筆 16000：較新的回覆用掉之後，最舊的提示只剩 remaining 字。
  for (const remaining of [1, 2]) {
    const lengths = [16_000, 16_000, 16_000, 16_000, 16_000, 16_000 - remaining];
    const entries: TranscriptEntry[] = [
      { kind: "user", text: "an earlier prompt", attachments: [] },
      ...lengths.map((length): TranscriptEntry => ({ kind: "agent", text: "x".repeat(length), attachments: [] })),
    ];
    const saved = saveAcpHistory(entries);
    assert.equal(saved[0].kind, "user");
    assert.equal(saved[0].text.length, remaining);
    assert.deepEqual(promptHistory(restoreAcpHistory(saved)), []);
  }
});

const file = { type: "resource_link", name: "a.txt", uri: "file:///a.txt" } as const;

check("lists user prompts oldest first and collapses consecutive duplicates", () => {
  let t = createTranscript();
  for (const text of ["one", "one", "two", "one"]) t = appendUserPrompt(t, text);
  t = applyUpdate(t, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply" } });
  assert.deepEqual(promptHistory(t.entries).map(({ text }) => text), ["one", "two", "one"]);
});

check("reuses resource links and keeps prompts that differ only by files", () => {
  let t = appendUserPrompt(createTranscript(), "look");
  t = appendUserPrompt(t, "look", [file]);
  t = appendUserPrompt(t, "", [file]);
  assert.deepEqual(promptHistory(t.entries), [
    { text: "look", files: [] }, { text: "look", files: [file] }, { text: "", files: [file] },
  ]);
});

check("skips truncated and empty entries, and recalls only text from restored ones", () => {
  const long = appendUserPrompt(createTranscript(), "x".repeat(TRANSCRIPT_TEXT_CAP + 1));
  assert.deepEqual(promptHistory(long.entries), []);
  const restored = restoreAcpHistory([
    { kind: "user", text: "cut… [truncated]", revision: 1 },
    { kind: "user", text: "… [tr", revision: 1 },
    { kind: "user", text: "", fileNames: ["a.txt"], revision: 2 },
    { kind: "agent", text: "reply", revision: 2 },
    { kind: "user", text: "kept", fileNames: ["a.txt"], revision: 3 },
  ]);
  assert.deepEqual(promptHistory(restored), [{ text: "kept", files: [] }]);
});

check("recalls only visible link fields, deduplicated and capped", () => {
  const link = (n: number, extra: object = {}) =>
    ({ type: "resource_link" as const, uri: `file:///${n}`, name: `f${n}`, ...extra });
  const hidden = { title: "t", description: "d", mimeType: "text/plain", size: 1, _meta: { x: 1 } };
  const replayed = appendUserPrompt(createTranscript(), "look", [
    link(1, hidden), link(1), link(2, { name: " \u200b " }),
  ]);
  assert.deepEqual(promptHistory(replayed.entries), [
    { text: "look", files: [{ type: "resource_link", uri: "file:///1", name: "f1" }] },
  ]);
  const many = appendUserPrompt(createTranscript(), "", Array.from({ length: 25 }, (_, i) => link(i)));
  assert.equal(promptHistory(many.entries)[0].files.length, 20);
  const blank = appendUserPrompt(createTranscript(), "", [link(3, { name: " " })]);
  assert.deepEqual(promptHistory(blank.entries), []);
});
