// OSC 7501 回報 → agent 狀態對應規則的純函式測試（不需 GUI / Tauri）。
// 執行：node --experimental-strip-types tests/program-status.test.ts
import assert from "node:assert";
import { test } from "node:test";
import { BUILTIN_PROFILES, GENERIC_PROFILE } from "../src/agents/builtins.ts";
import {
  deriveProgramSignal,
  matchesProgram,
  programScanSignal,
  idleStatus,
  programScanVerdict,
} from "../src/agents/programStatus.ts";
import type { AgentProfile } from "../src/agents/types.ts";

const claude = BUILTIN_PROFILES.find((p) => p.id === "claude-code")!;
const codex = BUILTIN_PROFILES.find((p) => p.id === "codex")!;

test("claude-code profile accepts its own reports only", () => {
  assert.ok(matchesProgram(claude, { state: "working", app: "claude-code" }));
  assert.ok(!matchesProgram(claude, { state: "working", app: "other-tool" }));
  assert.ok(!matchesProgram(claude, { state: "working" }));
});

// Claude Code 2.1.351 在 /exit 與信任對話框結束時送的就是不帶 app 的 clear。
test("an app-less clear is accepted, other app-less states are not", () => {
  assert.ok(matchesProgram(claude, { state: "clear" }));
  assert.ok(!matchesProgram(claude, { state: "done" }));
  assert.ok(!matchesProgram(claude, { state: "clear", app: "other-tool" }));
});

test("sub-task reports are not the program's own state", () => {
  assert.ok(!matchesProgram(claude, { state: "working", app: "claude-code", id: "build" }));
});

test("profiles without programStatus never match", () => {
  assert.ok(!matchesProgram(GENERIC_PROFILE, { state: "working", app: "claude-code" }));
});

// Codex 0.179.0 不需設定就送 OSC 7501（ConPTY 實測：`state=idle:app=codex`）。
test("codex profile accepts its own reports only", () => {
  assert.ok(matchesProgram(codex, { state: "idle", app: "codex" }));
  assert.ok(!matchesProgram(codex, { state: "working", app: "claude-code" }));
  assert.ok(!matchesProgram(claude, { state: "working", app: "codex" }));
});

// Codex 的 blocked 不帶 msg：給 approval 類型，提示文字留給畫面掃描補上。
test("codex permission block without msg → approval waiting, no prompt", () => {
  assert.deepStrictEqual(
    deriveProgramSignal(codex, { state: "blocked", kind: "permission", app: "codex" }),
    { action: "waiting", kind: "approval", prompt: undefined },
  );
});

test("a non-string app from agents.json counts as unset", () => {
  const broken = { ...claude, programStatus: { app: 42 } } as unknown as AgentProfile;
  assert.ok(!matchesProgram(broken, { state: "working", app: "42" }));
});

test("permission block → approval waiting with the message as prompt", () => {
  assert.deepStrictEqual(
    deriveProgramSignal(claude, {
      state: "blocked",
      kind: "permission",
      app: "claude-code",
      msg: "approve Bash: echo hi > probe.txt",
    }),
    { action: "waiting", kind: "approval", prompt: "approve Bash: echo hi > probe.txt" },
  );
});

test("question block → question waiting", () => {
  assert.deepStrictEqual(
    deriveProgramSignal(claude, { state: "blocked", kind: "question", msg: "answer: 紅或藍？" }),
    { action: "waiting", kind: "question", prompt: "answer: 紅或藍？" },
  );
});

// 只有確定是工具審批才能一鍵核准；auth 與沒標類型的 blocked 都不行。
test("auth and untyped blocks never become one-click approvals", () => {
  assert.deepStrictEqual(deriveProgramSignal(claude, { state: "blocked", kind: "auth" }), {
    action: "waiting",
    kind: "question",
    prompt: undefined,
  });
  assert.deepStrictEqual(deriveProgramSignal(claude, { state: "blocked" }), {
    action: "waiting",
    kind: "question",
    prompt: undefined,
  });
});

// 信任資料夾對話框的預設選項是「No, exit」，一鍵核准會讓 Claude Code 直接結束。
test("the trust-folder dialog is ignored", () => {
  assert.strictEqual(
    deriveProgramSignal(claude, {
      state: "blocked",
      kind: "permission",
      app: "claude-code",
      msg: "trust this folder",
    }),
    null,
  );
});

test("long prompts are capped", () => {
  const sig = deriveProgramSignal(claude, { state: "blocked", kind: "permission", msg: "x".repeat(500) });
  assert.ok(sig && sig.action === "waiting");
  assert.strictEqual(sig.prompt?.length, 200);
});

test("other states map one to one", () => {
  assert.deepStrictEqual(deriveProgramSignal(claude, { state: "working" }), { action: "busy" });
  assert.deepStrictEqual(deriveProgramSignal(claude, { state: "done" }), { action: "done" });
  assert.deepStrictEqual(deriveProgramSignal(claude, { state: "error" }), { action: "error" });
  assert.deepStrictEqual(deriveProgramSignal(claude, { state: "idle" }), { action: "idle" });
  assert.deepStrictEqual(deriveProgramSignal(claude, { state: "clear" }), { action: "clear" });
});

test("program status replaces the title signal for scans", () => {
  assert.strictEqual(programScanSignal(undefined), undefined);
  assert.strictEqual(programScanSignal({ state: "working" }), "busy");
  assert.strictEqual(programScanSignal({ state: "idle" }), "rest");
  assert.strictEqual(programScanSignal({ state: "done" }), "rest");
  assert.strictEqual(programScanSignal({ state: "error" }), "rest");
  assert.strictEqual(programScanSignal({ state: "blocked", kind: "approval" }), undefined);
});

test("while blocked, scans can only fill in the prompt", () => {
  const blocked = { state: "blocked", kind: "approval" } as const;
  assert.strictEqual(programScanVerdict(blocked, "waiting"), "prompt");
  assert.strictEqual(programScanVerdict(blocked, "done"), "skip");
  assert.strictEqual(programScanVerdict(blocked, "thinking"), "skip");
  assert.strictEqual(programScanVerdict(blocked, undefined), "skip");
});

test("while working, a stale menu on screen cannot become waiting", () => {
  assert.strictEqual(programScanVerdict({ state: "working" }, "waiting"), "skip");
  assert.strictEqual(programScanVerdict({ state: "working" }, "tool"), "apply");
  assert.strictEqual(programScanVerdict({ state: "working" }, "thinking"), "apply");
});

test("after done or error, only a detected question may override", () => {
  for (const state of ["done", "error"] as const) {
    assert.strictEqual(programScanVerdict({ state }, "waiting"), "apply");
    assert.strictEqual(programScanVerdict({ state }, "thinking"), "skip");
    assert.strictEqual(programScanVerdict({ state }, "done"), "skip");
    assert.strictEqual(programScanVerdict({ state }, undefined), "skip");
  }
});

test("idle leaves scans in charge", () => {
  assert.strictEqual(programScanVerdict({ state: "idle" }, "done"), "apply");
  assert.strictEqual(programScanVerdict({ state: "idle" }, "waiting"), "apply");
});

test("idle at startup is not a finished turn", () => {
  const start = idleStatus(undefined);
  assert.strictEqual(programScanVerdict(start, "done"), "skip");
  assert.strictEqual(programScanVerdict(start, "waiting"), "apply");
  assert.strictEqual(programScanVerdict(idleStatus(start), "done"), "skip");
  assert.strictEqual(programScanVerdict(idleStatus({ state: "working" }), "done"), "apply");
  assert.strictEqual(programScanVerdict(idleStatus({ state: "blocked" }), "done"), "apply");
});
