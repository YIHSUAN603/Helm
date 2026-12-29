// ACP `quota/status`／`quota/status_update`（unstable）：帳號層級的方案額度。純函式。
//
// 每次都是完整快照。只取方案本身的池（Claude 是 `plan`、Codex 是 `codex`）裡的 5 小時與每週視窗；
// 各模型的每週額度、額外用量與 credits 是別的池，不能混進工具列的方案用量。
import type { PlanUsage } from "../agents/hookEvents.ts";
import { read, record } from "./decode.ts";

type Meter = Record<string, unknown>;

/** 各轉接器的方案池，以及池裡哪個 meter 是 5 小時／每週視窗。 */
const PLAN_POOLS = new Map<unknown, { five(meter: Meter): boolean; seven(meter: Meter): boolean }>([
  // 同一池裡另有也是 P7D 的 seven_day_overage_included，所以認 meterId。
  ["plan", { five: ({ meterId }) => meterId === "five_hour", seven: ({ meterId }) => meterId === "seven_day" }],
  // primary／secondary 的長度依方案而定，所以認視窗長度。
  ["codex", { five: ({ window }) => window === "PT5H", seven: ({ window }) => window === "P7D" }],
]);

interface MeterUsage {
  leftPercent: number;
  resetsAt?: number;
}

function items(value: unknown): Meter[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => read(record, item)).filter((item) => item !== null);
}

function meterUsage(meter: Meter | undefined): MeterUsage | undefined {
  if (!meter) return undefined;
  const { usedPercent, status, resetsAt } = meter;
  let used: number;
  // 額度用盡時以狀態為準：轉接器可能沒給百分比，或給的是用盡前讀到的舊值。
  if (status === "exceeded") used = 100;
  else if (typeof usedPercent === "number" && Number.isFinite(usedPercent)) used = usedPercent;
  else return undefined;
  const reset = typeof resetsAt === "string" ? Date.parse(resetsAt) : NaN;
  return {
    // 超額時 usedPercent 可以大於 100。
    leftPercent: Math.max(0, Math.min(100, 100 - used)),
    ...(Number.isFinite(reset) && { resetsAt: Math.floor(reset / 1000) }),
  };
}

/** 沒有方案額度（API key、尚未取得、格式不符）時回 null，呼叫端保留上一次的值。 */
export function decodeQuotaStatus(value: unknown): PlanUsage | null {
  const status = read(record, value);
  const plan = items(status?.pools).find(({ poolId }) => PLAN_POOLS.has(poolId));
  const match = PLAN_POOLS.get(plan?.poolId);
  if (!plan || !match) return null;
  const meters = items(plan.meters);
  const five = meterUsage(meters.find(match.five));
  const seven = meterUsage(meters.find(match.seven));
  if (!five && !seven) return null;
  return {
    ...(five && { fiveHourLeftPercent: five.leftPercent, fiveHourResetsAt: five.resetsAt }),
    ...(seven && { sevenDayLeftPercent: seven.leftPercent, sevenDayResetsAt: seven.resetsAt }),
  };
}
