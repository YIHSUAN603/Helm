// helm-ctl 請求前半段（驗證 → 解析 target → 授權）的組合測試。
// handler.ts 依賴 store 與 Tauri，這條路徑拆成純函式 preflight 在這裡測。
// 執行：node --experimental-strip-types tests/ctl-preflight.test.ts
import assert from "node:assert";
import { preflight, type PreflightWorld } from "../src/ctl/preflight.ts";
import { withSpawnInfluence } from "../src/ctl/influence.ts";

let passed = 0;
function check(name: string, cond: boolean) {
  assert.ok(cond, `FAIL: ${name}`);
  passed++;
  console.log(`  ok - ${name}`);
}

const world: PreflightWorld = {
  sessions: [
    { id: "aaaa1111", agentId: "claude-code" }, // 呼叫者（orchestrator）
    { id: "bbbb2222", agentId: "claude-code" }, // 它開出的 worker
    { id: "cccc3333", agentId: null }, // 純 shell
    { id: "dddd4444", agentId: null }, // worker 的孫 session
    { id: "ffff6666", agentId: null }, // 別人以 --shared 開出的 dev
  ],
  activeId: "cccc3333",
  callerId: "aaaa1111",
  permissions: { ctlAllowControl: true, ctlAllowApproval: true, ctlAllowRead: true },
  influence: withSpawnInfluence(new Map(), "aaaa1111", "bbbb2222"),
  closedIds: ["dead0000-closed", "eeee0000-closed"],
  names: new Map([["worker-1", "bbbb2222"]]),
  closedNames: new Map([["old-worker", "eeee0000-closed"]]),
  // worker-1 開了 gone-mid（已關閉），它又開了 dddd4444。
  spawnedBy: new Map([["bbbb2222", "aaaa1111"], ["gone-mid", "bbbb2222"], ["dddd4444", "gone-mid"]]),
  sharedIds: new Set(["ffff6666"]),
};

function result(cmd: unknown, args: unknown, w: PreflightWorld = world) {
  const r = preflight(cmd, args, w);
  return r.ok ? `ok:${r.targetId}${r.gone ? ":gone" : ""}` : r.failure.code;
}

// 驗證先於一切
check("格式錯誤 → bad_request（不會走到解析）", result("get", {}) === "bad_request");
check("不認得的指令 → bad_request", result("nuke", {}) === "bad_request");

// 解析
check("前綴解析成完整 id", result("get", { target: "bbbb" }) === "ok:bbbb2222");
check("@active", result("get", { target: "@active" }) === "ok:cccc3333");
check("@self", result("get", { target: "@self" }) === "ok:aaaa1111");
check("找不到 → not_found", result("get", { target: "9999" }) === "not_found");
check("沒有 target 的指令 → targetId null", result("list", {}) === "ok:null");

// wait 對已關閉的 session
check(
  "wait 已關閉的 session → gone 標記（交給 handler 回 matched / gone）",
  result("wait", { target: "dead0000", until: "exit", pollMs: 10 }) === "ok:dead0000-closed:gone",
);
check(
  "其他指令對已關閉的 session → not_found",
  result("get", { target: "dead0000-closed" }) === "not_found",
);

// 授權
const off = { ...world, permissions: { ctlAllowControl: false, ctlAllowApproval: false, ctlAllowRead: false } };
check("唯讀指令不受開關影響", result("get", { target: "bbbb" }, off) === "ok:bbbb2222");
check("wait 不受開關影響", result("wait", { target: "bbbb", until: "done", pollMs: 1 }, off) === "ok:bbbb2222");
check("send 在控制關閉時 → disabled", result("send", { target: "bbbb", text: "hi" }, off) === "disabled");
check("new 在控制關閉時 → disabled", result("new", {}, off) === "disabled");
check("approve 在審批關閉時 → disabled", result("approve", { target: "bbbb" }, off) === "disabled");

check("orchestrator 核准自己開出的 worker → 允許", result("approve", { target: "bbbb" }) === "ok:bbbb2222");
check("approve @self → self_influence", result("approve", { target: "@self" }) === "self_influence");
check(
  "worker 核准 orchestrator → self_influence",
  result("approve", { target: "aaaa" }, { ...world, callerId: "bbbb2222" }) === "self_influence",
);
check(
  "worker 對 orchestrator（有 agent）送文字 → self_influence",
  result("send", { target: "aaaa", text: "y" }, { ...world, callerId: "bbbb2222" }) === "self_influence",
);
check("對純 shell 送文字 → 允許", result("send", { target: "@active", text: "ls", enter: true }) === "ok:cccc3333");
check("send @self（有 agent）→ self_influence", result("send", { target: "@self", text: "y" }) === "self_influence");

// 順序：解析失敗先於授權（找不到的 target 不洩漏「開關沒開」以外的資訊也無妨，但碼要穩定）
check("target 找不到時回 not_found，即使開關關閉", result("send", { target: "9999", text: "x" }, off) === "not_found");

// 名稱（§12.3 ①）
check("用名稱指定 target", result("get", { target: "worker-1" }) === "ok:bbbb2222");
check("名稱分大小寫", result("get", { target: "Worker-1" }) === "not_found");
check(
  "wait 用名稱續等已關掉的 session → gone",
  result("wait", { target: "old-worker", until: "exit", pollMs: 0 }) === "ok:eeee0000-closed:gone",
);
check("已關掉的名稱只給 wait 用", result("get", { target: "old-worker" }) === "not_found");
check("new 重名 → name_taken", result("new", { name: "worker-1" }) === "name_taken");
check("已關掉的 session 的名稱可以再用", result("new", { name: "old-worker" }) === "ok:null");
check("split 名稱格式錯 → bad_name", result("split", { target: "@self", dir: "right", name: "a b" }) === "bad_name");
check("new 名稱像 id 前綴 → bad_name", result("new", { name: "dead" }) === "bad_name");
check("名稱格式錯先於開關關閉", result("new", { name: "-x" }, off) === "bad_name");

// send 進正在等回答的 session：agentState 要從 session 一路帶到授權判斷
const waitingWorld: PreflightWorld = {
  ...world,
  sessions: world.sessions.map((x) => (x.id === "bbbb2222" ? { ...x, agentState: "waiting" } : x)),
  permissions: { ctlAllowControl: true, ctlAllowApproval: false, ctlAllowRead: true },
};
check("只開控制：send 進等回答的 worker → disabled", result("send", { target: "bbbb", text: "", enter: true }, waitingWorld) === "disabled");
check(
  "開審批後允許",
  result("send", { target: "bbbb", text: "", enter: true }, {
    ...waitingWorld,
    permissions: { ctlAllowControl: true, ctlAllowApproval: true, ctlAllowRead: true },
  }) === "ok:bbbb2222",
);

// keys 與 send 同一套規則
const keysTo = (target: string, w: PreflightWorld) => result("keys", { target, keys: ["down", "enter"] }, w);
check("keys 在控制關閉時 → disabled", keysTo("cccc", off) === "disabled");
check("只開控制：keys 進等回答的 worker → disabled", keysTo("bbbb", waitingWorld) === "disabled");
check("keys @self（有 agent）→ self_influence", keysTo("@self", world) === "self_influence");
check(
  "worker 對等回答的 orchestrator 按鍵 → self_influence",
  keysTo("aaaa", { ...world, callerId: "bbbb2222" }) === "self_influence",
);

// 讀取終端機內容：read 與 wait --output 同一套規則
const reads: [string, (target: string) => Record<string, unknown>][] = [
  ["read", (target) => ({ target })],
  ["wait", (target) => ({ target, output: "ready", pollMs: 1 })],
];
for (const [cmd, args] of reads) {
  check(`${cmd}：自己的子孫（穿過已關閉的中間節點）`, result(cmd, args("bbbb")) === "ok:bbbb2222" && result(cmd, args("dddd")) === "ok:dddd4444");
  check(`${cmd}：--shared 的終端機誰都能讀`, result(cmd, args("ffff"), { ...world, callerId: "bbbb2222" }) === "ok:ffff6666");
  check(`${cmd}：使用者自己開的 → not_descendant`, result(cmd, args("cccc")) === "not_descendant");
  check(`${cmd}：自己與父 session → not_descendant`, result(cmd, args("@self")) === "not_descendant" &&
    result(cmd, args("aaaa"), { ...world, callerId: "bbbb2222" }) === "not_descendant");
  check(`${cmd}：讀取開關關閉 → disabled`, result(cmd, args("bbbb"), off) === "disabled");
}

console.log(`ctl-preflight: ${passed} checks passed`);
