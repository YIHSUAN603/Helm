import assert from "node:assert/strict";
import { test as check } from "node:test";
import {
  TRANSCRIPT_ENTRY_CAP, TRANSCRIPT_TEXT_CAP, appendUserPrompt, applyUpdate, changedFilesFromTool,
  contextLeftPercent, createTranscript, lastAgentReply, planToTasks, usdCost,
} from "../src/acp/transcript.ts";
import type { SessionUpdate, ToolCallContent } from "../src/acp/types.ts";

const chunk = (text: string, messageId?: string, sessionUpdate: "agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk" = "agent_message_chunk"): SessionUpdate => ({
  sessionUpdate, messageId, content: { type: "text", text },
});

check("merges consecutive like chunks by message ID and reads the latest turn's reply", () => {
  const old = applyUpdate(createTranscript(), chunk("old"));
  const prompt = appendUserPrompt(old, "ask");
  const one = applyUpdate(prompt, chunk("hel", "a"));
  const two = applyUpdate(one, chunk("lo", "a"));
  const three = applyUpdate(two, chunk("world", "b"));
  const thought = applyUpdate(three, chunk("private", "b", "agent_thought_chunk"));
  const result = applyUpdate(thought, chunk("!", "b"));
  assert.deepEqual(result.entries.map((entry) => entry.text), ["old", "ask", "hello", "world", "private", "!"]);
  assert.equal(lastAgentReply(result), "hello\n\nworld\n\n!");
  assert.equal(lastAgentReply(one), "hel");
  assert.equal(lastAgentReply(appendUserPrompt(result, "next")), "");
  assert.equal(lastAgentReply(applyUpdate(result, chunk("next", undefined, "user_message_chunk"))), "");
  const noId = applyUpdate(applyUpdate(createTranscript(), chunk("a")), chunk("b"));
  assert.equal(noId.entries.length, 1);
  assert.equal(lastAgentReply(noId), "ab");
});

check("tool updates upsert in place, replace content and preserve omitted fields", () => {
  const t = applyUpdate(createTranscript(), {
    sessionUpdate: "tool_call_update", toolCallId: "late", status: "in_progress",
  });
  assert.equal(t.entries[0].tool.title, "late");
  const diff = { type: "diff", path: "/repo/a", oldText: "a", newText: "b" } as const;
  const started = applyUpdate(t, {
    sessionUpdate: "tool_call", toolCallId: "edit", title: "Edit", kind: "edit", content: [diff],
  });
  const patched = applyUpdate(started, {
    sessionUpdate: "tool_call_update", toolCallId: "edit", status: "completed", content: [],
  });
  assert.equal(patched.entries.length, 2);
  assert.equal(patched.entries[0], started.entries[0]);
  assert.equal(patched.entries[1].tool.title, "Edit");
  assert.equal(patched.entries[1].tool.kind, "edit");
  assert.equal(patched.entries[1].tool.status, "completed");
  assert.deepEqual(patched.entries[1].tool.content, []);
  assert.deepEqual(started.entries[1].tool.content, [diff]);
});

check("caps entry count and accumulated text in message and tool entries", () => {
  let t = createTranscript();
  for (let i = 0; i <= TRANSCRIPT_ENTRY_CAP; i++) t = appendUserPrompt(t, String(i));
  assert.equal(t.entries.length, TRANSCRIPT_ENTRY_CAP);
  assert.equal(t.entries[0].text, "1");
  const long = "x".repeat(TRANSCRIPT_TEXT_CAP * 2);
  t = applyUpdate(t, chunk(long));
  t = applyUpdate(t, chunk("more"));
  assert.equal(t.entries.at(-1)?.text.length, TRANSCRIPT_TEXT_CAP);
  t = applyUpdate(t, {
    sessionUpdate: "tool_call", title: "Tool", toolCallId: "a",
    content: [{ type: "diff", path: "/a", oldText: long, newText: long }],
  });
  const { newText, oldText } = t.entries.at(-1)?.tool.content[0];
  assert.equal(oldText.length + newText.length, TRANSCRIPT_TEXT_CAP);
});

check("stores session metadata and maps plan entries to brief tasks", () => {
  const entries = [
    { content: " First ", status: "pending", priority: "high" },
    { content: "Second", status: "in_progress", priority: "medium" },
    { content: "Third", status: "completed", priority: "low" },
  ] as const;
  let t = createTranscript({ modes: { currentModeId: "a", availableModes: [] } });
  t = applyUpdate(t, { sessionUpdate: "plan", entries: [...entries] });
  t = applyUpdate(t, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "go", description: "Go" }] });
  t = applyUpdate(t, { sessionUpdate: "current_mode_update", currentModeId: "b" });
  t = applyUpdate(t, { sessionUpdate: "config_option_update", configOptions: [] });
  t = applyUpdate(t, { sessionUpdate: "session_info_update", title: "Session" });
  t = applyUpdate(t, { sessionUpdate: "usage_update", used: 1, size: 4, cost: { amount: 2, currency: "usd" } });
  assert.deepEqual(planToTasks(t.plan), [
    { id: "0", text: "First", status: "pending" },
    { id: "1", text: "Second", status: "in_progress" },
    { id: "2", text: "Third", status: "completed" },
  ]);
  assert.equal(t.availableCommands[0].name, "go");
  assert.equal(t.modes?.currentModeId, "b");
  assert.deepEqual(t.configOptions, []);
  assert.equal(t.title, "Session");
  assert.equal(applyUpdate(t, { sessionUpdate: "session_info_update", title: null }).title, undefined);
  assert.deepEqual(t.usage, { used: 1, size: 4, cost: { amount: 2, currency: "usd" } });
});

check("reports absolute diff paths and converts context and cost", () => {
  const diff = (path: string, oldText: string | null): ToolCallContent => ({ type: "diff", path, oldText, newText: "new" });
  const tool = { toolCallId: "a", title: "Edit", status: "completed" as const, locations: [{ path: "/read" }] };
  assert.deepEqual(changedFilesFromTool(tool), []);
  for (const status of ["pending", "failed", "in_progress", undefined] as const) {
    assert.deepEqual(changedFilesFromTool({ ...tool, status, content: [diff("/a", "")] }), []);
  }
  assert.deepEqual(changedFilesFromTool({ ...tool, content: [diff("/a", null), diff("C:\\repo\\b", ""), diff("relative", "")] }), [
    { path: "/a", op: "create", source: "acp" },
    { path: "C:\\repo\\b", op: "edit", source: "acp" },
  ]);
  for (const kind of ["delete", "move"] as const) {
    const pending = applyUpdate(createTranscript(), {
      ...tool, sessionUpdate: "tool_call", status: "pending", kind, content: [diff("/a", "old")],
    });
    const completed = applyUpdate(pending, {
      sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed",
    }).entries[0];
    assert.equal(completed.kind, "tool");
    assert.deepEqual(changedFilesFromTool(completed.tool), [{ path: "/a", op: kind, source: "acp" }]);
  }
  assert.equal(contextLeftPercent(25, 100), 75);
  assert.equal(contextLeftPercent(120, 100), 0);
  assert.equal(contextLeftPercent(0, 0), undefined);
  assert.equal(usdCost({ amount: 2, currency: "uSd" }), 2);
  assert.equal(usdCost({ amount: 2, currency: "credits" }), undefined);
  assert.equal(usdCost(), undefined);
});

check("caps retained raw tool fields and marks truncated previews", () => {
  const t = applyUpdate(createTranscript(), {
    sessionUpdate: "tool_call", title: "Tool", toolCallId: "a",
    rawInput: { command: "echo" }, rawOutput: "x".repeat(8193),
    content: [{ type: "diff", path: "/a", oldText: null, newText: "x".repeat(TRANSCRIPT_TEXT_CAP + 1) }],
  });
  const entry = t.entries[0];
  assert.ok(entry.kind === "tool");
  assert.deepEqual(entry.tool.rawInput, { command: "echo" });
  assert.equal(entry.tool.rawOutput, undefined);
  const content = entry.tool.content?.[0];
  assert.ok(content?.type === "diff");
  assert.match(content.newText, /\[truncated\]$/);
});

check("preserves diff paths and create markers after the preview block cap", () => {
  const content: ToolCallContent[] = Array.from({ length: 20 }, (_, index) => ({
    type: "diff", path: `/file-${index}`, oldText: index === 19 ? null : "old", newText: "new",
  }));
  const pending = applyUpdate(createTranscript(), {
    sessionUpdate: "tool_call", title: "Patch", toolCallId: "p", status: "pending", content,
  });
  const entry = applyUpdate(pending, {
    sessionUpdate: "tool_call_update", toolCallId: "p", status: "completed",
  }).entries[0];
  assert.ok(entry.kind === "tool");
  assert.deepEqual(entry.tool.content?.[19], { type: "diff", path: "/file-19", oldText: null, newText: "" });
  assert.deepEqual(changedFilesFromTool(entry.tool), content.map((_item, index) => ({
    path: `/file-${index}`, op: index === 19 ? "create" : "edit", source: "acp",
  })));
});

check("retained images and discarded resource blobs leave the tool diff preview budget available", () => {
  const oversized = "A".repeat(TRANSCRIPT_TEXT_CAP + 1);
  const diff = { type: "diff", path: "/file", oldText: "before", newText: "after" } as const;
  const entry = applyUpdate(createTranscript(), {
    sessionUpdate: "tool_call", title: "Patch", toolCallId: "p",
    content: [
      { type: "content", content: { type: "image", data: oversized, mimeType: "image/png" } },
      { type: "content", content: { type: "resource", resource: { uri: "file:///large", blob: oversized } } },
      diff,
    ],
  }).entries[0];
  assert.ok(entry.kind === "tool");
  // 圖片有自己的預算（見 acp-images.test.ts），不因文字上限被丟掉。
  assert.deepEqual(entry.tool.content, [
    { type: "content", content: { type: "image", data: oversized, mimeType: "image/png" } }, diff,
  ]);
});

check("separates reply text from distinct agent entries around tools", () => {
  let t = appendUserPrompt(createTranscript(), "Please fix it");
  t = applyUpdate(t, chunk("Let me "));
  t = applyUpdate(t, chunk("check."));
  t = applyUpdate(t, { sessionUpdate: "tool_call", toolCallId: "a", title: "Fix" });
  t = applyUpdate(t, chunk("Fixed it."));
  assert.equal(lastAgentReply(t), "Let me check.\n\nFixed it.");
});
