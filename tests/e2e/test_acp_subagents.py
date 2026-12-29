"""ACP 子 agent、context 壓縮與即時通知：從 JSON-RPC 到真正的 AcpView、session store 與審批。

解碼、親代驗證、上限淘汰與狀態對應由 tests/acp-subagents.test.ts 涵蓋；這裡驗證接線。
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
window.__answers = {};
window.__sessions = 0;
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
  const reply = (result) => deliver({ id: message.id, result });
  if (!message.method) {
    (window.__answers[message.id] ??= []).push(message.result ?? message.error);
    return;
  }
  if (message.method === "initialize") reply({ protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] });
  if (message.method === "session/new") {
    window.__root = "root-" + ++window.__sessions;
    reply({ sessionId: window.__root });
  }
  if (message.method === "session/load") {
    for (const [session, update] of window.__replay ?? []) window.__update(session, update);
    reply({});
    // 回應之後、同一個同步區段內就送來的是現況。
    for (const [session, update] of window.__current ?? []) window.__update(session, update);
  }
  if (message.method === "session/prompt") window.__finish = (stopReason = "end_turn") => reply({ stopReason });
}
window.__update = (sessionId, update) => window.__deliver({ method: "session/update",
  params: { sessionId: sessionId ?? window.__root, update } });
window.__permission = (id, sessionId, toolCall) => window.__deliver({ id, method: "session/request_permission",
  params: { sessionId: sessionId ?? window.__root, toolCall, options: [
    { optionId: "always", name: "Always", kind: "allow_always" },
    { optionId: "once", name: "Allow once", kind: "allow_once" },
    { optionId: "no", name: "Reject", kind: "reject_once" } ] } });
window.__ask = (id, sessionId, message) => window.__deliver({ id, method: "elicitation/create",
  params: { sessionId, mode: "form", message, requestedSchema: { properties: { name: { type: "string", title: "Name" } } } } });
"""


def text(value):
    return {"type": "text", "text": value}


def child(session_id, **fields):
    return {"sessionUpdate": "subagent_update", "sessionId": session_id, **fields}


def say(value, message_id="m"):
    return {"sessionUpdate": "agent_message_chunk", "messageId": message_id, "content": text(value)}


RUNNING = {"state": "running"}


def main():
    r = Results()
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        ctx, page = fresh_page(browser)

        def mock(pattern, source):
            page.route(pattern, lambda route: route.fulfill(body=source, content_type="text/javascript"))

        for pattern, source in [
            ("**/src/ipc/pty.ts", PTY), ("**/src/ipc/ctl.ts", CTL), ("**/src/ipc/acp.ts", ACP),
            ("**/src/ipc/notify.ts", NOTIFY), ("**/@tauri-apps_api_path.js*", PATH),
        ]:
            mock(pattern, source)
        boot(page)
        page.wait_for_function("window.__ctlListening === true")
        shell_id = page.evaluate("""async () => (await import('/src/store/sessions.ts')).useSessionStore.getState().activeId""")
        page.locator(".sidebar-session-launchers").first.click()
        page.get_by_role("menuitem", name="ACP", exact=True).click()
        page.get_by_role("menuitem", name="Claude Code (ACP)", exact=True).click()
        pane = page.locator('.pane[data-active="true"]')
        prompt = pane.locator("[data-agent-input]")
        status = pane.locator(".acp-status")
        cards = pane.locator(".acp-subagent")
        bar = pane.locator(".acp-subagent-summary")
        permission = pane.locator(".acp-permission")
        expect(prompt).to_be_enabled()
        acp_id = page.evaluate("""async () => (await import('/src/store/sessions.ts')).useSessionStore.getState().activeId""")

        def update(session_id, data):
            page.evaluate("([s, u]) => window.__update(s, u)", [session_id, data])

        def session():
            return page.evaluate("""async (id) => {
              const s = (await import('/src/store/sessions.ts')).useSessionStore.getState().sessions.find((x) => x.id === id);
              return { state: s.agentState ?? null, approval: s.pendingApproval ?? null, title: s.title, cost: s.cost ?? null,
                tasks: s.tasks?.length ?? 0, files: (s.changedFiles ?? []).map((f) => f.path) }; }""", acp_id)

        def ask(req_id, session_id, tool):
            page.evaluate("([i, s, t]) => window.__permission(i, s, t)", [req_id, session_id, tool])

        def wait_answer(req_id):
            page.wait_for_function("(id) => window.__answers[id]", arg=req_id)
            return page.evaluate("(id) => window.__answers[id]", req_id)

        def writes(method):
            return page.evaluate("(m) => window.__acpWrites.filter((x) => x.method === m)", method)

        def send(value):
            prompt.fill(value)
            prompt.press("Enter")

        def ctl(cmd, args):
            req = page.evaluate("([c, cmd, args]) => window.__ctlSend(c, cmd, args)", [shell_id, cmd, args])
            page.wait_for_function("(id) => window.__ctlReplies[id]", arg=req)
            return page.evaluate("(id) => window.__ctlReplies[id]", req)

        caps = writes("initialize")[0]["params"]["clientCapabilities"]
        r.eq("compaction and notices are advertised",
             [caps["session"]["compaction"], caps["session"]["notices"]], [{}, {}])
        # 刻意不宣告，回合才會開著直到背景子代理結束；adapter 仍送來 child session 時要能顯示。
        r.check("subagents are not advertised", "subagents" not in caps)

        # ── 卡片、摘要，以及 child 的更新不影響主 session ──
        send("go")
        expect(status).to_have_attribute("data-state", "running")
        title = session()["title"]
        root = page.evaluate("window.__root")
        update(None, say("Delegating."))
        update(None, child("a", title="Test investigator", description="Looks at tests", capabilities={"cancel": {}}, cwd="/wt/a"))
        update("a", {"sessionUpdate": "session_message", "messageId": "in", "senderSessionId": root, "recipientSessionId": "a",
                     "content": [text("Find the failing test.")]})
        update(None, child("a", state=RUNNING))
        update("a", {"sessionUpdate": "tool_call", "toolCallId": "same", "title": "Edit x", "kind": "edit", "status": "in_progress"})
        update(None, {"sessionUpdate": "tool_call", "toolCallId": "same", "title": "Root tool", "kind": "read", "status": "completed"})
        update("a", {"sessionUpdate": "session_info_update", "title": "child title"})
        update("a", {"sessionUpdate": "usage_update", "used": 90, "size": 100, "cost": {"amount": 9, "currency": "USD"}})
        update("a", {"sessionUpdate": "plan", "entries": [{"content": "child plan", "priority": "high", "status": "in_progress"}]})
        update("stranger", say("must not appear"))
        update("stranger", child("orphan", title="orphan", state=RUNNING))
        expect(cards).to_have_count(1)
        expect(cards).to_have_attribute("data-status", "running")
        expect(cards.locator(".acp-subagent-title")).to_have_text("Test investigator")
        expect(cards.locator(".acp-subagent-activity")).to_have_text("編輯 Edit x")
        expect(bar).to_contain_text("1 個子代理程式執行中")
        state = session()
        r.eq("a child's title, usage and plan stay off the session", [state["title"], state["cost"], state["tasks"]], [title, None, 0])
        r.eq("the same tool ID in parent and child are different tools",
             pane.locator(".acp-entries > .acp-tool .acp-tool-title").all_text_contents(), ["Root tool"])
        update("a", {"sessionUpdate": "tool_call_update", "toolCallId": "same", "status": "completed",
                     "content": [{"type": "diff", "path": "src/x.ts", "oldText": "a", "newText": "b"}]})
        page.wait_for_function("""async (id) => (await import('/src/store/sessions.ts')).useSessionStore.getState()
          .sessions.find((x) => x.id === id).changedFiles?.length""", arg=acp_id)
        r.eq("a child's edit counts, resolved against its own directory", session()["files"], ["/wt/a/src/x.ts"])

        cards.locator(".acp-subagent-toggle").click()
        body = cards.locator(".acp-subagent-body").first
        expect(body.locator(".acp-session-route")).to_have_text("主代理程式 → Test investigator")
        expect(body).to_contain_text("child plan")
        expect(body.locator(".acp-user")).to_have_count(0)
        cards.locator(".acp-subagent-toggle").click()
        expect(body).to_have_count(0)

        # ── 巢狀與工具呼叫裡的 session 連結 ──
        update("a", child("b", title="Nested helper", state=RUNNING))
        expect(bar).to_contain_text("2 個子代理程式執行中")
        update("b", say("nested says hi"))
        # 連續的工具會收成一組，中間隔一則訊息。
        update(None, say("Waiting for it.", "w"))
        update(None, {"sessionUpdate": "tool_call", "toolCallId": "wait", "title": "Wait", "kind": "other", "status": "completed",
                      "content": [{"type": "session", "sessionId": "b"}, {"type": "session", "sessionId": "gone"}]})
        pane.locator(".acp-entries > .acp-tool summary").filter(has_text="Wait").click()
        expect(pane.locator(".acp-subagent-missing")).to_have_text("子代理程式：其他工作階段")
        pane.get_by_role("button", name="子代理程式：Nested helper").click()
        expect(cards).to_have_count(2)
        expect(cards.nth(1)).to_contain_text("nested says hi")
        expect(cards.nth(1).locator(".acp-subagent-toggle")).to_be_focused()
        cards.first.locator(".acp-subagent-toggle").first.click()

        # ── child 的審批 ──
        ask("p0", "stranger", {"toolCallId": "x", "title": "Steal"})
        r.eq("an unannounced session cannot ask", wait_answer("p0"), [{"outcome": {"outcome": "cancelled"}}])
        update("b", {"sessionUpdate": "tool_call", "toolCallId": "rm", "title": "Remove build", "kind": "execute",
                     "status": "pending", "rawInput": "rm -rf build"})
        ask("p1", "b", {"toolCallId": "rm"})
        expect(permission).to_contain_text("來自子代理程式「Nested helper」")
        expect(permission).to_contain_text("Remove build")
        expect(permission).to_contain_text("rm -rf build")
        expect(status).to_have_attribute("data-state", "approval")
        expect(bar).to_contain_text("1 個需要你處理")
        r.eq("the session waits and names the subagent", [session()["state"], session()["approval"]],
             ["waiting", "Remove build · 子代理程式「Nested helper」"])
        permission.get_by_role("button", name="Allow once").click()
        r.eq("the answer goes to the child's request", wait_answer("p1"), [{"outcome": {"outcome": "selected", "optionId": "once"}}])
        expect(status).to_have_attribute("data-state", "running")
        page.evaluate("""async (id) => (await import('/src/store/acpAutoApprove.ts')).useAcpAutoApprove.getState().set(id, true)""", acp_id)
        ask("p2", "a", {"toolCallId": "same"})
        r.eq("auto-approve only picks allow_once for a child too", wait_answer("p2"),
             [{"outcome": {"outcome": "selected", "optionId": "once"}}])
        page.evaluate("""async (id) => (await import('/src/store/acpAutoApprove.ts')).useAcpAutoApprove.getState().set(id, false)""", acp_id)

        # ── 主回合結束後，背景 child 仍在跑，它的請求也還在 ──
        ask("p3", "a", {"toolCallId": "same"})
        page.evaluate("window.__ask('e1', 'b', 'Which branch?')")
        expect(permission).to_have_count(1)
        page.evaluate("window.__finish()")
        page.wait_for_timeout(200)
        r.eq("the turn's end leaves the child's requests open",
             [page.evaluate("window.__answers.p3 ?? null"), page.evaluate("window.__answers.e1 ?? null"), session()["state"]],
             [None, None, "waiting"])
        send("queued while a child waits")
        expect(pane.locator(".acp-queued")).to_have_count(1)
        page.evaluate("""async () => (await import('/src/store/settings.ts')).useSettingsStore.setState({ ctlAllowControl: true, ctlAllowApproval: true })""")
        r.eq("helm-ctl approves a child's request like any other", ctl("approve", {"target": acp_id})["ok"], True)
        r.eq("it chose allow_once", wait_answer("p3"), [{"outcome": {"outcome": "selected", "optionId": "once"}}])
        expect(pane.locator(".acp-queued")).to_have_count(0)
        r.eq("the queued message goes out once nothing blocks it", len(writes("session/prompt")), 2)
        question = pane.locator(".acp-elicitation")
        expect(question).to_contain_text("來自子代理程式「Nested helper」")
        r.eq("helm-ctl cannot answer a child's question", ctl("approve", {"target": acp_id})["error"]["code"], "not_approval")
        question.get_by_label("Name").fill("main")
        question.get_by_role("button", name="送出回答").click()
        r.eq("the child's question is answered", wait_answer("e1"), [{"action": "accept", "content": {"name": "main"}}])
        page.evaluate("window.__finish()")
        expect(status).to_have_attribute("data-state", "ready")
        r.eq("the session light follows the main turn", session()["state"], "done")
        expect(bar).to_contain_text("2 個子代理程式執行中")
        ask("late", None, {"toolCallId": "follow-up", "title": "Follow up"})
        expect(permission).to_contain_text("Follow up")
        permission.get_by_role("button", name="Reject").click()
        r.eq("the main agent may ask while it handles a child's report", wait_answer("late")[0]["outcome"]["optionId"], "no")

        # ── 取消一個 child ──
        ask("p4", "a", {"toolCallId": "same"})
        expect(permission).to_have_count(1)
        bar.click()
        rows = pane.locator(".acp-subagent-list > li")
        expect(rows).to_have_count(2)
        r.eq("only a child that allows it can be cancelled", rows.locator(".acp-subagent-cancel").count(), 1)
        rows.locator(".acp-subagent-cancel").click()
        r.eq("cancelling answers its pending request", wait_answer("p4"), [{"outcome": {"outcome": "cancelled"}}])
        r.eq("only the child is cancelled", [x["params"]["sessionId"] for x in writes("session/cancel")], ["a"])
        expect(rows.locator(".acp-subagent-cancel")).to_be_disabled()
        update(None, child("a", state={"state": "idle", "stopReason": "cancelled"}))
        expect(cards.first).to_have_attribute("data-status", "cancelled")
        ask("p5", "b", {"toolCallId": "rm"})
        expect(permission).to_have_count(1)
        update("a", child("b", state={"state": "idle", "stopReason": "cancelled"}))
        r.eq("a request is withdrawn once its child reports cancelled", wait_answer("p5"), [{"outcome": {"outcome": "cancelled"}}])
        expect(permission).to_have_count(0)
        expect(bar).to_have_count(0)
        update("a", child("b", state={"state": "idle", "stopReason": "error", "error": {"code": -1, "message": "Out of tokens"}}))
        update(None, child("c", title="Failing", state={"state": "idle", "stopReason": "error", "error": {"code": -1, "message": "Out of tokens"}}))
        expect(cards.last).to_contain_text("Out of tokens")

        # ── 壓縮 ──
        compaction = pane.locator(".acp-compaction")
        update(None, {"sessionUpdate": "compaction_update", "compactionId": "k", "status": "in_progress"})
        expect(compaction).to_contain_text("正在壓縮對話內容")
        update(None, say("after compaction", "later"))
        update(None, {"sessionUpdate": "compaction_update", "compactionId": "k", "status": "completed", "summary": [text("**kept** facts")]})
        expect(compaction).to_have_count(1)
        expect(compaction).to_contain_text("已壓縮先前的對話內容")
        compaction.locator("summary").click()
        expect(compaction.locator("strong")).to_have_text("kept")

        # ── 即時通知 ──
        # 上面的「after compaction」是回合外的輸出，所以這時算工作中。
        state_before = session()["state"]
        before = page.evaluate("""async () => (await import('/src/store/notifications.ts')).useNotificationsStore.getState().items.length""")
        notices = pane.locator(".acp-session-notice")
        for _ in range(3):
            update(None, {"sessionUpdate": "notice", "severity": "warning", "title": "MCP server unavailable", "description": "Continuing."})
        update("a", {"sessionUpdate": "notice", "severity": "_custom", "title": "From a child"})
        expect(notices).to_have_count(2)
        expect(notices.first).to_contain_text("×3")
        expect(notices.last).to_contain_text("Test investigator")
        r.eq("notices stay out of the notification center", page.evaluate(
            """async () => (await import('/src/store/notifications.ts')).useNotificationsStore.getState().items.length"""), before)
        r.eq("a notice does not change the session state", session()["state"], state_before)
        notices.first.get_by_role("button", name="關閉通知").click()
        expect(notices).to_have_count(1)

        # ── /clear 停掉還在跑的 child ──
        update(None, child("bg", title="Background", capabilities={"cancel": {}}, state=RUNNING))
        expect(bar).to_have_count(1)
        prompt.fill("/clear")
        prompt.press("Escape")
        prompt.press("Enter")
        expect(cards).to_have_count(0)
        expect(bar).to_have_count(0)
        expect(notices).to_have_count(0)
        r.eq("/clear cancels the background child", [x["params"]["sessionId"] for x in writes("session/cancel")], ["a", "bg"])
        update("bg", child("x", title="late", state=RUNNING))
        ask("p6", "bg", {"toolCallId": "x"})
        r.eq("the old conversation's children are unknown afterwards", wait_answer("p6"), [{"outcome": {"outcome": "cancelled"}}])

        # ── 行程結束、重新載入 ──
        send("again")
        update(None, child("w", title="Worker", capabilities={"cancel": {}}, state=RUNNING))
        update("w", say("working"))
        update(None, say("done talking", "r1"))
        expect(cards).to_have_attribute("data-status", "running")
        page.evaluate("window.__exit()")
        expect(status).to_have_attribute("data-state", "exited")
        expect(cards).to_have_attribute("data-status", "unknown")
        expect(bar).to_have_count(0)
        r.eq("a dead process offers no cancel", pane.locator(".acp-subagent-cancel").count(), 0)

        # 以同一份快照重開 pane：歷史沒有子 agent，由 session/load 重播補回原位。
        root = page.evaluate("window.__root")
        page.evaluate("([replay, current]) => { window.__replay = replay; window.__current = current; }", [[
            [root, {"sessionUpdate": "user_message_chunk", "messageId": "u", "content": text("again")}],
            [root, child("w", title="Worker", capabilities={"cancel": {}}, state=RUNNING)],
            ["w", say("replayed work")],
            [root, say("done talking", "r1")],
        ], [[root, child("w", state={"state": "idle"})]]])
        page.evaluate("""async (id) => {
          const runtime = await import('/src/acp/runtime.ts');
          const store = (await import('/src/store/sessions.ts')).useSessionStore;
          const session = store.getState().sessions.find((x) => x.id === id);
          runtime.stopAcp(id);
          runtime.startAcp(id);
          return session.id;
        }""", acp_id)
        expect(status).to_have_attribute("data-state", "ready")
        r.eq("the pane loads the saved session", len(writes("session/load")), 1)
        r.eq("replayed cards return to their place", pane.locator(".acp-entries > *").evaluate_all(
            "(all) => all.map((el) => el.classList[1])"), ["acp-user", "acp-subagent", "acp-agent"])
        expect(cards).to_have_attribute("data-status", "stopped")
        cards.locator(".acp-subagent-toggle").click()
        expect(cards).to_contain_text("replayed work")
        r.eq("replayed edits and capabilities have no effect", pane.locator(".acp-subagent-cancel").count(), 0)
        r.check("no request was answered twice", all(
            len(v) == 1 for v in page.evaluate("Object.values(window.__answers)")))

        ctx.close()
        browser.close()
    return r.report("ACP subagents")


if __name__ == "__main__":
    sys.exit(main())
