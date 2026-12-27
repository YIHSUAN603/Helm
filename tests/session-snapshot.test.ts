// session 快照純函式測試（不需 GUI / Tauri）。
// 執行：node --experimental-strip-types tests/session-snapshot.test.ts
import assert from "node:assert";
import {
  SNAPSHOT_VERSION,
  normalizeSnapshot,
  projectSnapshot,
  reconcileSnapshot,
  sessionsPersistEqual,
  snapshotFieldsEqual,
  toArchivedSession,
  addArchived,
  ARCHIVE_CAP,
  type ProjectableSession,
  type SessionSnapshot,
  type SnapshotArchivedSession,
} from "../src/store/sessionSnapshotSchema.ts";
import {
  collectSessionIds,
  leaf,
  leafCount,
  splitLeaf,
  type LayoutNode,
} from "../src/store/layoutTree.ts";

let passed = 0;
function check(name: string, cond: boolean) {
  assert.ok(cond, `FAIL: ${name}`);
  passed++;
  console.log(`  ok - ${name}`);
}

function deep(a: unknown, b: unknown): boolean {
  try {
    assert.deepStrictEqual(a, b);
    return true;
  } catch {
    return false;
  }
}

function sess(id: string, over: Partial<ProjectableSession> = {}): ProjectableSession {
  return {
    id,
    title: `Session ${id}`,
    status: "idle",
    createdAt: 1000,
    workspaceId: "default",
    agentId: null,
    ...over,
  };
}

const savedAcp = sess("acp", {
  kind: "acp",
  acp: { command: "adapter", args: ["--acp"], env: { MODE: "test" }, sessionId: "upstream" },
});
const savedPty = sess("pty");
const mixed = projectSnapshot({ sessions: [savedAcp, savedPty], trees: {}, activeId: "acp", savedAt: 1 });
const normalizedMixed = normalizeSnapshot(JSON.parse(JSON.stringify(mixed)));
check("ACP launch spec and session ID round-trip", deep(normalizedMixed?.sessions[0]?.acp, savedAcp.acp));
const savedSharedAcp = sess("shared", {
  ...savedAcp,
  id: "shared",
  env: { INHERITED: "recipe", MODE: "recipe" },
  acp: { ...savedAcp.acp!, env: { INHERITED: "recipe", MODE: "agent" } },
  acpConversation: {
    activeKey: "b", revision: 1,
    history: [{ revision: 1, kind: "agent", text: "Prior reply", agent: "Agent A", peerKey: "a" }],
    peers: [{ key: "a", sessionId: "session-a", seenRevision: 1 }],
  },
});
const sharedSnapshot = projectSnapshot({ sessions: [savedSharedAcp], trees: {}, activeId: "shared", savedAt: 1 });
const normalizedShared = normalizeSnapshot(JSON.parse(JSON.stringify(sharedSnapshot)))?.sessions[0];
check("ACP conversation history and peer session IDs round-trip", deep(normalizedShared?.acpConversation, savedSharedAcp.acpConversation));
check("shared ACP writes each recipe env value once and preserves agent overrides", deep(normalizedShared?.acp?.env, { MODE: "agent" }));
check("new ACP conversation state is persisted independently of other session fields", !snapshotFieldsEqual(savedSharedAcp, {
  ...savedSharedAcp, acpConversation: undefined,
}));

check("ACP kind round-trips and old panes omit kind", normalizedMixed?.sessions[0]?.kind === "acp" && normalizedMixed.sessions[1]?.kind === undefined);
check("invalid ACP spec never restores as a shell", normalizeSnapshot({
  ...mixed, sessions: [{ ...mixed.sessions[0], acp: { command: "adapter", args: [1] } }],
})?.sessions.length === 0);
check("changing the ACP session ID schedules persistence", !snapshotFieldsEqual(savedAcp, {
  ...savedAcp, acp: { ...savedAcp.acp!, sessionId: "new-upstream" },
}));

/** 由 leaf session id 依序組出一棵 row split 樹（左結合）。 */
function treeOf(ids: string[]): LayoutNode {
  let root: LayoutNode = leaf(ids[0]);
  for (const id of ids.slice(1)) {
    const target = collectLeaves(root)[0];
    root = splitLeaf(root, target, "row", id);
  }
  return root;
}
function collectLeaves(root: LayoutNode): string[] {
  return root.type === "leaf"
    ? [root.id]
    : [...collectLeaves(root.a), ...collectLeaves(root.b)];
}

/** 存進磁碟再讀回來（同時驗證整份快照確實可 JSON 序列化）。 */
function roundTrip(snap: SessionSnapshot): SessionSnapshot | null {
  return normalizeSnapshot(JSON.parse(JSON.stringify(snap)));
}

// ---------------------------------------------------------------- round-trip
{
  const trees = { g1: treeOf(["s1", "s2"]) };
  const snap = projectSnapshot({
    sessions: [
      sess("s1", {
        cwd: "/repo",
        titleLocked: true,
        agentId: "claude-code",
        agentLabel: "Claude Code",
        launchCommand: "claude",
        agentSessionIds: ["a1", "a2"],
        transcriptPath: "/t.jsonl",
      }),
      sess("s2"),
    ],
    trees,
    activeId: "s2",
    savedAt: 42,
    appVersion: "0.15.1",
  });
  const back = roundTrip(snap);
  check("round-trip 完全等值", deep(back, snap));
  check("round-trip 保留 version", back?.version === SNAPSHOT_VERSION);
  check("round-trip 保留 activeId", back?.activeId === "s2");
  check("round-trip 保留 sidebar/zoom UI 狀態", back?.sidebarHidden === false && back.zoomedId === null);
  check(
    "round-trip 保留 agentSessionIds",
    deep(back?.sessions[0].agentSessionIds, ["a1", "a2"]),
  );
  check("round-trip 保留 titleLocked", back?.sessions[0].titleLocked === true);
  check("round-trip 保留分割樹", deep(back?.groups, snap.groups));
}

// The last workspace view survives even when it contains no sessions; invalid
// workspace ids and zooms that are not the active grouped pane are discarded.
{
  const empty = projectSnapshot({ sessions: [], trees: {}, activeId: null, emptyWorkspaceId: "ws-a", sidebarHidden: true, savedAt: 0 });
  const restoredEmpty = reconcileSnapshot(roundTrip(empty)!, ["default", "ws-a"]);
  check("empty workspace view is restored", restoredEmpty.activeId === null && restoredEmpty.emptyWorkspaceId === "ws-a");
  check("sidebar hidden state is restored", restoredEmpty.sidebarHidden);
  check("removed empty workspace is rejected", reconcileSnapshot(roundTrip(empty)!, ["default"]).emptyWorkspaceId === null);
  const emptyWhileOthersRun = projectSnapshot({ sessions: [sess("other", { workspaceId: "default" })], trees: {}, activeId: null, emptyWorkspaceId: "ws-a", savedAt: 0 });
  const preserved = reconcileSnapshot(roundTrip(emptyWhileOthersRun)!, ["default", "ws-a"]);
  check("empty workspace selection survives sessions elsewhere", preserved.activeId === null && preserved.emptyWorkspaceId === "ws-a");
  const occupied = projectSnapshot({ sessions: [sess("in-target", { workspaceId: "ws-a" })], trees: {}, activeId: null, emptyWorkspaceId: "ws-a", savedAt: 0 });
  const repairedOccupied = reconcileSnapshot(roundTrip(occupied)!, ["default", "ws-a"]);
  check("workspace containing sessions is not treated as empty", repairedOccupied.emptyWorkspaceId === null && repairedOccupied.activeId === "in-target");
  const grouped = projectSnapshot({ sessions: [sess("a"), sess("b")], trees: { g: treeOf(["a", "b"]) }, activeId: "a", zoomedId: "b", savedAt: 0 });
  check("zoom is rejected unless it targets active session", reconcileSnapshot(roundTrip(grouped)!, ["default"]).zoomedId === null);
  const legacy = normalizeSnapshot({ version: SNAPSHOT_VERSION, sessions: [], activeId: null });
  check("legacy snapshots default UI fields", legacy?.sidebarHidden === undefined && legacy?.zoomedId === undefined);
}

// 預設 Space 已被刪除：孤兒歸到第一個既有 Space，選取也不可指向它。
{
  const orphan = projectSnapshot({ sessions: [sess("o", { workspaceId: "default" })], trees: {}, activeId: "o", savedAt: 0 });
  const rehomed = reconcileSnapshot(roundTrip(orphan)!, ["ws-b", "ws-a"]);
  check("orphaned session moves to the first known space", rehomed.sessions[0].workspaceId === "ws-b");
  const gone = projectSnapshot({ sessions: [], trees: {}, activeId: null, emptyWorkspaceId: "default", savedAt: 0 });
  check("deleted default is not kept as the empty selection", reconcileSnapshot(roundTrip(gone)!, ["ws-a"]).emptyWorkspaceId === null);
}

// ----------------------------------------------------- 模擬一次完整的重啟
// 存檔 → JSON → 讀回 → 收斂，佈局與歸屬都應該原封不動地重建出來。
{
  const t1 = treeOf(["s1", "s2", "s3"]);
  const t2 = treeOf(["s4", "s5"]);
  const before = projectSnapshot({
    sessions: [
      sess("s1", { workspaceId: "ws-a", cwd: "/a", agentId: "claude-code" }),
      sess("s2", { workspaceId: "ws-a", cwd: "/a" }),
      sess("s3", { workspaceId: "ws-a", cwd: "/a" }),
      sess("s4", { workspaceId: "ws-b" }),
      sess("s5", { workspaceId: "ws-b" }),
      sess("s6", { workspaceId: "ws-b" }), // 未分組
    ],
    trees: { g1: t1, g2: t2 },
    activeId: "s4",
    savedAt: 7,
  });
  const r = reconcileSnapshot(roundTrip(before)!, ["default", "ws-a", "ws-b"]);
  check("重啟：session 一筆不少", r.sessions.length === 6);
  check("重啟：id 一個都沒重新產生", deep(r.sessions.map((s) => s.id), ["s1", "s2", "s3", "s4", "s5", "s6"]));
  check("重啟：沒有任何修復記錄", r.repairs.length === 0);
  check("重啟：兩個群組都回來了", r.groups.length === 2);
  check("重啟：第一組成員與順序不變", deep(collectSessionIds(r.groups[0]), collectSessionIds(t1)));
  check("重啟：第二組成員與順序不變", deep(collectSessionIds(r.groups[1]), collectSessionIds(t2)));
  check("重啟：未分組的 s6 不在任何群組", !r.groups.some((g) => collectSessionIds(g).includes("s6")));
  check("重啟：activeId 沿用", r.activeId === "s4");
  check("重啟：cwd 保留", r.sessions[0].cwd === "/a");
  check("重啟：agent 身分保留", r.sessions[0].agentId === "claude-code");
}

// ------------------------------------------------------------- recipe env
// env 與 launchCommand 的不對稱是本檔案分界的具體案例：env 是被動的環境，
// 還原時必須原樣帶回（否則新 PTY 跑在不同環境）；command 會自己執行，所以
// 只存成 lastLaunchCommand、不寫回。
{
  const before = projectSnapshot({
    sessions: [
      sess("s1", {
        cwd: "/repo",
        env: { NODE_ENV: "development", ANTHROPIC_API_KEY: "sk-test" },
        launchCommand: "claude",
      }),
    ],
    trees: {},
    activeId: "s1",
    savedAt: 0,
  });
  const back = roundTrip(before);
  const restored = back?.sessions[0];
  check("env 寫進快照並完整讀回", restored?.env?.NODE_ENV === "development");
  check("env 的每一項都在", restored?.env?.ANTHROPIC_API_KEY === "sk-test");
  check(
    "env 存在快照，launchCommand 則變成 lastLaunchCommand（不會被寫回去自動執行）",
    restored?.lastLaunchCommand === "claude" && !("launchCommand" in (restored ?? {})),
  );

  // 空 env 不該在檔案裡留下 `"env": {}` —— 讀回來會變成「設定過但沒東西」。
  const empty = projectSnapshot({
    sessions: [sess("s2", { env: {} })],
    trees: {},
    activeId: "s2",
    savedAt: 0,
  });
  check("空 env 不寫進快照", !("env" in (empty.sessions[0] as Record<string, unknown>)));

  // 壞掉的 env 只損失那一項，不該讓整個 pane（連同 cwd / 標題 / agent 身分）消失。
  const dirty = normalizeSnapshot({
    version: before.version,
    savedAt: 0,
    activeId: "s1",
    sessions: [
      {
        id: "s1",
        title: "S",
        status: "idle",
        createdAt: 1,
        workspaceId: "default",
        agentId: null,
        env: { GOOD: "1", BAD: 5 },
      },
    ],
    groups: [],
  });
  check("env 有壞項時 session 仍然保住", dirty?.sessions.length === 1);
  check("壞掉的 env 項被丟掉，好的留下", dirty?.sessions[0].env?.GOOD === "1");
  check("非字串的 env 值不會混進來", dirty?.sessions[0].env?.BAD === undefined);
}

// ------------------------------------------------- 丟棄非持久化欄位 / node id
{
  // 刻意用 as 塞進執行期欄位：投影是「逐欄挑選」而非 spread，所以應該一個都不留。
  const runtime = {
    ...sess("s1", { launchCommand: "claude" }),
    cost: 1.23,
    tokensIn: 100,
    tokensOut: 200,
    contextLeftPercent: 42,
    changedFiles: [{ path: "a.ts", source: "hook" }],
    agentState: "waiting",
    pendingApproval: "Bash: rm -rf /",
    pendingPrompt: { kind: "plan", text: "plan?" },
    stalled: true,
    restored: true,
  } as ProjectableSession;
  const snap = projectSnapshot({
    sessions: [runtime],
    trees: {},
    activeId: "s1",
    savedAt: 0,
  });
  const raw = JSON.parse(JSON.stringify(snap.sessions[0])) as Record<string, unknown>;
  const dropped = [
    "cost",
    "tokensIn",
    "tokensOut",
    "contextLeftPercent",
    "changedFiles",
    "agentState",
    "pendingApproval",
    "pendingPrompt",
  ];
  check(
    "非持久化欄位一個都不寫進快照",
    dropped.every((k) => !(k in raw)),
  );
  check("restored 不寫進快照", !("restored" in raw));
  check("stalled 不寫進快照", !("stalled" in raw));
  check("launchCommand 改名為 lastLaunchCommand", raw.lastLaunchCommand === "claude");
  check("快照沒有 launchCommand 欄位", !("launchCommand" in raw));
}

{
  const snap = projectSnapshot({
    sessions: [sess("s1"), sess("s2")],
    trees: { g1: treeOf(["s1", "s2"]) },
    activeId: "s1",
    savedAt: 0,
  });
  const split = JSON.parse(JSON.stringify(snap.groups[0])) as Record<string, unknown>;
  check("群組節點不含 node id", !("id" in split));
  check(
    "群組葉節點不含 node id",
    !("id" in (split.a as Record<string, unknown>)) &&
      !("id" in (split.b as Record<string, unknown>)),
  );
  check("groups 是陣列（不含 group id）", Array.isArray(snap.groups));
}

// lastLaunchCommand 的接續：還原出來的 session 沒有 launchCommand，靠 carried 表。
{
  const snap = projectSnapshot({
    sessions: [sess("s1")],
    trees: {},
    activeId: "s1",
    savedAt: 0,
    carriedLaunchCommands: { s1: "claude --resume" },
  });
  check("carriedLaunchCommands 接住上次的指令", snap.sessions[0].lastLaunchCommand === "claude --resume");
}
{
  const snap = projectSnapshot({
    sessions: [sess("s1", { launchCommand: "codex" })],
    trees: {},
    activeId: "s1",
    savedAt: 0,
    carriedLaunchCommands: { s1: "claude" },
  });
  check("現行 launchCommand 優先於 carried", snap.sessions[0].lastLaunchCommand === "codex");
}
// 但還原出來的 pane 相反：它的 launchCommand 可能是「自動接續」合成出來的接續
// 指令，若讓它勝出，每次重啟都會把原始指令再往外推一層
//（claude → claude --resume X → …），最後連 relaunch 都變成拿過期 id 去接續。
{
  const snap = projectSnapshot({
    sessions: [sess("s1", { launchCommand: "claude --resume abc", restored: true })],
    trees: {},
    activeId: "s1",
    savedAt: 0,
    carriedLaunchCommands: { s1: "claude" },
  });
  check(
    "還原的 pane：carried 優先（合成的接續指令不會取代原始指令）",
    snap.sessions[0].lastLaunchCommand === "claude",
  );
}
{
  const snap = projectSnapshot({
    sessions: [sess("s1", { launchCommand: "claude --resume abc", restored: true })],
    trees: {},
    activeId: "s1",
    savedAt: 0,
  });
  check(
    "還原的 pane 但沒有 carried（舊格式快照）→ 仍記下現值，不至於什麼都不存",
    snap.sessions[0].lastLaunchCommand === "claude --resume abc",
  );
}

// -------------------------------------------------------- agentRunning（決定還原時是否自動接續）
{
  const project = (over: Partial<ProjectableSession>) =>
    projectSnapshot({ sessions: [sess("s1", over)], trees: {}, activeId: "s1", savedAt: 0 }).sessions[0];
  check("agent 在跑 → 記下 agentRunning", project({ agentId: "claude-code", agentRunning: true }).agentRunning === true);
  check("agent 已退回 shell → 不記", !("agentRunning" in project({ agentId: "claude-code", agentRunning: false })));
  check("PTY 已死 → 不記", !("agentRunning" in project({ agentId: "claude-code", agentRunning: true, status: "exited" })));
  check("沒有 agent 身分 → 不記", !("agentRunning" in project({ agentRunning: true })));

  const base = { version: SNAPSHOT_VERSION, savedAt: 0, activeId: "s1", groups: [] };
  const read = (extra: Record<string, unknown>) =>
    normalizeSnapshot({ ...base, sessions: [{ ...sess("s1", { agentId: "codex" }), ...extra }] })?.sessions[0];
  check("讀回 agentRunning", read({ agentRunning: true })?.agentRunning === true);
  check("非 true 的 agentRunning 被忽略", !("agentRunning" in (read({ agentRunning: "yes" }) ?? {})));
  check(
    "agentRunning 改變 → 不等（要排寫檔）",
    !snapshotFieldsEqual(sess("s1", { agentId: "codex" }), sess("s1", { agentId: "codex", agentRunning: true })),
  );
}

// -------------------------------------------------------- 壞 JSON / 壞 root
{
  check("非物件 → null", normalizeSnapshot("nope") === null);
  check("null → null", normalizeSnapshot(null) === null);
  check("陣列 root → null", normalizeSnapshot([]) === null);
  check("空物件（無 version）→ null", normalizeSnapshot({}) === null);
  check(
    "sessions 不是陣列 → null",
    normalizeSnapshot({ version: SNAPSHOT_VERSION, sessions: "x" }) === null,
  );
  // 壞 JSON 由呼叫端 try/catch，這裡確認「解析得出來但是垃圾」也一樣被擋。
  let parsed: unknown = null;
  try {
    parsed = JSON.parse("{oops");
  } catch {
    parsed = "parse-failed";
  }
  check("壞 JSON 解析失敗（呼叫端冷啟動）", parsed === "parse-failed");
  check("解析成純量 → null", normalizeSnapshot(JSON.parse("123")) === null);
}

// ---------------------------------------------------------------- 版本不認得
{
  const good = projectSnapshot({
    sessions: [sess("s1")],
    trees: {},
    activeId: "s1",
    savedAt: 0,
  });
  check(
    "未知 version → 整份丟棄",
    normalizeSnapshot({ ...good, version: SNAPSHOT_VERSION + 1 }) === null,
  );
  check("舊 version → 整份丟棄", normalizeSnapshot({ ...good, version: 0 }) === null);
  check(
    "缺 version → 整份丟棄",
    normalizeSnapshot({ ...good, version: undefined }) === null,
  );
  check(
    "version 是字串 → 整份丟棄",
    normalizeSnapshot({ ...good, version: "1" }) === null,
  );
}

// ------------------------------------------- 不變量 #1：session 欄位 / 歸屬 / 狀態
{
  const raw = {
    version: SNAPSHOT_VERSION,
    savedAt: 1,
    activeId: "s1",
    sessions: [
      sess("s1"),
      { ...sess("s2"), title: 42 }, // 欄位型別錯
      { ...sess("s3"), agentId: undefined }, // agentId 必須是 string | null
      { id: "", title: "x", status: "idle", createdAt: 1, workspaceId: "d", agentId: null },
      "not-an-object",
      sess("s1"), // 重複 id
    ],
    groups: [],
  };
  const snap = normalizeSnapshot(raw)!;
  check("#1 壞掉的 session 丟該筆而非整批", snap.sessions.length === 1);
  check("#1 倖存的是好的那筆", snap.sessions[0].id === "s1");
}
{
  const snap: SessionSnapshot = {
    version: SNAPSHOT_VERSION,
    savedAt: 1,
    activeId: "s1",
    sessions: [
      { ...sess("s1", { workspaceId: "ws-deleted" }), status: "busy" },
      { ...sess("s2"), status: "exited" },
    ],
    groups: [],
  };
  const r = reconcileSnapshot(snap, ["default", "ws-2"]);
  check("#1 workspace 不存在 → 改回 default", r.sessions[0].workspaceId === "default");
  check("#1 存在的 workspace 沿用", r.sessions[1].workspaceId === "default");
  check(
    "#1 status 一律回 idle（PTY 是新的）",
    r.sessions.every((s) => s.status === "idle"),
  );
  check("#1 修復被記錄", r.repairs.some((x) => x.includes("ws-deleted")));
  check("#1 絕不丟 session", r.sessions.length === 2);
}
{
  // 同 id 的兩筆（normalize 已擋，reconcile 再擋一次，因為它也接得到手組的輸入）。
  const snap: SessionSnapshot = {
    version: SNAPSHOT_VERSION,
    savedAt: 1,
    activeId: "s1",
    sessions: [sess("s1") as never, sess("s1") as never],
    groups: [],
  };
  const r = reconcileSnapshot(snap, ["default"]);
  check("#1 重複 session id 只留一筆", r.sessions.length === 1);
}

// --------------------------------------------- 不變量 #2：節點形狀壞 → 丟整組
{
  const ok = projectSnapshot({
    sessions: [sess("s1"), sess("s2")],
    trees: { g1: treeOf(["s1", "s2"]) },
    activeId: "s1",
    savedAt: 0,
  }).groups[0];
  const raw = {
    version: SNAPSHOT_VERSION,
    savedAt: 1,
    activeId: "s1",
    sessions: [sess("s1"), sess("s2")],
    groups: [
      { type: "split", dir: "sideways", ratio: 0.5, a: { type: "leaf", sessionId: "x" }, b: { type: "leaf", sessionId: "y" } },
      { type: "split", dir: "row", ratio: 0.5, a: { type: "leaf" }, b: { type: "leaf", sessionId: "y" } },
      { type: "leaf", sessionId: 7 },
      "garbage",
      ok,
    ],
  };
  const snap = normalizeSnapshot(raw)!;
  check("#2 形狀壞的群組整組丟掉，好的留下", snap.groups.length === 1);
  check("#2 留下的是好的那組", deep(snap.groups[0], ok));
}
{
  // 群組被丟掉 → 其 session 仍在清單裡，只是退回獨立全螢幕（＝現行行為）。
  const snap: SessionSnapshot = {
    version: SNAPSHOT_VERSION,
    savedAt: 1,
    activeId: "s1",
    sessions: [sess("s1") as never, sess("s2") as never],
    groups: [],
  };
  const r = reconcileSnapshot(snap, ["default"]);
  check("#2 沒有群組時 session 全數保留", r.sessions.length === 2 && r.groups.length === 0);
}

// ----------------------------------------- 不變量 #3：leaf 指向不存在的 session
{
  const snap: SessionSnapshot = {
    version: SNAPSHOT_VERSION,
    savedAt: 1,
    activeId: "s1",
    sessions: [sess("s1") as never, sess("s2") as never, sess("s3") as never],
    groups: [
      { type: "split", dir: "row", ratio: 0.5, a: { type: "leaf", sessionId: "s1" }, b: {
        type: "split", dir: "column", ratio: 0.5,
        a: { type: "leaf", sessionId: "gone" },
        b: { type: "leaf", sessionId: "s2" },
      } },
    ],
  };
  const r = reconcileSnapshot(snap, ["default"]);
  check("#3 死掉的 leaf 被移除", deep(collectSessionIds(r.groups[0]).sort(), ["s1", "s2"]));
  check("#3 sibling 晉升後群組仍存在", r.groups.length === 1 && leafCount(r.groups[0]) === 2);
  check("#3 修復被記錄", r.repairs.some((x) => x.includes("gone")));
}

// ------------------------------------------------- 不變量 #4：sessionId 重複
{
  const snap: SessionSnapshot = {
    version: SNAPSHOT_VERSION,
    savedAt: 1,
    activeId: "s1",
    sessions: [sess("s1") as never, sess("s2") as never, sess("s3") as never, sess("s4") as never],
    groups: [
      { type: "split", dir: "row", ratio: 0.5, a: { type: "leaf", sessionId: "s1" }, b: { type: "leaf", sessionId: "s2" } },
      // s1 又出現一次（跨群組）→ 保留第一次出現，這組只剩 s3 + s4。
      { type: "split", dir: "row", ratio: 0.5, a: { type: "leaf", sessionId: "s1" }, b: {
        type: "split", dir: "row", ratio: 0.5,
        a: { type: "leaf", sessionId: "s3" },
        b: { type: "leaf", sessionId: "s4" },
      } },
    ],
  };
  const r = reconcileSnapshot(snap, ["default"]);
  check("#4 跨群組重複：第一組保留 s1", deep(collectSessionIds(r.groups[0]).sort(), ["s1", "s2"]));
  check("#4 跨群組重複：第二組移除 s1", deep(collectSessionIds(r.groups[1]).sort(), ["s3", "s4"]));
}
{
  const snap: SessionSnapshot = {
    version: SNAPSHOT_VERSION,
    savedAt: 1,
    activeId: "s1",
    sessions: [sess("s1") as never, sess("s2") as never],
    groups: [
      { type: "split", dir: "row", ratio: 0.5, a: { type: "leaf", sessionId: "s1" }, b: {
        type: "split", dir: "row", ratio: 0.5,
        a: { type: "leaf", sessionId: "s1" },
        b: { type: "leaf", sessionId: "s2" },
      } },
    ],
  };
  const r = reconcileSnapshot(snap, ["default"]);
  check(
    "#4 同群組重複：s1 只剩一片 leaf",
    deep(collectSessionIds(r.groups[0]).sort(), ["s1", "s2"]),
  );
  check("#4 同群組重複被記錄", r.repairs.some((x) => x.includes("twice in one group")));
}

// ---------------------------------------- 不變量 #5：群組混到別的 workspace
{
  const snap: SessionSnapshot = {
    version: SNAPSHOT_VERSION,
    savedAt: 1,
    activeId: "s1",
    sessions: [
      sess("s1", { workspaceId: "ws-a" }) as never,
      sess("s2", { workspaceId: "ws-a" }) as never,
      sess("s3", { workspaceId: "ws-b" }) as never,
    ],
    groups: [
      { type: "split", dir: "row", ratio: 0.5, a: { type: "leaf", sessionId: "s1" }, b: {
        type: "split", dir: "row", ratio: 0.5,
        a: { type: "leaf", sessionId: "s3" },
        b: { type: "leaf", sessionId: "s2" },
      } },
    ],
  };
  const r = reconcileSnapshot(snap, ["default", "ws-a", "ws-b"]);
  check(
    "#5 以第一個存活 leaf 的 workspace 為準，移除其他",
    deep(collectSessionIds(r.groups[0]).sort(), ["s1", "s2"]),
  );
  check("#5 被踢出的 session 仍在清單裡", r.sessions.some((s) => s.id === "s3"));
  check("#5 修復被記錄", r.repairs.some((x) => x.includes("workspace ws-a")));
}

// -------------------------------------------- 不變量 #6：收合後 <2 leaf 解散
{
  const snap: SessionSnapshot = {
    version: SNAPSHOT_VERSION,
    savedAt: 1,
    activeId: "s1",
    sessions: [sess("s1") as never],
    groups: [
      { type: "split", dir: "row", ratio: 0.5, a: { type: "leaf", sessionId: "s1" }, b: { type: "leaf", sessionId: "gone" } },
      { type: "leaf", sessionId: "s1" },
    ],
  };
  const r = reconcileSnapshot(snap, ["default"]);
  check("#6 收合到 1 leaf → 群組解散", r.groups.length === 0);
  check("#6 倖存的 session 沒被丟掉", r.sessions.length === 1 && r.sessions[0].id === "s1");
  check("#6 解散被記錄", r.repairs.some((x) => x.includes("group dissolved")));
}

// ------------------------------------------------------ 不變量 #7：activeId
{
  const base: SessionSnapshot = {
    version: SNAPSHOT_VERSION,
    savedAt: 1,
    activeId: "s2",
    sessions: [sess("s1") as never, sess("s2") as never],
    groups: [],
  };
  check("#7 activeId 存活則沿用", reconcileSnapshot(base, ["default"]).activeId === "s2");
  const dangling = reconcileSnapshot({ ...base, activeId: "gone" }, ["default"]);
  check("#7 activeId 懸空 → 第一個 session", dangling.activeId === "s1");
  check("#7 懸空被記錄", dangling.repairs.some((x) => x.includes("activeId")));
  check(
    "#7 activeId 為 null → 第一個 session",
    reconcileSnapshot({ ...base, activeId: null }, ["default"]).activeId === "s1",
  );
  check(
    "#7 沒有 session → null",
    reconcileSnapshot({ ...base, sessions: [], activeId: "gone" }, ["default"]).activeId === null,
  );
}

// ------------------------------------------------------------- ratio 收斂
{
  const raw = {
    version: SNAPSHOT_VERSION,
    savedAt: 1,
    activeId: "s1",
    sessions: [sess("s1"), sess("s2")],
    groups: [
      { type: "split", dir: "row", ratio: Number.NaN, a: { type: "leaf", sessionId: "s1" }, b: { type: "leaf", sessionId: "s2" } },
    ],
  };
  // NaN 走不過 JSON（會變成 null），所以直接餵物件模擬手改過的檔案。
  const snap = normalizeSnapshot(raw)!;
  const r = reconcileSnapshot(snap, ["default"]);
  const root = r.groups[0];
  check("ratio 非有限值不丟群組，改由 clamp 收斂", root.type === "split" && root.ratio === 0.5);
  check(
    "ratio 超出範圍被 clamp",
    (() => {
      const s2 = normalizeSnapshot({ ...raw, groups: [{ ...raw.groups[0], ratio: 9 }] })!;
      const n = reconcileSnapshot(s2, ["default"]).groups[0];
      return n.type === "split" && n.ratio === 0.95;
    })(),
  );
}

// ------------------------------------------ snapshotFieldsEqual / persistEqual
{
  const a = sess("s1", { cwd: "/x", agentSessionIds: ["a"] });
  const b = sess("s1", { cwd: "/x", agentSessionIds: ["a"] });
  check("欄位相同 → equal", snapshotFieldsEqual(a, b));
  check("title 不同 → not equal", !snapshotFieldsEqual(a, { ...b, title: "other" }));
  check("cwd 不同 → not equal", !snapshotFieldsEqual(a, { ...b, cwd: "/y" }));
  check(
    "env 內容相同但物件 identity 不同 → equal（比內容，不比參考）",
    snapshotFieldsEqual({ ...a, env: { A: "1" } }, { ...b, env: { A: "1" } }),
  );
  check(
    "env 值不同 → not equal",
    !snapshotFieldsEqual({ ...a, env: { A: "1" } }, { ...b, env: { A: "2" } }),
  );
  check(
    "env 多一個 key → not equal",
    !snapshotFieldsEqual({ ...a, env: { A: "1" } }, { ...b, env: { A: "1", B: "2" } }),
  );
  check(
    "env undefined 與空物件等值（都代表沒有額外變數）",
    snapshotFieldsEqual({ ...a, env: undefined }, { ...b, env: {} }),
  );
  check(
    "titleLocked undefined 與 false 等值",
    snapshotFieldsEqual({ ...a, titleLocked: undefined }, { ...b, titleLocked: false }),
  );
  check(
    "agentSessionIds 元素不同 → not equal",
    !snapshotFieldsEqual(a, { ...b, agentSessionIds: ["b"] }),
  );
  check(
    "agentSessionIds 長度不同 → not equal",
    !snapshotFieldsEqual(a, { ...b, agentSessionIds: ["a", "b"] }),
  );
  // 執行期欄位（cost / agentState / pendingApproval …）刻意不參與比較。
  const busy = { ...a, cost: 9, agentState: "waiting", pendingApproval: "rm -rf" } as ProjectableSession;
  check("執行期欄位變動不算變更", snapshotFieldsEqual(a, busy));
}
{
  const s1 = sess("s1");
  const s2 = sess("s2");
  check("同參照陣列 → equal", sessionsPersistEqual([s1, s2], [s1, s2]));
  check("長度不同 → not equal", !sessionsPersistEqual([s1], [s1, s2]));
  check(
    "只有執行期欄位變動 → equal（不排寫檔）",
    sessionsPersistEqual([s1, s2], [s1, { ...s2, cost: 3 } as ProjectableSession]),
  );
  check(
    "持久化欄位變動 → not equal",
    !sessionsPersistEqual([s1, s2], [s1, { ...s2, title: "renamed" }]),
  );
  check(
    "同長度但 id 換掉（關一個開一個）→ not equal",
    !sessionsPersistEqual([s1, s2], [s1, sess("s3")]),
  );
}

// ------------------------------------------------- 提醒卡目標（goal）
{
  const goal = { text: "加上依目錄分組", at: 1234 };
  const snap = projectSnapshot({
    sessions: [sess("s1", { goal })],
    trees: {},
    activeId: "s1",
    savedAt: 0,
  });
  const back = roundTrip(snap);
  check("goal 寫進快照並讀得回來", deep(back?.sessions[0].goal, goal));
  const none = projectSnapshot({ sessions: [sess("s1")], trees: {}, activeId: "s1", savedAt: 0 });
  check("沒有 goal 就不寫欄位", !("goal" in (none.sessions[0] as Record<string, unknown>)));

  const dirty = normalizeSnapshot({
    version: SNAPSHOT_VERSION,
    savedAt: 0,
    activeId: "s1",
    sessions: [
      {
        id: "s1",
        title: "S",
        status: "idle",
        createdAt: 1,
        workspaceId: "default",
        agentId: null,
        goal: { text: 5, at: "x" },
      },
    ],
    groups: [],
  });
  check("壞掉的 goal 只丟欄位，session 保住", dirty?.sessions.length === 1);
  check("壞掉的 goal 不會混進來", dirty?.sessions[0].goal === undefined);

  check(
    "goal 改變 → 欄位不等（會排寫檔）",
    !snapshotFieldsEqual(sess("s1", { goal }), sess("s1", { goal: { ...goal, text: "別的" } })),
  );
  check(
    "goal 內容相同 → 等值（不排寫檔）",
    snapshotFieldsEqual(sess("s1", { goal }), sess("s1", { goal: { ...goal } })),
  );
}

// ------------------------------------------------- 提醒卡進度 / 備註 / 釘選
{
  const tasks = [
    { id: "1", text: "讀元件", status: "completed" as const },
    { id: "2", text: "補測試", status: "in_progress" as const },
  ];
  const snap = projectSnapshot({
    sessions: [sess("s1", { tasks, note: "等 PR review", briefPinned: true })],
    trees: {},
    activeId: "s1",
    savedAt: 0,
  });
  const back = roundTrip(snap)?.sessions[0];
  check("tasks 寫進快照並讀得回來", deep(back?.tasks, tasks));
  check("note 寫進快照並讀得回來", back?.note === "等 PR review");
  check("briefPinned 寫進快照並讀得回來", back?.briefPinned === true);

  const bare = projectSnapshot({
    sessions: [sess("s1", { tasks: [], briefPinned: false })],
    trees: {},
    activeId: "s1",
    savedAt: 0,
  }).sessions[0] as Record<string, unknown>;
  check(
    "空 tasks / 無 note / 未釘選都不寫欄位",
    !("tasks" in bare) && !("note" in bare) && !("briefPinned" in bare),
  );

  const dirty = normalizeSnapshot({
    version: SNAPSHOT_VERSION,
    savedAt: 0,
    activeId: "s1",
    sessions: [
      {
        id: "s1",
        title: "S",
        status: "idle",
        createdAt: 1,
        workspaceId: "default",
        agentId: null,
        tasks: [
          { id: "1", text: "好的", status: "pending" },
          { id: 2, text: "壞 id", status: "pending" },
          { id: "3", text: "壞狀態", status: "nope" },
        ],
        note: 42,
        briefPinned: "yes",
      },
    ],
    groups: [],
  })?.sessions[0];
  check(
    "壞掉的任務項被丟掉，好的留下",
    dirty?.tasks?.length === 1 && dirty.tasks[0].text === "好的",
  );
  check(
    "壞掉的 note / briefPinned 只丟欄位",
    dirty !== undefined && dirty.note === undefined && dirty.briefPinned === undefined,
  );

  check(
    "任務狀態改變 → 欄位不等（會排寫檔）",
    !snapshotFieldsEqual(
      sess("s1", { tasks }),
      sess("s1", { tasks: [tasks[0], { ...tasks[1], status: "completed" }] }),
    ),
  );
  check(
    "任務內容相同 → 等值",
    snapshotFieldsEqual(sess("s1", { tasks }), sess("s1", { tasks: tasks.map((x) => ({ ...x })) })),
  );
  check("note 改變 → 不等", !snapshotFieldsEqual(sess("s1", { note: "a" }), sess("s1", { note: "b" })));
  check("釘選改變 → 不等", !snapshotFieldsEqual(sess("s1"), sess("s1", { briefPinned: true })));
}

// ---- 釘選與封存：向後相容（不 bump version）----
{
  // 舊版（加入釘選／封存之前）寫出的快照：沒有 pinned、沒有 archived。
  const legacy = {
    version: 1,
    savedAt: 5,
    activeId: "old-1",
    sessions: [
      {
        id: "old-1",
        title: "Claude",
        status: "busy",
        createdAt: 10,
        workspaceId: "default",
        cwd: "C:/repo",
        agentId: "claude-code",
        agentLabel: "Claude Code",
        lastLaunchCommand: "claude",
        agentRunning: true,
        agentSessionIds: ["sid-1"],
      },
      { id: "old-2", title: "Shell", status: "idle", createdAt: 11, workspaceId: "default", agentId: null },
    ],
    groups: [],
    emptyWorkspaceId: null,
    sidebarHidden: false,
    zoomedId: null,
  };
  check("新程式仍是 version 1", SNAPSHOT_VERSION === 1);
  const read = normalizeSnapshot(JSON.parse(JSON.stringify(legacy)));
  check("舊格式快照照常讀進來", read !== null && read.sessions.length === 2);
  check("舊格式沒有 archived 欄位 → 沒有封存", read?.archived === undefined);
  check("舊格式的 session 沒有釘選", read?.sessions.every((x) => x.pinned === undefined) === true);
  check(
    "舊格式的 agent 身分完整保留",
    read?.sessions[0].agentRunning === true && deep(read?.sessions[0].agentSessionIds, ["sid-1"]),
  );
  const reconciledLegacy = read && reconcileSnapshot(read, ["default"]);
  check("reconcile 舊格式 → archived 為空陣列", deep(reconciledLegacy?.archived, []));

  // 新格式 round-trip：釘選 + 封存（含 ACP）。
  const archivedPty = toArchivedSession(
    sess("gone-pty", {
      title: "Old agent",
      cwd: "C:/proj",
      agentId: "claude-code",
      agentLabel: "Claude Code",
      agentSessionIds: ["sid-a", "sid-b"],
      launchCommand: "claude --model x",
      agentRunning: true,
      pinned: true,
      workspaceId: "ws2",
    }),
    undefined,
    2000,
  );
  const archivedAcp = toArchivedSession(
    sess("gone-acp", {
      kind: "acp",
      acp: { command: "adapter", args: ["--acp"], sessionId: "adapter-session-9" },
      agentId: "claude-code",
    }),
    undefined,
    1000,
  );
  check("封存紀錄不帶釘選與 agentRunning", archivedPty.pinned === undefined && archivedPty.agentRunning === undefined);
  check("封存紀錄保留 agent session id 與啟動指令",
    deep(archivedPty.agentSessionIds, ["sid-a", "sid-b"]) && archivedPty.lastLaunchCommand === "claude --model x");
  check("ACP 封存保留 launch spec 與最後的 adapter session id",
    archivedAcp.kind === "acp" && archivedAcp.acp?.sessionId === "adapter-session-9" && archivedAcp.acp?.command === "adapter");

  const current = projectSnapshot({
    sessions: [sess("live", { pinned: true }), sess("plain")],
    trees: {},
    activeId: "live",
    savedAt: 9,
    archived: [archivedPty, archivedAcp],
  });
  const back = normalizeSnapshot(JSON.parse(JSON.stringify(current)));
  check("釘選 round-trip", back?.sessions[0].pinned === true && back?.sessions[1].pinned === undefined);
  check("封存 round-trip（含順序）", deep(back?.archived, [archivedPty, archivedAcp]));
  const reconciled = back && reconcileSnapshot(back, ["default", "ws2"]);
  check("reconcile 保留封存", deep(reconciled?.archived, [archivedPty, archivedAcp]));
  const remapped = back && reconcileSnapshot(back, ["default"]);
  check("封存項目的 workspace 不在了 → 歸預設", remapped?.archived[0].workspaceId === "default");
  check("沒有封存時不寫 archived 欄位",
    projectSnapshot({ sessions: [sess("a")], trees: {}, activeId: "a", savedAt: 1 }).archived === undefined);

  // 還原出來的 session 封存時，lastLaunchCommand 走 carried（原始指令），
  // 不是還原時合成的接續指令。
  const restoredArchive = toArchivedSession(
    sess("r", { restored: true, launchCommand: "claude --resume sid", agentId: "claude-code" }),
    "claude",
    3,
  );
  check("還原過的 session 封存時保留原始啟動指令", restoredArchive.lastLaunchCommand === "claude");

  // 壞掉或衝突的封存項目只丟該筆。
  const dirty = normalizeSnapshot({
    version: 1,
    activeId: null,
    sessions: [{ id: "live", title: "x", status: "idle", createdAt: 1, workspaceId: "default", agentId: null }],
    groups: [],
    archived: [
      { ...archivedPty, archivedAt: "yesterday" },
      { ...archivedAcp, id: "live" },
      archivedAcp,
      archivedAcp,
      "junk",
    ],
  });
  check("封存：壞的、與現存 session 撞 id 的、重複的都丟掉", deep(dirty?.archived?.map((a) => a.id), ["gone-acp"]));
  check("封存欄位壞掉不影響 session", dirty?.sessions.length === 1);

  // 上限 50：超過時丟最舊的。
  let list: SnapshotArchivedSession[] = [];
  for (let i = 0; i < ARCHIVE_CAP + 3; i += 1) {
    list = addArchived(list, { ...archivedAcp, id: `a${i}`, archivedAt: i });
  }
  check("封存上限 50", list.length === ARCHIVE_CAP);
  check("新的在最前面、最舊的被丟掉", list[0].id === `a${ARCHIVE_CAP + 2}` && !list.some((a) => a.id === "a0"));
  const capped = normalizeSnapshot({
    version: 1, activeId: null, sessions: [], groups: [],
    archived: Array.from({ length: ARCHIVE_CAP + 5 }, (_, i) => ({ ...archivedAcp, id: `n${i}`, archivedAt: i })),
  });
  check("讀檔時也套用上限（留最新）", capped?.archived?.length === ARCHIVE_CAP && capped.archived[0].id === `n${ARCHIVE_CAP + 4}`);

  check("釘選改變 → 欄位不等（會排寫檔）", !snapshotFieldsEqual(sess("s1"), sess("s1", { pinned: true })));
}

// ---- 手機權限：重啟後最多只剩「只通知」，封存與接續不帶權限 ----
{
  const operate = sess("op", { phoneAccess: "operate" });
  const owner = 5_000_000_001;
  const input = {
    sessions: [operate, sess("no", { phoneAccess: "notify" }), sess("off")],
    trees: { g: treeOf(["op", "no"]) }, activeId: "op", savedAt: 1, pairedUserId: owner,
  };
  const projected = projectSnapshot(input);
  check("手機權限：operate 寫入時降為 notify",
    deep(projected.sessions.map((x) => x.phoneAccess), ["notify", "notify", undefined]));
  const saved = roundTrip(projected)!;
  check("手機權限：快照只記錄配對者的數字 ID", saved.phoneAccessOwnerId === owner && !("pairedUserId" in saved));
  const restored = reconcileSnapshot(saved, ["default"], owner);
  check("手機權限：同帳號只還原通知",
    deep(restored.sessions.map((s) => s.phoneAccess), ["notify", "notify", undefined]));
  const switched = reconcileSnapshot(saved, ["default"], owner + 1);
  check("手機權限：配對換人後當機，舊快照的授權不轉給新帳號",
    switched.sessions.every((s) => !s.phoneAccess));
  check("手機權限：捨棄授權不影響終端、分割與選取",
    deep(switched.sessions.map((s) => s.id), ["op", "no", "off"]) &&
    switched.activeId === "op" && deep(collectSessionIds(switched.groups[0]), ["op", "no"]));
  check("手機權限：未配對或查詢失敗時不還原授權",
    reconcileSnapshot(saved, ["default"]).sessions.every((s) => !s.phoneAccess));
  const unbound = (snap: SessionSnapshot) =>
    !("phoneAccessOwnerId" in snap) && snap.sessions.every((s) => !("phoneAccess" in s));
  check("手機權限：沒有授權時不記錄帳號",
    unbound(projectSnapshot({ ...input, sessions: [sess("off")], trees: {}, activeId: "off" })));
  for (const invalid of [undefined, null, String(owner), 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const legacy = normalizeSnapshot({ ...projected, phoneAccessOwnerId: invalid })!;
    check(`手機權限：缺少或無效的擁有者 ${invalid} 只丟授權`,
      legacy.sessions.length === 3 && unbound(legacy) &&
      reconcileSnapshot(legacy, ["default"], owner).sessions.every((s) => !s.phoneAccess));
  }
  for (const pairedUserId of [undefined, 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    check(`手機權限：無效的配對 ID ${pairedUserId} 不保存或還原授權`,
      unbound(projectSnapshot({ ...input, pairedUserId })) &&
      reconcileSnapshot({ ...saved, phoneAccessOwnerId: pairedUserId }, ["default"], pairedUserId)
        .sessions.every((s) => !s.phoneAccess));
  }
  const edited = JSON.parse(JSON.stringify(projected));
  edited.sessions[0].phoneAccess = "operate";
  edited.sessions[1].phoneAccess = "admin";
  check("手機權限：手改檔案拿不到 operate，未知值視為關閉",
    deep(reconcileSnapshot(normalizeSnapshot(edited)!, ["default"], owner).sessions.map((x) => x.phoneAccess),
      ["notify", undefined, undefined]));
  const chat = projectSnapshot({ ...input, sessions: [sess("op", { phoneAccess: "chat" }), sess("no")] });
  edited.sessions[0].phoneAccess = "chat";
  check("手機權限：對話寫入與讀取都降為 notify", chat.sessions[0].phoneAccess === "notify" &&
    normalizeSnapshot(edited)?.sessions[0].phoneAccess === "notify");
  const archived = toArchivedSession(operate, undefined, 1);
  check("手機權限：封存不保留", archived.phoneAccess === undefined);
  const raw = { version: 1, activeId: null, sessions: [], groups: [], archived: [{ ...archived, phoneAccess: "notify" }] };
  check("手機權限：讀取封存時也丟掉", normalizeSnapshot(raw)?.archived?.[0].phoneAccess === undefined);
  check("手機權限：開啟或關閉會排寫檔", !snapshotFieldsEqual(sess("s1"), sess("s1", { phoneAccess: "notify" })));
}

// ---- ACP 終端機抽屜：只記開關與高度，向後相容（不 bump version）----
{
  const acpBase = {
    kind: "acp" as const,
    acp: { command: "adapter", args: ["--acp"] },
  };
  const projected = projectSnapshot({
    sessions: [
      sess("with-drawer", { ...acpBase, acpDrawer: { open: true, height: 300 } }),
      sess("acp-plain", acpBase),
      // PTY session 不該有抽屜；即使執行期誤帶也不寫出。
      sess("pty", { acpDrawer: { open: true, height: 300 } } as Partial<ProjectableSession>),
    ],
    trees: {},
    activeId: "with-drawer",
    savedAt: 1,
  });
  check("快照版本不變", projected.version === 1);
  check("抽屜狀態寫進快照", deep(projected.sessions[0].acpDrawer, { open: true, height: 300 }));
  check("沒開過抽屜不寫欄位", projected.sessions[1].acpDrawer === undefined);
  check("非 ACP session 不寫抽屜欄位", projected.sessions[2].acpDrawer === undefined);
  const back = normalizeSnapshot(JSON.parse(JSON.stringify(projected)));
  check("抽屜狀態 round-trip", deep(back?.sessions[0].acpDrawer, { open: true, height: 300 }));
  const reconciled = back && reconcileSnapshot(back, ["default"]);
  check("reconcile 保留抽屜狀態", deep(reconciled?.sessions[0].acpDrawer, { open: true, height: 300 }));

  // 舊版程式寫出的 ACP session 沒有 acpDrawer → 抽屜關著。
  check("舊格式的 ACP session 沒有抽屜", normalizedMixed?.sessions[0].acpDrawer === undefined);

  const read = (acpDrawer: unknown, kind: "acp" | "pty" = "acp") => normalizeSnapshot({
    version: 1, activeId: null, groups: [],
    sessions: [{
      id: "s", title: "x", status: "idle", createdAt: 1, workspaceId: "default", agentId: null,
      kind, ...(kind === "acp" ? { acp: acpBase.acp } : {}), acpDrawer,
    }],
  });
  check("壞掉的抽屜欄位只丟該欄位", read("open")?.sessions.length === 1 && read("open")?.sessions[0].acpDrawer === undefined);
  check("open 不是 boolean → 丟欄位", read({ open: "yes", height: 200 })?.sessions[0].acpDrawer === undefined);
  check("高度缺漏 → 預設高度", deep(read({ open: false })?.sessions[0].acpDrawer, { open: false, height: 240 }));
  check("荒謬的高度被夾住", deep(read({ open: true, height: 1e9 })?.sessions[0].acpDrawer, { open: true, height: 4000 }));
  check("PTY session 帶抽屜欄位 → 忽略", read({ open: true, height: 200 }, "pty")?.sessions[0].acpDrawer === undefined);

  const archived = toArchivedSession(
    sess("gone", { ...acpBase, acpDrawer: { open: true, height: 200 } }), undefined, 5);
  check("封存紀錄不帶抽屜狀態", archived.acpDrawer === undefined);

  check("抽屜開關改變 → 欄位不等（會排寫檔）", !snapshotFieldsEqual(
    sess("a", { ...acpBase, acpDrawer: { open: true, height: 240 } }),
    sess("a", { ...acpBase, acpDrawer: { open: false, height: 240 } })));
  check("抽屜高度改變 → 欄位不等", !snapshotFieldsEqual(
    sess("a", { ...acpBase, acpDrawer: { open: true, height: 240 } }),
    sess("a", { ...acpBase, acpDrawer: { open: true, height: 300 } })));
  check("抽屜狀態相同（不同物件）→ 等值", snapshotFieldsEqual(
    sess("a", { ...acpBase, acpDrawer: { open: true, height: 240 } }),
    sess("a", { ...acpBase, acpDrawer: { open: true, height: 240 } })));
}

// ---- worktree 分支 ----
{
  const s = sess("w", { worktreeBranch: "feature/x" });
  const archived = toArchivedSession(s, undefined, 5);
  check("worktreeBranch 寫進快照", archived.worktreeBranch === "feature/x");
  check("worktreeBranch 改變 → 欄位不等", !snapshotFieldsEqual(s, sess("w")));
}

// ---- helm-ctl 建立關係 ----
{
  const base = {
    sessions: [sess("a"), sess("c"), sess("d")],
    trees: {},
    activeId: "a",
    savedAt: 1,
  };
  const legacy = projectSnapshot(base);
  check("沒有建立關係時省略欄位", !("spawnedBy" in legacy));
  check("舊快照可還原", reconcileSnapshot(roundTrip(legacy)!, ["default"]).spawnedBy.size === 0);
  const snap = projectSnapshot({
    ...base,
    spawnedBy: new Map([["c", "b"], ["b", "a"], ["a", "gone"], ["d", "a"], ["closed", "a"]]),
  });
  const expected = { c: "b", b: "a", d: "a" };
  check("快照保留中間節點，裁掉已關閉的根與葉", deep(snap.spawnedBy, expected));
  const back = reconcileSnapshot(roundTrip(snap)!, ["default"]);
  check("建立關係寫入再讀回", deep(Object.fromEntries(back.spawnedBy), expected));
  const dirty = normalizeSnapshot({
    ...snap,
    sessions: [...snap.sessions, { id: "broken" }],
    spawnedBy: { ...expected, broken: "a", "": "a", a: "a", x: 42, y: "", z: null, ["__proto__"]: "a" },
  })!;
  check("只丟壞掉的關係", dirty.sessions.length === 3 &&
    deep(dirty.spawnedBy, { ...expected, broken: "a", ["__proto__"]: "a" }));
  check("依實際還原的 session 再裁切", deep(Object.fromEntries(reconcileSnapshot(dirty, ["default"]).spawnedBy), expected));
  for (const spawnedBy of [null, 3, "bad", ["a"]]) {
    const read = normalizeSnapshot({ ...snap, spawnedBy });
    check("建立關係格式錯誤仍保留 session", read?.sessions.length === 3 && read.spawnedBy === undefined);
  }
}

console.log(`\nsession-snapshot: ${passed} checks passed`);
