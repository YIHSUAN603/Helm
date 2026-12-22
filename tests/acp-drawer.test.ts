// ACP 終端機抽屜的純函式測試（不需 GUI / Tauri）。
// 執行：node --experimental-strip-types tests/acp-drawer.test.ts
import assert from "node:assert";
import {
  clampDrawerHeight,
  drawerHeightAfterDrag,
  drawerPtyId,
  isDrawerPtyId,
  normalizeDrawerState,
  sameDrawerState,
  toggleDrawerState,
  DRAWER_DEFAULT_HEIGHT,
  DRAWER_MIN_CONVERSATION,
  DRAWER_MIN_HEIGHT,
  DRAWER_STORED_MAX,
} from "../src/acp/drawer.ts";

let passed = 0;
function check(name: string, cond: boolean) {
  assert.ok(cond, `FAIL: ${name}`);
  passed++;
  console.log(`  ok - ${name}`);
}

// ---- PTY id ----
{
  const sid = "8f0c2c1e-0000-4000-8000-000000000001";
  check("抽屜 PTY id 與 session id 不同", drawerPtyId(sid) !== sid);
  check("抽屜 PTY id 以 session id 開頭（可追溯）", drawerPtyId(sid).startsWith(sid));
  check("isDrawerPtyId 認得抽屜 id", isDrawerPtyId(drawerPtyId(sid)));
  check("一般 session id 不是抽屜 id", !isDrawerPtyId(sid));
  // Tauri 事件名稱只允許英數與 - / : _，pty://exit/<id> 要合法。
  check("id 可用在 Tauri 事件名稱", /^[A-Za-z0-9\-/:_]+$/.test(drawerPtyId(sid)));
}

// ---- 高度夾取 ----
{
  check("一般情況照原值", clampDrawerHeight(300, 800) === 300);
  check("不小於最小高度", clampDrawerHeight(10, 800) === DRAWER_MIN_HEIGHT);
  check("上方保留對話區", clampDrawerHeight(790, 800) === 800 - DRAWER_MIN_CONVERSATION);
  check("pane 太小時以最小高度為準", clampDrawerHeight(300, 100) === DRAWER_MIN_HEIGHT);
  check("非有限值退回預設高度", clampDrawerHeight(Number.NaN, 800) === DRAWER_DEFAULT_HEIGHT);
  check("結果取整數", Number.isInteger(clampDrawerHeight(123.6, 800)));
  check("往上拖（clientY 變小）變高", drawerHeightAfterDrag(240, 500, 400, 800) === 340);
  check("往下拖變矮", drawerHeightAfterDrag(240, 500, 600, 800) === 140);
  check("拖曳同樣受上下限限制", drawerHeightAfterDrag(240, 500, -1000, 800) === 800 - DRAWER_MIN_CONVERSATION);
}

// ---- 開關 ----
{
  check("第一次開啟給預設高度", sameDrawerState(toggleDrawerState(undefined), { open: true, height: DRAWER_DEFAULT_HEIGHT }));
  check("關閉保留高度", sameDrawerState(toggleDrawerState({ open: true, height: 321 }), { open: false, height: 321 }));
  check("再開沿用高度", sameDrawerState(toggleDrawerState({ open: false, height: 321 }), { open: true, height: 321 }));
}

// ---- 快照欄位 ----
{
  check("合法值原樣保留", sameDrawerState(normalizeDrawerState({ open: true, height: 300 }), { open: true, height: 300 }));
  check("非物件 → undefined", normalizeDrawerState("open") === undefined && normalizeDrawerState(null) === undefined);
  check("陣列 → undefined", normalizeDrawerState([true, 200]) === undefined);
  check("open 缺漏 → undefined", normalizeDrawerState({ height: 200 }) === undefined);
  check("高度缺漏 → 預設", normalizeDrawerState({ open: false })?.height === DRAWER_DEFAULT_HEIGHT);
  check("高度過大 → 上限", normalizeDrawerState({ open: true, height: 99999 })?.height === DRAWER_STORED_MAX);
  check("高度過小 → 最小值", normalizeDrawerState({ open: true, height: -5 })?.height === DRAWER_MIN_HEIGHT);
  check("sameDrawerState 比內容", sameDrawerState({ open: true, height: 1 }, { open: true, height: 1 }));
  check("sameDrawerState：undefined 與有值不同", !sameDrawerState(undefined, { open: false, height: 240 }));
}

console.log(`\nacp-drawer: ${passed} checks passed`);
