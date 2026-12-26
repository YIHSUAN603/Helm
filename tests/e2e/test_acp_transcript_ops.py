"""ACP 對話操作：複製訊息、匯出 Markdown、對話內搜尋、程式碼區塊語法上色。

匯出格式、比對、圍欄與分段由 tests/acp-transcript-ops.test.ts 涵蓋；這裡驗證它們接到真正的
AcpView、命令面板與快捷鍵之後的行為。轉接器與儲存對話框以替身取代。
"""

import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from harness import Results, boot, dev_server, fresh_page
from playwright.sync_api import expect, sync_playwright
from test_acp_transcript import PATH
from test_ctl import CTL, PTY
from test_notification_actions import NOTIFY

ACP = """
const processes = new Map();
window.__acpWrites = [];
export async function acpSpawn(options, receive) {
  const deliver = (msg) => receive({ type: "line", line: JSON.stringify({ jsonrpc: "2.0", ...msg }) });
  processes.set(options.id, { deliver });
}
export async function acpKill(id) { processes.delete(id); }
export async function acpStderr() { return ""; }
export async function acpWrite(id, line) {
  const { deliver } = processes.get(id);
  const request = JSON.parse(line);
  window.__acpWrites.push(request);
  const reply = (result) => deliver({ id: request.id, result });
  const sessionId = "session-" + id;
  const update = (data) => deliver({ method: "session/update", params: { sessionId, update: data } });
  const text = (value) => ({ type: "text", text: value });
  const say = (messageId, value) => update({ sessionUpdate: "agent_message_chunk", messageId, content: text(value) });
  if (request.method === "initialize") reply({ protocolVersion: 1, agentCapabilities: {}, authMethods: [] });
  if (request.method === "session/new") reply({ sessionId });
  if (request.method === "session/cancel") window.__cancelled = true;
  if (request.method !== "session/prompt") return;
  const prompt = request.params.prompt[0].text;
  if (prompt === "work") {
    update({ sessionUpdate: "agent_thought_chunk", messageId: "th", content: text("pondering the zebra") });
    say("a", "First **part** with a ze");
    say("a", "bra.\\n\\n```ts\\nconst zebra: number = 1; // note\\n```\\n\\n```\\nplain block\\n```");
    for (const n of ["one", "two"]) {
      update({ sessionUpdate: "tool_call", toolCallId: n, title: "Read " + n, kind: "read", status: "completed",
        content: [{ type: "content", content: text("hidden needle in " + n) }] });
    }
    say("b", "Second part.");
    reply({ stopReason: "end_turn" });
  } else if (prompt === "stream") {
    say("s", "streaming start");
    window.__more = (value) => say("s", value);
    window.__finish = () => reply({ stopReason: "end_turn" });
  }
}
"""

SAVE = """
window.__saved = [];
export async function saveTextFile(name, text) {
  if (window.__saveCancel) return null;
  window.__saved.push({ name, text });
  return "/tmp/" + name;
}
"""


def main():
    r = Results()
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        ctx, page = fresh_page(browser)
        ctx.grant_permissions(["clipboard-read", "clipboard-write"])

        def mock(pattern, source):
            page.route(pattern, lambda route: route.fulfill(body=source, content_type="text/javascript"))

        for pattern, source in [
            ("**/src/ipc/pty.ts", PTY), ("**/src/ipc/ctl.ts", CTL), ("**/src/ipc/acp.ts", ACP),
            ("**/src/ipc/notify.ts", NOTIFY), ("**/src/ipc/saveText.ts", SAVE), ("**/@tauri-apps_api_path.js*", PATH),
        ]:
            mock(pattern, source)
        boot(page)
        page.locator(".sidebar-session-launchers").first.click()
        page.get_by_role("menuitem", name="ACP", exact=True).click()
        page.get_by_role("menuitem", name="Claude Code (ACP)", exact=True).click()
        pane = page.locator('.pane[data-active="true"]')
        prompt = pane.locator("[data-agent-input]")
        status = pane.locator(".acp-status")
        expect(prompt).to_be_enabled()

        def clipboard():
            return page.evaluate("navigator.clipboard.readText()").replace("\r\n", "\n")

        def palette(title):
            page.keyboard.press("Control+Shift+P")
            page.locator(".palette input").fill(title)
            page.keyboard.press("Enter")

        prompt.fill("work")
        prompt.press("Enter")
        expect(status).to_have_attribute("data-state", "ready")
        expect(pane.locator(".acp-agent")).to_have_count(2)

        # ── 語法上色 ──
        code = pane.locator(".acp-code-block code")
        expect(code.first.locator(".hljs-keyword")).to_have_text("const")
        r.eq("an unlabelled block stays plain", code.nth(1).locator("span").count(), 0)
        pane.locator(".acp-code-block .acp-copy").first.click()
        r.eq("copying a highlighted block gives the source", clipboard(), "const zebra: number = 1; // note\n")

        # ── 複製訊息 ──
        first, last = pane.locator(".acp-agent").first, pane.locator(".acp-agent").last
        button = pane.locator(".acp-user .acp-message-copy")
        r.eq("copy buttons are hidden until hover or focus", button.evaluate("e => getComputedStyle(e).opacity"), "0")
        button.focus()
        r.eq("keyboard focus reveals the button", button.evaluate("e => getComputedStyle(e).opacity"), "1")
        page.keyboard.press("Enter")
        expect(button).to_have_text("已複製")
        r.eq("the user message is copied", clipboard(), "work")
        expect(first.get_by_role("button", name="複製整則回覆")).to_have_count(0)
        first.hover()
        first.get_by_role("button", name="複製這一段回覆").click()
        r.eq("one segment copies its Markdown source", clipboard().split("\n")[0], "First **part** with a zebra.")
        last.hover()
        last.get_by_role("button", name="複製整則回覆").click()
        r.eq("the whole reply joins every segment", (clipboard().startswith("First **part**"), clipboard().endswith("\n\nSecond part.")),
             (True, True))
        page.evaluate("() => { navigator.clipboard.writeText = () => Promise.reject(new Error('no')); }")
        last.get_by_role("button", name="複製這一段回覆").click()
        expect(last.locator('.acp-message-copy').first).to_have_text("複製失敗")

        # ── 匯出 ──
        palette("匯出 ACP")
        page.wait_for_function("window.__saved.length === 1")
        saved = page.evaluate("window.__saved[0]")
        r.eq("the default name is a markdown file", (saved["name"].startswith("acp-"), saved["name"].endswith(".md")), (True, True))
        for expected in ["## 你 · ", "工具：`Read one` — 已完成", "Second part.", "const zebra"]:
            r.eq("export contains " + expected, expected in saved["text"], True)
        r.eq("thoughts are not exported", "pondering" in saved["text"], False)
        pane.locator(".acp-connection > summary").click()
        pane.get_by_role("button", name="匯出對話為 Markdown").click()
        page.wait_for_function("window.__saved.length === 2")
        expect(pane.get_by_text("對話已儲存到")).to_be_visible()

        # ── 搜尋 ──
        find = pane.get_by_role("searchbox", name="在對話中尋找")
        count = pane.locator(".acp-search-count")
        group = pane.locator(".acp-tool-group")
        # 從畫面頂端往下找第一個命中。
        pane.locator(".acp-transcript").evaluate("e => e.scrollTop = 0")
        prompt.press("ControlOrMeta+f")
        expect(find).to_be_focused()
        find.fill("zebra")
        # 思考內容隱藏時不搜；另外兩處：跨 chunk 的內文與程式碼區塊。
        expect(count).to_have_text("1/2")
        find.press("Enter")
        expect(count).to_have_text("2/2")
        find.press("Enter")
        expect(count).to_have_text("1/2")
        find.press("Shift+Enter")
        expect(count).to_have_text("2/2")
        r.eq("matches are highlighted without touching the DOM",
             page.evaluate("[CSS.highlights.get('acp-search').size, CSS.highlights.get('acp-search-current').size, "
                           "document.querySelectorAll('.acp-transcript mark').length]"), [2, 1, 0])

        find.fill("needle")
        expect(count).to_have_text("1/2")
        expect(group.locator(".acp-tool-output pre").first).to_be_visible()
        expect(group.locator(".acp-tool-output pre").last).to_be_hidden()
        find.press("Enter")
        expect(group.locator(".acp-tool-output pre").last).to_be_visible()
        expect(group.locator(".acp-tool-output pre").first).to_be_hidden()

        pane.get_by_role("button", name="思考", exact=True).click()
        find.focus()
        find.fill("pondering")
        expect(count).to_have_text("1/1")
        expect(pane.locator(".acp-thought")).to_have_attribute("open", "")
        expect(group.locator(".acp-tool-output pre").first).to_be_hidden()
        find.fill("no such text")
        expect(count).to_have_text("找不到")

        find.fill("pondering")
        expect(count).to_have_text("1/1")
        find.press("Escape")
        expect(find).to_have_count(0)
        expect(prompt).to_be_focused()
        r.eq("closing restores disclosures and highlights", page.evaluate(
            "[document.querySelector('.acp-thought').open, CSS.highlights.size, "
            "document.querySelectorAll('[data-search-current], [data-search-reveal]').length]"), [False, 0, 0])
        r.eq("collapsed groups are not rendered without search", group.locator(".acp-tool").count(), 0)

        palette("在終端機或 ACP")
        expect(find).to_be_focused()
        find.press("Escape")

        # 串流中：新內容在節流後算進來；搜尋列的 Esc 不取消回合。
        prompt.fill("stream")
        prompt.press("Enter")
        expect(status).to_have_attribute("data-state", "running")
        prompt.press("ControlOrMeta+f")
        find.fill("streaming")
        expect(count).to_have_text("1/1")
        page.evaluate("window.__more(' and streaming again')")
        expect(count).to_have_text("1/2")
        find.press("Escape")
        r.eq("Escape in the find bar does not cancel the turn", page.evaluate("window.__cancelled === true"), False)
        expect(status).to_have_attribute("data-state", "running")
        page.evaluate("window.__finish()")
        expect(status).to_have_attribute("data-state", "ready")

        shots = os.environ.get("HELM_E2E_SHOTS")
        if shots:
            pane.locator(".acp-transcript").evaluate("e => e.scrollTop = 0")
            prompt.press("ControlOrMeta+f")
            find.fill("zebra")
            pane.locator(".acp-agent").first.hover()
            page.set_viewport_size({"width": 1400, "height": 800})
            page.screenshot(path=shots + "/wide.png")
            page.set_viewport_size({"width": 660, "height": 800})
            pane.locator(".acp-agent").first.hover()
            page.screenshot(path=shots + "/narrow.png")
        browser.close()
    return r.report("ACP transcript ops")


if __name__ == "__main__":
    raise SystemExit(main())
