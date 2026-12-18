// helm-ctl target 解析（§3）的純函式測試。
// 執行：node --experimental-strip-types tests/ctl-resolve-target.test.ts
import assert from "node:assert";
import { MIN_TARGET_PREFIX, resolvePrefix, resolveTarget } from "../src/ctl/resolveTarget.ts";

let passed = 0;
function check(name: string, cond: boolean) {
  assert.ok(cond, `FAIL: ${name}`);
  passed++;
  console.log(`  ok - ${name}`);
}

const sessions = [
  { id: "3f2a1111-aaaa" },
  { id: "3f2b2222-bbbb" },
  { id: "9c0d3333-cccc" },
];

function idOf(ref: string, caller = "9c0d3333-cccc", active: string | null = "3f2a1111-aaaa") {
  const r = resolveTarget(sessions, ref, caller, active);
  return r.ok ? r.id : r.failure.code;
}

check("完整 id", idOf("3f2b2222-bbbb") === "3f2b2222-bbbb");
check("唯一前綴", idOf("9c0d") === "9c0d3333-cccc");
check("前綴不分大小寫", idOf("9C0D") === "9c0d3333-cccc");
check("3 字元不足、4 字元唯一", idOf("3f2") === "not_found" && idOf("3f2a") === "3f2a1111-aaaa");
check("4 字元前綴撞兩個 → ambiguous", (() => {
  const r = resolveTarget([{ id: "abcd-1" }, { id: "abcd-2" }], "abcd", "x", null);
  return !r.ok && r.failure.code === "ambiguous" && r.failure.message.includes("matches 2 sessions");
})());
check(`短於 ${MIN_TARGET_PREFIX} 字元 → not_found`, idOf("9c0") === "not_found");
check("沒有符合 → not_found", idOf("ffff") === "not_found");
check("@self → 呼叫者", idOf("@self") === "9c0d3333-cccc");
check("@self 但呼叫者已不在 → not_found", idOf("@self", "gone-id") === "not_found");
check("@active → 使用者正在看的", idOf("@active") === "3f2a1111-aaaa");
check("@active 但沒有 active → not_found", idOf("@active", "x", null) === "not_found");
check("@active 指向不存在的 id → not_found", idOf("@active", "x", "ghost") === "not_found");
check("其他 @ 寫法不當成前綴", idOf("@sel") === "not_found");
check("not_found 帶原始 target", (() => {
  const r = resolveTarget(sessions, "zzzz", "x", null);
  return !r.ok && r.failure.message === "No session matches zzzz";
})());

// resolvePrefix（關掉的 session 清單）
check("resolvePrefix 完整 id", (() => {
  const r = resolvePrefix(["dead-0001"], "dead-0001");
  return r.ok && r.id === "dead-0001";
})());
check("resolvePrefix 前綴", (() => {
  const r = resolvePrefix(["dead-0001", "beef-0002"], "beef");
  return r.ok && r.id === "beef-0002";
})());
check("resolvePrefix 不接受 @self", !resolvePrefix(["@self"], "@self").ok);

// 名稱（§12.3 ①）：完整 id → 名稱 → 前綴
const names = new Map([["review", "3f2b2222-bbbb"], ["ghost", "gone-id"]]);
function idByName(ref: string) {
  const r = resolveTarget(sessions, ref, "9c0d3333-cccc", null, names);
  return r.ok ? r.id : r.failure.code;
}
check("名稱完全相符", idByName("review") === "3f2b2222-bbbb");
check("名稱不做前綴比對", idByName("rev") === "not_found");
check("名稱對到已不存在的 session → not_found", idByName("ghost") === "not_found");
check("前綴仍可用", idByName("9c0d") === "9c0d3333-cccc");

console.log(`ctl-resolve-target: ${passed} checks passed`);
