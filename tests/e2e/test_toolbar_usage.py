"""The toolbar shows account quotas for the focused agent."""

import sys

from harness import boot, dev_server, fresh_page
from playwright.sync_api import expect, sync_playwright


def main() -> int:
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        _, page = fresh_page(browser)
        page.route("**/src/ipc/codexUsage.ts*", lambda route: route.fulfill(
            body="""export function codexPlanUsage() {
              return new Promise(resolve => {
                window.releaseCodexUsage = () => resolve({
                  fiveHourLeftPercent: 71,
                  sevenDayLeftPercent: 82,
                });
              });
            }""",
            content_type="text/javascript",
        ))
        boot(page)
        ids = page.evaluate("""async () => {
          const { useSessionStore } = await import('/src/store/sessions.ts');
          const store = useSessionStore.getState();
          const claude = store.createSession();
          store.setDetectedAgent(claude, 'claude-code', 'Claude Code');
          store.setUsage(claude, { planUsage: { fiveHourLeftPercent: 34 } });
          const codex = store.createSession();
          store.setDetectedAgent(codex, 'codex', 'Codex');
          store.setUsage(codex, { contextLeftPercent: 63 });
          const shell = store.createSession();
          return { claude, codex, shell };
        }""")

        def activate(agent: str) -> None:
            page.locator(f'.session-item[data-session-id="{ids[agent]}"]').click()

        usage = page.locator(".tb-usage")
        meters = usage.locator(".tb-meter")
        activate("claude")
        expect(usage).to_have_attribute("title", "Claude Code")
        expect(meters).to_have_text(["5h 34%"])

        activate("codex")
        expect(usage).to_have_attribute("title", "Codex")
        expect(usage).to_contain_text("剩餘 context 63%")
        expect(meters).to_have_count(0)

        page.wait_for_function("typeof window.releaseCodexUsage === 'function'")
        page.evaluate("window.releaseCodexUsage()")
        expect(meters).to_have_text(["5h 71%", "週 82%"])

        activate("claude")
        expect(meters).to_have_text(["5h 34%"])

        activate("shell")
        expect(usage).to_have_count(0)
        browser.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
