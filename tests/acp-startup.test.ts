import assert from "node:assert/strict";
import { test as check } from "node:test";
import { AcpRequestError } from "../src/acp/client.ts";
import { AcpStartupTimeout, classifyAcpStartupFailure, isAcpSessionMissing } from "../src/acp/startup.ts";

const codex = { profileId: "codex", details: "" };

check("recognizes Codex's missing rollout only for the session Helm tried to reconnect", () => {
  const missing = new AcpRequestError(-32603, "Internal error", { details: "no rollout found for thread id saved-id" });
  assert.equal(isAcpSessionMissing(missing, "saved-id"), true);
  assert.equal(isAcpSessionMissing(missing, "other-id"), false);
  assert.equal(isAcpSessionMissing(new AcpRequestError(-32603, "Internal error"), "saved-id"), false);
  assert.equal(isAcpSessionMissing(new AcpRequestError(-32000, "Authentication required", missing.data), "saved-id"), false);
});

check("classifies structured authentication errors without relying on their message", () => {
  const authMethods = [{ id: "sign-in", name: "Sign in" }];
  assert.deepEqual(classifyAcpStartupFailure({ ...codex, error: new AcpRequestError(-32000, "Error"), authMethods }), {
    kind: "authRequired", authMethods, loginCommand: "codex login",
  });
});

check("distinguishes timeout, missing adapter, and generic startup failures", () => {
  assert.deepEqual(classifyAcpStartupFailure({ ...codex, error: new AcpStartupTimeout(), details: "Sign in" }), { kind: "timeout" });
  assert.deepEqual(classifyAcpStartupFailure({ ...codex, error: { kind: "commandNotFound" } }), { kind: "missingAdapter" });
  assert.deepEqual(classifyAcpStartupFailure({ ...codex, error: new Error("Exited") }), { kind: "other" });
});

check("offers the CLI sign-in command by profile, so Registry launchers of Claude and Codex get it too", () => {
  const error = new AcpRequestError(-32000, "Error");
  const login = (profileId?: string | null) => {
    const failure = classifyAcpStartupFailure({ error, details: "", profileId });
    return failure.kind === "authRequired" ? failure.loginCommand : "not auth";
  };
  assert.equal(login("claude-code"), "claude auth login");
  assert.equal(login("codex"), "codex login");
  assert.equal(login(null), undefined);
  assert.equal(login(undefined), undefined);
});
