// helm-ctl 穩定名稱（§12.3 ①）與父子關係（§12.3 ③）的純函式測試。
// 執行：node --experimental-strip-types tests/ctl-names.test.ts
import assert from "node:assert";
import { NAME_MAX, nameIndex, validateName } from "../src/ctl/names.ts";
import { childrenOf, closesOnExit, moveToEnd, pruneSpawnedBy, treeLeafFirst } from "../src/ctl/lineage.ts";
import { isReadyForFirstMessage, launcherForCommand } from "../src/ctl/firstMessage.ts";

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

// close --tree 的順序
// root ─┬─ k1 ─── g1
//       └─ k2（已關）─── g2
const tree = new Map([
  ["k1", "root"],
  ["k2", "root"],
  ["g1", "k1"],
  ["g2", "k2"],
  ["other", "elsewhere"],
]);
const alive = ["root", "k1", "g1", "g2", "other"];
const order = treeLeafFirst(tree, alive, "root");
check("由葉往根、root 最後", JSON.stringify(order) === '["g1","k1","g2","root"]');
check("穿過已關閉的中間節點找到孫 session", order.includes("g2") && !order.includes("k2"));
check("不相干的 session 不在樹裡", !order.includes("other"));
check("沒有子 session 時只有 root", JSON.stringify(treeLeafFirst(tree, alive, "other")) === '["other"]');
check("root 已關閉時只回傳存活的子孫", JSON.stringify(treeLeafFirst(tree, ["g2"], "k2")) === '["g2"]');
const cyclic = new Map([["x", "y"], ["y", "x"]]);
check("成環不會無窮迴圈", treeLeafFirst(cyclic, ["x", "y"], "x").length === 2);
check("只有自己存活的環沒有祖先", pruneSpawnedBy(cyclic, new Set(["x"])).size === 0);
check("存活節點成環時切斷回邊", pruneSpawnedBy(cyclic, new Set(["x", "y"])).size === 1);
const saved = pruneSpawnedBy(tree, new Set(["g2", "root", "k1", "other"]));
check("保留已關閉的中間節點", saved.get("g2") === "k2" && saved.get("k2") === "root");
check("另一條路徑仍能接到走訪過的根", saved.get("k1") === "root");
check("丟掉已關閉的分支與沒有存活祖先的關係", saved.size === 3 && !saved.has("other") && !saved.has("g1"));
const shared = new Map([["b", "a"], ["c1", "b"], ["c2", "b"], ["c3", "b"]]);
const pruned = pruneSpawnedBy(shared, new Set(["c1", "c2", "a", "c3"]));
check("三個存活子節點共用已關閉的中間節點時保留全部四筆關係",
  pruned.size === 4 && [...shared].every(([child, parent]) => pruned.get(child) === parent));
check("呼叫者移到最後", JSON.stringify(moveToEnd(["g1", "k1", "root"], "k1")) === '["g1","root","k1"]');
check("呼叫者不在其中時不變", JSON.stringify(moveToEnd(["a", "b"], "z")) === '["a","b"]');

// 跑完自動關閉
check("worker 正常結束就關閉", closesOnExit("root", "claude -p hi ; exit", 0));
check("失敗或結束碼不明時保留", !closesOnExit("root", "claude -p hi ; exit", 1) && !closesOnExit("root", "claude -p hi ; exit", null));
check("使用者自己開的、或沒有啟動指令的保留", !closesOnExit(null, "claude", 0) && !closesOnExit("root", undefined, 0));
check("還原的終端保留（啟動指令是接續指令）", !closesOnExit("root", "claude --resume abc", 0, true));

// new --command / --prompt
const l = launcherForCommand("  claude --model opus ");
check("臨時 launcher 以第一個字當標題", l.label === "claude" && l.command === "  claude --model opus " && l.profileId === null);
check("只認 7501 的 idle", isReadyForFirstMessage({ state: "idle" }));
check(
  "blocked（trust 對話框）、working、沒有回報都不算就緒",
  !isReadyForFirstMessage({ state: "blocked", kind: "approval" }) &&
    !isReadyForFirstMessage({ state: "working" }) &&
    !isReadyForFirstMessage(undefined),
);

console.log(`ctl-names: ${passed} checks passed`);
