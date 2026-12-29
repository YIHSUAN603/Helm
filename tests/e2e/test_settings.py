"""Check Settings layout and confirmation flows without touching a native profile."""

from harness import boot, dev_server
from playwright.sync_api import expect, sync_playwright


def main() -> int:
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        context = browser.new_context(
            viewport={"width": 480, "height": 480}, locale="en-US"
        )
        page = context.new_page()
        boot(page)
        read_dim = """async () => (await import('/src/store/settings.ts'))
          .useSettingsStore.getState().backgroundDim"""
        assert page.evaluate(read_dim) == 40, "an unset dim uses the default"
        page.evaluate("""async () => (await import('/src/store/settings.ts'))
          .useSettingsStore.getState().setBackgroundDim(0)""")
        boot(page)
        assert page.evaluate(read_dim) == 0, "an explicit 0% survives a reload"
        opener = page.get_by_role("button", name="Settings", exact=True)
        opener.click()
        dialog = page.get_by_role("dialog", name="Settings")
        panel = dialog.get_by_role("tabpanel")
        expect(panel.get_by_role("heading", name="Terminal defaults")).to_be_visible()
        expect(panel.get_by_role("spinbutton", name="Scrollback lines")).to_be_visible()

        notifications = panel.get_by_role("checkbox", name="Desktop notifications")
        notifications.uncheck()
        expect(panel.get_by_role("checkbox", name="When an agent errors")).to_be_disabled()
        notifications.check()
        expect(panel.get_by_role("checkbox", name="When an agent errors")).to_be_enabled()

        forget = panel.get_by_role("button", name="Forget saved workspace")
        confirm = panel.get_by_role("button", name="Clear saved workspace")
        expect(confirm).to_have_count(0)
        forget.click()
        expect(confirm).to_be_visible()
        expect(panel.get_by_role("button", name="Cancel", exact=True)).to_be_focused()
        page.keyboard.press("Escape")
        expect(forget).to_be_focused()
        expect(confirm).to_have_count(0)

        size = dialog.bounding_box()
        appearance = dialog.get_by_role("tab", name="Appearance")
        appearance.click()
        preview = panel.get_by_role("img", name="Terminal preview")
        expect(preview).to_be_visible()
        assert preview.evaluate("(el) => el.clientHeight >= el.scrollHeight")
        expect(panel.get_by_role("spinbutton", name="Scrollback lines")).to_have_count(0)
        assert panel.evaluate("(el) => el.scrollTop") == 0
        page.evaluate("""async () => {
          const { useSettingsStore } = await import('/src/store/settings.ts');
          useSettingsStore.setState({
            backgroundImage: '/tmp/' + 'a'.repeat(180) + '.png',
            backgroundDim: 73,
          });
        }""")
        expect(panel.get_by_text("73%")).to_be_visible()
        assert panel.evaluate("(el) => el.scrollWidth === el.clientWidth")
        panel.get_by_role("button", name="New custom theme from current").click()
        disclosure = panel.get_by_text("Advanced colors", exact=True)
        expect(panel.get_by_text("ANSI 16 colors")).to_be_hidden()
        disclosure.focus()
        page.keyboard.press("Space")
        expect(panel.get_by_text("ANSI 16 colors")).to_be_visible()
        assert panel.evaluate("(el) => el.scrollWidth === el.clientWidth")

        appearance.focus()
        page.keyboard.press("End")
        expect(dialog.get_by_role("tab", name="About")).to_be_focused()
        expect(panel.get_by_text("No unexpected terminal errors recorded.")).to_be_visible()
        expect(panel.get_by_role("button", name="Clear", exact=True)).to_have_count(0)
        assert dialog.bounding_box() == size

        page.keyboard.press("Escape")
        expect(dialog).to_have_count(0)
        expect(opener).to_be_focused()
        browser.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
