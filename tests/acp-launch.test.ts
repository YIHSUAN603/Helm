import assert from "node:assert/strict";
import { test } from "node:test";
import { createAcpLaunch, recoverAcpRecipeEnv } from "../src/acp/launch.ts";
import { normalizeConfiguredLaunchers, normalizeLauncher } from "../src/agents/registry.ts";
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

test("legacy ACP env keeps recipe-only values and drops the former launcher's settings", () => {
  const legacy = createAcpLaunch(launcher, { MODE: "recipe", WORKSPACE: "test" })!;
  const env = recoverAcpRecipeEnv(legacy, launcher);
  assert.deepEqual(env, { WORKSPACE: "test" });
  assert.deepEqual(createAcpLaunch({ ...launcher, acp: { command: "different-agent" } }, env)?.env,
    { WORKSPACE: "test" });
  assert.equal(recoverAcpRecipeEnv(legacy, undefined), undefined);
});

test("duplicate explicit ACP identifiers register the first configured launcher only", () => {
  const first = { ...launcher, acp: { ...launcher.acp, id: "shared" } };
  const second = { ...first, label: "Different launcher" };
  assert.deepEqual(normalizeConfiguredLaunchers([first, second]), [first]);
});
