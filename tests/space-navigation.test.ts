import assert from "node:assert/strict";
import {
  adjacentSpace,
  resolveSpaceFocus,
  spaceNavigationLayout,
} from "../src/components/SessionSidebar/spaceNavigationLayout.ts";
import type { SidebarSession } from "../src/store/sidebarProjection.ts";

function check(name: string, actual: unknown, expected: unknown) {
  assert.deepEqual(actual, expected, name);
}

function session(id: string, agentState?: SidebarSession["agentState"], extra: Partial<SidebarSession> = {}): SidebarSession {
  return { id, agentState, title: id, workspaceId: "api", activeAgentId: "codex", status: "idle", ...extra };
}

function group(id: string, ...sessions: SidebarSession[]) {
  return {
    workspace: { id, name: id },
    sessions: sessions.map((s) => ({ ...s, workspaceId: id })),
  };
}

const running = session("tool", "tool");
const thinking = session("thinking", "thinking");
const approval = session("permission", "waiting", { pendingApproval: "Edit file?" });
const reply = session("question", "waiting", { promptText: "Which file?" });
const groups = [
  group("empty"),
  group("build", thinking, session("compile", "tool"), session("failed", "error")),
  group("api", running, approval, reply),
  group("review", session("completed", "done")),
  group("web", session("input", "waiting")),
  group("finished", session("seen", "done", { doneSeen: true }), session("stale", "waiting", { status: "exited" })),
];
const { rows, spaces, orderedIds } = spaceNavigationLayout(groups);
check("status never moves a Space", orderedIds, ["empty", "build", "api", "review", "web", "finished"]);
check("waiting sessions sit directly beneath their Space; stale exited prompts are dropped",
  rows.map((row) => row.key),
  ["space:empty", "space:build", "space:api", "session:permission", "session:question",
    "space:review", "space:web", "session:input", "space:finished"]);
check("thinking and tool count as running; error and unseen done survive",
  spaces.map(({ busy, error, done }) => [busy, error, done]),
  [[0, false, false], [2, true, false], [1, false, false], [0, false, true], [0, false, false], [0, false, false]]);
check("adjacent Space follows list order", adjacentSpace(orderedIds, "api"), "review");
check("last Space falls back to previous", adjacentSpace(orderedIds, "finished"), "web");

const previous = (index: number) => ({ row: rows[index], index });
const next = spaceNavigationLayout([group("web", session("input", "waiting")), group("api", running)]).rows;
check("focused Space follows a reorder", resolveSpaceFocus(next, previous(2))?.key, "space:api");
check("focused prompt follows its session", resolveSpaceFocus(next, previous(7))?.key, "session:input");
check("vanished prompt returns focus to its Space", resolveSpaceFocus(next, previous(3))?.key, "space:api");
check("missing Space chooses nearest remaining action", resolveSpaceFocus(next, previous(8))?.key, "space:api");
check("default focus enters first row", resolveSpaceFocus(rows, null)?.key, "space:empty");
check("no rows tolerate missing focus", resolveSpaceFocus([], previous(0)), undefined);

// 篩選「只看需要處理的」：只留 waiting／error／未讀 done 的 Space，維持 workspaces[] 順序。
{
  const attention = spaceNavigationLayout(groups, true);
  check("attention-only keeps waiting, error and unseen-done Spaces in workspace order",
    attention.orderedIds, ["build", "api", "review", "web"]);
  check("attention-only keeps waiting sessions beneath their Space",
    attention.rows.map((row) => row.key),
    ["space:build", "space:api", "session:permission", "session:question",
      "space:review", "space:web", "session:input"]);
}
