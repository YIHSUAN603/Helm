"""Exercise background Space status updates and keyboard focus at 180 px."""
import sys

from harness import boot, dev_server, fresh_page
from playwright.sync_api import expect, sync_playwright
from test_notification_actions import NOTIFY, PTY


RECIPE_SPACE = """
localStorage.setItem('helm.workspaces', JSON.stringify([
  { id: 'recipe', name: 'Recipe', collapsed: false,
    recipe: { command: 'echo from-recipe', env: { FROM_RECIPE: '1' } } },
]));
"""

PTY_SPY = """
window.ptySpawns = [];
window.terminalWrites = [];
export async function ptySpawn(options) { window.ptySpawns.push(options); }
export async function ptyResize() {}
export async function ptyWrite(id, data) { window.terminalWrites.push({ id, data }); }
export async function ptyKill() {}
export async function onPtyExit() { return () => {}; }
"""


def check_cold_start_recipe(browser) -> None:
    """冷啟動自動開的終端套用資料夾與 env，但不執行啟動指令。"""
    context, page = fresh_page(browser)
    page.add_init_script(RECIPE_SPACE)
    page.route("**/src/ipc/pty.ts*", lambda route: route.fulfill(
        body=PTY_SPY, content_type="text/javascript"))
    boot(page)
    page.wait_for_timeout(600)
    assert page.evaluate("window.ptySpawns[0].env.FROM_RECIPE") == "1"
    assert "from-recipe" not in page.evaluate("JSON.stringify(window.terminalWrites)")
    # 對照組：明確新增的終端仍會執行，證明上面的斷言看得到指令。
    page.locator(".sidebar-session-create").click()
    page.wait_for_function("JSON.stringify(window.terminalWrites).includes('from-recipe')")
    context.close()


def check_replaced_prompt_scrolls(browser) -> None:
    """同一個終端換了提示（內容或種類）要再捲到畫面內，且不搶焦點。"""
    context, page = fresh_page(browser, width=800, height=600)
    boot(page)
    first = page.evaluate("""async () => {
      const { useSessionStore } = await import('/src/store/sessions.ts');
      const { useWorkspaceStore } = await import('/src/store/workspaces.ts');
      for (let i = 0; i < 20; i++) useWorkspaceStore.getState().createWorkspace();
      return useSessionStore.getState().activeId;
    }""")
    terminal = page.locator('.pane[data-active="true"] .xterm-helper-textarea')
    terminal.focus()
    nav = page.locator(".space-navigation")

    def prompt(text: str, kind: str) -> None:
        page.evaluate("""async ([id, text, kind]) => {
          const { useSessionStore } = await import('/src/store/sessions.ts');
          useSessionStore.getState().setAgentState(id, 'waiting', text, kind);
        }""", [first, text, kind])
        page.wait_for_timeout(150)

    prompt("first", "question")
    for text, kind in (("second", "question"), ("second", "plan"), ("run it", "approval")):
        nav.evaluate("e => { e.scrollTop = e.scrollHeight; }")
        page.wait_for_timeout(100)
        assert nav.evaluate("e => e.scrollTop") > 0, "the Spaces list must overflow"
        prompt(text, kind)
        visible = page.evaluate("""() => {
          const nav = document.querySelector('.space-navigation').getBoundingClientRect();
          const row = document.querySelector('.space-navigation-session').getBoundingClientRect();
          return row.top >= nav.top - 1 && row.bottom <= nav.bottom + 1;
        }""")
        assert visible, ("replaced prompt not scrolled into view", text, kind)
        expect(terminal).to_be_focused()
    context.close()


def main() -> int:
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        check_cold_start_recipe(browser)
        check_replaced_prompt_scrolls(browser)
        context, page = fresh_page(browser, width=800, height=600)

        def mock_ipc(module: str, source: str) -> None:
            page.route(f"**/src/ipc/{module}.ts*", lambda route: route.fulfill(
                body=source, content_type="text/javascript"))

        mock_ipc("pty", PTY)
        mock_ipc("notify", NOTIFY)
        boot(page)
        ids = page.evaluate("""async () => {
          const { useSessionStore } = await import('/src/store/sessions.ts');
          const { useWorkspaceStore } = await import('/src/store/workspaces.ts');
          const { useSettingsStore } = await import('/src/store/settings.ts');
          useSettingsStore.getState().setSidebarWidth(180);
          const ws = useWorkspaceStore.getState();
          ws.renameWorkspace(ws.workspaces[0].id, 'Helm');
          const api = ws.createWorkspace();
          ws.renameWorkspace(api, 'API');
          const s = useSessionStore.getState();
          const current = s.activeId;
          s.setDetectedAgent(current, 'claude-code', 'Claude Code');
          const waiting = s.createSession(undefined, api, undefined, undefined, { activate: false });
          s.setDetectedAgent(waiting, 'codex', 'Codex');
          const running = s.createSession(undefined, api, undefined, undefined, { activate: false });
          s.setDetectedAgent(running, 'claude-code', 'Claude Code');
          s.setAgentState(running, 'thinking');
          return { waiting, current };
        }""")
        page.wait_for_function("id => window.hasPty(id)", arg=ids["current"])
        assert round(page.locator(".sidebar").bounding_box()["width"]) == 180
        terminal = page.locator('.pane[data-active="true"] .xterm-helper-textarea')
        terminal.focus()

        page.evaluate("""async id => {
          const { useSessionStore } = await import('/src/store/sessions.ts');
          useSessionStore.getState().setAgentState(id, 'waiting', 'Confirm API access', 'question');
        }""", arg=ids["waiting"])
        waiting_row = page.locator(".space-navigation-session")
        expect(waiting_row).to_contain_text("Confirm API access")
        expect(waiting_row).to_contain_text("待回答")
        expect(terminal).to_be_focused()
        api = page.locator('.space-navigation-button[title="API"]')
        expect(api).to_have_count(1)

        def shortcut(key: str) -> None:
            page.keyboard.press("Control+a")
            page.keyboard.press(key)

        helm = page.locator('.space-navigation-button[title="Helm"]')
        shortcut("g")
        expect(helm).to_be_focused()
        page.keyboard.press("j")
        expect(api).to_be_focused()
        page.keyboard.press("Enter")
        expect(api).to_be_focused()
        expect(api).to_have_attribute("aria-current", "true")
        sessions = page.locator(".session-list .session-item")
        space_rows = page.locator(".space-navigation-button")
        page.keyboard.press("l")
        expect(sessions.first).to_be_focused()
        page.keyboard.press("k")
        expect(space_rows.last).to_be_focused()
        page.keyboard.press("ArrowDown")
        expect(sessions.first).to_be_focused()
        page.keyboard.press("j")
        expect(sessions.last).to_be_focused()
        page.keyboard.press("ArrowUp")
        expect(sessions.first).to_be_focused()
        page.keyboard.press("h")
        expect(helm).to_be_focused()
        page.keyboard.press("G")
        expect(space_rows.last).to_be_focused()
        page.keyboard.press("g")
        expect(helm).to_be_focused()
        page.keyboard.press("Alt+j")
        expect(helm).to_be_focused()
        page.keyboard.press("ArrowDown")
        expect(api).to_be_focused()
        page.keyboard.press("ArrowDown")
        expect(waiting_row).to_be_focused()
        page.keyboard.press("Enter")
        page.wait_for_function("id => window.hasPty(id)", arg=ids["waiting"])
        expect(terminal).to_be_focused()
        page.keyboard.type("answer")
        page.wait_for_function(
            "id => window.terminalWrites.filter(w => w.id === id).map(w => w.data).join('').includes('answer')",
            arg=ids["waiting"],
        )

        shortcut("g")
        expect(page.locator(".space-navigation [data-region-entry]")).to_be_focused()
        page.keyboard.press("Home")
        expect(helm).to_be_focused()
        page.keyboard.press("ArrowDown")
        expect(api).to_be_focused()
        page.keyboard.press("ArrowDown")
        expect(waiting_row).to_be_focused()
        page.evaluate("""async id => {
          const { useSessionStore } = await import('/src/store/sessions.ts');
          useSessionStore.getState().setAgentState(id, 'thinking');
        }""", arg=ids["waiting"])
        expect(waiting_row).to_have_count(0)
        expect(api).to_contain_text("2 執行中")
        expect(api).to_be_focused()

        trigger = page.get_by_role("button", name="新增 Space")
        trigger.focus()
        page.keyboard.press("Enter")
        expect(page.get_by_role("menuitem", name="新增空白 Space")).to_be_focused()
        page.keyboard.press("j")
        expect(page.get_by_role("menuitem").last).to_be_focused()
        page.keyboard.press("k")
        expect(page.get_by_role("menuitem", name="新增空白 Space")).to_be_focused()
        page.keyboard.press("Escape")
        expect(trigger).to_be_focused()
        page.keyboard.press("Enter")
        page.keyboard.press("Enter")
        rename = page.get_by_role("textbox", name="重新命名 Space")
        expect(rename).to_be_focused()
        rename.fill("Acceptance Space")
        rename.press("Enter")
        manage = page.get_by_role("button", name="管理 Space")
        expect(manage).to_be_focused()
        expect(page.locator(".session-list .session-item")).to_have_count(0)
        first_terminal = page.get_by_role("button", name="開啟第一個終端")
        shortcut("g")
        page.keyboard.press("ArrowRight")
        expect(page.locator(".sidebar-session-create")).to_be_focused()
        page.keyboard.press("ArrowLeft")
        expect(page.locator(".space-navigation [data-region-entry]")).to_be_focused()
        page.keyboard.press("Escape")
        expect(first_terminal).to_be_focused()
        shortcut("i")
        expect(first_terminal).to_be_focused()
        page.keyboard.press("Enter")
        expect(terminal).to_be_focused()

        manage.focus()
        page.keyboard.press("Enter")
        page.keyboard.press("End")
        expect(page.get_by_role("menuitem", name="刪除 Space 與其中的終端")).to_be_focused()
        page.keyboard.press("Enter")
        page.keyboard.press("Escape")
        expect(manage).to_be_focused()
        page.keyboard.press("Enter")
        page.keyboard.press("End")
        page.keyboard.press("Enter")
        page.keyboard.press("Enter")
        neighbor = page.locator('.space-navigation-button[aria-current="true"]')
        expect(neighbor).to_be_focused()
        expect(neighbor).to_have_attribute("title", "API")
        expect(page.locator('.space-navigation-button[title="Acceptance Space"]')).to_have_count(0)

        # 鍵盤排序：移一格、到頭尾夾住、焦點留在該列、不改變選取。
        def titles() -> list[str]:
            return page.eval_on_selector_all(
                ".space-navigation-space", "els => els.map(e => e.getAttribute('title'))")

        helm.focus()
        for key, order in (
            ("Shift+ArrowUp", ["Helm", "API"]),
            ("Shift+ArrowDown", ["API", "Helm"]),
            ("Shift+J", ["API", "Helm"]),
            ("Shift+K", ["Helm", "API"]),
            ("Shift+J", ["API", "Helm"]),
        ):
            page.keyboard.press(key)
            page.wait_for_timeout(100)
            assert titles() == order, (key, titles())
            expect(helm).to_be_focused()
        expect(api).to_have_attribute("aria-current", "true")

        # 第一個（預設）Space 和其他 Space 一樣能刪，重新載入後不會復活。
        page.keyboard.press("Shift+K")
        helm.click()
        expect(helm).to_have_attribute("aria-current", "true")
        manage.click()
        page.get_by_role("menuitem", name="刪除 Space 與其中的終端").click()
        page.get_by_role("button", name="確認（Enter）").click()
        expect(helm).to_have_count(0)
        expect(api).to_have_attribute("aria-current", "true")

        def assert_only_api_left() -> None:
            assert titles() == ["API"], titles()
            manage.click()
            expect(page.get_by_role("menuitem", name="重新命名 Space")).to_have_count(1)
            expect(page.get_by_role("menuitem", name="刪除 Space 與其中的終端")).to_have_count(0)
            page.keyboard.press("Escape")
            assert page.evaluate("""async () => {
              const { useSessionStore, focusedWorkspaceId } = await import('/src/store/sessions.ts');
              const { useWorkspaceStore } = await import('/src/store/workspaces.ts');
              const ids = useWorkspaceStore.getState().workspaces.map(w => w.id);
              const state = useSessionStore.getState();
              return ids.includes(focusedWorkspaceId(state)) && !ids.includes('default')
                && state.sessions.every(s => ids.includes(s.workspaceId))
                && (state.emptyWorkspaceId === null || ids.includes(state.emptyWorkspaceId));
            }"""), "something still points at a deleted Space"

        assert_only_api_left()
        page.reload(wait_until="domcontentloaded")
        page.wait_for_selector(".session-item", timeout=30_000)
        page.wait_for_timeout(400)
        assert_only_api_left()

        context.close()
        browser.close()
    print("  ok - 180 px Space navigation, background waiting, keyboard handoff and deletion")
    return 0


if __name__ == "__main__":
    sys.exit(main())
