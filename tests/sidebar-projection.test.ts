// 側欄 session 投影（元素級 memoization / 參照穩定性）的純函式測試。
// 執行：node --experimental-strip-types tests/sidebar-projection.test.ts
import assert from "node:assert";
import { groupSidebarSessions, projectSidebarSessions } from "../src/store/sidebarProjection.ts";
import type { Session } from "../src/store/sessions.ts";

let passed = 0;
function check(name: string, cond: boolean) {
  assert.ok(cond, `FAIL: ${name}`);
  passed++;
  console.log(`  ok - ${name}`);
}

function makeSession(id: string, over: Partial<Session> = {}): Session {
  return {
    id,
    title: `Session ${id}`,
    status: "idle",
    createdAt: 0,
    workspaceId: "default",
    agentId: null,
    ...over,
  };
}

// 相同輸入參照 → 直接回傳同一個輸出參照（selector 每次 store 變動都會呼叫）
const a = makeSession("a");
const b = makeSession("b");
const input1 = [a, b];
const out1 = projectSidebarSessions(input1);
check("同一輸入參照回傳同一輸出參照", projectSidebarSessions(input1) === out1);
check("投影保留側欄欄位", out1[0].id === "a" && out1[0].title === "Session a");

// cost-only 變更（非投影欄位）→ 陣列參照不變
const input2 = [{ ...a, cost: 1.23, tokensIn: 500 }, b];
const out2 = projectSidebarSessions(input2);
check("usage tick（cost/token）不換陣列參照", out2 === out1);

// title 變更（投影欄位）→ 陣列參照變，但未動的元素參照沿用
const input3 = [{ ...a, title: "renamed" }, b];
const out3 = projectSidebarSessions(input3);
check("投影欄位變更換新陣列參照", out3 !== out1);
check("變更的元素換新參照", out3[0] !== out1[0] && out3[0].title === "renamed");
check("未變更的元素沿用舊參照", out3[1] === out1[1]);

// session 移除 → 長度變、剩餘元素參照沿用
const input4 = [input3[1]];
const out4 = projectSidebarSessions(input4);
check("移除 session 後長度正確", out4.length === 1);
check("剩餘元素沿用舊參照", out4[0] === out3[1]);

// 移除後 cache 不殘留：同 id 再加回來會是新物件（舊投影已被回收）
const input5 = [input3[1], makeSession("a", { title: "renamed" })];
const out5 = projectSidebarSessions(input5);
check("移除後重加同 id 產生新投影物件", out5[1] !== out3[0]);

// 空陣列穩定
const empty1 = projectSidebarSessions([]);
const empty2 = projectSidebarSessions([]);
check("空陣列輸出參照穩定", empty1 === empty2 && empty1.length === 0);

const codex = makeSession("codex", {
  agentId: "codex",
  agentLabel: "Codex",
  agentRunning: true,
});
const secondCodex = makeSession("codex-2", {
  agentId: "codex",
  agentLabel: "Codex",
  agentRunning: true,
  agentState: "waiting",
});
const withPrompt = makeSession("codex-2", {
  ...secondCodex,
  pendingPrompt: { kind: "question", text: "Choose an environment" },
});
const initialWaiting = projectSidebarSessions([secondCodex]);
const asked = projectSidebarSessions([withPrompt]);
check("late question updates an already waiting Space entry",
  asked !== initialWaiting && asked[0].promptText === "Choose an environment");
check("equivalent prompt content preserves references",
  projectSidebarSessions([{ ...withPrompt, pendingPrompt: { ...withPrompt.pendingPrompt! } }]) === asked);
const approved = projectSidebarSessions([{ ...secondCodex, pendingApproval: "Deploy?" }]);
check("replacement approval removes old question text",
  approved[0].pendingApproval === "Deploy?" && approved[0].promptText === undefined);
const claude = makeSession("claude", {
  agentId: "claude",
  agentLabel: "Claude Code",
  agentRunning: true,
});
const restored = makeSession("restored", {
  restored: true,
  agentId: "codex",
  agentLabel: "Codex",
});
const acp = { ...restored, kind: "acp" as const, acp: { command: "codex-acp", args: [] } };
const ptyProjection = projectSidebarSessions([restored]);
const acpProjection = projectSidebarSessions([acp]);
check("restored ACP sessions retain their sidebar mark",
  acpProjection !== ptyProjection && acpProjection[0].acpAgentId === "codex");
check("a PTY session with the same profile has no ACP mark", !ptyProjection[0].acpAgentId);
check("ACP command metadata alone does not change sidebar references",
  projectSidebarSessions([{ ...acp, acp: { ...acp.acp, sessionId: "remote" } }]) === acpProjection);
const sessions = [codex, a, claude, restored, secondCodex];
const grouping = (input: Session[]) =>
  groupSidebarSessions(projectSidebarSessions(input)).map(({ id, label, sessions }) =>
    [id, label, sessions.map((session) => session.id)],
  );
const expectedGroups = [
  [null, undefined, ["a", "restored"]],
  ["codex", "Codex", ["codex", "codex-2"]],
  ["claude", "Claude Code", ["claude"]],
];
check("groups live agents by profile and puts restored terminals with shells",
  assert.deepStrictEqual(grouping(sessions), expectedGroups) === undefined);
check("activity, agent state and seen status preserve grouping",
  assert.deepStrictEqual(grouping([
    { ...codex, agentState: "done", doneSeen: true, status: "busy" },
    ...sessions.slice(1),
  ]), expectedGroups) === undefined);
check("confirmed agent and PTY exits move terminals to shells with resume identity retained",
  assert.deepStrictEqual(grouping([
    { ...codex, agentRunning: false },
    a,
    { ...claude, status: "exited" },
    restored,
    secondCodex,
  ]), [
    [null, undefined, ["codex", "a", "claude", "restored"]],
    ["codex", "Codex", ["codex-2"]],
  ]) === undefined);

// 釘選是側欄顯示欄位：切換釘選必須換掉參照，否則釘選區不會重繪。
{
  const before = projectSidebarSessions([makeSession("pin-a")]);
  const after = projectSidebarSessions([makeSession("pin-a", { pinned: true })]);
  check("pinned 變更換陣列參照並帶出 pinned", after !== before && after[0].pinned === true);
}

console.log(`sidebar-projection: ${passed} checks passed`);
