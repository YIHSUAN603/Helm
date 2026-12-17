"""Exercise narrow-window controls, approval details and keyboard navigation."""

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

        page.get_by_role("button", name="＋ 工作階段").click()
        expect(page.locator(".session-item")).to_have_count(2)
        launcher = page.get_by_role("button", name="選擇工作階段類型")
        launcher.click()
        expect(page.get_by_role("menuitem")).to_have_text(["Shell", "Claude Code", "Codex"])
        expect(page.get_by_role("menuitem", name="Shell")).to_be_focused()
        page.keyboard.press("End")
        expect(page.get_by_role("menuitem", name="Codex")).to_be_focused()
        page.keyboard.press("Escape")
        expect(launcher).to_be_focused()
        launcher.click()
        page.get_by_role("menuitem", name="Codex").click()
        expect(page.locator(".session-item")).to_have_count(3)

        codex = page.evaluate("""async () => {
          const { useSessionStore } = await import('/src/store/sessions.ts');
          const store = useSessionStore.getState();
          const id = store.activeId;
          store.setUsage(id, { contextLeftPercent: 63 });
          for (const state of ['thinking', 'error']) {
            const other = store.createSession();
            store.setDetectedAgent(other, 'claude-code', 'Claude Code');
            store.setAgentState(other, state);
          }
          store.setActive(id);
          return id;
        }""")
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
        expect(usage).to_contain_text("63%")
        usage.click()
        expect(page.locator(".tb-usage-reset")).to_be_visible()
        expect(page.locator(".tb-meter")).to_have_text("5h 34%")
        page.keyboard.press("Escape")
        expect(usage).to_have_attribute("aria-expanded", "false")
        expect(usage).to_be_focused()

        for width in (800, 560, 480):
            page.set_viewport_size({"width": width, "height": 600})
            bounds = page.evaluate("""() => {
              const rect = selector => document.querySelector(selector).getBoundingClientRect();
              const waiting = rect('.tb-chip[data-state=waiting]');
              const summary = rect('.tb-fleet-overview .tb-disclosure-toggle');
              const usage = rect('.tb-usage .tb-disclosure-toggle');
              const files = rect('[data-popover-toggle=files]');
              const bell = rect('.tb-bell');
              return {
                cardFits: rect('.approval-panel').left >= rect('.sidebar').right,
                controlsFit: waiting.right <= summary.left && summary.right <= usage.left &&
                  usage.right <= files.left && files.right <= bell.left && bell.right <= innerWidth,
              };
            }""")
            assert all(bounds.values()), (width, bounds)

        page.get_by_role("button", name="查看 Agent 狀態").click()
        expect(page.get_by_role("button", name="1 錯誤")).to_be_visible()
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

        page.set_viewport_size({"width": 800, "height": 600})
        page.get_by_role("button", name="⚙ 設定").click()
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
        browser.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
