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
        page.get_by_role("button", name="Claude Code 用量", exact=True).click()
        expect(meters).to_have_text(["5h 34%"])
        expect(meters.first).to_be_visible()

        activate("codex")
        button = page.get_by_role("button", name="Codex 用量", exact=True)
        expect(button).to_have_text("Codex▾")
        button.click()
        expect(usage.get_by_text("剩餘 context 63%")).to_be_visible()
        expect(meters).to_have_count(0)

        page.wait_for_function("typeof window.releaseCodexUsage === 'function'")
        page.evaluate("window.releaseCodexUsage()")
        expect(meters).to_have_text(["5h 71%", "週 82%"])

        activate("claude")
        page.evaluate("""async id => {
          const { useSessionStore } = await import('/src/store/sessions.ts');
          useSessionStore.getState().setUsage(id, {
            contextLeftPercent: 22,
            planUsage: { fiveHourLeftPercent: 11, sevenDayLeftPercent: 65 },
          });
        }""", ids["claude"])
        warning = page.get_by_role("button", name="Claude Code 用量 · 5h 11%")
        expect(warning).to_contain_text("5h 11%")
        expect(meters.first).to_be_hidden()
        warning.click()
        expect(meters).to_have_text(["5h 11%", "週 65%"])
        expect(usage.get_by_text("剩餘 context 22%")).to_be_visible()

        activate("shell")
        expect(usage).to_have_count(0)
        browser.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
