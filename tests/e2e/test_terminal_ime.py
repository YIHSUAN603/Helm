"""終端機組字：以 CDP 送出真正的輸入法組字，確認顯示的是原生 textarea。

涵蓋不到系統輸入法本身（虛線樣式、候選字窗位置），那些要在 WebView2 手動確認。
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from harness import Results, boot, dev_server, fresh_page
from playwright.sync_api import sync_playwright
from test_terminal_restore import PTY, STORE

STATE = """() => {
  const ta = document.querySelector('.pane[data-in-layout="true"] .xterm-helper-textarea');
  const view = ta.nextElementSibling, css = getComputedStyle(ta);
  return {value: ta.value, opacity: css.opacity, z: css.zIndex, scroll: ta.scrollLeft,
    font: css.fontSize === getComputedStyle(view).fontSize && css.fontFamily === getComputedStyle(view).fontFamily,
    fits: ta.clientWidth >= view.getBoundingClientRect().width,
    view: getComputedStyle(view).visibility, caret: [ta.selectionStart, ta.selectionEnd]};
}"""


def main():
    r = Results()
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        ctx, page = fresh_page(browser)
        page.add_init_script("localStorage.setItem('helm.restoreSessions', 'true');")
        page.route("**/src/ipc/appStore.ts", lambda route: route.fulfill(body=STORE, content_type="text/javascript"))
        page.route("**/src/ipc/pty.ts", lambda route: route.fulfill(body=PTY, content_type="text/javascript"))
        boot(page)
        page.wait_for_function("window.__ptySizes?.filter(x=>x.kind==='spawn').length === 3")
        page.wait_for_timeout(400)
        page.locator('.session-item[data-session-id="restore-3"]').click()
        page.wait_for_timeout(300)
        page.locator('.pane[data-in-layout="true"] .xterm-helper-textarea').focus()
        page.evaluate("window.__ptyWrites = []")
        cdp = ctx.new_cdp_session(page)

        def compose(text, start, end):
            cdp.send("Input.imeSetComposition", {"text": text, "selectionStart": start, "selectionEnd": end})
            page.wait_for_timeout(80)
            return page.evaluate(STATE)

        r.eq("textarea is hidden while idle", page.evaluate(STATE)["opacity"], "0")
        s = compose("中文輸入", 4, 4)
        r.check("composition shows the native textarea", s["opacity"] == "1" and s["z"] == "1" and s["view"] == "hidden", str(s))
        r.check("composition uses the terminal font and is not clipped", s["font"] and s["fits"] and s["scroll"] == 0, str(s))
        s = compose("中文輸入", 2, 4)
        r.eq("the IME's target clause is selected in the visible textarea", s["caret"], [2, 4])
        page.screenshot(path="logs/terminal-ime.png")
        r.eq("nothing reaches the PTY before commit", page.evaluate("window.__ptyWrites"), [])

        cdp.send("Input.insertText", {"text": "中文輸入"})
        page.wait_for_timeout(100)
        s = page.evaluate(STATE)
        r.eq("commit is sent exactly once", page.evaluate("window.__ptyWrites.map(w => w.data)"), ["中文輸入"])
        r.check("textarea hides and empties after commit", s["opacity"] == "0" and s["value"] == "", str(s))

        s = compose("測試", 2, 2)
        r.eq("next composition does not show earlier text", s["value"], "測試")
        cdp.send("Input.insertText", {"text": "測試"})
        page.wait_for_timeout(100)
        r.eq("consecutive commits keep order", page.evaluate("window.__ptyWrites.map(w => w.data)"), ["中文輸入", "測試"])
        browser.close()
    return r.report("test_terminal_ime")


if __name__ == "__main__":
    sys.exit(main())
