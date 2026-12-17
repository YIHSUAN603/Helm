// helm-ctl influencedBy 閉包更新（§4.4）的純函式測試。
// 執行：node --experimental-strip-types tests/ctl-influence.test.ts
import assert from "node:assert";
import {
  influencersOf,
  isSelfInfluenced,
  withSendInfluence,
  withSpawnInfluence,
  withoutSession,
  type InfluenceMap,
} from "../src/ctl/influence.ts";

let passed = 0;
function check(name: string, cond: boolean) {
  assert.ok(cond, `FAIL: ${name}`);
  passed++;
  console.log(`  ok - ${name}`);
}

function setOf(map: InfluenceMap, id: string): string {
  return [...influencersOf(map, id)].sort().join(",");
}

const empty: InfluenceMap = new Map();
check("沒有紀錄 → 空集合", influencersOf(empty, "x").size === 0);

// A 開出 C：influencedBy(C) = {A}
let m = withSpawnInfluence(empty, "A", "C");
check("spawn：子 session 記下呼叫者", setOf(m, "C") === "A");
check("不就地修改原 map", empty.size === 0);

// C 再開出 D：influencedBy(D) = {C} ∪ influencedBy(C) = {A, C}
m = withSpawnInfluence(m, "C", "D");
check("spawn 帶上呼叫者自己的影響（閉包）", setOf(m, "D") === "A,C");

// 使用者原有的 B，被 A 送了文字：influencedBy(B) ∪= {A}
m = withSendInfluence(m, "A", "B");
check("send：target 記下呼叫者", setOf(m, "B") === "A");
// D 也對 B 送了：∪= {D, A, C}
m = withSendInfluence(m, "D", "B");
check("send 是聯集，原有的保留", setOf(m, "B") === "A,C,D");
check("對自己送不改變任何事", withSendInfluence(m, "B", "B") === m);

// 設計稿 §4.4 的三條繞路
check("繞路 1：核准自己 → 擋", isSelfInfluenced(m, "A", "A"));
check("繞路 2：A 開出 C，C 核准 A → 擋", isSelfInfluenced(m, "C", "A"));
check("繞路 3：A 對 B 送文字，B 核准 A → 擋", isSelfInfluenced(m, "B", "A"));
check("反方向允許：A 核准自己開出的 C", !isSelfInfluenced(m, "A", "C"));
check("無關的 session 允許", !isSelfInfluenced(m, "A", "Z"));
check("間接：D 核准 A（A 經由 C 影響 D）→ 擋", isSelfInfluenced(m, "D", "A"));

// session 關閉：只丟它自己的那一筆
const closed = withoutSession(m, "C");
check("關閉後自己的紀錄消失", influencersOf(closed, "C").size === 0);
check("出現在別人集合裡的 id 保留", setOf(closed, "D") === "A,C");
check("沒有紀錄的 id → 同一個參照", withoutSession(closed, "nope") === closed);

// 子 session 的集合不含自己
const self = withSpawnInfluence(new Map([["A", new Set(["X"])]]), "A", "X");
check("spawn 不把子 session 放進自己的集合", !influencersOf(self, "X").has("X"));

console.log(`ctl-influence: ${passed} checks passed`);
