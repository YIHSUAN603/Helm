// 側欄 session 區段（釘選區＋agent 分類）、篩選與封存分區的純函式測試。
// 執行：node --experimental-strip-types tests/session-list-sections.test.ts
import assert from "node:assert/strict";
import {
  archivedInWorkspace,
  attentionSections,
  normalizeSessionFilter,
  PINNED_SECTION_KEY,
  sectionOf,
  sectionOrderIds,
  sessionListSections,
  siblingAncestor,
  siblingRows,
  type SectionSession,
} from "../src/store/sessionListSections.ts";
import { moveSessionOrder, beforeIdAt, stepInsertIndex, type OrderRow } from "../src/store/sidebarOrder.ts";
import { splitRunIds } from "../src/store/workspaceGroups.ts";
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

// ---- 待處理：跨 Space，依狀態分段，段內維持側欄順序 ----
{
  const groups = [
    { workspace: { name: "A" }, sessions: [
      row("a-idle"),
      row("a-busy", { agentState: "thinking" }),
      row("a-done", { agentState: "done" }),
      row("a-seen", { agentState: "done", doneSeen: true }),
      row("a-wait", { agentState: "waiting" }),
      row("a-wait-pinned", { agentState: "waiting", pinned: true }),
    ] },
    { workspace: { name: "B" }, sessions: [
      row("b-err", { agentState: "error" }),
      row("b-wait", { agentState: "waiting" }),
    ] },
  ];
  const result = attentionSections(groups, solo);
  check("等待 → 錯誤 → 未讀完成；看過的 done 與執行中不列入",
    result.map(({ state, rows }) => [state, rows.map((r) => r.session.id)]), [
      ["waiting", ["a-wait-pinned", "a-wait", "b-wait"]],
      ["error", ["b-err"]],
      ["done", ["a-done"]],
    ]);
  check("每列帶所屬 Space 名稱", result[0].rows.map((r) => r.spaceName), ["A", "A", "B"]);
  check("kept 的列留在指定的段，不論現在的狀態",
    attentionSections(groups, solo, new Map([["a-busy", "waiting"], ["a-seen", "done"]] as const))
      .map(({ state, rows }) => [state, rows.map((r) => r.session.id)]), [
      ["waiting", ["a-wait-pinned", "a-busy", "a-wait", "b-wait"]],
      ["error", ["b-err"]],
      ["done", ["a-done", "a-seen"]],
    ]);
  const split = [{ workspace: { name: "A" }, sessions: [
    row("p", { pinned: true }), row("q", { agentState: "waiting" }), row("r", { agentState: "waiting" }),
  ] }];
  check("釘選以分割群組為單位，和一般清單一致",
    attentionSections(split, (id) => (id === "r" ? null : "g"))[0].rows.map((x) => [x.session.id, x.pinned]),
    [["q", true], ["r", false]]);
  check("沒有待處理 → 沒有區段", attentionSections([{ workspace: { name: "A" }, sessions: [row("a")] }], solo), []);

  for (const agentState of [undefined, "thinking", "tool", "waiting", "error", "done"] as (AgentState | undefined)[]) {
    const fleet = fleetStateOfSession({ agentState });
    const listed = attentionSections([{ workspace: { name: "A" }, sessions: [row("x", { agentState })] }], solo);
    check(`${agentState ?? "none"} 與 fleet 分類一致`, listed.map((x) => x.state), fleet && fleet !== "busy" ? [fleet] : []);
  }
}

// ---- 巢狀：helm-ctl 開出的 session 接在開它的 session 下方 ----
{
  const opened = (...pairs: [string, string][]) => new Map(pairs);
  const grouped = (...ids: string[]) => (id: string) => (ids.includes(id) ? "g" : null);
  /** 每列：[id, depth, openerId, scope]。 */
  const nested = (sections: ReturnType<typeof sessionListSections>) =>
    sections.map((s) => [s.key, s.rows.map((r) => [r.session.id, r.depth, r.openerId, r.scope])]);

  check("多層巢狀：深度優先，同層維持清單順序",
    nested(sessionListSections([row("a"), row("b"), row("a1"), row("a2"), row("a1x")], solo,
      opened(["a1", "a"], ["a2", "a"], ["a1x", "a1"]))),
    [["shell", [["a", 0, null, null], ["a1", 1, "a", "a"], ["a1x", 2, "a1", "a1"], ["a2", 1, "a", "a"], ["b", 0, null, null]]]]);

  check("中間的 session 已關閉 → 掛到再上一層",
    nested(sessionListSections([row("a"), row("b"), row("c")], solo, opened(["closed", "a"], ["c", "closed"]))),
    [["shell", [["a", 0, null, null], ["c", 1, "a", "a"], ["b", 0, null, null]]]]);

  check("開它的 session 在其他 Space → 最上層",
    nested(sessionListSections([row("a"), row("c")], solo, opened(["c", "elsewhere"]))),
    [["shell", [["a", 0, null, null], ["c", 0, null, null]]]]);

  check("agent 不同的 worker 離開自己的分類，空掉的分類不出現",
    keys(sessionListSections([row("o", { activeAgentId: "claude" }), row("s"), row("w", { activeAgentId: "codex" })], solo,
      opened(["w", "o"]))),
    [["shell", ["s"]], ["agent:claude", ["o", "w"]]]);

  check("分割群組整塊巢狀，以第一個成員的開啟者為準",
    nested(sessionListSections([row("a"), row("b"), row("w1"), row("w2", { activeAgentId: "codex" })], grouped("w1", "w2"),
      opened(["w1", "a"], ["w2", "b"]))),
    [["shell", [["a", 0, null, null], ["w1", 1, "a", "a"], ["w2", 1, "a", "a"], ["b", 0, null, null]]]]);

  check("開啟者在同一個群組內 → 略過，往上找群組外的",
    nested(sessionListSections([row("a"), row("w2"), row("w1")], grouped("w1", "w2"), opened(["w2", "w1"], ["w1", "a"]))),
    [["shell", [["a", 0, null, null], ["w2", 1, "a", "a"], ["w1", 1, "a", "a"]]]]);

  check("上層群組跨分類時，接在開啟者所在分類的區塊之後",
    nested(sessionListSections(
      [row("g1"), row("g2", { activeAgentId: "claude" }), row("g3", { activeAgentId: "claude" }), row("w3"), row("w1"), row("w2")],
      grouped("g1", "g2", "g3"), opened(["w1", "g1"], ["w3", "g3"], ["w2", "g2"]))),
    [
      ["shell", [["g1", 0, null, null], ["w1", 1, "g1", "g1"]]],
      ["agent:claude", [["g2", 0, null, null], ["g3", 0, null, null], ["w3", 1, "g3", "g2"], ["w2", 1, "g2", "g2"]]],
    ]);

  // w 分割了主控 o 的 pane 開出 n，而 n 排在群組第一個：群組 ↔ w 成環。
  const cyclic = opened(["w", "o"], ["n", "w"], ["w1", "w"]);
  check("run 之間成環 → 清單中最前面的當最上層",
    nested(sessionListSections([row("n"), row("o"), row("w"), row("w1")], grouped("n", "o"), cyclic)),
    [["shell", [["n", 0, null, null], ["o", 0, null, null], ["w", 1, "o", "n"], ["w1", 2, "w", "w"]]]]);
  check("掛在環上的 run 排在最前面，也不會變成最上層",
    sectionOrderIds(sessionListSections([row("w1"), row("w"), row("n"), row("o")], grouped("n", "o"), cyclic)),
    ["w", "w1", "n", "o"]);
  check("spawnedBy 本身成環也不會卡死或遺失 session",
    sectionOrderIds(sessionListSections([row("a"), row("b"), row("c")], solo,
      opened(["a", "b"], ["b", "a"], ["c", "x"], ["x", "y"], ["y", "x"]))),
    ["a", "b", "c"]);

  check("釘選的 worker 是釘選區的最上層，未釘選的子孫跟著它",
    nested(sessionListSections([row("a"), row("w", { pinned: true }), row("w1", { activeAgentId: "codex" })], solo,
      opened(["w", "a"], ["w1", "w"]))),
    [[PINNED_SECTION_KEY, [["w", 0, null, null], ["w1", 1, "w", "w"]]], ["shell", [["a", 0, null, null]]]]);

  const waiting = { agentState: "waiting" } as const;
  check("待處理清單沿用巢狀順序，pinned 只給真正釘選的",
    attentionSections(
      [{ workspace: { name: "A" }, sessions: [row("a", waiting), row("p", { ...waiting, pinned: true }), row("b", waiting), row("p1", waiting), row("a1", waiting)] }],
      solo, undefined, opened(["p1", "p"], ["a1", "a"]),
    )[0].rows.map((r) => [r.session.id, r.pinned]),
    [["p", true], ["p1", false], ["a", false], ["a1", false], ["b", false]]);

  /** 和 moveSessionInSidebar → reorderSession 相同的一步；到頭尾回 null。 */
  const step = (
    sessions: Row[], ids: string[], delta: 1 | -1, map: Map<string, string>,
    groupOf: (id: string) => string | null = solo,
  ) => {
    const rows = siblingRows(sectionOf(sessionListSections(sessions, groupOf, map), ids[0])!, ids[0]);
    const at = stepInsertIndex(rows, rows.findIndex((r) => r.id === ids[0]), delta);
    if (at === null) return null;
    const beforeId = beforeIdAt(rows, at);
    const anchorId = beforeId === null ? null : splitRunIds(sessions, beforeId, groupOf)[0];
    const moved = moveSessionOrder(sessions, ids, "ws", anchorId);
    return sectionOrderIds(sessionListSections(moved, groupOf, map));
  };
  // 全域 [g1, b, g2, w]，只有 g1 是 Claude：shell 區段顯示 [g2, b, w]。
  const mixed = [row("g1", { activeAgentId: "claude" }), row("b"), row("g2"), row("w")];
  check("越過群組在本分類的非首位成員：b 上移到 g2 之前",
    step(mixed, ["b"], -1, new Map(), grouped("g1", "g2")), ["b", "g2", "w", "g1"]);
  const tree = [row("a"), row("b"), row("a1"), row("b1"), row("a2"), row("c")];
  const map = opened(["a1", "a"], ["a2", "a"], ["b1", "b"]);
  check("上層下移：越過下一個同層與它的子樹，自己的 worker 跟著走",
    step(tree, ["a"], 1, map), ["b", "b1", "a", "a1", "a2", "c"]);
  check("上層上移", step(tree, ["c"], -1, map), ["a", "a1", "a2", "c", "b", "b1"]);
  check("worker 只在同層之間移動", step(tree, ["a1"], 1, map), ["a", "a2", "a1", "b", "b1", "c"]);
  check("worker 到同層頭尾就夾住", [step(tree, ["a1"], -1, map), step(tree, ["a2"], 1, map)], [null, null]);
  check("巢狀的分割群組整塊移動",
    step(tree, ["a1", "a2"], 1, opened(["a1", "a"], ["a2", "a"], ["b1", "a"]), grouped("a1", "a2")),
    ["a", "b1", "a1", "a2", "b", "c"]);

  const section = sessionListSections(
    [row("a"), row("w1"), row("w2"), row("x"), row("b")], grouped("w1", "w2"), opened(["w1", "a"], ["x", "w2"]))[0];
  check("siblingRows 帶群組 id", siblingRows(section, "w2"), [{ id: "w1", groupId: "g" }, { id: "w2", groupId: "g" }]);
  check("siblingRows：不在區段內 → 空", siblingRows(section, "nope"), []);
  check("siblingAncestor：本身就在該範圍", siblingAncestor(section, "w2", "a"), "w2");
  check("siblingAncestor：往上找到該範圍的區塊",
    [siblingAncestor(section, "x", "a"), siblingAncestor(section, "x", null)], ["w1", "a"]);
  check("siblingAncestor：沒有則 null",
    [siblingAncestor(section, "b", "a"), siblingAncestor(section, "a", "w1"), siblingAncestor(section, "nope", null)],
    [null, null, null]);

  const plain = [row("x"), row("g1", { activeAgentId: "claude" }), row("y", { activeAgentId: "codex" }), row("p", { pinned: true }), row("g2")];
  check("空的 spawnedBy：順序與區段不變，全部是最上層",
    nested(sessionListSections(plain, grouped("g1", "g2"), new Map())), [
      [PINNED_SECTION_KEY, [["p", 0, null, null]]],
      ["shell", [["x", 0, null, null], ["g2", 0, null, null]]],
      ["agent:claude", [["g1", 0, null, null]]],
      ["agent:codex", [["y", 0, null, null]]],
    ]);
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
