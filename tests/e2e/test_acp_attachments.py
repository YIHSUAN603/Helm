"""ACP 輸入框的圖片貼上與檔案拖放。

上限、格式與記憶體預算等純函式由 tests/acp-images.test.ts 涵蓋；這裡驗證它們接到真正的
App、AcpView 與 runtime 之後的行為。OS 拖放事件以 src/ipc/fileDrop.ts 的替身觸發。
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from harness import Results, boot, dev_server, fresh_page
from playwright.sync_api import expect, sync_playwright
from test_acp_composer import COMPOSER, PATH, PROMPTS
from test_ctl import CTL, PTY
from test_notification_actions import NOTIFY

PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

ACP = """
const processes = new Map();
window.__acpWrites = [];
window.__imageSupport = true;
export async function acpSpawn(options, receive) {
  const deliver = (msg) => receive({ type: "line", line: JSON.stringify({ jsonrpc: "2.0", ...msg }) });
  processes.set(options.id, { deliver, image: window.__imageSupport });
}
export async function acpKill(id) { processes.delete(id); }
export async function acpStderr() { return ""; }
export async function acpWrite(id, line) {
  const process = processes.get(id);
  const request = JSON.parse(line);
  window.__acpWrites.push(request);
  const { deliver } = process;
  const reply = (result) => deliver({ id: request.id, result });
  const sessionId = "session-" + id;
  const update = (data) => deliver({ method: "session/update", params: { sessionId, update: data } });
  if (request.method === "initialize") {
    reply({ protocolVersion: 1, authMethods: [], agentCapabilities: { promptCapabilities: { image: process.image } } });
  }
  if (request.method === "session/new") reply({ sessionId });
  if (request.method === "session/cancel" && process.pending !== undefined) {
    deliver({ id: process.pending, result: { stopReason: "cancelled" } });
    process.pending = undefined;
  }
  if (request.method === "session/prompt") {
    const text = request.params.prompt.find((block) => block.type === "text")?.text ?? "";
    if (text === "show") {
      update({ sessionUpdate: "agent_message_chunk", content: { type: "image", mimeType: "image/png",
        data: window.__png, uri: "https://example.invalid/remote.png" } });
      update({ sessionUpdate: "tool_call", toolCallId: "shot", title: "Screenshot", status: "completed",
        content: [{ type: "content", content: { type: "image", mimeType: "image/png", data: window.__png } }] });
    }
    if (text.startsWith("slow")) {
      process.pending = request.id;
      window.__finishTurn = () => {
        deliver({ id: process.pending, result: { stopReason: "end_turn" } });
        process.pending = undefined;
      };
    } else {
      reply({ stopReason: "end_turn" });
    }
  }
}
"""

FILE_DROP = """
export function onFileDrop(handler) { window.__drop = handler; return Promise.resolve(() => {}); }
"""

# 合成的 paste 事件沒有瀏覽器的預設貼上動作；回傳值是「有沒有被 preventDefault」。
PASTE = """(element, { files, text }) => {
  const data = new DataTransfer();
  for (const { type, size } of files) {
    const bytes = size
      ? new Uint8Array(size)
      : Uint8Array.from(atob(window.__png), (c) => c.charCodeAt(0));
    data.items.add(new File([bytes], "clip", { type }));
  }
  if (text) data.setData("text/plain", text);
  const event = new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true });
  element.dispatchEvent(event);
  return event.defaultPrevented;
}"""


def paste(prompt, *types, size=0, text=""):
    return prompt.evaluate(PASTE, {"files": [{"type": t, "size": size} for t in types], "text": text})


def drop(page, locator, paths):
    box = locator.bounding_box()
    page.evaluate("([paths, x, y]) => window.__drop({ paths, x, y })",
                  [paths, box["x"] + box["width"] / 2, box["y"] + box["height"] / 2])


def main():
    r = Results()
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        ctx, page = fresh_page(browser)

        def mock(pattern, source):
            page.route(pattern, lambda route: route.fulfill(body=source, content_type="text/javascript"))

        for pattern, source in [
            ("**/src/ipc/pty.ts", PTY),
            ("**/src/ipc/ctl.ts", CTL),
            ("**/src/ipc/acp.ts", ACP),
            ("**/src/ipc/composer.ts", COMPOSER),
            ("**/src/ipc/notify.ts", NOTIFY),
            ("**/src/ipc/fileDrop.ts", FILE_DROP),
            ("**/@tauri-apps_api_path.js*", PATH),
        ]:
            mock(pattern, source)
        page.add_init_script(f"window.__png = '{PNG}'")
        boot(page)

        # ── 1. PTY pane 的拖放行為不變 ──
        drop(page, page.locator('.pane[data-active="true"]'), ["/repo/a b.txt"])
        page.wait_for_function("window.__ptyWrites.some(x => x.data.includes('a b.txt'))")

        page.locator(".sidebar-session-launchers").first.click()
        page.get_by_role("menuitem", name="ACP", exact=True).click()
        page.get_by_role("menuitem", name="Claude Code (ACP)", exact=True).click()
        pane = page.locator('.pane[data-active="true"]')
        prompt = pane.locator("[data-agent-input]")
        expect(prompt).to_be_enabled()
        chips = pane.locator(".acp-attachments li")
        images = pane.locator(".acp-image-chip")
        alert = pane.locator(".acp-compose-error")

        # ── 2. 拖放檔案進 ACP pane ──
        writes = page.evaluate("window.__ptyWrites.length")
        pane.locator(".acp-header").click()
        drop(page, pane, ["/repo/a.txt", "/repo/docs/b.md"])
        expect(chips).to_have_text(["a.txt×", "b.md×"])
        expect(prompt).to_be_focused()
        r.eq("dropping on an ACP pane writes to no PTY", page.evaluate("window.__ptyWrites.length"), writes)
        drop(page, pane, ["/repo/a.txt"] + [f"/repo/f{i}" for i in range(25)])
        expect(chips).to_have_count(20)
        expect(alert).to_contain_text("20")
        while chips.count():
            chips.first.get_by_role("button").click()

        # ── 3. 貼上圖片 ──
        r.check("an image-only paste is intercepted", paste(prompt, "image/png"))
        expect(images).to_have_count(1)
        expect(images.locator("img")).to_have_attribute("src", "data:image/png;base64," + PNG)
        prompt.fill("look")
        prompt.press("Enter")
        page.wait_for_function(PROMPTS + ".length === 1")
        image = {"type": "image", "data": PNG, "mimeType": "image/png"}
        r.eq("text then image blocks are sent", page.evaluate(PROMPTS + "[0]"), [{"type": "text", "text": "look"}, image])
        expect(chips).to_have_count(0)
        expect(pane.locator(".acp-user").last.locator("img.acp-image")).to_have_count(1)

        r.check("a paste with text keeps the text behaviour", not paste(prompt, "image/png", text="hello"))
        page.wait_for_timeout(200)
        r.eq("a preview image next to text is ignored", images.count(), 0)
        paste(prompt, "image/png")
        expect(images).to_have_count(1)
        prompt.press("Enter")
        page.wait_for_function(PROMPTS + ".length === 2")
        r.eq("an image can be sent without text", page.evaluate(PROMPTS + "[1]"), [image])

        # ── 4. 上限與格式 ──
        paste(prompt, "image/svg+xml")
        expect(alert).to_contain_text("PNG")
        paste(prompt, "image/png", size=5 * 1024 * 1024 + 1)
        expect(alert).to_contain_text("5 MB")
        expect(images).to_have_count(0)
        paste(prompt, *["image/png"] * 6)
        expect(images).to_have_count(5)
        expect(alert).to_contain_text("最多附加 5 張")
        images.first.get_by_role("button").click()
        expect(images).to_have_count(4)
        while images.count():
            images.first.get_by_role("button").click()

        prompt.press("!")
        paste(prompt, "image/png")
        expect(alert).to_contain_text("本機指令模式")
        expect(images).to_have_count(0)
        prompt.press("Escape")

        # ── 5. 排隊、放回草稿、取消、插話 ──
        queued = pane.locator(".acp-queued")
        prompt.fill("slow one")
        prompt.press("Enter")
        expect(pane.locator(".acp-cancel")).to_be_visible()
        paste(prompt, "image/png")
        expect(images).to_have_count(1)
        prompt.press("Enter")
        expect(queued).to_contain_text("image-1.png")
        expect(chips).to_have_count(0)
        queued.get_by_role("button", name="放回草稿").click()
        expect(images).to_have_count(1)
        prompt.press("Enter")
        queued.get_by_role("button", name="取消排隊的訊息").click()
        expect(queued).to_have_count(0)
        paste(prompt, "image/png")
        prompt.press("Enter")
        page.evaluate("window.__finishTurn()")
        page.wait_for_function(PROMPTS + ".length === 4")
        r.eq("a queued image is sent when the turn ends", page.evaluate(PROMPTS + "[3]"), [image])
        prompt.fill("slow two")
        prompt.press("Enter")
        expect(pane.locator(".acp-cancel")).to_be_visible()
        paste(prompt, "image/png")
        expect(images).to_have_count(1)
        prompt.press("Control+Enter")
        page.wait_for_function(PROMPTS + ".length === 6")
        r.eq("an interjection carries the image", page.evaluate(PROMPTS + "[5]"), [image])

        # ── 6. 代理程式回傳的圖片 ──
        prompt.fill("show")
        prompt.press("Enter")
        reply = pane.locator(".acp-agent img.acp-image").last
        expect(reply).to_have_attribute("src", "data:image/png;base64," + PNG)
        tool = pane.locator("details.acp-tool").last
        tool.locator("summary").click()
        expect(tool.locator("img.acp-image")).to_have_count(1)
        r.eq("no remote image is referenced",
             page.evaluate("[...document.querySelectorAll('img')].filter(x => /^https?:\\/\\/example/.test(x.src)).length"), 0)

        # ── 7. 切換到不支援圖片的代理程式 ──
        paste(prompt, "image/png")
        expect(images).to_have_count(1)
        page.evaluate("window.__imageSupport = false")
        header = pane.locator(".acp-header")
        header.get_by_role("button", name="切換代理程式").click()
        header.get_by_role("menuitem", name="Codex (ACP)").click()
        expect(pane.get_by_text("已開啟新的 Codex 工作階段")).to_be_visible()
        count = page.evaluate(PROMPTS + ".length")
        prompt.fill("with image")
        prompt.press("Enter")
        expect(alert).to_contain_text("不支援圖片")
        expect(images).to_have_count(1)
        expect(prompt).to_have_value("with image")
        r.eq("nothing is sent to an agent without image support", page.evaluate(PROMPTS + ".length"), count)
        r.check("pasting is refused too", paste(prompt, "image/png"))
        expect(images).to_have_count(1)
        images.first.get_by_role("button").click()
        prompt.press("Enter")
        page.wait_for_function(f"{PROMPTS}.length === {count + 1}")

        ctx.close()
        browser.close()
    return r.report("ACP attachments")


if __name__ == "__main__":
    sys.exit(main())
