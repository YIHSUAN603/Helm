"""Sidebar drag/reorder, driven as real pointer gestures.

This is the v0.20.1 regression class. `sidebarOrder.ts` was correct and fully
unit-tested, yet the feature was dead on Windows: the transport (HTML5 DnD) was
swallowed by WebView2's native IDropTarget. Nothing below asserts the pure
algebra -- `tests/sidebar-order.test.ts` already owns that. What is asserted here
is that a *pointer gesture on the actual rows* moves the actual list, plus the
DOM preconditions the fix identified as load-bearing:

  * `touch-action: none` on the draggable rows -- without it WebView2 reads a
    vertical drag over the scrolling list as a scroll and fires pointercancel.
  * a press only becomes a drag past DRAG_THRESHOLD_PX, so an ordinary click
    still selects the row.
  * the click that ends a real drag is swallowed, so a row you only moved does
    not also get activated.

Chromium-on-Windows is not WebView2, so this cannot reproduce the IDropTarget
bug itself. It does lock in the contract that replaced it, which is what stops a
future refactor from quietly reverting to a transport with the same flaw.
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from harness import Results, boot, dev_server, fresh_page, sidebar_order  # noqa: E402
from playwright.sync_api import sync_playwright  # noqa: E402

# Must stay > DRAG_THRESHOLD_PX (5) in dragContext.tsx, or the press never
# becomes a drag and every assertion below would pass for the wrong reason.
STEP = 14

# The sidebar marks the active row with a class (`.session-item.active`);
# `data-active` is the *pane's* attribute, not the row's.
ACTIVE_ID_JS = """
() => {
  const el = document.querySelector('.session-item.active');
  return el ? el.getAttribute('data-session-id') : null;
}
"""


def add_sessions(page, count):
    """Add shell sessions to the current Space."""
    for _ in range(count):
        page.locator(".sidebar-session-create").click()


def drag_row(page, from_idx, to_idx, settle=320):
    """Press row `from_idx`, cross the threshold, move onto row `to_idx`, release.

    Moves in several steps: the controller hit-tests groups live on every move
    and only arms the drag past the threshold, so a single jump would skip the
    arming move entirely.
    """
    rows = page.locator(".session-item")
    src = rows.nth(from_idx).bounding_box()
    dst = rows.nth(to_idx).bounding_box()
    assert src and dst, "rows must be laid out"

    sx = src["x"] + src["width"] / 2
    sy = src["y"] + src["height"] / 2
    # Aim past the target's midpoint in the direction of travel so pointerHalf()
    # resolves to the far side -- the insertion index a user would read off the
    # indicator.
    going_down = to_idx > from_idx
    ty = dst["y"] + (dst["height"] * 0.75 if going_down else dst["height"] * 0.25)
    tx = dst["x"] + dst["width"] / 2

    page.mouse.move(sx, sy)
    page.mouse.down()
    page.mouse.move(sx, sy + (STEP if going_down else -STEP))
    page.wait_for_timeout(60)
    for i in range(1, 5):
        page.mouse.move(sx + (tx - sx) * i / 4, sy + (ty - sy) * i / 4)
        page.wait_for_timeout(40)
    page.mouse.move(tx, ty)
    page.wait_for_timeout(80)
    page.mouse.up()
    page.wait_for_timeout(settle)


def space_order(page):
    return page.eval_on_selector_all(
        ".space-navigation-space", "els => els.map(e => e.getAttribute('title'))"
    )


def selected_space(page):
    return page.locator('.space-navigation-space[aria-current="true"]').get_attribute("title")


def space_row(page, title):
    return page.locator('.space-navigation-space[title="%s"]' % title)


def drag_to(page, source, x, y):
    """從 source 中心拖到 (x, y)，停住不放開。"""
    box = source.bounding_box()
    sx = box["x"] + box["width"] / 2
    sy = box["y"] + box["height"] / 2
    page.mouse.move(sx, sy)
    page.mouse.down()
    page.mouse.move(sx, sy + (STEP if y > sy else -STEP))
    page.wait_for_timeout(60)
    page.mouse.move(x, y, steps=4)
    page.wait_for_timeout(80)


def release(page):
    page.mouse.up()
    page.wait_for_timeout(320)


def point_in(locator, fraction):
    box = locator.bounding_box()
    return box["x"] + box["width"] / 2, box["y"] + box["height"] * fraction


def check_spaces(r, page):
    """Space 清單的拖曳排序。"""
    page.evaluate("""async () => {
      const { useWorkspaceStore } = await import('/src/store/workspaces.ts');
      const ws = useWorkspaceStore.getState();
      ws.renameWorkspace(ws.workspaces[0].id, 'Alpha');
      for (const name of ['Bravo', 'Charlie']) ws.renameWorkspace(ws.createWorkspace(), name);
    }""")
    r.eq("three Spaces in creation order", space_order(page), ["Alpha", "Bravo", "Charlie"])
    r.eq(
        "Space rows set touch-action:none",
        page.eval_on_selector(".space-navigation-space", "e => getComputedStyle(e).touchAction"),
        "none",
    )
    r.eq("sanity: Alpha is selected", selected_space(page), "Alpha")

    drag_to(page, space_row(page, "Bravo"), *point_in(space_row(page, "Charlie"), 0.75))
    r.eq("an insertion line shows in the Spaces list",
         page.locator(".space-navigation .sidebar-drop-line").count(), 1)
    r.eq("the dragged Space is dimmed",
         page.locator('.space-block[data-dragging="true"] .space-navigation-space').get_attribute("title"),
         "Bravo")
    release(page)
    r.eq("dragging a Space down reorders it", space_order(page), ["Alpha", "Charlie", "Bravo"])
    r.eq("dragging does not change the selection", selected_space(page), "Alpha")

    drag_to(page, space_row(page, "Bravo"), *point_in(space_row(page, "Alpha"), 0.25))
    release(page)
    r.eq("dragging a Space up reorders it", space_order(page), ["Bravo", "Alpha", "Charlie"])
    r.eq("still the same selection", selected_space(page), "Alpha")

    page.reload(wait_until="domcontentloaded")
    page.wait_for_selector(".session-item", timeout=30_000)
    page.wait_for_timeout(400)
    r.eq("Space order survives a reload", space_order(page), ["Bravo", "Alpha", "Charlie"])

    space_row(page, "Alpha").click()
    page.wait_for_timeout(280)
    r.eq("a plain click still selects a Space", selected_space(page), "Alpha")

    # --- 兩種清單互不接受對方的拖曳 -----------------------------------
    add_sessions(page, 1)
    sessions_before = sidebar_order(page)
    spaces_before = space_order(page)
    drag_to(page, page.locator(".session-item").first, *point_in(space_row(page, "Charlie"), 0.75))
    r.eq("a session drag paints nothing in the Spaces list",
         page.locator(".space-navigation .sidebar-drop-line").count(), 0)
    release(page)
    r.eq("a session drag cannot land in the Spaces list", space_order(page), spaces_before)
    r.eq("and leaves the sessions alone", sidebar_order(page), sessions_before)

    drag_to(page, space_row(page, "Bravo"), *point_in(page.locator(".session-item").last, 0.75))
    r.eq("a Space drag paints nothing in the session list",
         page.locator(".session-list .sidebar-drop-line").count(), 0)
    release(page)
    r.eq("a Space drag over the sessions changes nothing",
         (space_order(page), sidebar_order(page)), (spaces_before, sessions_before))

    # --- 等待快速列：屬於所在 Space 的區塊，本身不能起拖 ---------------
    page.evaluate("""async () => {
      const { useSessionStore } = await import('/src/store/sessions.ts');
      const s = useSessionStore.getState();
      s.setAgentState(s.activeId, 'waiting', 'Pick one', 'question');
    }""")
    quick = page.locator(".space-navigation-session")
    quick.wait_for()
    drag_to(page, quick, *point_in(space_row(page, "Charlie"), 0.75))
    release(page)
    r.eq("dragging from a waiting row moves nothing", space_order(page), spaces_before)

    # 再加一個 Space，讓來源與目標不相鄰：沒有移動時斷言一定失敗。
    page.evaluate("""async () => {
      const { useWorkspaceStore } = await import('/src/store/workspaces.ts');
      const ws = useWorkspaceStore.getState();
      ws.renameWorkspace(ws.createWorkspace(), 'Delta');
    }""")
    r.eq("waiting block sits between Delta and the list head",
         space_order(page), ["Bravo", "Alpha", "Charlie", "Delta"])

    drag_to(page, space_row(page, "Delta"), *point_in(quick, 0.5))
    r.check(
        "the insertion line never lands inside a Space block",
        page.locator(".space-block .sidebar-drop-line").count() == 0
        and page.locator(".space-navigation > .sidebar-drop-line").count() == 1,
    )
    release(page)
    r.eq("hovering a waiting row counts as its owning Space",
         space_order(page), ["Bravo", "Alpha", "Delta", "Charlie"])


def check_cancelled_drags(r, page):
    """取消拖曳後不可吞掉之後的點擊；Escape 後放開按鍵的那一下仍要吞掉。"""
    order = space_order(page)
    selected = selected_space(page)
    source, other = [name for name in order if name != selected][:2]

    drag_to(page, space_row(page, source), *point_in(space_row(page, other), 0.5))
    page.keyboard.press("Escape")
    page.mouse.move(*point_in(space_row(page, source), 0.5))
    release(page)
    r.eq("releasing after Escape does not select the dragged Space", selected_space(page), selected)

    drag_to(page, space_row(page, source), *point_in(space_row(page, other), 0.5))
    # 滑鼠在 Chromium 的 pointerId 固定為 1。
    page.evaluate("() => window.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1 }))")
    # 沒有 pointerdown 的 click（鍵盤啟動也是這種）：取消後不可被吞掉。
    space_row(page, other).evaluate("e => e.click()")
    page.wait_for_timeout(280)
    r.eq("after pointercancel the next click selects that Space", selected_space(page), other)
    release(page)
    space_row(page, selected).click()
    page.wait_for_timeout(280)
    r.eq("and so does a real click", selected_space(page), selected)
    r.eq("cancelled drags reorder nothing", space_order(page), order)


def check_space_autoscroll(r, page):
    """Space 清單溢出時，拖到下緣會捲動，放開落在最後。"""
    page.evaluate("""async () => {
      const { useWorkspaceStore } = await import('/src/store/workspaces.ts');
      for (let i = 0; i < 20; i++) useWorkspaceStore.getState().createWorkspace();
    }""")
    nav = page.locator(".space-navigation")
    nav.evaluate("e => { e.scrollTop = 0; }")
    page.wait_for_timeout(100)
    order = space_order(page)
    box = nav.bounding_box()
    drag_to(page, space_row(page, order[0]), box["x"] + box["width"] / 2, box["y"] + box["height"] - 4)
    page.wait_for_timeout(1500)
    r.check("holding a Space drag at the bottom edge scrolls the Spaces list",
            nav.evaluate("e => e.scrollTop > 0 && e.scrollTop >= e.scrollHeight - e.clientHeight - 1"),
            "scrollTop %r" % nav.evaluate("e => e.scrollTop"))
    release(page)
    r.eq("releasing there drops the Space at the end", space_order(page), order[1:] + order[:1])


def check_scrolled_sessions(r, page):
    """捲動過的終端清單：被裁切掉的部分不可接住拖到 Space 清單上的指標。"""
    page.evaluate("""async () => {
      const { useSessionStore } = await import('/src/store/sessions.ts');
      for (let i = 0; i < 30; i++) useSessionStore.getState().createSession();
    }""")
    page.wait_for_timeout(500)
    page.eval_on_selector(".session-list", "e => { e.scrollTop = e.scrollHeight; }")
    page.wait_for_timeout(100)
    before = sidebar_order(page)
    source = page.locator(".session-item").nth(len(before) - 4)
    box = source.bounding_box()
    x, y = point_in(page.locator(".space-navigation"), 0.5)
    page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
    page.mouse.down()
    page.mouse.move(box["x"] + box["width"] / 2, box["y"] - STEP)
    page.wait_for_timeout(60)
    page.mouse.move(x, y)
    # 不久等：指標在清單上緣之外時會持續往上捲，要在裁切部分仍蓋住指標時放開。
    r.check(
        "precondition: the clipped session group still extends under the pointer",
        page.eval_on_selector(".workspace-group", "(e, y) => e.getBoundingClientRect().top < y", y),
    )
    release(page)
    r.eq("releasing a scrolled session drag over the Spaces list changes nothing",
         sidebar_order(page), before)


def main():
    r = Results()
    with dev_server():
        with sync_playwright() as p:
            b = p.chromium.launch()
            ctx, page = fresh_page(b)
            boot(page)

            # --- DOM preconditions the Windows fix depends on ---------------
            ta = page.eval_on_selector(".session-item", "e => getComputedStyle(e).touchAction")
            r.eq("session rows set touch-action:none (else WebView2 pointercancel)", ta, "none")

            add_sessions(page, 3)
            order = sidebar_order(page)
            if not r.check("4 sessions present to reorder", len(order) == 4, "got %d" % len(order)):
                return r.report("sidebar-drag")

            # --- a press below the threshold is a click, never a move -------
            before = sidebar_order(page)
            box = page.locator(".session-item").nth(0).bounding_box()
            page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
            page.mouse.down()
            page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2 + 3)
            page.mouse.up()
            page.wait_for_timeout(280)
            r.eq("a 3px press (< threshold) does not reorder", sidebar_order(page), before)
            r.eq(
                "that press still activated the row (ordinary click not swallowed)",
                page.evaluate(ACTIVE_ID_JS),
                before[0],
            )

            # --- drag down -------------------------------------------------
            before = sidebar_order(page)
            moved = before[0]
            drag_row(page, 0, 2)
            after = sidebar_order(page)
            r.check(
                "dragging row 0 down past row 2 moves it (pointer transport works)",
                after != before,
                "order unchanged: %r" % (after,),
            )
            r.check(
                "dragged session is no longer first",
                after.index(moved) > 0,
                "index %d in %r" % (after.index(moved), after),
            )
            r.eq("no session lost or duplicated", sorted(after), sorted(before))

            # --- drag back up ----------------------------------------------
            idx = sidebar_order(page).index(moved)
            drag_row(page, idx, 0)
            back = sidebar_order(page)
            r.eq("dragging it back to the top restores first position", back[0], moved)
            r.eq("still no session lost or duplicated", sorted(back), sorted(before))

            # --- the click that ends a real drag is swallowed ---------------
            # pointerup precedes click, so React state cannot gate it; without
            # the capture-phase swallow a row you only moved would also activate.
            page.locator(".session-item").nth(3).click()
            page.wait_for_timeout(280)
            active_before = page.evaluate(ACTIVE_ID_JS)
            r.eq(
                "sanity: a plain click activates the clicked row",
                active_before,
                sidebar_order(page)[3],
            )
            drag_row(page, 0, 2)
            r.eq(
                "a completed drag leaves the active session unchanged (click swallowed)",
                page.evaluate(ACTIVE_ID_JS),
                active_before,
            )

            check_spaces(r, page)
            check_cancelled_drags(r, page)
            check_scrolled_sessions(r, page)
            check_space_autoscroll(r, page)

            ctx.close()
            b.close()
    return r.report("sidebar-drag")


if __name__ == "__main__":
    raise SystemExit(main())
