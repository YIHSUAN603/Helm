// 側欄 session 區段（釘選區＋agent 分類）、篩選與封存分區的純函式測試。
// 執行：node --experimental-strip-types tests/session-list-sections.test.ts
import assert from "node:assert/strict";
import {
  archivedInWorkspace,
  filterSections,
  needsAttention,
  normalizeSessionFilter,
  PINNED_SECTION_KEY,
  sectionOf,
  sectionOrderIds,
  sessionListSections,
  type SectionSession,
} from "../src/store/sessionListSections.ts";
import { moveSessionOrder, beforeIdAt, stepInsertIndex, type OrderRow } from "../src/store/sidebarOrder.ts";
import { fleetStateOfSession } from "../src/store/fleet.ts";
import type { AgentState } from "../src/agents/types.ts";

let passed = 0;
function check(name: string, actual: unknown, expected: unknown) {
  assert.deepEqual(actual, expected, `FAIL: ${name}`);
  passed++;
  console.log(`  ok - ${name}`);
}

interface Row extends SectionSession {
  workspaceId: string;
  agentState?: AgentState;
  doneSeen?: boolean;
}

function row(id: string, over: Partial<Row> = {}): Row {
  return { id, workspaceId: "ws", activeAgentId: null, ...over };
}

const solo = () => null;
const keys = (sections: ReturnType<typeof sessionListSections>) =>
  sections.map((s) => [s.key, s.rows.map((r) => r.session.id)]);

// ---- 釘選區在最上面 ----
{
  const sessions = [
    row("a"),
    row("b", { activeAgentId: "claude-code", agentLabel: "Claude Code" }),
    row("c", { pinned: true }),
    row("d", { pinned: true, activeAgentId: "claude-code" }),
    row("e"),
  ];
  const sections = sessionListSections(sessions, solo);
  check("釘選區在最前面，其餘依分類（shell 在前）", keys(sections), [
    [PINNED_SECTION_KEY, ["c", "d"]],
    ["shell", ["a", "e"]],
    ["agent:claude-code", ["b"]],
  ]);
  check("畫面順序就是區段順序", sectionOrderIds(sections), ["c", "d", "a", "e", "b"]);
  check("沒有釘選就沒有釘選區", sessionListSections([row("a"), row("b")], solo).map((s) => s.key), ["shell"]);
}

// ---- 分割群組：任一成員釘選即整塊釘選 ----
{
  const groupOf = (id: string) => (id === "g1" || id === "g2" ? "group" : null);
  const sessions = [row("x"), row("g1"), row("y"), row("g2", { pinned: true, activeAgentId: "codex" })];
  const sections = sessionListSections(sessions, groupOf);
  check("群組整塊進釘選區，成員維持相鄰", keys(sections), [
    [PINNED_SECTION_KEY, ["g1", "g2"]],
    ["shell", ["x", "y"]],
  ]);
  check(
    "群組連接線位置照常（first / last）",
    sections[0].rows.map((r) => r.cluster.position),
    ["first", "last"],
  );
}

// ---- 區段內排序：區段尾端用 null（workspace 最後面）才正確 ----
{
  // 全域順序 A(shell) B(claude) C(shell)：把 A 移到 shell 區段尾端。
  const sessions = [row("A"), row("B", { activeAgentId: "claude" }), row("C")];
  const section = sectionOf(sessionListSections(sessions, solo), "A")!;
  const rows: OrderRow[] = section.rows.map((r) => ({ id: r.session.id, groupId: r.cluster.groupId }));
  const at = stepInsertIndex(rows, 0, 1);
  check("往下一格 → 區段尾端", at, 2);
  check("區段尾端 → beforeId null", beforeIdAt(rows, at!), null);
  const moved = moveSessionOrder(sessions, ["A"], "ws", null);
  check("移動後 shell 區段順序正確", sectionOf(sessionListSections(moved, solo), "A")!.rows.map((r) => r.session.id), ["C", "A"]);
  // 反例：若誤用「下一個區段的第一列」當 beforeId，A 會插在 B 前面，shell 區段順序不變。
  const wrong = moveSessionOrder(sessions, ["A"], "ws", "B");
  check("誤用下一區段第一列會排錯（證明需要 null）", sectionOf(sessionListSections(wrong, solo), "A")!.rows.map((r) => r.session.id), ["A", "C"]);
}

// ---- 釘選區內排序 ----
{
  const sessions = [row("p1", { pinned: true }), row("u"), row("p2", { pinned: true })];
  const pinned = sectionOf(sessionListSections(sessions, solo), "p2")!;
  const rows: OrderRow[] = pinned.rows.map((r) => ({ id: r.session.id, groupId: r.cluster.groupId }));
  const at = stepInsertIndex(rows, 1, -1)!;
  const moved = moveSessionOrder(sessions, ["p2"], "ws", beforeIdAt(rows, at));
  check("釘選區內上移", sectionOf(sessionListSections(moved, solo), "p2")!.rows.map((r) => r.session.id), ["p2", "p1"]);
  check("未釘選的列不受影響", sectionOrderIds(sessionListSections(moved, solo)), ["p2", "p1", "u"]);
}

// ---- 篩選「需要處理」與 fleet 規則一致 ----
{
  const states: [AgentState | undefined, boolean | undefined][] = [
    [undefined, undefined],
    ["thinking", undefined],
    ["tool", undefined],
    ["waiting", undefined],
    ["error", undefined],
    ["done", false],
    ["done", true],
  ];
  for (const [agentState, doneSeen] of states) {
    const fleet = fleetStateOfSession({ agentState, doneSeen });
    check(
      `needsAttention(${agentState ?? "none"}${doneSeen ? ", seen" : ""}) 與 fleet 一致`,
      needsAttention({ agentState, doneSeen }),
      fleet === "waiting" || fleet === "error" || fleet === "done",
    );
  }
  check("看過的 done 不算待處理", needsAttention({ agentState: "done", doneSeen: true }), false);

  const sessions = [
    row("pinned-idle", { pinned: true }),
    row("pinned-wait", { pinned: true, agentState: "waiting" }),
    row("busy", { agentState: "thinking" }),
    row("err", { agentState: "error" }),
  ];
  const filtered = filterSections(sessionListSections(sessions, solo), needsAttention);
  check("篩選後只留需要處理的列，空區段被拿掉", keys(filtered), [
    [PINNED_SECTION_KEY, ["pinned-wait"]],
    ["shell", ["err"]],
  ]);
  check("全部被篩掉 → 沒有區段", filterSections(sessionListSections([row("a")], solo), needsAttention), []);
}

// ---- 篩選值 ----
check("合法篩選值原樣保留", normalizeSessionFilter("attention"), "attention");
check("未知值退回 all", normalizeSessionFilter("bogus"), "all");
check("null（沒存過）退回 all", normalizeSessionFilter(null), "all");

// ---- 封存依 Space 分區，Space 不在了歸預設 ----
{
  const archived = [
    { id: "1", workspaceId: "ws" },
    { id: "2", workspaceId: "gone" },
    { id: "3", workspaceId: "default" },
    { id: "4", workspaceId: "ws" },
  ];
  const known = ["default", "ws"];
  check("目前 Space 的封存項目（保持順序）", archivedInWorkspace(archived, "ws", known, "default").map((a) => a.id), ["1", "4"]);
  check("Space 已刪除的項目歸預設", archivedInWorkspace(archived, "default", known, "default").map((a) => a.id), ["2", "3"]);
}

console.log(`\nsession-list-sections: ${passed} checks passed`);
