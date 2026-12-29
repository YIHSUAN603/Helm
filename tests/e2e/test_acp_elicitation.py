"""ACP elicitation：agent 的提問從 JSON-RPC 請求到 pane 裡的表單、session 狀態與回覆。

解碼、驗證、URL 判斷與收尾規則由 tests/acp-elicitation.test.ts 涵蓋；這裡驗證它們接到真正的
AcpView、session store、通知與 helm-ctl 之後的行為。轉接器以替身取代。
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
window.__answers = {};
export async function acpSpawn(options, receive) {
  const deliver = (msg) => receive({ type: "line", line: JSON.stringify({ jsonrpc: "2.0", ...msg }) });
  processes.set(options.id, { deliver });
  window.__deliver = deliver;
  window.__exit = () => receive({ type: "exit", code: 1 });
}
export async function acpKill(id) { processes.delete(id); }
export async function acpStderr() { return ""; }
export async function acpWrite(id, line) {
  const { deliver } = processes.get(id);
  const message = JSON.parse(line);
  window.__acpWrites.push(message);
  if (message.method === "session/new") window.__sessionId = "session-" + message.id + "-" + id;
  const sessionId = window.__sessionId;
  const reply = (result) => deliver({ id: message.id, result });
  if (!message.method) {
    (window.__answers[message.id] ??= []).push(message.result ?? message.error);
    return;
  }
  if (message.method === "initialize") reply({ protocolVersion: 1, agentCapabilities: {}, authMethods: [] });
  if (message.method === "session/new") {
    if (window.__startupQuestion) {
      window.__finishStartup = () => reply({ sessionId });
      deliver({ id: "startup", method: "elicitation/create", params: { requestId: message.id, mode: "form",
        message: "Which account?", requestedSchema: { properties: { who: { type: "string" } } } } });
    } else reply({ sessionId });
  }
  if (message.method === "session/prompt") {
    window.__finish = (stopReason = "end_turn") => reply({ stopReason });
  }
  if (message.method === "session/cancel") setTimeout(() => window.__finish("cancelled"), 50);
}
window.__ask = (id, params) => window.__deliver({ id, method: "elicitation/create",
  params: { sessionId: window.__sessionId, mode: "form", ...params } });
window.__say = (text) => window.__deliver({ method: "session/update", params: { sessionId: window.__sessionId,
  update: { sessionUpdate: "agent_message_chunk", messageId: "late", content: { type: "text", text } } } });
"""

OPENER = """
window.__opened = [];
export async function openExternalUrl(url) { window.__opened.push(url); }
"""

QUESTIONS = {
    "message": "Choose a plan\nSee https://phish.example/form",
    "requestedSchema": {
        "type": "object",
        "properties": {
            "plan": {"type": "string", "title": "Plan", "oneOf": [
                {"const": "fast", "title": "Fast", "description": "Skip the tests"},
                {"const": "safe", "title": "Safe"},
            ]},
            "plan_custom": {"type": "string", "title": "Other"},
            "areas": {"type": "array", "title": "Areas", "minItems": 1, "items": {"anyOf": [
                {"const": "ui", "title": "UI"}, {"const": "api", "title": "API"}]}},
            "count": {"type": "integer", "title": "Count", "minimum": 1, "default": 2},
            "mail": {"type": "string", "title": "Mail", "format": "email"},
            "ship": {"type": "boolean", "title": "Ship it"},
        },
        "required": ["areas", "ship"],
    },
}
ONE_TEXT = {"message": "Your name?", "requestedSchema": {"properties": {"name": {"type": "string", "title": "Name"}}}}
ASYNC = {**ONE_TEXT, "message": "Which environment?", "_meta": {"codex": {"delivery": "async"}}}


def main():
    r = Results()
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        ctx, page = fresh_page(browser)

        def mock(pattern, source):
            page.route(pattern, lambda route: route.fulfill(body=source, content_type="text/javascript"))

        for pattern, source in [
            ("**/src/ipc/pty.ts", PTY), ("**/src/ipc/ctl.ts", CTL), ("**/src/ipc/acp.ts", ACP),
            ("**/src/ipc/notify.ts", NOTIFY), ("**/src/ipc/opener.ts", OPENER), ("**/@tauri-apps_api_path.js*", PATH),
        ]:
            mock(pattern, source)
        boot(page)
        page.wait_for_function("window.__ctlListening === true")
        shell_id = page.evaluate("""async () => (await import('/src/store/sessions.ts')).useSessionStore.getState().activeId""")

        def launch():
            page.locator(".sidebar-session-launchers").first.click()
            page.get_by_role("menuitem", name="ACP", exact=True).click()
            page.get_by_role("menuitem", name="Claude Code (ACP)", exact=True).click()

        launch()
        pane = page.locator('.pane[data-active="true"]')
        prompt = pane.locator("[data-agent-input]")
        cards = pane.locator(".acp-elicitation")
        status = pane.locator(".acp-status")
        expect(prompt).to_be_enabled()
        acp_id = page.evaluate("""async () => (await import('/src/store/sessions.ts')).useSessionStore.getState().activeId""")

        def session():
            return page.evaluate("""async (id) => {
              const s = (await import('/src/store/sessions.ts')).useSessionStore.getState().sessions.find((x) => x.id === id);
              return { state: s.agentState ?? null, approval: s.pendingApproval ?? null, prompt: s.pendingPrompt ?? null }; }""", acp_id)

        def ask(req_id, params):
            page.evaluate("([id, params]) => window.__ask(id, params)", [req_id, params])

        def answers(req_id):
            return page.evaluate("(id) => window.__answers[id] ?? []", req_id)

        def wait_answer(req_id):
            page.wait_for_function("(id) => window.__answers[id]", arg=req_id)
            return answers(req_id)

        def send(text):
            prompt.fill(text)
            prompt.press("Enter")
            expect(status).to_have_attribute("data-state", "running")

        def ctl(cmd, args):
            req = page.evaluate("([c, cmd, args]) => window.__ctlSend(c, cmd, args)", [shell_id, cmd, args])
            page.wait_for_function("(id) => window.__ctlReplies[id]", arg=req)
            return page.evaluate("(id) => window.__ctlReplies[id]", req)

        r.eq("both elicitation modes are advertised", page.evaluate(
            "window.__acpWrites.find((x) => x.method === 'initialize').params.clientCapabilities.elicitation"),
            {"form": {}, "url": {}})

        # ── 阻塞型表單：狀態、作答、驗證 ──
        page.evaluate("""async (id) => {
          (await import('/src/store/acpAutoApprove.ts')).useAcpAutoApprove.getState().set(id, true);
          const settings = (await import('/src/store/settings.ts')).useSettingsStore;
          settings.setState({ ctlAllowControl: true, ctlAllowApproval: true });
        }""", acp_id)
        send("go")
        ask("q1", QUESTIONS)
        expect(cards).to_have_count(1)
        expect(status).to_have_attribute("data-state", "question")
        expect(cards.locator(".acp-elicitation-title")).to_have_text("Claude Code 想請你回答")
        expect(cards.locator(".acp-elicitation-title")).to_be_focused()
        r.eq("the session waits with a question, not an approval", session(), {
            "state": "waiting", "approval": None,
            "prompt": {"kind": "question", "text": "Choose a plan\nSee https://phish.example/form"}})
        r.eq("the notification center records a question", page.evaluate(
            """async () => (await import('/src/store/notifications.ts')).useNotificationsStore.getState().items[0].kind"""), "question")
        r.eq("a URL in a form is plain text", cards.locator("a").count(), 0)
        r.eq("nothing answers for the user, even with auto-approve on", answers("q1"), [])
        r.eq("the approval panel offers nothing", page.locator(".approval-prompt").count(), 0)
        page.evaluate("async () => (await import('/src/commands/actions.ts')).respondAllApprovals(true)")
        r.eq("helm-ctl approve is refused", ctl("approve", {"target": acp_id})["error"]["code"], "not_approval")
        r.eq("helm-ctl reject is refused", ctl("reject", {"target": acp_id})["error"]["code"], "not_approval")
        r.eq("helm-ctl send is refused", ctl("send", {"target": acp_id, "text": "yes", "enter": True})["error"]["code"], "invalid_state")
        r.eq("the question is still open", answers("q1"), [])

        # 全程只用鍵盤：標題 → 單選 → 補充欄位 → 複選 → 數字 → email → 是非 → 送出。
        page.keyboard.press("Tab")
        page.keyboard.press("Space")
        page.keyboard.press("ArrowDown")
        expect(cards.get_by_label("Safe")).to_be_checked()
        cards.get_by_role("button", name="清除選擇").click()
        expect(cards.get_by_label("Safe")).not_to_be_checked()
        cards.get_by_label("Safe").check()
        other = cards.get_by_label("Other")
        other.fill("mine")
        other.press("Control+a")
        r.eq("Ctrl+A does not arm the prefix in a form field", page.locator(".whichkey").count(), 0)
        # 全選在 macOS 是 Cmd+A（那裡的 Ctrl+A 是移到行首）。
        other.press("ControlOrMeta+a")
        other.press("x")
        expect(other).to_have_value("x")
        expect(cards.get_by_label("Count")).to_have_value("2")
        cards.get_by_label("Count").fill("0")
        cards.get_by_label("Mail").fill("nope")
        cards.get_by_label("Mail").press("Enter")
        r.eq("Enter alone does not submit", cards.locator(".acp-elicitation-error").count(), 0)
        cards.get_by_label("Mail").press("Control+Enter")
        expect(cards.locator(".acp-elicitation-error")).to_have_text(
            ["至少要選 1 項。", "不能小於 1。", "請輸入電子郵件地址。", "請填寫這一題。"])
        expect(cards.get_by_label("UI")).to_be_focused()
        expect(cards.get_by_label("Count")).to_have_attribute("aria-invalid", "true")
        page.keyboard.press("Space")
        cards.get_by_label("Count").fill("3")
        cards.get_by_label("Mail").fill("")
        cards.get_by_label("否", exact=True).check()
        expect(cards.locator(".acp-elicitation-error")).to_have_count(0)
        r.eq("nothing was sent before submitting", answers("q1"), [])
        # Esc 與 Ctrl+C 在表單裡不能取消回合。
        cards.get_by_label("Count").press("Control+c")
        cards.get_by_label("Count").press("Escape")
        expect(prompt).to_be_focused()
        r.eq("Escape in the form does not cancel the turn", page.evaluate(
            "window.__acpWrites.filter((x) => x.method === 'session/cancel').length"), 0)
        prompt.press("ArrowUp")
        expect(cards.locator(".acp-elicitation-title")).to_be_focused()
        cards.get_by_role("button", name="送出回答").press("Enter")
        r.eq("the answer matches the schema", wait_answer("q1"), [{"action": "accept", "content": {
            "plan": "safe", "plan_custom": "x", "areas": ["ui"], "count": 3, "ship": False}}])
        expect(cards).to_have_count(0)
        expect(status).to_have_attribute("data-state", "running")
        expect(prompt).to_be_focused()
        r.eq("the turn resumes after the answer", session()["state"], "thinking")

        # ── 多個請求：各自保留輸入、各自回覆 ──
        ask("m1", ONE_TEXT)
        ask("m2", {**ONE_TEXT, "message": "Second?"})
        expect(cards).to_have_count(2)
        cards.nth(1).get_by_label("Name").fill("two")
        cards.nth(0).get_by_role("button", name="拒絕").click()
        r.eq("declining sends decline", wait_answer("m1"), [{"action": "decline"}])
        expect(cards).to_have_count(1)
        expect(cards.get_by_label("Name")).to_have_value("two")
        r.eq("the next question keeps the session waiting", session()["prompt"], {"kind": "question", "text": "Second?"})
        cards.get_by_role("button", name="關閉").click()
        r.eq("dismissing sends cancel", wait_answer("m2"), [{"action": "cancel"}])

        # ── agent 撤回、使用者取消回合、回合結束 ──
        ask("w1", ONE_TEXT)
        expect(cards).to_have_count(1)
        page.evaluate("window.__deliver({ method: '$/cancel_request', params: { requestId: 'w1' } })")
        expect(cards).to_have_count(0)
        r.eq("a withdrawn request gets the cancelled error", answers("w1")[0]["code"], -32800)
        ask("t1", ONE_TEXT)
        ask("t2", ASYNC)
        expect(cards).to_have_count(2)
        prompt.focus()
        prompt.press("Escape")
        expect(cards).to_have_count(1)
        r.eq("cancelling the turn answers the blocking question", answers("t1"), [{"action": "cancel"}])
        expect(status).to_have_attribute("data-state", "ready")
        r.eq("the async question survives the cancelled turn", answers("t2"), [])

        # ── 非同步提問：不進入 waiting，回合結束後仍能作答 ──
        r.eq("an async question does not make the session wait", session()["prompt"], None)
        expect(cards).to_contain_text("可以稍後再回答")
        send("again")
        page.evaluate("window.__finish()")
        expect(status).to_have_attribute("data-state", "ready")
        expect(cards).to_have_count(1)
        cards.get_by_label("Name").fill("Staging")
        cards.get_by_label("Name").press("Control+Enter")
        r.eq("it can be answered while idle", wait_answer("t2"), [{"action": "accept", "content": {"name": "Staging"}}])
        page.evaluate("window.__say('Using staging.')")
        expect(pane.locator(".acp-transcript")).to_contain_text("Using staging.")
        expect(prompt).to_be_enabled()

        # ── 閒置時收到的阻塞型提問也要顯示，不能自動取消 ──
        ask("idle", ONE_TEXT)
        expect(status).to_have_attribute("data-state", "question")
        cards.get_by_label("Name").fill("x")
        cards.get_by_role("button", name="送出回答").click()
        r.eq("an idle blocking question is answered", wait_answer("idle")[0]["action"], "accept")
        # 前面的「Using staging.」是回合外的輸出：安靜 15 秒後才回到 ready。
        expect(status).to_have_attribute("data-state", "ready", timeout=20_000)

        # ── URL 模式 ──
        send("url")
        ask("u0", {"mode": "url", "elicitationId": "bad", "message": "m", "url": "javascript:alert(1)"})
        r.eq("other schemes are invalid parameters", wait_answer("u0")[0]["code"], -32602)
        ask("u1", {"mode": "url", "elicitationId": "e1", "message": "Authorize",
                   "url": "http://bank.example@xn--pple-43d.com/login?x=1"})
        expect(cards.locator(".acp-elicitation-url")).to_have_text("http://bank.example@xn--pple-43d.com/login?x=1")
        expect(cards.locator(".acp-elicitation-url strong")).to_have_text("xn--pple-43d.com")
        r.eq("http, punycode and credentials are all flagged", cards.get_by_role("alert").count(), 3)
        page.keyboard.press("Control+Enter")
        r.eq("the URL is not opened without pressing the button", page.evaluate("window.__opened"), [])
        r.eq("no consent is sent either", answers("u1"), [])
        cards.get_by_role("button", name="在瀏覽器開啟").click()
        r.eq("consent has no content", wait_answer("u1"), [{"action": "accept"}])
        r.eq("the exact URL opens once", page.evaluate("window.__opened"), ["http://bank.example@xn--pple-43d.com/login?x=1"])
        opened = pane.locator(".acp-elicitation-opened")
        expect(opened).to_contain_text("請在那裡完成操作")
        page.evaluate("window.__deliver({ method: 'elicitation/complete', params: { elicitationId: 'nope' } })")
        page.evaluate("window.__deliver({ method: 'elicitation/complete', params: { elicitationId: 'e1' } })")
        expect(opened).to_contain_text("的外部操作已完成")
        opened.get_by_role("button", name="關閉提示").click()
        expect(opened).to_have_count(0)

        # ── /clear 與切換 agent 收掉舊的提問；行程結束後表單消失 ──
        page.evaluate("window.__finish()")
        expect(status).to_have_attribute("data-state", "ready")
        ask("old", ONE_TEXT)
        ask("old-async", ASYNC)
        expect(cards).to_have_count(2)
        prompt.fill("/clear")
        prompt.press("Escape")
        prompt.press("Enter")
        expect(cards).to_have_count(0)
        r.eq("/clear cancels the old session's questions", [wait_answer("old"), wait_answer("old-async")],
             [[{"action": "cancel"}], [{"action": "cancel"}]])
        r.eq("/clear leaves the waiting state", session()["prompt"], None)
        ask("switch", ONE_TEXT)
        expect(status).to_have_attribute("data-state", "question")
        pane.locator(".acp-switch-agent").click()
        page.get_by_role("menuitem", name="Codex (ACP)").click()
        expect(status).to_have_attribute("data-state", "ready")
        expect(cards).to_have_count(0)
        r.eq("switching agents drops the question", [answers("switch"), session()["prompt"]], [[], None])
        ask("wrong", {**ONE_TEXT, "sessionId": "someone-else"})
        r.eq("a question for another session is cancelled", wait_answer("wrong"), [{"action": "cancel"}])
        send("exit")
        ask("x1", ONE_TEXT)
        expect(cards).to_have_count(1)
        page.evaluate("window.__exit()")
        expect(status).to_have_attribute("data-state", "exited")
        expect(cards).to_have_count(0)
        r.eq("an ended process is not answered", answers("x1"), [])
        r.eq("the waiting state is cleared", session()["prompt"], None)
        r.check("no request was answered twice", all(
            len(v) == 1 for v in page.evaluate("Object.values(window.__answers)")))

        # ── 啟動期間、綁在 requestId 的提問 ──
        page.evaluate("window.__startupQuestion = true")
        launch()
        expect(cards).to_contain_text("Which account?")
        expect(status).to_have_attribute("data-state", "question")
        cards.get_by_label("who").fill("me")
        cards.get_by_role("button", name="送出回答").click()
        r.eq("a request-scoped question works before the session exists", wait_answer("startup"),
             [{"action": "accept", "content": {"who": "me"}}])
        page.evaluate("window.__finishStartup()")
        expect(status).to_have_attribute("data-state", "ready")
        expect(prompt).to_be_enabled()

        ctx.close()
        browser.close()
    return r.report("ACP elicitation")


if __name__ == "__main__":
    sys.exit(main())
