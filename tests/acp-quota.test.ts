import assert from "node:assert/strict";
import { test as check } from "node:test";
import { AcpClient } from "../src/acp/client.ts";
import { decodeInitializeResult } from "../src/acp/decode.ts";
import { decodeQuotaStatus } from "../src/acp/quota.ts";
import type { PlanUsage } from "../src/agents/hookEvents.ts";

// claude-agent-acp 0.119.2 實際送出的格式。
const STATUS = {
  pools: [
    { poolId: "seven_day_opus", state: "available", meters: [{ meterId: "seven_day", usedPercent: 90, window: "P7D" }] },
    {
      poolId: "plan", label: "Plan usage", state: "available", meters: [
        { meterId: "five_hour", usedPercent: 2.5, window: "PT5H", resetsAt: "2026-12-24T19:40:00.000Z", status: "ok" },
        { meterId: "seven_day", usedPercent: 49.5, window: "P7D", resetsAt: "2026-12-29T04:00:00.000Z", status: "ok" },
      ],
    },
    { poolId: "extra_usage", state: "unavailable", meters: [] },
  ],
};
const USAGE = {
  fiveHourLeftPercent: 97.5, fiveHourResetsAt: Date.UTC(2026, 11, 24, 19, 40) / 1000,
  sevenDayLeftPercent: 50.5, sevenDayResetsAt: Date.UTC(2026, 11, 29, 4) / 1000,
};
const plan = (...meters: unknown[]) => ({ pools: [{ poolId: "plan", meters }] });

check("reads the plan windows as remaining percent and unix seconds", () => {
  assert.deepEqual(decodeQuotaStatus(STATUS), USAGE);
});

check("reads the Codex pool by window length and ignores premium and credits", () => {
  // codex-acp 2.18.0 在每週額度用盡時實際送出的格式。
  assert.deepEqual(decodeQuotaStatus({ pools: [
    { poolId: "codex", state: "exhausted", meters: [
      { meterId: "primary", usedPercent: 0, window: "PT5H", resetsAt: "2026-12-24T19:55:59.000Z" },
      { meterId: "secondary", usedPercent: 100, window: "P7D", resetsAt: "2026-12-27T11:33:19.000Z", status: "exceeded" },
    ] },
    { poolId: "premium", meters: [] },
    { poolId: "credits", state: "exhausted", meters: [{ meterId: "balance", remaining: 0, status: "exceeded" }] },
  ] }), {
    fiveHourLeftPercent: 100, fiveHourResetsAt: Date.UTC(2026, 11, 24, 19, 55, 59) / 1000,
    sevenDayLeftPercent: 0, sevenDayResetsAt: Date.UTC(2026, 11, 27, 11, 33, 19) / 1000,
  });
});

check("over-limit and exceeded windows have nothing left", () => {
  assert.equal(decodeQuotaStatus(plan({ meterId: "five_hour", usedPercent: 130 }))?.fiveHourLeftPercent, 0);
  assert.equal(decodeQuotaStatus(plan({ meterId: "five_hour", status: "exceeded" }))?.fiveHourLeftPercent, 0);
  assert.equal(decodeQuotaStatus(plan({ meterId: "five_hour", usedPercent: 92, status: "exceeded" }))?.fiveHourLeftPercent, 0);
});

check("one bad window does not drop the other, and no plan quota is null", () => {
  assert.deepEqual(
    decodeQuotaStatus(plan(null, { meterId: "five_hour", usedPercent: "1" }, { meterId: "seven_day", usedPercent: 10, resetsAt: "bad" })),
    { sevenDayLeftPercent: 90, sevenDayResetsAt: undefined },
  );
  for (const value of [null, {}, { pools: [] }, { pools: "x" }, plan(), plan({ meterId: "five_hour" }), { pools: [STATUS.pools[0]] }]) {
    assert.equal(decodeQuotaStatus(value), null);
  }
});

check("the client requests quota/status and forwards usable pushes", async () => {
  const sent: { id: number; method: string }[] = [];
  const pushed: PlanUsage[] = [];
  const client = new AcpClient((line) => sent.push(JSON.parse(line)), {
    onSessionUpdate() {},
    onPermissionRequest: async () => ({ outcome: "cancelled" }),
    onPlanUsage: (usage) => pushed.push(usage),
  });
  const receive = (message: object) => client.receive(JSON.stringify({ jsonrpc: "2.0", ...message }));
  client.requestQuotaStatus();
  assert.equal(sent[0].method, "quota/status");
  receive({ id: sent[0].id, result: STATUS });
  await new Promise((resolve) => setTimeout(resolve));
  receive({ method: "quota/status_update", params: { pools: [] } });
  receive({ method: "quota/status_update", params: STATUS });
  assert.deepEqual(pushed, [USAGE, USAGE]);
  // 查詢失敗不影響連線，也不會變成未處理的 rejection。
  client.requestQuotaStatus();
  receive({ id: sent[1].id, error: { code: -32601, message: "Method not found" } });
  await new Promise((resolve) => setTimeout(resolve));
  assert.equal(pushed.length, 2);
});

check("the quota capability is decoded", () => {
  assert.deepEqual(decodeInitializeResult({ protocolVersion: 1, agentCapabilities: { quota: {} } })?.agentCapabilities.quota, {});
  assert.equal(decodeInitializeResult({ protocolVersion: 1 })?.agentCapabilities.quota, undefined);
  const malformed = decodeInitializeResult({ protocolVersion: 1, agentCapabilities: { loadSession: true, quota: true } });
  assert.equal(malformed?.agentCapabilities.loadSession, true);
  assert.equal(malformed?.agentCapabilities.quota, undefined);
});
