import assert from "node:assert/strict";
import { test } from "node:test";
import {
  acpFileLink, isAcpClearCommand, isAcpCommandPrefix, isAcpSlashCommand, matchAcpCommands, opensAcpModelPicker,
} from "../src/acp/promptInput.ts";

test("ACP file links escape reserved characters and preserve native paths", () => {
  assert.deepEqual(acpFileLink("/repo/a #?\\b.txt"), {
    type: "resource_link", name: "a #?\\b.txt", uri: "file:///repo/a%20%23%3F%5Cb.txt",
  });
  assert.equal(acpFileLink("C:\\Work\\檔案.txt")?.uri, "file:///C:/Work/%E6%AA%94%E6%A1%88.txt");
  assert.equal(acpFileLink("\\\\server\\share\\my file")?.uri, "file://server/share/my%20file");
  assert.equal(acpFileLink("repo/relative.txt"), undefined);
});

test("ACP slash completion lists every agent command once and prioritizes an exact name", () => {
  const commands = Array.from({ length: 20 }, (_, index) => ({ name: "task" + index, description: "" }));
  const reversed = commands.slice().reverse();
  assert.deepEqual(matchAcpCommands("/", [...reversed, reversed[0]]), reversed);
  assert.equal(matchAcpCommands("/task1", reversed)[0].name, "task1");
  assert.deepEqual(matchAcpCommands("/missing", commands), []);
  assert.deepEqual(matchAcpCommands("/", []), []);
});

test("ACP slash completion uses agent prefixes and stops at arguments or paths", () => {
  const review = { name: "review", description: "Review", input: { hint: "path" } };
  const commands = [review, { name: "new task", description: "" }, { name: "a/b", description: "" }];
  assert.deepEqual(matchAcpCommands("/", commands), [review]);
  assert.deepEqual(matchAcpCommands("/RE", commands), [review]);
  assert.deepEqual(matchAcpCommands("/review file", commands), []);
  assert.equal(isAcpCommandPrefix("/review "), false);
  assert.equal(isAcpCommandPrefix("/review/spec.txt"), false);
  assert.equal(isAcpCommandPrefix(""), false);
  assert.equal(isAcpCommandPrefix("Use /review"), false);
  assert.equal(isAcpSlashCommand("/review file", commands), true);
  assert.equal(isAcpSlashCommand("Use /review", commands), false);
  assert.equal(isAcpSlashCommand("/review/spec.txt", commands), false);
  assert.equal(isAcpSlashCommand("/review-other", commands), false);
});

test("ACP shows the local model shortcut only with settings and keeps advertised arguments", () => {
  const model = { name: "model", description: "Agent model", input: { hint: "name" } };
  assert.deepEqual(matchAcpCommands("/mo", [], "Settings"), [{ name: "model", description: "Settings" }]);
  assert.deepEqual(matchAcpCommands("/x", [], "Settings"), []);
  assert.deepEqual(matchAcpCommands("/", [model], "Settings"), [{ ...model, description: "Settings" }]);
  assert.deepEqual(matchAcpCommands("/", [model]), [model]);
  assert.equal(opensAcpModelPicker("/model ", true, [model]), true);
  assert.equal(opensAcpModelPicker("/model", false, [model]), false);
  assert.equal(opensAcpModelPicker("/model", false, []), true);
  assert.equal(opensAcpModelPicker("/model fast", true, [model]), false);
  assert.equal(isAcpSlashCommand("/model fast", [model]), true);
  assert.equal(isAcpSlashCommand("/model fast", []), false);
});

test("ACP lists Helm's /clear once, replacing an adapter's own entry", () => {
  const clear = { name: "clear", description: "Agent clear", input: { hint: "scope" } };
  assert.deepEqual(matchAcpCommands("/cl", [], undefined, "Clear"), [{ name: "clear", description: "Clear" }]);
  assert.deepEqual(matchAcpCommands("/", [clear], undefined, "Clear"), [{ name: "clear", description: "Clear" }]);
  assert.deepEqual(matchAcpCommands("/x", [], undefined, "Clear"), []);
  assert.deepEqual(matchAcpCommands("/", [clear]), [clear]);
  assert.deepEqual(matchAcpCommands("/", [], "Settings", "Clear").map(({ name }) => name), ["model", "clear"]);
});

test("ACP treats only a bare /clear as the local clear command", () => {
  assert.equal(isAcpClearCommand("/clear"), true);
  assert.equal(isAcpClearCommand("  /clear \n"), true);
  assert.equal(isAcpClearCommand("/clear all"), false);
  assert.equal(isAcpClearCommand("/clearance"), false);
  assert.equal(isAcpClearCommand("please /clear"), false);
});
