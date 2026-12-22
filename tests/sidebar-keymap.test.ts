// 執行：node --experimental-strip-types tests/sidebar-keymap.test.ts
import assert from "node:assert";
import {
  resolveSidebarShortcut,
  SIDEBAR_TABLE,
  type SidebarKeyLike,
} from "../src/components/SessionSidebar/sidebarKeymap.ts";

let passed = 0;
function check(name: string, actual: string | null, expected: string | null) {
  assert.strictEqual(actual, expected, `FAIL: ${name}`);
  passed++;
  console.log(`  ok - ${name}`);
}

const res = (e: SidebarKeyLike | string) =>
  resolveSidebarShortcut(typeof e === "string" ? { key: e } : e);

check("session Enter activates", res("Enter"), "activate-session");
check("session h returns to parent", res("h"), "focus-parent");
check("session l is unmapped", res("l"), null);
check("r renames the terminal", res("r"), "rename");
check("F2 renames", res("F2"), "rename");
check("Escape returns to terminal", res("Escape"), "focus-terminal");
check("f chooses current workspace folder", res("f"), "choose-folder");
check("unmapped key is ignored", res("q"), null);

// Letters aligned with the global layer: c/w/x mirror Ctrl+A c / w / x.
check("c creates a session here", res("c"), "new-session");
check("w creates an empty Space", res("w"), "new-workspace");
check("x requests destructive action", res("x"), "request-delete");
check("Delete requests destructive action", res("Delete"), "request-delete");
check("Backspace requests destructive action", res("Backspace"), "request-delete");
// 釘選與封存：p / e。封存刻意不用 a（舊的新增 session 鍵，見下一段）。
check("p toggles the pin", res("p"), "toggle-pin");
check("e archives the terminal", res("e"), "archive");
check("Ctrl+e does not archive", res({ key: "e", ctrlKey: true }), null);
check("P (Shift) is not the pin key", res({ key: "P", shiftKey: true }), null);
// The pre-realignment letters must be inert, not silently aliased.
check("legacy a is no longer new-session", res("a"), null);
check("legacy A is no longer new-workspace", res("A"), null);

// Bare keys only: the global layer and the OS own the modified variants.
check("Ctrl+r does not rename", res({ key: "r", ctrlKey: true }), null);
check("Alt+f does not choose folder", res({ key: "f", altKey: true }), null);
check("Cmd+x does not delete", res({ key: "x", metaKey: true }), null);
check("Ctrl+Enter does not activate", res({ key: "Enter", ctrlKey: true }), null);
// Shift must stay allowed — some keys carry it in the character itself.
check("Shift is allowed through", res({ key: "r", shiftKey: true } as SidebarKeyLike), "rename");

// Reordering: Shift is the only modifier the region layer allows, so it is the
// discriminator between "move the cursor" and "move the thing".
check(
  "Shift+Up moves a session up",
  res({ key: "ArrowUp", shiftKey: true } as SidebarKeyLike),
  "move-up",
);
check(
  "Shift+Down moves a session down",
  res({ key: "ArrowDown", shiftKey: true } as SidebarKeyLike),
  "move-down",
);
check("Shift+K moves up", res({ key: "K", shiftKey: true } as SidebarKeyLike), "move-up");
check(
  "Shift+J moves down",
  res({ key: "J", shiftKey: true } as SidebarKeyLike),
  "move-down",
);
// The regression that would break list navigation: a bare arrow must fall
// through to handleListKey, not reorder.
check("bare Up is left to list navigation", res("ArrowUp"), null);
check("bare Down is left to list navigation", res("ArrowDown"), null);
// CapsLock+k reports "K" without shiftKey and must not reorder.
check("CapsLock K does not reorder", res("K"), null);
check(
  "Ctrl+Shift+Up does not reorder",
  res({ key: "ArrowUp", shiftKey: true, ctrlKey: true } as SidebarKeyLike),
  null,
);

// Table sanity: no key is claimed twice.
{
  const seen = new Set<string>();
  for (const b of SIDEBAR_TABLE) {
    for (const k of b.keys) {
      // Shift-qualified bindings occupy a different slot than their bare form,
      // so a future bare-arrow binding still trips this.
      const slot = `${b.shift ? "Shift+" : ""}${k}`;
      assert.ok(!seen.has(slot), `FAIL: key ${JSON.stringify(slot)} bound twice`);
      seen.add(slot);
    }
  }
}
passed++;
console.log("  ok - no key is bound twice");

console.log(`sidebar-keymap: ${passed} checks passed`);
