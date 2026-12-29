"""側欄版面：Space 清單與終端清單之間的分隔線、單一 Space 時收起導覽、精簡頁尾。"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

from harness import boot, dev_server, fresh_page  # noqa: E402
from playwright.sync_api import expect, sync_playwright  # noqa: E402

KEY = "helm.spaceNavHeight"

ADD_SPACES = """async count => {
  const { useWorkspaceStore } = await import('/src/store/workspaces.ts');
  for (let i = 0; i < count; i++) useWorkspaceStore.getState().createWorkspace();
}"""


def height(locator) -> float:
    return locator.bounding_box()["height"]


def near(actual: float, expected: float) -> bool:
    return abs(actual - expected) <= 1


def set_width(page, width: int) -> None:
    page.evaluate("""async w => {
      const { useSettingsStore } = await import('/src/store/settings.ts');
      useSettingsStore.getState().setSidebarWidth(w);
    }""", width)
    page.wait_for_timeout(100)


def set_filter(page, value: str) -> None:
    page.evaluate("""async value => {
      const { useSettingsStore } = await import('/src/store/settings.ts');
      useSettingsStore.getState().setSessionFilter(value);
    }""", value)


def reload(page) -> None:
    page.reload(wait_until="domcontentloaded")
    page.wait_for_selector(".session-item", timeout=30_000)
    page.wait_for_timeout(400)


def stored(page):
    return page.evaluate("key => localStorage.getItem(key)", KEY)


def shortcut(page, key: str) -> None:
    page.keyboard.press("Control+a")
    page.keyboard.press(key)


def check_footer(page) -> None:
    footer = page.locator(".sidebar-footer")
    help_button, settings = page.locator(".sidebar-help-btn"), page.locator(".settings-btn")
    for button in (help_button, settings):
        box = button.bounding_box()
        assert box["width"] >= 28 and box["height"] >= 28, box
    a, b = help_button.bounding_box(), settings.bounding_box()
    # 靠起始邊並排。
    assert near(a["x"], footer.bounding_box()["x"] + 8), a
    assert near(b["x"], a["x"] + a["width"] + 6) and near(a["y"], b["y"]), (a, b)
    expect(settings).to_have_accessible_name("設定")
    expect(settings).to_have_attribute("title", "設定")
    expect(settings).to_have_attribute("aria-pressed", "false")
    settings.focus()
    page.keyboard.press("Enter")
    expect(settings).to_have_attribute("aria-pressed", "true")
    # 焦點進了對話框，Esc 才會由對話框處理。
    expect(page.locator('[role="dialog"] :focus')).to_have_count(1)
    page.keyboard.press("Escape")
    expect(settings).to_have_attribute("aria-pressed", "false")
    expect(settings).to_be_focused()


def check_single_space(page) -> None:
    """一個 Space 時沒有導覽與分隔線，第二個出現就回來。"""
    nav, divider = page.locator(".space-navigation"), page.locator(".space-divider")
    terminal = page.locator('.pane[data-active="true"] .xterm-helper-textarea')
    expect(nav).to_have_count(0)
    expect(divider).to_have_count(0)
    terminal.focus()
    shortcut(page, "g")
    row = page.locator(".session-list .session-item.active")
    expect(row).to_be_focused()
    page.keyboard.press("Escape")
    expect(terminal).to_be_focused()

    # 空的單一 Space 仍有進入點。
    row.hover()
    row.locator(".close").click()
    row.locator(".confirm-yes").click()
    expect(page.locator(".session-item")).to_have_count(0)
    first = page.get_by_role("button", name="開啟第一個終端")
    create = page.locator(".sidebar-session-create")
    # 關閉後的焦點還原晚一個 frame；先等它落定，否則會搶走後面按鍵移動的焦點。
    expect(create).to_be_focused()
    first.focus()
    shortcut(page, "g")
    expect(create).to_be_focused()
    page.keyboard.press("Escape")
    expect(first).to_be_focused()
    page.keyboard.press("Enter")
    expect(page.locator(".session-item")).to_have_count(1)
    expect(create).not_to_have_attribute("data-region-entry", "true")

    page.evaluate(ADD_SPACES, 1)
    expect(nav).to_have_count(1)
    expect(divider).to_have_count(1)
    expect(divider).to_have_attribute("aria-orientation", "horizontal")


def check_delete_to_one(page) -> None:
    """刪到只剩一個 Space：焦點落在側欄，不掉到 body。"""
    manage = page.get_by_role("button", name="管理 Space")

    def delete() -> None:
        manage.click()
        page.get_by_role("menuitem", name="刪除 Space 與其中的終端").click()
        page.keyboard.press("Enter")
        expect(page.locator(".space-navigation, .space-divider")).to_have_count(0)
        page.wait_for_timeout(300)

    # 剩下的 Space 有終端：落在它的列上。
    page.locator(".space-navigation-space").last.click()
    delete()
    expect(page.locator(".session-item.active")).to_be_focused()

    # 剩下的 Space 是空的：落在「新增終端」。
    row = page.locator(".session-item")
    row.hover()
    row.locator(".close").click()
    row.locator(".confirm-yes").click()
    page.evaluate(ADD_SPACES, 1)
    page.locator(".space-navigation-space").last.click()
    delete()
    expect(page.locator(".sidebar-session-create")).to_be_focused()
    page.locator(".sidebar-session-create").click()
    expect(page.locator(".session-item")).to_have_count(1)


def check_divider(page) -> None:
    nav, divider = page.locator(".space-navigation"), page.locator(".space-divider")
    sessions = page.locator(".session-list")
    auto = height(nav)
    assert stored(page) is None
    box = divider.bounding_box()
    assert box["height"] >= 8, box
    # 熱區不增加版面高度：導覽與標題之間只有那條 1px 線。
    head = page.locator(".workspace-head").bounding_box()
    nav_box = nav.bounding_box()
    assert near(head["y"] - (nav_box["y"] + nav_box["height"]), 1), (head, nav_box)
    expect(page.locator(".workspace-head")).to_have_css("border-top-width", "0px")

    x, y = box["x"] + box["width"] / 2, box["y"] + box["height"] / 2
    page.mouse.move(x, y)
    page.mouse.down()
    assert near(height(nav), auto), "pressing must not move the divider"
    page.mouse.up()
    assert stored(page) is None, "a plain click must keep automatic mode"
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x, y - 60, steps=4)
    page.mouse.up()
    assert near(height(nav), auto - 60), (auto, height(nav))
    assert near(float(stored(page)), auto - 60), stored(page)
    expect(page.locator("body")).not_to_have_class("space-nav-resizing")

    divider.focus()
    expect(divider).to_be_focused()
    assert divider.evaluate("e => getComputedStyle(e, '::after').height") == "3px"
    page.keyboard.press("ArrowDown")
    assert near(height(nav), auto - 44), height(nav)
    page.keyboard.press("ArrowUp")
    page.keyboard.press("ArrowUp")
    assert near(height(nav), auto - 76), height(nav)
    expect(divider).to_be_focused()
    expect(divider).to_have_attribute("aria-valuenow", str(round(height(nav))))
    page.keyboard.press("Enter")
    assert stored(page) is None and near(height(nav), auto)

    page.keyboard.press("ArrowUp")
    divider.dblclick()
    assert stored(page) is None and near(height(nav), auto)

    # 往下拖到底：停在終端清單剩 160px 的地方。
    box = divider.bounding_box()
    page.mouse.move(x, box["y"] + box["height"] / 2)
    page.mouse.down()
    page.mouse.move(x, 590, steps=4)
    page.mouse.up()
    assert near(height(sessions), 160), height(sessions)
    assert near(float(stored(page)), height(nav)), (stored(page), height(nav))
    divider.dblclick()

    divider.focus()
    # 列表的移動鍵在把手上不作用；Esc 回終端機。
    for key in ("j", "k"):
        page.keyboard.press(key)
        expect(divider).to_be_focused()
    page.keyboard.press("Escape")
    expect(page.locator('.pane[data-active="true"] .xterm-helper-textarea')).to_be_focused()

    divider.focus()
    page.keyboard.press("ArrowUp")
    saved = stored(page)
    reload(page)
    assert stored(page) == saved and near(height(nav), float(saved)), (saved, height(nav))

    # 較高視窗留下的高度：終端清單仍有 160px，儲存值不被改寫。
    page.evaluate("key => localStorage.setItem(key, '2000')", KEY)
    reload(page)
    assert height(sessions) >= 159, height(sessions)
    assert stored(page) == "2000"
    footer = page.locator(".sidebar-footer").bounding_box()
    assert footer["y"] + footer["height"] <= 601, footer
    # 從畫面上的高度起算：往下已到上限，往上一步就看得到變化。
    shown = height(nav)
    divider.focus()
    page.keyboard.press("ArrowDown")
    assert near(height(nav), shown) and near(float(stored(page)), shown), (shown, stored(page))
    page.keyboard.press("ArrowUp")
    assert near(height(nav), shown - 16), (shown, height(nav))
    page.keyboard.press("Enter")


def check_auto_minimum(page) -> None:
    """自動模式也保留 160px，往下調不會讓 Space 清單縮小。"""
    nav, divider = page.locator(".space-navigation"), page.locator(".space-divider")
    page.set_viewport_size({"width": 800, "height": 500})
    page.wait_for_timeout(200)
    assert stored(page) is None
    assert near(height(page.locator(".session-list")), 160), height(page.locator(".session-list"))
    footer = page.locator(".sidebar-footer").bounding_box()
    assert footer["y"] + footer["height"] <= 501, footer
    shown = height(nav)
    divider.focus()
    page.keyboard.press("ArrowDown")
    assert near(height(nav), shown), (shown, height(nav))
    page.keyboard.press("Enter")
    page.set_viewport_size({"width": 800, "height": 600})
    page.wait_for_timeout(200)


def check_stable_height(page) -> None:
    """新增 Space、等待列出現或消失時，Space 清單與終端清單的位置都不變。"""
    set_state = """async args => {
      const { useSessionStore } = await import('/src/store/sessions.ts');
      const s = useSessionStore.getState();
      s.setAgentState(s.sessions[0].id, ...args);
    }"""
    prompts = page.locator(".space-navigation-session")
    boxes = lambda: [page.locator(s).bounding_box() for s in
                     (".space-navigation", ".workspace-head", ".session-list")]
    for fixed in (False, True):
        if fixed:
            page.locator(".space-divider").focus()
            page.keyboard.press("ArrowUp")
        before = boxes()
        page.evaluate(set_state, ["waiting", "npm install", "approval"])
        expect(prompts).to_have_count(1)
        assert boxes() == before, ("waiting", fixed, before, boxes())
        page.evaluate(set_state, ["thinking"])
        expect(prompts).to_have_count(0)
        assert boxes() == before, ("answered", fixed, before, boxes())
        count = page.locator(".space-navigation-space").count()
        page.evaluate(ADD_SPACES, 3)
        expect(page.locator(".space-navigation-space")).to_have_count(count + 3)
        assert boxes() == before, ("added", fixed, before, boxes())
        # 介面實際走的路徑：切到新 Space 並進入改名。下方標題的內容會換，只看清單本身。
        page.evaluate("""async () => {
          const { newEmptyWorkspace } = await import('/src/commands/actions.ts');
          const { useUiStore } = await import('/src/store/ui.ts');
          useUiStore.getState().setRenamingWorkspaceId(newEmptyWorkspace());
        }""")
        expect(page.locator(".workspace-rename-input")).to_be_focused()
        page.keyboard.press("Escape")
        assert boxes()[0] == before[0], ("created", fixed, before, boxes())
        page.locator(".space-navigation-space").first.click()
    page.locator(".space-divider").dblclick()
    assert stored(page) is None


def check_fixed_height_drag(page) -> None:
    """固定高度下仍能拖曳排序 Space。"""
    nav, rows = page.locator(".space-navigation"), page.locator(".space-navigation-space")
    page.locator(".space-divider").focus()
    page.keyboard.press("ArrowUp")
    assert stored(page) is not None
    nav.evaluate("e => { e.scrollTop = 0; }")
    titles = lambda: rows.evaluate_all("els => els.map(e => e.title)")
    before = titles()
    source, target = rows.nth(0).bounding_box(), rows.nth(2).bounding_box()
    x = source["x"] + source["width"] / 2
    page.mouse.move(x, source["y"] + source["height"] / 2)
    page.mouse.down()
    page.mouse.move(x, target["y"] + target["height"] * 0.75, steps=8)
    expect(nav.locator(".sidebar-drop-line")).to_have_count(1)
    page.mouse.up()
    page.wait_for_timeout(300)
    assert titles()[:3] == [before[1], before[2], before[0]], (before[:3], titles()[:3])
    page.locator(".space-divider").dblclick()


def check_unmount_mid_drag(page) -> None:
    """拖到一半分隔線被卸載，body class 要清掉。"""
    box = page.locator(".space-divider").bounding_box()
    x, y = box["x"] + box["width"] / 2, box["y"] + box["height"] / 2
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x, y - 20, steps=2)
    expect(page.locator("body")).to_have_class("space-nav-resizing")
    set_filter(page, "workspace")
    expect(page.locator(".space-divider")).to_have_count(0)
    expect(page.locator("body")).not_to_have_class("space-nav-resizing")
    page.mouse.up()
    set_filter(page, "all")


def check_current_space_filter(page) -> None:
    """「目前 Space」篩選：取消刪除後進入點仍在；刪掉後焦點落在側欄。"""
    page.evaluate(ADD_SPACES, 2)
    set_filter(page, "workspace")
    # 最後建立的 Space 是空的；選它，再取消一次刪除確認。
    select = """async index => {
      const { useSessionStore } = await import('/src/store/sessions.ts');
      const { useWorkspaceStore } = await import('/src/store/workspaces.ts');
      const list = useWorkspaceStore.getState().workspaces;
      useSessionStore.getState().selectWorkspace(list.at(index).id);
    }"""
    page.evaluate(select, -1)
    create = page.locator(".sidebar-session-create")
    manage = page.get_by_role("button", name="管理 Space")

    def ask_delete() -> None:
        manage.click()
        page.get_by_role("menuitem", name="刪除 Space 與其中的終端").click()

    ask_delete()
    page.keyboard.press("Escape")
    expect(manage).to_be_focused()
    page.get_by_role("button", name="開啟第一個終端").focus()
    shortcut(page, "g")
    expect(create).to_be_focused()

    # 刪中間的 Space：接手的是下一個，不是清單第一個。
    names = page.evaluate("""async () => {
      const { useWorkspaceStore } = await import('/src/store/workspaces.ts');
      return useWorkspaceStore.getState().workspaces.map((space) => space.name);
    }""")
    assert len(names) == 3 and len(set(names)) == 3, names
    page.evaluate(select, 1)
    ask_delete()
    page.keyboard.press("Enter")
    expect(page.locator(".workspace-head")).to_contain_text(names[2])
    expect(create).to_be_focused()

    # 從有終端的 Space 刪除，接手的是空的 Space。
    page.evaluate(select, 0)
    page.evaluate("""async () => {
      const { useWorkspaceStore } = await import('/src/store/workspaces.ts');
      const ws = useWorkspaceStore.getState();
      for (const space of ws.workspaces.slice(1, -1)) ws.deleteWorkspace(space.id);
    }""")
    expect(page.locator(".session-item")).to_have_count(1)
    ask_delete()
    page.keyboard.press("Enter")
    expect(page.locator(".session-item")).to_have_count(0)
    page.wait_for_timeout(300)
    expect(create).to_be_focused()
    set_filter(page, "all")
    create.click()
    expect(page.locator(".session-item")).to_have_count(1)


def main() -> int:
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        for width in (180, 220):
            context, page = fresh_page(browser, width=800, height=600)
            boot(page)
            set_width(page, width)
            check_footer(page)
            check_single_space(page)
            check_delete_to_one(page)
            check_current_space_filter(page)
            page.evaluate(ADD_SPACES, 1)
            check_stable_height(page)
            page.evaluate(ADD_SPACES, 20)
            check_auto_minimum(page)
            check_fixed_height_drag(page)
            check_unmount_mid_drag(page)
            page.locator(".space-divider").dblclick()
            check_divider(page)
            print(f"  ok - sidebar layout at {width}px")
            context.close()
        browser.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
