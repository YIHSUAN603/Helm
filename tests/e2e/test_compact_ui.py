"""Exercise narrow-window controls, approval details and keyboard navigation."""

import re
import sys

from harness import boot, dev_server, fresh_page
from playwright.sync_api import expect, sync_playwright
from test_notification_actions import APPROVAL, NOTIFY, PTY


def mock_module(page, module: str, source: str) -> None:
    page.route(
        f"**/src/ipc/{module}.ts*",
        lambda route: route.fulfill(body=source, content_type="text/javascript"),
    )


def main() -> int:
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        _, page = fresh_page(browser, width=800, height=600)
        mock_module(page, "pty", PTY)
        mock_module(page, "notify", NOTIFY)
        mock_module(page, "codexUsage", """
            export async function codexPlanUsage() {
              return { fiveHourLeftPercent: 34, fiveHourResetsAt: 1893456000 };
            }
        """)
        boot(page)
        expect(page.locator("html")).to_have_attribute("lang", "zh-TW")

        page.get_by_role("button", name="＋ 終端").click()
        expect(page.locator(".session-item")).to_have_count(2)
        launcher = page.get_by_role("button", name="選擇終端類型")
        launcher.click()
        expect(page.get_by_role("menuitem").locator(".sidebar-launcher-label")).to_have_text([
            "Shell", "Claude Code", "Codex",
        ])
        expect(page.get_by_role("menuitem").locator(".sidebar-mode")).to_have_text([
            "終端", "終端", "終端",
        ])
        expect(page.get_by_role("menuitem", name="Shell")).to_be_focused()
        page.keyboard.press("End")
        expect(page.get_by_role("menuitem", name="在獨立分支開新終端")).to_be_focused()
        page.keyboard.press("ArrowUp")
        acp_entry = page.get_by_role("menuitem", name="ACP", exact=True)
        expect(acp_entry).to_be_focused()
        page.keyboard.press("Enter")
        acp_menu = page.get_by_role("menu", name="ACP", exact=True)
        expect(acp_menu.get_by_role("menuitem", name="返回工作階段類型")).to_be_focused()
        expect(acp_menu.locator(".sidebar-launcher-label")).to_have_text(["Claude Code", "Codex"])
        expect(acp_menu.locator(".sidebar-mode")).to_have_text(["ACP", "ACP"])
        page.keyboard.press("End")
        expect(acp_menu.get_by_role("menuitem", name="設定自訂代理程式", exact=True)).to_be_focused()
        page.keyboard.press("ArrowUp")
        expect(acp_menu.get_by_role("menuitem", name="瀏覽 ACP Registry", exact=True)).to_be_focused()
        page.keyboard.press("ArrowUp")
        expect(acp_menu.get_by_role("menuitem", name="Codex (ACP)", exact=True)).to_be_focused()
        page.keyboard.press("Escape")
        expect(launcher).to_be_focused()
        launcher.click()
        page.get_by_role("menuitem", name="Codex", exact=True).click()
        expect(page.locator(".session-item")).to_have_count(3)

        ids = page.evaluate("""async () => {
          const { useSessionStore } = await import('/src/store/sessions.ts');
          const { useWorkspaceStore } = await import('/src/store/workspaces.ts');
          const store = useSessionStore.getState();
          const workspaces = useWorkspaceStore.getState();
          const id = store.activeId;
          const space = workspaces.createWorkspace();
          workspaces.renameWorkspace(space, 'API');
          store.setUsage(id, { contextLeftPercent: 63 });
          const error = store.createSession(undefined, space);
          store.renameSession(error, '重新部署');
          store.setDetectedAgent(error, 'claude-code', 'Claude Code');
          store.setAgentState(error, 'error');
          store.setActive(id);
          return { codex: id, error };
        }""")
        codex = ids["codex"]
        page.wait_for_function("id => window.hasPty(id)", arg=codex)

        def emit(output: str) -> None:
            page.evaluate("([id, text]) => window.emitTerminal(id, text)", [codex, output])

        emit("\x1b]9;Approval requested\x07")
        card = page.locator(".approval-panel")
        expect(card.get_by_role("button", name="前往終端查看")).to_be_visible()
        expect(card.get_by_role("button", name="批准", exact=True)).to_have_count(0)
        emit(APPROVAL)
        expect(card.locator(".approval-prompt")).to_have_text("$ npm test")
        expect(card.get_by_role("button", name="拒絕", exact=True)).to_be_visible()

        usage = page.get_by_role("button", name="Codex 用量")
        expect(usage).to_have_text("Codex▾")
        expect(page.locator(".tb-usage-reset")).to_be_hidden()
        usage.click()
        expect(page.locator(".tb-usage-reset")).to_be_visible()
        expect(page.locator(".tb-meter")).to_have_text("5h 34%")
        expect(page.get_by_text("剩餘 context 63%")).to_be_visible()
        page.keyboard.press("Escape")
        expect(usage).to_have_attribute("aria-expanded", "false")
        expect(usage).to_be_focused()

        for width in (1400, 800, 560, 480):
            page.set_viewport_size({"width": width, "height": 600})
            bounds = page.evaluate("""() => {
              const rect = selector => document.querySelector(selector).getBoundingClientRect();
              const summary = rect('.tb-fleet .tb-disclosure-toggle');
              const usage = rect('.tb-usage .tb-disclosure-toggle');
              const files = rect('.tb-git');
              const bell = rect('.tb-bell');
              return {
                cardFits: rect('.approval-panel').left >= rect('.sidebar').right,
                controlsFit: summary.right <= usage.left &&
                  usage.right <= files.left && files.right <= bell.left && bell.right <= innerWidth,
              };
            }""")
            assert all(bounds.values()), (width, bounds)

        status = page.locator(".tb-fleet .tb-disclosure-toggle")
        expect(status).to_be_visible()
        expect(status).to_have_accessible_name("查看 Agent 狀態 · 1 待回應 · 1 錯誤")
        status.focus()
        page.keyboard.press("Enter")
        expect(page.get_by_role("heading", name="1 錯誤")).to_be_visible()
        page.keyboard.press("Tab")
        expect(page.locator(".tb-status-group[data-state=waiting] button")).to_be_focused()
        page.keyboard.press("Escape")
        expect(status).to_have_attribute("aria-expanded", "false")
        expect(status).to_be_focused()

        bell = page.locator(".tb-bell")
        expect(bell).to_have_attribute("title", re.compile(r"通知中心（\d+ 則未讀）"))
        expect(bell.locator(".tb-bell-dot")).to_be_visible()
        bell.click()
        page.locator(".notif-mark-all").click()
        expect(bell.locator(".tb-bell-dot")).to_have_count(0)
        page.keyboard.press("Escape")
        # A native CLI redraws on resize. Another command with the same generic
        # heading must still show its own exact text when the terminal wraps it.
        emit("\x1b[2J\x1b[H" + APPROVAL.replace("npm test", "npm run typecheck"))
        expect(card.locator(".approval-prompt")).to_have_text("$ npm run typecheck")
        card.get_by_role("button", name="拒絕", exact=True).click()
        page.wait_for_function(
            "id => window.terminalWrites.some(write => write.id === id && write.data === '\\x1b')",
            arg=codex,
            timeout=5000,
        )

        status.click()
        status.evaluate("button => button.blur()")
        target = page.locator(".tb-fleet").get_by_role("button", name="重新部署 API")
        expect(target).to_be_visible()
        target.focus()
        page.keyboard.press("Enter")
        expect(page.locator(".session-item.active")).to_have_attribute("data-session-id", ids["error"])
        expect(status).to_have_attribute("aria-expanded", "false")

        page.set_viewport_size({"width": 800, "height": 600})
        page.evaluate("""async () => {
          const { useUpdateStore } = await import('/src/store/update.ts');
          useUpdateStore.getState().setAvailable({ version: '99.0.0' });
        }""")
        update = page.get_by_role("button", name="有新版本 99.0.0")
        expect(update).to_be_visible()
        expect(page.locator(".toolbar").get_by_role("button", name="更新並重啟")).to_have_count(0)
        update.click()
        about = page.get_by_role("tabpanel", name="關於")
        install = about.get_by_role("button", name="更新並重啟")
        expect(install).to_be_visible()
        about.get_by_role("button", name="稍後").click()
        expect(update).to_have_count(0)
        expect(install).to_be_focused()
        page.keyboard.press("Escape")
        expect(about).to_have_count(0)

        page.get_by_role("button", name="設定", exact=True).click()
        general = page.get_by_role("tab", name="一般")
        appearance = page.get_by_role("tab", name="外觀")
        general.focus()
        page.keyboard.press("ArrowRight")
        expect(appearance).to_be_focused()
        expect(appearance).to_have_attribute("aria-selected", "true")
        expect(page.get_by_role("tabpanel", name="外觀")).to_be_visible()
        page.keyboard.press("End")
        expect(page.get_by_role("tab", name="關於")).to_be_focused()
        page.keyboard.press("Home")
        expect(general).to_be_focused()
        page.get_by_role("tabpanel").locator("select").first.select_option("en")
        expect(page.locator("html")).to_have_attribute("lang", "en")
        page.keyboard.press("Escape")

        terminal = page.locator('.pane[data-active="true"] .xterm-helper-textarea')
        terminal.focus()
        for digit, command in ((1, "codex"), (2, "claude")):
            page.keyboard.press(f"Control+Shift+Digit{digit}")
            expect(page.locator(".session-item")).to_have_count(1 + digit)
            session_id = page.locator(".session-item.active").get_attribute("data-session-id")
            page.wait_for_function(
                "([id, command]) => window.terminalWrites.some(write => write.id === id && write.data === command + '\\r')",
                arg=[session_id, command],
            )
            expect(terminal).to_be_focused()
        browser.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
