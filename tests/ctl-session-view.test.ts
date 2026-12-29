// helm-ctl 公開欄位白名單（§4.2、§11.4）的純函式測試。
// 執行：node --experimental-strip-types tests/ctl-session-view.test.ts
import assert from "node:assert";
import { currentPrompt, toPublicSession } from "../src/ctl/sessionView.ts";

let passed = 0;
function check(name: string, cond: boolean) {
  assert.ok(cond, `FAIL: ${name}`);
  passed++;
  console.log(`  ok - ${name}`);
}

// 一個帶滿敏感欄位的 Session（形狀同 store 的 Session）。
const full = {
  id: "s1",
  title: "api",
  status: "busy",
  createdAt: 1,
  workspaceId: "w1",
  cwd: "C:\\repo\\api",
  env: { API_KEY: "secret-env" },
  titleLocked: true,
  agentId: "claude-code",
  agentLabel: "Claude Code",
  agentState: "waiting" as const,
  stateSince: 1734400000000,
  doneSeen: false,
  pendingApproval: "Bash: npm test",
  launchCommand: "claude",
  agentSessionIds: ["agent-sess"],
  transcriptPath: "/tmp/transcript.jsonl",
  goal: { text: "secret-goal", at: 1 },
  tasks: [],
  note: "secret-note",
  briefPinned: true,
  lastReply: { text: "secret-reply", at: 2 },
  restored: true,
  stalled: false,
  cost: 0.42,
  tokensIn: 1200,
  tokensOut: 800,
  contextLeftPercent: 61,
  changedFiles: [{ path: "secret-file.ts", source: "hook" }],
};

const ctx = {
  activeId: "s1",
  workspaces: [{ id: "w1", name: "api-ws" }],
  stateSeq: 42,
  promptSeq: 7,
  name: "worker-1",
  spawnedBy: "s0",
  firstMessage: "pending" as const,
  error: "Error: limit",
  shared: true,
  exitCode: 3,
};

const view = toPublicSession(full, ctx);
const json = JSON.stringify(view);

check(
  "頂層欄位剛好是契約列出的那些",
  JSON.stringify(Object.keys(view).sort()) ===
    JSON.stringify(
      [
        "id", "kind", "name", "spawnedBy", "firstMessage", "title", "active", "restored", "workspace", "cwd", "agent", "state",
        "stateSince", "stateSeq", "stalled", "error", "prompt", "usage", "shared", "exited", "exitCode",
      ].sort(),
    ),
);
for (const secret of ["secret-env", "secret-goal", "secret-note", "secret-reply", "secret-file", "agent-sess", "transcript", "claude\""]) {
  check(`不輸出 ${secret}`, !json.includes(secret));
}
check("不輸出 env / note / goal / lastReply / changedFiles 鍵", !/"(env|note|goal|lastReply|changedFiles|launchCommand)"/.test(json));
check("active 依 activeId", view.active === true);
check("PTY is the default kind", view.kind === "pty");
const acpSession = { ...full, kind: "acp" as const, acp: { command: "private-adapter", args: [] } };
const acpView = toPublicSession(acpSession, ctx);
check("ACP exposes pane kind without launch spec", acpView.kind === "acp" && !JSON.stringify(acpView).includes("private-adapter"));
check(
  "name / spawnedBy / firstMessage 來自執行期記帳",
  view.name === "worker-1" && view.spawnedBy === "s0" && view.firstMessage === "pending",
);
check("restored", view.restored === true);
check("error 是 ACP 錯誤原因", view.error === "Error: limit");
check("workspace 名稱", view.workspace.id === "w1" && view.workspace.name === "api-ws");
check("agent", view.agent?.id === "claude-code" && view.agent.label === "Claude Code");
check("state / stateSince / stateSeq", view.state === "waiting" && view.stateSince === 1734400000000 && view.stateSeq === 42);
check("prompt 帶 seq", view.prompt?.kind === "approval" && view.prompt.text === "Bash: npm test" && view.prompt.seq === 7);
check("usage", view.usage.cost === 0.42 && view.usage.tokensIn === 1200 && view.usage.contextLeftPercent === 61);

const bare = toPublicSession(
  { id: "s2", title: "sh", workspaceId: "gone-ws", agentId: null },
  { activeId: "s1", workspaces: [], stateSeq: 0, promptSeq: 0, name: null, spawnedBy: null, firstMessage: null, error: null },
);
check("沒有名稱與建立者 → null", bare.name === null && bare.spawnedBy === null);
check("無 agent → agent null", bare.agent === null);
check("無狀態 → state / stateSince null", bare.state === null && bare.stateSince === null);
check("無 cwd → null", bare.cwd === null);
check("無提示 → prompt null", bare.prompt === null);
check("用量全 null", Object.values(bare.usage).every((v) => v === null));
check("workspace 找不到 → 名稱退回 id", bare.workspace.name === "gone-ws");
check("非 active", bare.active === false && bare.restored === false && bare.stalled === false);

// currentPrompt
check("不在 waiting 時不算提示", currentPrompt({ agentState: "done", pendingApproval: "x" }) === null);
check(
  "question 提示",
  currentPrompt({ agentState: "waiting", pendingPrompt: { kind: "question", text: "Pick one" } })?.kind === "question",
);
check("waiting 但沒有文字 → null", currentPrompt({ agentState: "waiting" }) === null);

check("公開 shared 與結束碼", view.shared && view.exitCode === 3);
check("exited 由 status 決定", !view.exited && toPublicSession({ ...full, status: "exited" }, ctx).exited);

console.log(`ctl-session-view: ${passed} checks passed`);
