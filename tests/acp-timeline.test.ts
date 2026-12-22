import assert from "node:assert/strict";
import { test as check } from "node:test";
import { timelinePreview, userTimeline } from "../src/acp/timeline.ts";
import { appendUserPrompt, applyUpdate, createTranscript } from "../src/acp/transcript.ts";

check("preview uses the first non-empty line, collapses spaces and truncates", () => {
  assert.equal(timelinePreview("\n\n  hello   world \nsecond"), "hello world");
  assert.equal(timelinePreview("x".repeat(100), 10), "x".repeat(9) + "…");
  assert.equal(timelinePreview("   "), "");
});

check("timeline lists user messages with their transcript index and send time", () => {
  let t = appendUserPrompt(createTranscript(), "first question");
  t = applyUpdate(t, { sessionUpdate: "agent_message_chunk", messageId: "a", content: { type: "text", text: "answer" } });
  t = appendUserPrompt(t, "second\nline");
  const items = userTimeline(t.entries);
  assert.deepEqual(items.map(({ index, preview }) => ({ index, preview })), [
    { index: 0, preview: "first question" },
    { index: 2, preview: "second" },
  ]);
  assert.equal(typeof items[0].at, "number");
});

check("a prompt with only attachment labels still appears, an empty one does not", () => {
  const labeled = appendUserPrompt(createTranscript(), "", [], ["src/a.ts#1-3"]);
  assert.equal(userTimeline(labeled.entries)[0]?.preview, "src/a.ts#1-3");
  assert.deepEqual(userTimeline(appendUserPrompt(createTranscript(), "  ").entries), []);
});
