"""Exercise background Space status updates and keyboard focus at 180 px."""
import sys

from harness import boot, dev_server, fresh_page
from playwright.sync_api import expect, sync_playwright
from test_notification_actions import NOTIFY, PTY


def main() -> int:
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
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

        shortcut("g")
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
        expect(api).to_be_focused()
        page.keyboard.press("G")
        expect(space_rows.last).to_be_focused()
        page.keyboard.press("g")
        expect(api).to_be_focused()
        page.keyboard.press("Alt+j")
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
        expect(neighbor).to_have_attribute("title", "Helm")
        expect(page.locator('.space-navigation-button[title="Acceptance Space"]')).to_have_count(0)

        context.close()
        browser.close()
    print("  ok - 180 px Space navigation, background waiting, keyboard handoff and deletion")
    return 0


if __name__ == "__main__":
    sys.exit(main())
