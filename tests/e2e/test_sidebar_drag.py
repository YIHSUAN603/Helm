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


def check_mixed_group_order(r, page):
    """群組成員分屬不同 agent 分類：插在非首位成員之前，等於插在整個群組之前。"""
    order = page.evaluate("""async () => {
      const { useSessionStore } = await import('/src/store/sessions.ts');
      const { splitPane } = await import('/src/commands/actions.ts');
      const store = () => useSessionStore.getState();
      const g1 = store().sessions[0].id;
      const b = store().createSession();
      const g2 = splitPane(g1, 'row');
      const w = store().createSession();
      const names = { [g1]: 'g1', [b]: 'b', [g2]: 'g2', [w]: 'w' };
      const { workspaceId } = store().sessions[0];
      const read = () => store().sessions.map((s) => names[s.id]).join(' ');
      const before = read();
      store().reorderSession(b, workspaceId, g2);
      return [before, read()];
    }""")
    r.eq("reorderSession resolves a non-first group member to the group's start", order, ["g1 b g2 w", "b g1 g2 w"])


def check_tree(r, page):
    """巢狀的 worker 列：只在同層之間排序，上層帶著整棵子樹移動。"""
    names = page.evaluate("""async () => {
      const { useSessionStore } = await import('/src/store/sessions.ts');
      const { recordSpawn } = await import('/src/ctl/runtime.ts');
      const s = useSessionStore.getState();
      const ids = { P: s.sessions[0].id };
      // worker 在全域陣列裡排在所有上層列之後，和實際使用時一樣。
      for (const name of ['A', 'B', 'w1', 'w2', 'g']) ids[name] = s.createSession();
      recordSpawn(ids.P, ids.w1, undefined);
      recordSpawn(ids.P, ids.w2, undefined);
      recordSpawn(ids.w1, ids.g, undefined);
      return Object.fromEntries(Object.entries(ids).map(([name, id]) => [id, name]));
    }""")
    ids = {name: sid for sid, name in names.items()}
    page.wait_for_timeout(200)

    def order():
        return " ".join(names[sid] for sid in sidebar_order(page))

    def row(name):
        return page.locator('.session-item[data-session-id="%s"]' % ids[name])

    def drag(name, target, fraction):
        """拖過去放開；回傳放開前插入線緊接在哪一列之後（沒有線為 None）。"""
        drag_to(page, row(name), *point_in(row(target), fraction))
        above = page.evaluate("""() => document.querySelector('.session-list .sidebar-drop-line')
          ?.previousElementSibling?.getAttribute('data-session-id') ?? null""")
        release(page)
        return names.get(above)

    r.eq("workers render beneath their opener", order(), "P w1 g w2 A B")
    lefts = [row(name).bounding_box()["x"] for name in ("P", "w1", "g")]
    r.check("each level is indented further", lefts[0] < lefts[1] < lefts[2], str(lefts))

    r.eq("below a parent, the line is after its subtree", drag("B", "P", 0.75), "w2")
    r.eq("a root dropped below a parent lands after the subtree, not at the end", order(), "P w1 g w2 B A")
    r.eq("hovering a descendant counts as after its root", drag("A", "g", 0.25), "w2")
    r.eq("and drops there", order(), "P w1 g w2 A B")

    r.eq("a parent over its own subtree shows no line", drag("P", "w2", 0.75), None)
    r.eq("and moves nothing", order(), "P w1 g w2 A B")
    # 縮排留下的空隙：在 w2 左緣與上層列左緣之間，不在任何列上。
    _, y = point_in(row("w2"), 0.5)
    drag_to(page, row("P"), row("w2").bounding_box()["x"] - 4, y)
    r.eq("the gutter beside a worker is not empty space",
         page.locator(".session-list .sidebar-drop-line, .workspace-group.drag-over").count(), 0)
    release(page)
    r.eq("a parent released beside its own worker moves nothing", order(), "P w1 g w2 A B")

    r.eq("a worker over another root shows no line", drag("w1", "A", 0.75), None)
    r.eq("and cannot leave its parent", order(), "P w1 g w2 A B")

    r.eq("a worker below its sibling: line after the sibling", drag("w1", "w2", 0.75), "w2")
    r.eq("workers reorder among themselves, carrying their own", order(), "P w2 w1 g A B")
    r.eq("below the last sibling, the line is after its subtree", drag("w2", "g", 0.75), "g")
    r.eq("the worker lands last among its siblings", order(), "P w1 g w2 A B")

    r.eq("a parent to the end: line after the last root", drag("P", "B", 0.75), "B")
    r.eq("a parent carries its workers", order(), "A B P w1 g w2")

    # --- 最窄的側欄：第三層之後不再縮排，標題、按鈕與 ACP 待審批都放得下 ---
    deep, deeper = page.evaluate("""async (g) => {
      const { useSessionStore } = await import('/src/store/sessions.ts');
      const { useSettingsStore } = await import('/src/store/settings.ts');
      const { recordSpawn } = await import('/src/ctl/runtime.ts');
      useSettingsStore.setState({ sidebarWidth: 180 });
      const s = useSessionStore.getState();
      const made = [s.createSession(), s.createSession()];
      recordSpawn(g, made[0], undefined);
      recordSpawn(made[0], made[1], undefined);
      for (const id of made) s.renameSession(id, 'a title much longer than the narrow sidebar');
      s.setDetectedAgent(made[0], 'codex', 'Codex');
      s.setAgentRunning(made[0], true);
      useSessionStore.setState((st) => ({ sessions: st.sessions.map((x) => x.id !== made[1] ? x : {
        ...x, kind: 'acp', agentId: 'claude-code', agentState: 'waiting', pendingApproval: 'Bash: x',
      }) }));
      return made;
    }""", ids["g"])
    page.wait_for_timeout(200)
    measure = """e => {
      const box = q => { const b = (q ? e.querySelector(q) : e)?.getBoundingClientRect();
        return b && [b.left, b.right, b.width]; };
      return { depth: e.dataset.depth, row: box(''), name: box('.session-name'), mark: box('.agent-mark'),
        mode: box('.sidebar-mode'), actions: box('.session-actions'),
        modeText: e.querySelector('.sidebar-mode')?.scrollWidth,
        buttons: [...e.querySelectorAll('.session-actions button')].filter(b => b.offsetWidth > 0).length,
        list: e.closest('.session-list').clientWidth, scroll: e.closest('.session-list').scrollWidth };
    }"""
    rows = [page.locator('.session-item[data-session-id="%s"]' % sid) for sid in (deep, deeper)]
    third, fourth = (el.evaluate(measure) for el in rows)
    r.eq("depth keeps counting past the visual cap", [third["depth"], fourth["depth"]], ["3", "4"])
    r.eq("but the indent stops at three levels", fourth["row"][0], third["row"][0])
    r.check("the list does not scroll sideways", third["scroll"] <= third["list"], str(third))
    r.check("a nested title keeps readable width", third["name"][2] >= 60, str(third))
    rows[0].hover()
    third = rows[0].evaluate(measure)
    r.check("hover actions stay inside the row and clear the agent mark",
            third["actions"][1] <= third["row"][1] and third["mark"][1] <= third["actions"][0], str(third))

    def approval_row(language, width):
        page.evaluate("""async ([language, width]) => {
          (await import('/src/store/language.ts')).useLanguageStore.getState().setName(language);
          (await import('/src/store/settings.ts')).useSettingsStore.setState({ sidebarWidth: width });
        }""", [language, width])
        rows[1].hover()
        page.wait_for_timeout(150)
        return rows[1].evaluate(measure)

    for language in ("zh-TW", "en"):
        narrow = approval_row(language, 180)
        r.check("%s at 180px: hover actions do not cover the ACP approval label" % language,
                narrow["mode"][1] <= narrow["actions"][0] + 0.5 and narrow["mode"][2] >= 40, str(narrow))
        if language == "zh-TW":
            r.check("zh-TW at 180px: the approval label is not shortened",
                    narrow["modeText"] <= narrow["mode"][2] + 1, str(narrow))
        default = approval_row(language, 220)
        r.eq("%s at the default width: all three buttons stay" % language, default["buttons"], 3)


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

            ctx, page = fresh_page(b)
            boot(page)
            check_tree(r, page)
            ctx.close()

            ctx, page = fresh_page(b)
            boot(page)
            check_mixed_group_order(r, page)
            ctx.close()
            b.close()
    return r.report("sidebar-drag")


if __name__ == "__main__":
    raise SystemExit(main())
