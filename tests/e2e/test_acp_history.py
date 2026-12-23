"""歷史對話：從 agent 端的 session/list 選一段對話，在新的 Helm session 接續。

解碼、分頁、去重與搜尋由 tests/acp-session-list.test.ts 涵蓋；這裡驗證它們接到真正的對話框、
AcpView、session store 與快照之後的行為。轉接器以替身取代。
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
window.__spawns = [];
window.__writes = [];
window.__caps = { loadSession: true, sessionCapabilities: { list: {} } };
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const row = (sessionId, title, cwd = "/repo", hours = 1) =>
  ({ sessionId, cwd, title, updatedAt: new Date(Date.now() - hours * 3600_000).toISOString(), _meta: { any: 1 } });
const ALL = [
  row("old-1", "Fix the login flow", "/repo", 2), row("old-2", "Write docs", "/repo", 30),
  row("gone", "Deleted on the agent"), row("long", "A very long chat"),
  ...Array.from({ length: 12 }, (_, i) => row("fill-" + i, "Filler " + i)),
  row("lost-dir", "Lost folder", "/missing"), row("elsewhere", "Other project", "/work/other"),
];
export async function acpSpawn(options, receive) {
  window.__spawns.push(options);
  const deliver = (msg) => receive({ type: "line", line: JSON.stringify({ jsonrpc: "2.0", ...msg }) });
  processes.set(options.id, { deliver });
}
export async function acpKill(id) { processes.delete(id); }
export async function acpStderr() { return ""; }
export async function acpWrite(id, line) {
  const { deliver } = processes.get(id);
  const { id: requestId, method, params } = JSON.parse(line);
  window.__writes.push({ pane: id, method, params });
  const reply = (result) => deliver({ id: requestId, result });
  const fail = (code, message) => deliver({ id: requestId, error: { code, message } });
  if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: window.__caps, authMethods: [] });
  if (method === "session/new") reply({ sessionId: "new-" + id });
  if (method === "session/list") {
    if (window.__listError) return fail(-32603, window.__listError);
    if (window.__empty) return reply({ sessions: [] });
    const rows = ALL.filter((item) => !params.cwd || item.cwd === params.cwd);
    const start = Number(params.cursor ?? 0);
    const answer = () => reply({ sessions: rows.slice(start, start + 10),
      ...(start + 10 < rows.length && { nextCursor: String(start + 10) }) });
    if (window.__holdList) window.__releaseList = answer; else answer();
  }
  if (method === "session/resume") reply({});
  if (method === "session/load") {
    const { sessionId } = params;
    const update = (data) => deliver({ method: "session/update", params: { sessionId, update: data } });
    const say = (kind, messageId, text) => update({ sessionUpdate: kind, messageId, content: { type: "text", text } });
    if (sessionId === "gone") return fail(-32002, "Session not found: gone");
    if (sessionId === "long") {
      for (let i = 0; i < 260; i++) say(i % 2 ? "agent_message_chunk" : "user_message_chunk", "m" + i, "line " + i);
      return reply({});
    }
    say("user_message_chunk", "u1", "Please fix " + sessionId);
    update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Edit login.ts", kind: "edit", status: "completed",
      content: [{ type: "diff", path: "/repo/login.ts", oldText: "a", newText: "b" },
        { type: "content", content: { type: "image", mimeType: "image/png", data: PNG } }] });
    say("agent_message_chunk", "a1", "All fixed.");
    reply({});
  }
  if (method === "session/prompt") reply({ stopReason: "end_turn" });
}
"""

PATHS = """
export async function dirExists(path) { return !path.startsWith("/missing"); }
"""


def main():
    r = Results()
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        ctx, page = fresh_page(browser)

        def mock(pattern, source):
            page.route(pattern, lambda route: route.fulfill(body=source, content_type="text/javascript"))

        for pattern, source in [
            ("**/src/ipc/pty.ts", PTY), ("**/src/ipc/ctl.ts", CTL), ("**/src/ipc/acp.ts", ACP),
            ("**/src/ipc/notify.ts", NOTIFY), ("**/src/ipc/paths.ts", PATHS), ("**/@tauri-apps_api_path.js*", PATH),
        ]:
            mock(pattern, source)
        boot(page)

        def launch():
            page.locator(".sidebar-session-launchers").first.click()
            page.get_by_role("menuitem", name="ACP", exact=True).click()
            page.get_by_role("menuitem", name="Claude Code (ACP)", exact=True).click()

        def store():
            return page.evaluate("""async () => {
              const s = (await import('/src/store/sessions.ts')).useSessionStore.getState();
              return { active: s.activeId, sessions: s.sessions.map(({ id, title, cwd, workspaceId, acp, acpConversation }) =>
                ({ id, title, cwd, workspaceId, acp, acpConversation })) }; }""")

        def writes(method):
            return page.evaluate("(m) => window.__writes.filter((x) => x.method === m)", method)

        def active():
            state = store()
            return next(s for s in state["sessions"] if s["id"] == state["active"])

        def activate(session_id):
            page.evaluate("async (id) => (await import('/src/commands/actions.ts')).activateSession(id)", session_id)

        launch()
        pane = page.locator('.pane[data-active="true"]')
        prompt = pane.locator("[data-agent-input]")
        history = pane.get_by_role("button", name="歷史", exact=True)
        dialog = page.get_by_role("dialog", name="Claude Code 的歷史對話")
        search = dialog.get_by_role("combobox", name="搜尋已載入的對話")
        options = dialog.get_by_role("option")
        chosen = dialog.locator('[role="option"][aria-selected="true"]')
        expect(prompt).to_be_enabled()
        source = active()
        prompt.fill("draft stays")

        # ── 清單：預設只列目前資料夾、分頁、搜尋 ──
        page.evaluate("window.__holdList = true")
        history.click()
        expect(search).to_be_focused()
        expect(dialog.get_by_text("載入中…")).to_be_visible()
        page.wait_for_function("!!window.__releaseList")
        page.evaluate("window.__holdList = false; window.__releaseList()")
        expect(options).to_have_count(10)
        r.eq("the first query filters by the pane's folder", writes("session/list")[-1]["params"], {"cwd": "/repo"})
        expect(options.nth(0)).to_contain_text("Fix the login flow")
        expect(options.nth(0)).to_contain_text("2 小時前")
        expect(options.nth(0)).to_contain_text("/repo")
        dialog.get_by_role("button", name="載入更多").click()
        expect(options).to_have_count(16)
        expect(search).to_be_focused()
        r.eq("the cursor is passed back unchanged", writes("session/list")[-1]["params"], {"cwd": "/repo", "cursor": "10"})
        expect(dialog.get_by_role("button", name="載入更多")).to_have_count(0)
        search.fill("LOGIN")
        expect(options).to_have_count(1)
        search.fill("zzz")
        expect(dialog.get_by_text("已載入的對話中沒有符合的項目。")).to_be_visible()
        search.fill("")

        # ── 鍵盤、焦點圈與歸還 ──
        page.keyboard.press("ArrowDown")
        expect(chosen).to_contain_text("Write docs")
        expect(search).to_have_attribute("aria-activedescendant", chosen.get_attribute("id"))
        page.keyboard.press("ArrowUp")
        page.keyboard.press("ArrowUp")
        expect(chosen).to_contain_text("Fix the login flow")
        for _ in range(6):
            page.keyboard.press("Tab")
            r.check("Tab stays in the dialog", dialog.evaluate("el => el.contains(document.activeElement)"))
        if shots := os.environ.get("HELM_SHOTS"):
            page.screenshot(path=shots + "/history-dialog.png")
        page.keyboard.press("Escape")
        expect(dialog).to_have_count(0)
        expect(history).to_be_focused()

        # ── 所有資料夾；工作目錄不在時不開 ──
        history.click()
        expect(options).to_have_count(10)
        dialog.get_by_label("所有資料夾").check()
        expect(options.nth(0)).to_be_visible()
        page.wait_for_function("window.__writes.filter((x) => x.method === 'session/list').at(-1).params.cwd === undefined")
        dialog.get_by_role("button", name="載入更多").click()
        expect(options).to_have_count(18)
        search.fill("Lost")
        count = len(store()["sessions"])
        search.press("Enter")
        expect(dialog.get_by_role("alert")).to_contain_text("/missing")
        r.eq("a missing folder opens nothing", len(store()["sessions"]), count)

        # ── 接續：新的 Helm session、session/load、重播 ──
        search.fill("login")
        search.press("Enter")
        expect(dialog).to_have_count(0)
        expect(prompt).to_be_enabled()
        expect(prompt).to_be_focused()
        opened = active()
        r.eq("a new session holds the conversation", [opened["title"], opened["cwd"], opened["workspaceId"], opened["acp"]["sessionId"]],
             ["Fix the login flow", "/repo", source["workspaceId"], "old-1"])
        r.eq("the same launcher is used", [opened["acp"]["command"], opened["acpConversation"]["activeKey"]],
             [source["acp"]["command"], source["acpConversation"]["activeKey"]])
        load = writes("session/load")
        r.eq("it was loaded once with its own folder", [(w["pane"], w["params"]["sessionId"], w["params"]["cwd"]) for w in load],
             [(opened["id"], "old-1", "/repo")])
        r.eq("no session/new for it", [w for w in writes("session/new") if w["pane"] == opened["id"]], [])
        expect(pane.locator(".acp-user")).to_have_text("›Please fix old-1")
        expect(pane.locator(".acp-agent").last).to_contain_text("All fixed.")
        pane.locator(".acp-tool > summary, .acp-tool-group-heading").first.click()
        expect(pane.locator(".acp-tool .acp-diff")).to_be_visible()
        expect(pane.locator(".acp-tool img")).to_have_attribute("src", __import__("re").compile("^data:image/png"))
        expect(pane.locator(".acp-session-state")).to_contain_text("已接續")
        expect(pane.locator(".acp-replay-gap")).to_have_count(0)
        expect(pane.locator(".acp-handoff")).to_have_count(0)
        if shots:
            page.screenshot(path=shots + "/history-loaded.png")
        prompt.fill("continue")
        prompt.press("Enter")
        expect(pane.locator(".acp-user")).to_have_count(2)
        r.eq("the next prompt goes to the old conversation without a handoff", writes("session/prompt")[-1]["params"],
             {"sessionId": "old-1", "prompt": [{"type": "text", "text": "continue"}]})
        r.eq("the source pane is unchanged", next(s for s in store()["sessions"] if s["id"] == source["id"])["acp"]["sessionId"],
             source["acp"]["sessionId"])

        # ── 已開著：切過去，不開第二份 ──
        activate(source["id"])
        expect(prompt).to_have_value("draft stays")
        history.click()
        expect(options.nth(0)).to_contain_text("已開啟")
        options.nth(0).click()
        expect(dialog).to_have_count(0)
        page.wait_for_function("""async (id) => (await import('/src/store/sessions.ts')).useSessionStore.getState().activeId === id""", arg=opened["id"])
        r.eq("no duplicate session", [len(store()["sessions"]), len(writes("session/load"))], [count + 1, 1])
        activate(source["id"])
        history.click()
        expect(options).to_have_count(10)
        page.evaluate("""() => { const el = document.querySelectorAll('[role="option"]')[1]; el.click(); el.click(); }""")
        expect(dialog).to_have_count(0)
        expect(prompt).to_be_enabled()
        r.eq("a double click opens one session", len(store()["sessions"]), count + 2)

        # ── 快照、封存與接續 ──
        snap = page.evaluate("""async ([id]) => {
          const { useSessionStore } = await import('/src/store/sessions.ts');
          const actions = await import('/src/commands/actions.ts');
          actions.archiveSession(id);
          const entry = useSessionStore.getState().archived.find((x) => x.id === id);
          const next = actions.unarchiveSession(id);
          return [entry.title, entry.cwd, entry.acp.sessionId, next]; }""", [opened["id"]])
        r.eq("the archive keeps title, folder and session id", snap[:3], ["Fix the login flow", "/repo", "old-1"])
        pane.get_by_role("button", name="啟動代理程式").click()
        expect(prompt).to_be_enabled()
        expect(pane.locator(".acp-session-state")).to_contain_text("已接續")
        r.eq("restoring does not duplicate the history", pane.locator(".acp-user").count(), 2)

        def open_row(text):
            activate(source["id"])
            history.click()
            expect(options).to_have_count(10)
            search.fill(text)
            search.press("Enter")
            expect(dialog).to_have_count(0)

        # ── 重播超過上限、找不到對話、不重播 ──
        open_row("very long")
        expect(prompt).to_be_enabled()
        expect(pane.locator(".acp-replay-gap")).to_contain_text("200")
        expect(pane.locator(".acp-agent").last).to_contain_text("line 259")
        r.eq("the replay is capped", pane.locator("article.acp-entry").count(), 200)

        open_row("Deleted")
        alert = pane.get_by_role("alert")
        expect(alert).to_contain_text("沒有接上這段對話")
        lost = active()
        r.eq("no replacement conversation is created", [w for w in writes("session/new") if w["pane"] == lost["id"]], [])
        pane.get_by_role("button", name="重試連線").click()
        page.wait_for_function("window.__writes.filter((x) => x.method === 'session/load' && x.params.sessionId === 'gone').length === 2")
        expect(alert).to_contain_text("沒有接上這段對話")
        r.eq("retry does not fall back either", [w for w in writes("session/new") if w["pane"] == lost["id"]], [])
        expect(history).to_have_attribute("aria-disabled", "true")

        page.evaluate("window.__caps = { sessionCapabilities: { list: {}, resume: {} } }")
        open_row("Filler 3")
        expect(prompt).to_be_enabled()
        expect(pane.locator(".acp-replay-gap")).to_contain_text("沒有提供先前的訊息")
        r.eq("resume is used when load is unavailable", writes("session/resume")[-1]["params"]["sessionId"], "fill-3")

        # ── 錯誤、重試與空清單 ──
        activate(source["id"])
        page.evaluate("window.__listError = 'disk \\u001b[31mfull'")
        history.click()
        expect(dialog.get_by_role("alert")).to_contain_text("disk full")
        page.evaluate("window.__listError = undefined; window.__empty = true")
        dialog.get_by_role("button", name="重試連線").click()
        expect(dialog.get_by_text("這個資料夾沒有既有對話。")).to_be_visible()
        page.keyboard.press("Escape")
        expect(dialog).to_have_count(0)
        page.evaluate("window.__empty = false")

        # ── 窄窗 ──
        page.set_viewport_size({"width": 400, "height": 700})
        page.evaluate("async () => (await import('/src/store/ui.ts')).useUiStore.getState().setSidebarHidden(true)")
        page.evaluate("async () => (await import('/src/commands/registry.ts')).runCommand('acp:history')")
        expect(options).to_have_count(10)
        box = dialog.bounding_box()
        r.check("the dialog fits a narrow window", box["x"] >= 0 and box["x"] + box["width"] <= 400, str(box))
        r.check("rows do not overflow", dialog.evaluate("el => el.scrollWidth <= el.clientWidth"))
        if shots:
            page.screenshot(path=shots + "/history-dialog-narrow.png")
        page.keyboard.press("Escape")
        if shots:
            page.screenshot(path=shots + "/history-pane-narrow.png")
        # 窄窗格的標頭放不下按鈕，改由 ACP 選單進入；狀態文字仍看得到。
        header = page.locator('.pane[data-active="true"] .acp-header')
        expect(header.locator(".acp-history-open")).to_be_hidden()
        r.check("the narrow header does not overflow", header.evaluate("el => el.scrollWidth <= el.clientWidth"))
        r.check("the narrow header keeps its status text",
                header.locator(".acp-status-label").evaluate("el => el.getBoundingClientRect().width > 1"))
        header.locator(".acp-connection > summary").click()
        header.locator(".acp-history-menu").click()
        expect(options).to_have_count(10)
        page.keyboard.press("Escape")
        expect(dialog).to_have_count(0)
        expect(header.locator(".acp-connection > summary")).to_be_focused()
        page.set_viewport_size({"width": 1400, "height": 900})
        page.evaluate("async () => (await import('/src/store/ui.ts')).useUiStore.getState().setSidebarHidden(false)")

        # ── 不支援：按鈕停用，命令面板入口說明原因 ──
        page.evaluate("window.__caps = { loadSession: true }")
        before = len(writes("session/list"))
        launch()
        expect(prompt).to_be_enabled()
        expect(history).to_have_attribute("title", "這個代理程式不支援列出並接續既有對話")
        history.click(force=True)
        expect(dialog).to_have_count(0)
        page.evaluate("async () => (await import('/src/commands/registry.ts')).runCommand('acp:history')")
        expect(dialog).to_contain_text("不支援")
        page.keyboard.press("Escape")
        expect(dialog).to_have_count(0)
        r.eq("session/list is never sent without the capability", len(writes("session/list")), before)
        r.eq("listing never starts a process", page.evaluate("window.__spawns.length"), page.evaluate(
            "new Set(window.__writes.filter((x) => x.method === 'initialize')).size"))

        ctx.close()
        browser.close()
    return r.report("acp-history")


if __name__ == "__main__":
    raise SystemExit(main())
