"""ACP 主 agent 等 worker 時的狀態，以及 worker 出錯時 helm-ctl wait 的回覆。

條件判斷由 tests/ctl-wait-for.test.ts 與 tests/acp-state-map.test.ts 涵蓋；這裡驗證接線。
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from harness import Results, boot, dev_server, fresh_page
from playwright.sync_api import expect, sync_playwright
from test_acp_subagents import ACP, say
from test_acp_transcript import PATH
from test_ctl import CTL, PTY
from test_notification_actions import NOTIFY

QUIET_MS = 15_000


def main():
    r = Results()
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        ctx, page = fresh_page(browser)
        page.clock.install()
        for pattern, source in [
            ("**/src/ipc/pty.ts", PTY), ("**/src/ipc/ctl.ts", CTL), ("**/src/ipc/acp.ts", ACP),
            ("**/src/ipc/notify.ts", NOTIFY), ("**/@tauri-apps_api_path.js*", PATH),
        ]:
            page.route(pattern, lambda route, _req, body=source: route.fulfill(body=body, content_type="text/javascript"))
        boot(page)
        page.wait_for_function("window.__ctlListening === true")
        active = "async () => (await import('/src/store/sessions.ts')).useSessionStore.getState().activeId"
        shell_id = page.evaluate(active)
        page.locator(".sidebar-session-launchers").first.click()
        page.get_by_role("menuitem", name="ACP", exact=True).click()
        page.get_by_role("menuitem", name="Claude Code (ACP)", exact=True).click()
        pane = page.locator('.pane[data-active="true"]')
        prompt = pane.locator("[data-agent-input]")
        status = pane.locator(".acp-status")
        expect(prompt).to_be_enabled()
        acp_id = page.evaluate(active)

        def state():
            return page.evaluate("""async (id) => (await import('/src/store/sessions.ts'))
              .useSessionStore.getState().sessions.find((x) => x.id === id).agentState ?? null""", acp_id)

        def set_shell(value):
            page.evaluate("""async ([id, v]) => (await import('/src/store/sessions.ts'))
              .useSessionStore.getState().setAgentState(id, v)""", [shell_id, value])

        def ctl(caller, args):
            return page.evaluate("([c, args]) => window.__ctlSend(c, 'wait', args)", [caller, args])

        def reply(req):
            page.wait_for_function("(id) => window.__ctlReplies[id]", arg=req)
            return page.evaluate("(id) => window.__ctlReplies[id]", req)

        def send(value):
            prompt.fill(value)
            prompt.press("Enter")
            expect(status).to_have_attribute("data-state", "running")

        def update(data):
            page.evaluate("(u) => window.__update(null, u)", data)

        # ── 主 agent 把 wait 放到背景後結束回合 ──
        set_shell("thinking")
        send("start a worker")
        waiting = ctl(acp_id, {"target": shell_id, "until": "done", "pollMs": 30000})
        page.evaluate("window.__finish()")
        expect(prompt).to_be_enabled()
        r.eq("waiting for a worker keeps the agent running", state(), "thinking")
        expect(status).to_have_attribute("data-state", "running")
        set_shell("done")
        r.check("the wait resolves", reply(waiting)["result"]["matched"] is True)
        r.eq("still running right after the wait", state(), "thinking")

        # ── 等待結束後 agent 自己接著做 ──
        page.clock.fast_forward(QUIET_MS - 5_000)
        update({"sessionUpdate": "tool_call", "toolCallId": "late", "title": "Read", "status": "in_progress"})
        page.clock.fast_forward(QUIET_MS * 3)
        r.eq("an open tool keeps it running", state(), "thinking")
        update({"sessionUpdate": "tool_call_update", "toolCallId": "late", "status": "completed"})
        update(say("all done", "late-message"))
        page.clock.fast_forward(QUIET_MS - 5_000)
        r.eq("running until it goes quiet", state(), "thinking")
        page.clock.fast_forward(6_000)
        r.eq("done after the quiet period", state(), "done")
        expect(status).to_have_attribute("data-state", "ready")
        update({"sessionUpdate": "tool_call_update", "toolCallId": "old", "status": "completed"})
        r.eq("an update of an earlier tool is not new work", state(), "done")
        own = ctl(acp_id, {"target": "@self", "until": "done", "pollMs": 1000})
        r.check("waiting for itself does not block itself", reply(own)["result"]["matched"] is True)

        # ── 回合外的審批要問使用者，不能自動取消 ──
        def ask(req_id):
            page.evaluate("(id) => window.__permission(id, null, { toolCallId: id, title: 'Run tests', rawInput: { command: 'npm test' } })", req_id)

        def answer(req_id):
            page.wait_for_function("(id) => window.__answers[id]", arg=req_id)
            return page.evaluate("(id) => window.__answers[id]", req_id)

        permission = pane.locator(".acp-permission")
        ask("late-permission")
        expect(permission).to_have_count(1)
        r.eq("an approval after the turn waits for the user", state(), "waiting")
        page.clock.fast_forward(QUIET_MS * 2)
        permission.get_by_role("button", name="Allow once").click()
        r.eq("and is answered with the user's choice", answer("late-permission"),
             [{"outcome": {"outcome": "selected", "optionId": "once"}}])
        r.eq("the agent is running again after the answer", state(), "thinking")
        send("cancel me")
        page.evaluate("window.__finish('cancelled')")
        expect(status).to_have_attribute("data-state", "ready")
        ask("stopped-permission")
        r.eq("a request after a cancelled turn is still refused", answer("stopped-permission"),
             [{"outcome": {"outcome": "cancelled"}}])
        expect(permission).to_have_count(0)

        # ── ACP worker 額度用盡 ──
        send("hit the limit")
        waiting = ctl(shell_id, {"target": acp_id, "until": "done", "pollMs": 30000})
        page.evaluate("""() => window.__deliver({
          id: window.__acpWrites.filter((x) => x.method === "session/prompt").at(-1).id,
          error: { code: -32003, message: "You've hit your limit · resets 3pm" } })""")
        error = reply(waiting)["error"]
        r.eq("wait --until done fails at once", error["code"], "failed")
        r.check("with the reason in ASCII", "hit your limit ? resets 3pm" in error["message"] and error["message"].isascii(), str(error))
        session = reply(ctl(shell_id, {"target": acp_id, "until": "finished", "pollMs": 1000}))["result"]["session"]
        r.eq("finished still matches", session["state"], "error")
        r.check("and carries the full reason", "limit · resets" in (session["error"] or ""), str(session["error"]))
        send("try again")
        page.evaluate("window.__finish()")
        r.eq("the next turn clears the error", reply(
            ctl(shell_id, {"target": acp_id, "until": "done", "pollMs": 1000}))["result"]["session"]["error"], None)

        ctx.close()
        browser.close()
    return r.report("ACP workers")


if __name__ == "__main__":
    sys.exit(main())
