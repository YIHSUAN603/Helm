"""Copying out of a TUI on macOS.

WKWebView rejects navigator.clipboard outside a user gesture, so an OSC 52 write
must go through the native command. A TUI that captures the mouse must also
still allow Option+drag to select text.
"""
import base64
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from harness import Results, boot, dev_server, fresh_page
from playwright.sync_api import sync_playwright
from test_program_status import PTY

# xterm 在模組載入時判斷平台，所以要在頁面腳本之前改掉。
INIT = """
Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' });
window.__web = [];
window.__native = [];
Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text) => {
  window.__web.push(text);
} } });
"""

# 啟動後才裝上，免得影響其他 IPC 在瀏覽器模式下的失敗路徑。
NATIVE = """
window.__nativeFails = false;
window.isTauri = true;
window.__TAURI_INTERNALS__ = { invoke: async (cmd, args) => {
  if (cmd !== 'clipboard_write_text') throw new Error('no backend');
  if (window.__nativeFails) throw new Error('pbcopy failed');
  window.__native.push(args.text);
} };
"""


def main():
    r = Results()
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        _, page = fresh_page(browser)
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        logs = []
        page.on("console", lambda m: logs.append(m.text))
        page.add_init_script(INIT)
        page.route(
            "**/src/ipc/pty.ts",
            lambda route: route.fulfill(body=PTY, content_type="text/javascript"),
        )
        boot(page)
        page.wait_for_function("window.__ptySpawned?.length >= 1")
        sid = page.evaluate("window.__ptySpawned[0]")
        page.evaluate(NATIVE)

        def emit(text: str) -> None:
            page.evaluate("([id, t]) => window.__ptyEmit(id, t)", [sid, text])
            page.wait_for_timeout(200)

        def osc52(text: str) -> None:
            emit(f"\x1b]52;c;{base64.b64encode(text.encode()).decode()}\x07")

        page.locator(".xterm-helper-textarea").first.focus()

        osc52("複製 me")
        r.eq("macOS writes natively", page.evaluate("[window.__native, window.__web]"), [["複製 me"], []])

        page.evaluate("window.isTauri = false")
        osc52("web")
        r.eq("without the native side it uses the web API", page.evaluate("[window.__native, window.__web]"), [["複製 me"], ["web"]])

        page.evaluate("window.isTauri = true; window.__nativeFails = true")
        errors.clear()
        osc52("lost")
        r.eq("failure is handled", errors, [])
        r.check("failure is logged", any("OSC 52 clipboard write failed" in m for m in logs))

        # 程式接管滑鼠（Claude Code 全螢幕）後，拖曳交給程式，Option+拖曳才選取。
        emit("\x1b[2J\x1b[HSELECTME\x1b[?1002h\x1b[?1006h")
        box = page.locator(".xterm-screen").first.bounding_box()

        copied = []

        def drag_and_copy() -> list[str]:
            page.mouse.move(box["x"] + 1, box["y"] + 8)
            page.mouse.down()
            page.mouse.move(box["x"] + 200, box["y"] + 8, steps=5)
            page.mouse.up()
            page.keyboard.up("Alt")
            # ⌘C 由原生選單發出 copy 事件；Ctrl+C 會清掉選取，所以先取這個。
            copied.append(page.evaluate("""() => {
              const data = new DataTransfer();
              document.querySelector('.xterm-helper-textarea').dispatchEvent(
                new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }));
              return data.getData('text/plain').trim();
            }"""))
            page.evaluate("window.__web = []")
            page.keyboard.press("Control+c")
            return [t.strip() for t in page.evaluate("window.__web")]

        r.eq("plain drag goes to the program", drag_and_copy(), [])
        page.keyboard.down("Alt")
        r.eq("Option+drag selects text", drag_and_copy(), ["SELECTME"])
        r.eq("the copy event (Cmd+C) carries the selection", copied, ["", "SELECTME"])

        # Claude Code 追蹤所有滑鼠移動：選完後移動滑鼠，選取要還在。
        emit("\x1b[?1003h")
        page.keyboard.down("Alt")
        page.mouse.move(box["x"] + 1, box["y"] + 8)
        page.mouse.down()
        page.mouse.move(box["x"] + 200, box["y"] + 8, steps=5)
        page.mouse.up()
        page.keyboard.up("Alt")
        page.mouse.move(box["x"] + 300, box["y"] + 200, steps=5)
        page.evaluate("window.__web = []")
        page.keyboard.press("Control+c")
        r.eq("moving the mouse keeps the selection",
             [t.strip() for t in page.evaluate("window.__web")], ["SELECTME"])
        page.evaluate("window.__ptyWrites = []")
        page.mouse.move(box["x"] + 100, box["y"] + 100, steps=3)
        r.check("without a selection, movement is reported again",
                len(page.evaluate("window.__ptyWrites")) > 0)

        # 快速選取單一字元不可送出方向鍵。
        page.mouse.move(box["x"] + 1, box["y"] + 8)
        page.keyboard.down("Alt")
        page.evaluate("window.__ptyWrites = []")
        page.mouse.down()
        page.mouse.move(box["x"] + 8, box["y"] + 8)
        page.mouse.up()
        page.keyboard.up("Alt")
        page.evaluate("window.__web = []")
        page.keyboard.press("Control+c")
        r.eq("a quick one-character selection is copied", page.evaluate("window.__web"), ["S"])
        r.eq("and sends no arrow keys", page.evaluate("window.__ptyWrites"), [])

        # 程式放開滑鼠後，Option+拖曳回到欄選取：兩列都只取前幾欄。
        emit("\x1b[?1003l\x1b[2J\x1b[HABCDEFGHIJKLMNOPQRST\r\nabcdefghijklmnopqrst")
        cell = page.evaluate("""() => {
          const rows = document.querySelector('.xterm-helper-textarea');
          return { h: parseFloat(rows.style.lineHeight) || 18 };
        }""")
        page.keyboard.down("Alt")
        page.mouse.move(box["x"] + 1, box["y"] + 5)
        page.mouse.down()
        page.mouse.move(box["x"] + 40, box["y"] + 5 + cell["h"], steps=5)
        page.mouse.up()
        page.keyboard.up("Alt")
        page.evaluate("window.__web = []")
        page.keyboard.press("Control+c")
        lines = (page.evaluate("window.__web") or [""])[0].split("\n")
        r.check(
            "column selection is kept without mouse reporting",
            len(lines) == 2 and 0 < len(lines[0]) < 20 and lines[0].lower() == lines[1],
            repr(lines),
        )

        browser.close()
    return r.report("terminal clipboard")


if __name__ == "__main__":
    sys.exit(main())
