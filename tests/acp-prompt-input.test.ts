import assert from "node:assert/strict";
import { test } from "node:test";
import { acpFileLink, isAcpSlashCommand, matchAcpCommands } from "../src/acp/promptInput.ts";

test("ACP file links escape reserved characters and preserve native paths", () => {
  assert.deepEqual(acpFileLink("/repo/a #?\\b.txt"), {
    type: "resource_link", name: "a #?\\b.txt", uri: "file:///repo/a%20%23%3F%5Cb.txt",
  });
  assert.equal(acpFileLink("C:\\Work\\檔案.txt")?.uri, "file:///C:/Work/%E6%AA%94%E6%A1%88.txt");
  assert.equal(acpFileLink("\\\\server\\share\\my file")?.uri, "file://server/share/my%20file");
  assert.equal(acpFileLink("repo/relative.txt"), undefined);
});

test("ACP slash completion uses agent prefixes and preserves the local model shortcut", () => {
  const review = { name: "review", description: "Review", input: { hint: "path" } };
  const commands = [review, { name: "model", description: "Agent model" }, { name: "new task", description: "" }];
  assert.deepEqual(matchAcpCommands("/", commands), [review]);
  assert.deepEqual(matchAcpCommands("/RE", commands), [review]);
  assert.deepEqual(matchAcpCommands("/review file", commands), []);
  assert.equal(isAcpSlashCommand("/review file", commands), true);
  assert.equal(isAcpSlashCommand("Use /review", commands), false);
  assert.equal(isAcpSlashCommand("/review/spec.txt", commands), false);
  assert.equal(isAcpSlashCommand("/review-other", commands), false);
});
