// helm-ctl 穩定名稱（§12.3 ①）與父子關係（§12.3 ③）的純函式測試。
// 執行：node --experimental-strip-types tests/ctl-names.test.ts
import assert from "node:assert";
import { NAME_MAX, nameIndex, validateName } from "../src/ctl/names.ts";
import { childrenOf } from "../src/ctl/lineage.ts";

let passed = 0;
function check(name: string, cond: boolean) {
  assert.ok(cond, `FAIL: ${name}`);
  passed++;
  console.log(`  ok - ${name}`);
}

const code = (name: string) => validateName(name)?.code ?? "ok";

check("一般名稱", code("worker-1") === "ok" && code("review.G5_01") === "ok");
check("3 字元的十六進位名稱不會被當前綴，允許", code("abc") === "ok" && code("1") === "ok");
check("4 字元以上只有十六進位 → bad_name", code("dead") === "bad_name" && code("1234") === "bad_name");
check("UUID 形狀（含 -）→ bad_name", code("3f2a-0001") === "bad_name");
check("十六進位判斷不分大小寫", code("DEAD") === "bad_name");
check("夾一個非 a-f 字母就允許", code("deadx") === "ok");
check("空字串", code("") === "bad_name");
check("空白", code("a b") === "bad_name");
check("@ 開頭（保留給 @self 等）", code("@me") === "bad_name");
check("- 開頭（會被當成選項）", code("-x") === "bad_name");
check("非 ASCII", code("背景") === "bad_name");
check("長度上限", code("w".repeat(NAME_MAX)) === "ok" && code("w".repeat(NAME_MAX + 1)) === "bad_name");
check(
  "像前綴的錯誤訊息點出原因",
  validateName("beef")?.message.includes("looks like a session id prefix") === true,
);

const index = nameIndex(new Map([["id-1", "a"], ["id-2", "b"]]));
check("nameIndex 反查", index.get("a") === "id-1" && index.get("b") === "id-2" && index.size === 2);

const parents = new Map([
  ["c1", "p"],
  ["c2", "p"],
  ["g1", "c1"],
  ["dead-child", "p"],
]);
const ids = ["c2", "p", "x", "g1", "c1"];
check("直接子 session，依 ids 順序", JSON.stringify(childrenOf(parents, ids, "p")) === '["c2","c1"]');
check("孫 session 不算", !childrenOf(parents, ids, "p").includes("g1"));
check("已不存在的子 session 不列", !childrenOf(parents, ids, "p").includes("dead-child"));
check("沒有子 session", childrenOf(parents, ids, "x").length === 0);

console.log(`ctl-names: ${passed} checks passed`);
