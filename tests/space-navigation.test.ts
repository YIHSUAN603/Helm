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
    workspace: { id, name: id, collapsed: false },
    sessions: sessions.map((s) => ({ ...s, workspaceId: id })),
  };
}

const running = session("tool", "tool");
const thinking = session("thinking", "thinking");
const approval = session("permission", "waiting", { pendingApproval: "Edit file?" });
const reply = session("question", "waiting", { promptText: "Which file?" });
const mixed = group("api", running, approval, reply);
const groups = [
  group("empty"),
  group("build", thinking, session("compile", "tool"), session("failed", "error")),
  mixed,
  group("review", session("completed", "done")),
  group("web", session("input", "waiting")),
  group("terminal", session("shell", undefined, { status: "busy" })),
  group("finished", session("seen", "done", { doneSeen: true }), session("stale", "waiting", { status: "exited" })),
  group("deploy", session("working", "thinking")),
];
const { rows, idle, orderedIds, waitingCount } = spaceNavigationLayout(groups, false);
check("priority buckets are stable, and a mixed Space appears only once",
  orderedIds, ["api", "web", "build", "deploy", "empty", "review", "terminal", "finished"]);
check("waiting count is per session and excludes stale exited prompts", waitingCount, 3);
check("only waiting sessions get quick actions; idle stays collapsed",
  rows.map((row) => row.key),
  ["space:api", "session:permission", "session:question", "space:web", "session:input", "space:build", "space:deploy", "idle"]);
check("thinking and tool count as running; error badges survive grouping",
  rows.flatMap((row) => row.kind === "space" ? [[row.space.busy, row.space.error]] : []),
  [[1, false], [0, false], [2, true], [1, false]]);
check("idle includes active shells and unseen review retains its hint",
  idle.map(({ id, done }) => [id, done]), [["empty", false], ["review", true], ["terminal", false], ["finished", false]]);
check("expanding idle reveals each idle Space in existing order",
  spaceNavigationLayout(groups, true).rows.slice(-4).map((row) => row.key),
  ["space:empty", "space:review", "space:terminal", "space:finished"]);
check("adjacent Space follows visual order, including collapsed idle", adjacentSpace(orderedIds, "deploy"), "empty");
check("last Space falls back to previous", adjacentSpace(orderedIds, "finished"), "terminal");

const previous = (index: number) => ({ row: rows[index], index });
const next = spaceNavigationLayout([group("web", session("input", "waiting")), group("api", running)], false);
check("resolving final prompt moves the Space into running", next.rows.map((row) => row.key),
  ["space:web", "session:input", "space:api"]);
check("focused Space follows status changes", resolveSpaceFocus(next.rows, previous(0))?.key, "space:api");
check("focused prompt follows its session across movement", resolveSpaceFocus(next.rows, previous(4))?.key, "session:input");
check("vanished prompt returns focus to its Space", resolveSpaceFocus(next.rows, previous(1))?.key, "space:api");
check("missing Space chooses nearest remaining action", resolveSpaceFocus(next.rows, previous(6))?.key, "space:api");
const collapsed = spaceNavigationLayout([group("api")], false);
check("last prompt disappearing into collapsed idle leaves an operable toggle",
  resolveSpaceFocus(collapsed.rows, previous(1))?.key, "idle");
check("default focus enters first action", resolveSpaceFocus(rows, null)?.key, "space:api");
check("no rows tolerate missing focus", resolveSpaceFocus([], previous(0)), undefined);

// 篩選「只看需要處理的」：只留 waiting／error／未讀 done 的 Space。
{
  const attention = spaceNavigationLayout(groups, false, true);
  check("attention-only keeps waiting Spaces first, then error / unseen-done Spaces",
    attention.orderedIds, ["api", "web", "build", "review"]);
  check("attention-only drops the idle toggle and labels the alerts block",
    attention.rows.map((row) => row.kind === "space" ? `${row.key}:${row.heading ?? ""}` : row.key),
    ["space:api:waiting", "session:permission", "session:question", "space:web:",
      "session:input", "space:build:alerts", "space:review:"]);
  check("attention-only has no idle bucket", attention.idle, []);
}
