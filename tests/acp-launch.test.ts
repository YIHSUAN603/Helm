import assert from "node:assert/strict";
import { test } from "node:test";
import { createAcpLaunch } from "../src/acp/launch.ts";
import { normalizeLauncher } from "../src/agents/registry.ts";
import { cleanAcpText } from "../src/acp/decode.ts";

const launcher = {
  label: "Custom ACP",
  command: "",
  profileId: "codex",
  acp: { command: "adapter", args: ["--acp"], env: { MODE: "adapter" } },
};

test("only valid ACP launchers are registered", () => {
  assert.deepEqual(normalizeLauncher(launcher), launcher);
  assert.equal(normalizeLauncher({ ...launcher, command: "shell" }), null);
  for (const acp of [null, { command: " " }, { command: "adapter", args: [1] }, {
    command: "adapter", env: { MODE: 1 },
  }]) {
    assert.equal(normalizeLauncher({ ...launcher, acp }), null);
  }
});

test("ACP launch spec copies arguments and merges recipe env under launcher env", () => {
  const spec = createAcpLaunch(launcher, { MODE: "recipe", WORKSPACE: "test" });
  assert.deepEqual(spec, {
    command: "adapter",
    args: ["--acp"],
    env: { MODE: "adapter", WORKSPACE: "test" },
  });
  assert.notEqual(spec?.args, launcher.acp.args);
});

test("ACP text removes terminal escapes and bidi overrides while preserving line breaks", () => {
  assert.equal(cleanAcpText("\x1b[31mRed\x1b[0m\n\t\x1b]0;bad\x07Hi\u202e"), "Red\n\tHi");
});
