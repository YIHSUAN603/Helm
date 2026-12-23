"""ACP 指令輸出（_meta.terminal_*）與流量記錄接到真正的 AcpView 之後的行為。

控制碼處理、上限與遮蔽規則由 tests/acp-terminal.test.ts、tests/acp-traffic.test.ts 涵蓋。
轉接器以替身取代。
"""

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
  window.__deliver = deliver;
}
export async function acpKill(id) { processes.delete(id); }
export async function acpStderr() { return ""; }
export async function acpWrite(id, line) {
  const { deliver } = processes.get(id);
  const message = JSON.parse(line);
  window.__acpWrites.push(message);
  const reply = (result) => deliver({ id: message.id, result });
  if (message.method === "initialize") reply({ protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] });
  if (message.method === "session/new") {
    window.__sessionId = "session-" + message.id + "-" + Math.random().toString(36).slice(2);
    reply({ sessionId: window.__sessionId });
  }
  if (message.method === "session/load") {
    window.__sessionId = message.params.sessionId;
    window.__tool({ sessionUpdate: "tool_call", toolCallId: "old", title: "ls", kind: "execute", status: "pending",
      content: [{ type: "terminal", terminalId: "old" }] });
    window.__out("old", "terminal_output_delta", "replayed.txt\\n");
    window.__tool({ sessionUpdate: "tool_call_update", toolCallId: "old", status: "completed",
      _meta: { terminal_exit: { terminal_id: "old", exit_code: 0, signal: null } } });
    reply({});
  }
  if (message.method === "session/prompt") window.__finish = () => reply({ stopReason: "end_turn" });
}
window.__tool = (update) => window.__deliver({ method: "session/update",
  params: { sessionId: window.__sessionId, update } });
window.__out = (id, key, data) => window.__tool({ sessionUpdate: "tool_call_update", toolCallId: id,
  _meta: { [key]: { terminal_id: id, data } } });
"""

SAVE = """
window.__saved = [];
export async function saveTextFile(name, text) { window.__saved.push({ name, text }); return "C:/out/" + name; }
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
        output = pane.locator(".acp-terminal-output")
        expect(prompt).to_be_enabled()

        r.eq("display-only terminal channel is advertised, the capability is not", page.evaluate(
            """(() => { const c = window.__acpWrites.find((x) => x.method === 'initialize').params.clientCapabilities;
              return [c.terminal, c._meta]; })()"""),
            [False, {"terminal_output": True, "terminal_output_delta": True}])

        def switch(name):
            pane.locator(".acp-switch-agent").click()
            page.get_by_role("menuitem", name=name).click()
            expect(prompt).to_be_enabled()

        # ── session/load 重播 ──
        switch("Codex (ACP)")
        switch("Claude Code (ACP)")
        card = pane.locator(".acp-tool")
        expect(card).to_have_count(1)
        card.locator("summary").click()
        expect(output).to_have_text("replayed.txt\n")
        expect(pane.locator(".acp-terminal-exit")).to_have_text("結束碼 0")

        # ── 執行中即時顯示 ──
        def run(tool_id, title):
            page.evaluate("""([id, title]) => window.__tool({ sessionUpdate: "tool_call", toolCallId: id, title,
              kind: "execute", status: "in_progress", rawInput: { command: title },
              content: [{ type: "terminal", terminalId: id }], _meta: { terminal_info: { terminal_id: id } } })""",
                          [tool_id, title])

        def out(tool_id, data, key="terminal_output_delta"):
            page.evaluate("([id, key, data]) => window.__out(id, key, data)", [tool_id, key, data])

        def end(tool_id, code, state="completed"):
            page.evaluate("""([id, code, status]) => window.__tool({ sessionUpdate: "tool_call_update", toolCallId: id,
              status, _meta: { terminal_exit: { terminal_id: id, exit_code: code, signal: null } } })""",
                          [tool_id, code, state])

        prompt.fill("build")
        prompt.press("Enter")
        expect(status).to_have_attribute("data-state", "running")
        run("t1", "npm run build")
        live = pane.locator(".acp-tool").last
        live.locator("summary").click()
        expect(live).to_contain_text("等待輸出")
        live.locator("summary").click()
        out("t1", "\x1b[32mstart\x1b[0m\n 10%\r")
        expect(live).to_have_attribute("open", "")
        out("t1", " 90%\x1b]0;evil")
        out("t1", " title\x07\n<img src=x onerror=alert(1)>\n")
        expect(live.locator(".acp-terminal-output")).to_have_text("start\n 90%\n<img src=x onerror=alert(1)>\n")
        r.eq("output is text, never markup", live.locator("img").count(), 0)
        r.eq("raw input JSON is not shown next to the terminal", "command" in live.inner_text(), False)

        out("t1", "final snapshot\n", "terminal_output")
        expect(live.locator(".acp-terminal-output")).to_have_text("final snapshot\n")
        end("t1", 2, "failed")
        expect(live).to_have_attribute("data-status", "failed")
        expect(live.locator(".acp-terminal-exit")).to_have_text("結束碼 2")
        expect(live.locator(".acp-terminal-exit")).to_have_attribute("data-failed", "true")

        # ── 背景指令：完成後續送；只有 delta 沒有 terminal 內容項（codex 的讀取指令） ──
        out("t1", "still running in background\n")
        expect(live.locator(".acp-terminal-output")).to_contain_text("still running in background")
        page.evaluate("""window.__tool({ sessionUpdate: "tool_call", toolCallId: "r1", title: "Search", kind: "search",
          status: "in_progress" })""")
        out("r1", "src/a.ts:1\n")
        search = pane.locator(".acp-tool").last
        expect(search.locator(".acp-terminal-output")).to_have_text("src/a.ts:1\n")

        # ── 上限、高頻輸出與捲動位置 ──
        run("t2", "yes")
        transcript = pane.locator(".acp-transcript")
        page.evaluate("""window.__out("t2", "terminal_output_delta", "filler\\n".repeat(30))""")
        big = pane.locator(".acp-tool").last
        expect(big.locator(".acp-terminal-output")).to_contain_text("filler")
        transcript.evaluate("(e) => { e.scrollTop = 0; e.dispatchEvent(new Event('scroll')); }")
        page.evaluate("""(() => { for (let i = 0; i < 400; i++) window.__out("t2", "terminal_output_delta",
          ("line " + i + " " + "x".repeat(300) + "\\n")); })()""")
        expect(big.locator(".acp-terminal-output")).to_contain_text("line 399 ")
        expect(big).to_contain_text("較早的輸出已捨棄")
        r.eq("kept output is bounded", big.locator(".acp-terminal-output").evaluate("(e) => e.textContent.length <= 65536"), True)
        r.eq("a user who scrolled up is not pulled down", transcript.evaluate("(e) => e.scrollTop"), 0)
        r.eq("the output box follows its own tail", big.locator(".acp-terminal-output").evaluate(
            "(e) => e.scrollHeight - e.scrollTop - e.clientHeight < 8"), True)
        end("t2", 0)
        page.evaluate("window.__finish()")
        expect(status).to_have_attribute("data-state", "ready")
        group = pane.locator(".acp-tool-group-heading")
        expect(group).to_have_attribute("aria-expanded", "false")
        group.click()
        expect(pane.locator(".acp-tool-group-body .acp-terminal-output")).to_have_count(3)
        pane.locator(".acp-tool-group-body summary").first.click()
        expect(pane.locator(".acp-tool-group-body .acp-terminal-output").first).to_contain_text("final snapshot")

        page.screenshot(path=SHOTS + "terminal-wide.png")
        page.set_viewport_size({"width": 700, "height": 720})
        page.screenshot(path=SHOTS + "terminal-narrow.png")
        page.set_viewport_size({"width": 1280, "height": 800})

        # ── 流量記錄 ──
        def open_viewer():
            pane.locator(".acp-connection > summary").click()
            pane.get_by_role("button", name="檢視流量記錄").click()

        dialog = page.get_by_role("dialog", name="ACP 流量記錄")
        open_viewer()
        expect(dialog).to_contain_text("目前沒有記錄")
        expect(dialog).to_contain_text("敏感資料")
        record = dialog.get_by_label("記錄 ACP 流量")
        expect(record).not_to_be_checked()
        record.check()
        page.keyboard.press("Escape")
        expect(dialog).to_have_count(0)
        prompt.fill("token=SUPERSECRET123")
        prompt.press("Enter")
        expect(status).to_have_attribute("data-state", "running")
        page.evaluate("""window.__tool({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } })""")
        page.evaluate("window.__finish()")
        expect(status).to_have_attribute("data-state", "ready")
        open_viewer()
        rows = dialog.locator("li")
        expect(rows).to_have_count(3)
        expect(rows.locator(".acp-traffic-method")).to_have_text(
            ["session/prompt", "session/update · agent_message_chunk", "session/prompt (response)"])
        rows.first.get_by_role("button").click()
        expect(rows.first.locator("pre")).to_contain_text("[redacted]")
        r.eq("the secret never reaches the log", "SUPERSECRET123" in dialog.inner_text(), False)
        dialog.get_by_label("依方法名稱篩選").fill("update")
        expect(rows).to_have_count(1)
        dialog.get_by_role("button", name="複製").click()
        expect(dialog.get_by_role("status")).to_have_text("已複製到剪貼簿。")
        r.eq("copy follows the filter", page.evaluate("navigator.clipboard.readText()").count(" bytes)"), 1)
        dialog.get_by_label("依方法名稱篩選").fill("")
        dialog.get_by_role("button", name="匯出…").click()
        expect(dialog.get_by_role("status")).to_have_text("已儲存至 C:/out/acp-traffic.log")
        r.eq("export holds the redacted log", page.evaluate(
            "[window.__saved[0].name, window.__saved[0].text.includes('session/prompt'), window.__saved[0].text.includes('SUPERSECRET123')]"),
            ["acp-traffic.log", True, False])
        r.eq("no source comment is rendered", "主題變數" in page.locator("body").inner_text(), False)
        page.screenshot(path=SHOTS + "traffic-wide.png")
        page.set_viewport_size({"width": 420, "height": 720})
        page.screenshot(path=SHOTS + "traffic-narrow.png")
        page.set_viewport_size({"width": 1280, "height": 800})
        dialog.get_by_label("記錄 ACP 流量").uncheck()
        expect(rows).to_have_count(0)
        dialog.get_by_label("記錄 ACP 流量").check()
        expect(rows).to_have_count(0)
        dialog.get_by_role("button", name="關閉").click()
        expect(dialog).to_have_count(0)

        ctx.close()
        browser.close()
    return r.report("ACP terminal output and traffic log")


SHOTS = str(Path(__import__("tempfile").gettempdir())) + "/helm-acp-terminal-"


if __name__ == "__main__":
    sys.exit(main())
