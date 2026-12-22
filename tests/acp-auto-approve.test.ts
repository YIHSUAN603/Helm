import assert from "node:assert/strict";
import { test as check } from "node:test";
import { pickAutoApproveOption } from "../src/acp/autoApprove.ts";
import { truncatePermissionDetails } from "../src/acp/permissionText.ts";
import { formatTokensPerSecond, tokensPerSecond } from "../src/acp/turnStats.ts";
import { decodePromptResult } from "../src/acp/decode.ts";

const option = (optionId: string, kind: string) => ({ optionId, name: optionId, kind });

check("auto-approve picks allow_once only, never allow_always", () => {
  assert.equal(pickAutoApproveOption([option("always", "allow_always"), option("once", "allow_once")])?.optionId, "once");
  assert.equal(pickAutoApproveOption([option("always", "allow_always"), option("no", "reject_once")]), undefined);
  assert.equal(pickAutoApproveOption([option("a", "allow_always")]), undefined);
});

check("auto-approve requires an exact kind match", () => {
  assert.equal(pickAutoApproveOption([option("x", "ALLOW_ONCE"), option("y", "allow_once_please"), option("z", "")]), undefined);
});

check("permission details are cut by lines or characters and expand to full text", () => {
  const short = truncatePermissionDetails("ls -la");
  assert.deepEqual(short, { text: "ls -la", truncated: false });
  const lines = Array.from({ length: 20 }, (_, i) => "line" + i).join("\n");
  const cutLines = truncatePermissionDetails(lines, 3);
  assert.equal(cutLines.truncated, true);
  assert.equal(cutLines.text, "line0\nline1\nline2…");
  const cutChars = truncatePermissionDetails("x".repeat(50), 8, 10);
  assert.equal(cutChars.text, "x".repeat(10) + "…");
});

check("tokens per second needs reported tokens and a meaningful duration", () => {
  assert.equal(tokensPerSecond(undefined), undefined);
  assert.equal(tokensPerSecond({ outputTokens: 0, durationMs: 5000 }), undefined);
  assert.equal(tokensPerSecond({ outputTokens: 100, durationMs: 100 }), undefined);
  assert.equal(tokensPerSecond({ outputTokens: 100, durationMs: 4000 }), 25);
  assert.equal(formatTokensPerSecond(25), "25.0");
  assert.equal(formatTokensPerSecond(123.4), "123");
});

check("prompt result carries outputTokens only when the adapter reports valid usage", () => {
  assert.equal(decodePromptResult({ stopReason: "end_turn" })?.outputTokens, undefined);
  assert.equal(decodePromptResult({ stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 42, totalTokens: 47 } })?.outputTokens, 42);
  const bad = decodePromptResult({ stopReason: "end_turn", usage: { outputTokens: "many" } });
  assert.equal(bad?.stopReason, "end_turn");
  assert.equal(bad?.outputTokens, undefined);
});
