import assert from "node:assert/strict";
import { test as check } from "node:test";
import { deriveAcpAgentState, initialTurnState, reduceTurn, shouldMarkInterrupted } from "../src/acp/stateMap.ts";

const started = reduceTurn(initialTurnState, { type: "prompt-sent" });

check("a prompt and streamed thought or message map to thinking", () => {
  assert.equal(deriveAcpAgentState(initialTurnState), undefined);
  assert.equal(deriveAcpAgentState(started), "thinking");
  for (const sessionUpdate of ["agent_message_chunk", "agent_thought_chunk"] as const) {
    const update = { sessionUpdate, content: { type: "text", text: "..." } } as const;
    assert.equal(deriveAcpAgentState(reduceTurn(started, { type: "update", update })), "thinking");
    assert.equal(deriveAcpAgentState(reduceTurn(initialTurnState, { type: "update", update })), undefined);
  }
});

check("pending and running tools outrank thinking and permissions outrank tools", () => {
  const pending = reduceTurn(started, { type: "update", update: {
    sessionUpdate: "tool_call", toolCallId: "a", title: "A", status: "pending",
  } });
  assert.equal(deriveAcpAgentState(pending), "tool");
  const running = reduceTurn(pending, { type: "update", update: {
    sessionUpdate: "tool_call_update", toolCallId: "b", status: "in_progress",
  } });
  const waitA = reduceTurn(running, { type: "permission-requested", id: 1 });
  const waitB = reduceTurn(waitA, { type: "permission-requested", id: 2 });
  const oneLeft = reduceTurn(waitB, { type: "permission-resolved", id: 1 });
  assert.equal(deriveAcpAgentState(oneLeft), "waiting");
  const cleared = reduceTurn(oneLeft, { type: "permission-resolved", id: 2 });
  assert.equal(deriveAcpAgentState(cleared), "tool");
  const completed = reduceTurn(cleared, { type: "update", update: {
    sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed",
  } });
  assert.equal(deriveAcpAgentState(completed), "tool");
  const failed = reduceTurn(completed, { type: "update", update: {
    sessionUpdate: "tool_call_update", toolCallId: "b", status: "failed",
  } });
  assert.equal(deriveAcpAgentState(failed), "thinking");
  assert.equal(deriveAcpAgentState(waitB), "waiting");
  assert.deepEqual([...running.activeTools], ["a", "b"]);
});

check("stop reasons and failed prompts map to done, cleared, or error", () => {
  const waiting = reduceTurn(started, { type: "permission-requested", id: 1 });
  assert.equal(deriveAcpAgentState(reduceTurn(waiting, { type: "prompt-finished", stopReason: "end_turn" })), "done");
  assert.equal(deriveAcpAgentState(reduceTurn(waiting, { type: "prompt-finished", stopReason: "cancelled" })), undefined);
  for (const stopReason of ["refusal", "max_tokens", "max_turn_requests"] as const) {
    const state = reduceTurn(waiting, { type: "prompt-finished", stopReason });
    assert.equal(deriveAcpAgentState(state), "error");
    assert.ok(state.errorMessage);
    assert.equal(deriveAcpAgentState(reduceTurn(state, { type: "prompt-sent" })), "thinking");
  }
  const failure = reduceTurn(waiting, { type: "prompt-failed", message: "agent failed" });
  assert.equal(deriveAcpAgentState(failure), "error");
  assert.equal(failure.errorMessage, "agent failed");
});

check("process exit interrupts only a turn that was in progress", () => {
  assert.equal(shouldMarkInterrupted(initialTurnState), false);
  assert.equal(shouldMarkInterrupted(started), true);
  const exited = reduceTurn(started, { type: "process-exited" });
  assert.equal(exited.phase, "interrupted");
  assert.equal(deriveAcpAgentState(exited), undefined);
  assert.equal(shouldMarkInterrupted(exited), false);
  assert.equal(reduceTurn(exited, { type: "prompt-failed", message: "disposed" }), exited);
  const done = reduceTurn(started, { type: "prompt-finished", stopReason: "end_turn" });
  assert.equal(shouldMarkInterrupted(done), false);
  assert.equal(reduceTurn(done, { type: "process-exited" }).phase, "idle");
});

check("work after a finished turn shows as busy, but never hides an error or a cancel", () => {
  const end = (stopReason: "end_turn" | "cancelled" | "refusal") => reduceTurn(started, { type: "prompt-finished", stopReason });
  assert.equal(deriveAcpAgentState(end("end_turn"), true), "thinking");
  assert.equal(deriveAcpAgentState(end("cancelled"), true), undefined);
  assert.equal(deriveAcpAgentState(end("refusal"), true), "error");
  assert.equal(deriveAcpAgentState(reduceTurn(end("end_turn"), { type: "permission-requested", id: 1 }), true), "waiting");
});

check("finishes an unknown stop reason with a displayable error", () => {
  const state = reduceTurn(started, { type: "prompt-finished", stopReason: "unknown" });
  assert.equal(deriveAcpAgentState(state), "error");
  assert.match(state.errorMessage ?? "", /unknown stop reason/);
});
