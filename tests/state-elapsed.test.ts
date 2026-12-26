// 狀態經過時間：格式、忙碌起點規則、共用計時器與投影。
// 執行：node --experimental-strip-types tests/state-elapsed.test.ts
import assert from "node:assert";
import { mock, test } from "node:test";
import { createTicker, elapsedLabel, elapsedSince, stateLabelKey } from "../src/store/stateElapsed.ts";
import { projectSidebarSessions } from "../src/store/sidebarProjection.ts";
import type { Session } from "../src/store/sessions.ts";

test("格式：未滿一分鐘不顯示，之後取最大單位", () => {
  const at = (seconds: number) => elapsedLabel(1000, 1000 + seconds * 1000);
  assert.deepStrictEqual(
    [-5, 59, 60, 3599, 3600, 86399, 86400].map(at),
    [undefined, undefined, "1m", "59m", "1h", "23h", "1d"],
  );
});

test("投影：thinking → tool 沿用起點，waiting 與 done 重新開始", () => {
  let session: Session = {
    id: "a", title: "a", status: "idle", createdAt: 0, workspaceId: "default", agentId: null,
  };
  const step = (agentState: Session["agentState"], stateSince: number) => {
    session = { ...session, agentState, stateSince };
    return projectSidebarSessions([session])[0];
  };
  assert.strictEqual(step("thinking", 10).since, 10);
  assert.strictEqual(step("tool", 20).since, 10);
  assert.strictEqual(step("thinking", 30).since, 10);
  assert.strictEqual(step("waiting", 40).since, 40);
  assert.strictEqual(step("thinking", 50).since, 50);
  assert.strictEqual(step("done", 60).since, undefined);
  assert.strictEqual(step("tool", 70).since, 70);
  // usage 之類不在投影裡的更新：同一個陣列參照，列不重繪。
  const before = projectSidebarSessions([session]);
  assert.strictEqual(projectSidebarSessions([{ ...session, cost: 1 }]), before);
  assert.strictEqual(elapsedSince({ agentState: "error", stateSince: 80 }), undefined);
});

test("狀態名稱：看過的 done 是閒置，等待分成審批與回覆", () => {
  const key = (over: Partial<Parameters<typeof stateLabelKey>[0]>) =>
    stateLabelKey({ status: "idle", ...over });
  assert.strictEqual(key({ agentState: "done" }), "sidebar.state.done");
  assert.strictEqual(key({ agentState: "done", doneSeen: true }), "sidebar.state.idle");
  assert.strictEqual(key({ agentState: "waiting" }), "sidebar.spaceReply");
  assert.strictEqual(key({ agentState: "waiting", pendingApproval: "x" }), "sidebar.spaceApproval");
  assert.strictEqual(key({ status: "exited" }), "sidebar.state.exited");
});

test("計時器：有訂閱者才跑，全部退訂就停", () => {
  mock.timers.enable({ apis: ["setInterval"] });
  let now = 0;
  let ticks = 0;
  const ticker = createTicker(15, () => now);
  const off1 = ticker.subscribe(() => ticks++);
  // 第二個訂閱者帶動時間前進時，既有的也要知道。
  now = 5;
  const off2 = ticker.subscribe(() => ticks++);
  assert.strictEqual(ticks, 1);
  assert.strictEqual(ticker.now(), 5);
  ticks = 0;
  now = 15;
  mock.timers.tick(15);
  assert.strictEqual(ticks, 2);
  assert.strictEqual(ticker.now(), 15);
  off1();
  off2();
  mock.timers.tick(60);
  assert.strictEqual(ticks, 2);
  mock.timers.reset();
});
