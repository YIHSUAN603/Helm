"""ACP 的 boolean 設定開關，以及 ACP 回合的停滯通知接線。

停滯門檻是 5 分鐘：用 Playwright 的假時鐘快轉，不實際等待。轉接器以替身取代。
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
const flags = { fast: false, web: true };
const options = () => [
  { id: "fast", name: "Fast mode", description: "Answer faster", type: "boolean", currentValue: flags.fast },
  { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "ask",
    options: [{ value: "ask", name: "Ask" }, { value: "code", name: "Code" }] },
  { id: "web", name: "Web search", type: "boolean", currentValue: flags.web },
];
export async function acpSpawn(spawn, receive) {
  const deliver = (msg) => receive({ type: "line", line: JSON.stringify({ jsonrpc: "2.0", ...msg }) });
  processes.set(spawn.id, { deliver });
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
  if (request.method === "initialize") reply({ protocolVersion: 1, agentCapabilities: window.__noQuota ? {} : { quota: {} }, authMethods: [] });
  const quota = (five, week) => ({ pools: [{ poolId: "plan", state: "available", meters: [
    { meterId: "five_hour", usedPercent: five }, { meterId: "seven_day", usedPercent: week }] }] });
  if (request.method === "quota/status") {
    window.__quota = (five, week) => deliver({ method: "quota/status_update", params: quota(five, week) });
    window.__codexQuota = (five, week) => deliver({ method: "quota/status_update", params: { pools: [
      { poolId: "codex", meters: [{ meterId: "primary", usedPercent: five, window: "PT5H" },
        { meterId: "secondary", usedPercent: week, window: "P7D" }] }] } });
    reply(window.__emptyQuota ? { pools: [] } : quota(30, 40));
  }
  if (request.method === "session/new") reply({ sessionId, configOptions: options() });
  if (request.method === "session/set_config_option") {
    flags[request.params.configId] = request.params.value;
    window.__finishConfig = () => reply({ configOptions: options() });
  }
  if (request.method === "session/prompt") {
    window.__chunk = () => update({ sessionUpdate: "agent_message_chunk", messageId: "m" + request.id,
      content: { type: "text", text: "." } });
    window.__ask = () => deliver({ id: "perm", method: "session/request_permission", params: { sessionId,
      toolCall: { toolCallId: "p", title: "Run", kind: "execute", status: "pending" },
      options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }] } });
    window.__question = () => deliver({ id: "question", method: "elicitation/create", params: { sessionId, mode: "form",
      message: "Which?", requestedSchema: { type: "object", properties: { note: { type: "string" } } } } });
    window.__finish = () => reply({ stopReason: "end_turn" });
  }
}
"""

STALLED = """async () => {
  const session = (await import('/src/store/sessions.ts')).useSessionStore.getState().sessions.find((s) => s.kind === 'acp');
  const items = (await import('/src/store/notifications.ts')).useNotificationsStore.getState().items;
  return [session.stalled === true, items.filter((n) => n.kind === 'stalled').length];
}"""


def main():
    r = Results()
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        ctx, page = fresh_page(browser)

        def mock(pattern, source):
            page.route(pattern, lambda route: route.fulfill(body=source, content_type="text/javascript"))

        for pattern, source in [
            ("**/src/ipc/pty.ts", PTY), ("**/src/ipc/ctl.ts", CTL), ("**/src/ipc/acp.ts", ACP),
            ("**/src/ipc/codexUsage.ts*", "export async function codexPlanUsage() { return window.__rollout; }"),
            ("**/src/ipc/notify.ts", NOTIFY), ("**/@tauri-apps_api_path.js*", PATH),
        ]:
            mock(pattern, source)
        page.clock.install()
        boot(page)
        page.locator(".sidebar-session-launchers").first.click()
        page.get_by_role("menuitem", name="ACP", exact=True).click()
        page.get_by_role("menuitem", name="Claude Code (ACP)", exact=True).click()
        pane = page.locator('.pane[data-active="true"]')
        prompt = pane.locator("[data-agent-input]")
        expect(prompt).to_be_enabled()

        def writes(method):
            return page.evaluate("(m) => window.__acpWrites.filter((x) => x.method === m).map((x) => x.params)", method)

        # ── 工具列的方案用量 ──
        meters = page.locator(".tb-usage .tb-meter")
        page.get_by_role("button", name="Claude Code 用量", exact=True).click()
        expect(meters).to_have_text(["5h 70%", "週 60%"])
        page.evaluate("window.__quota(35, 41)")
        expect(meters).to_have_text(["5h 65%", "週 59%"])
        page.get_by_role("button", name="Claude Code 用量", exact=True).click()

        # ── boolean 開關 ──
        r.eq("the client advertises boolean config options",
             writes("initialize")[0]["clientCapabilities"].get("session"),
             {"configOptions": {"boolean": {}}, "compaction": {}, "notices": {}, "promptSuggestions": {}})
        toggles = pane.locator(".acp-compose-footer").get_by_role("switch")
        r.eq("toggles follow the agent's order", toggles.all_inner_texts() and
             [t.split()[-2] for t in toggles.all_inner_texts()], ["Fast", "Web"])
        fast = pane.get_by_role("switch", name="Fast mode")
        r.eq("initial values are reflected", [fast.get_attribute("aria-checked"),
             pane.get_by_role("switch", name="Web search").get_attribute("aria-checked")], ["false", "true"])
        r.eq("the description is the tooltip", fast.get_attribute("title"), "Answer faster")
        fast.click()
        expect(fast).to_be_disabled()
        sent = writes("session/set_config_option")[0]
        r.eq("a boolean change sends type and a boolean value",
             {k: v for k, v in sent.items() if k != "sessionId"}, {"configId": "fast", "type": "boolean", "value": True})
        page.evaluate("window.__finishConfig()")
        expect(fast).to_be_enabled()
        expect(fast).to_have_attribute("aria-checked", "true")
        pane.locator(".acp-mode").select_option("code")
        sent = writes("session/set_config_option")[1]
        r.eq("select options keep the original format",
             {k: v for k, v in sent.items() if k != "sessionId"}, {"configId": "mode", "value": "code"})
        page.evaluate("window.__finishConfig()")
        page.set_viewport_size({"width": 620, "height": 800})
        r.eq("a narrow pane does not overflow horizontally", page.evaluate(
            "() => { const f = document.querySelector('.pane[data-active=true] .acp-compose-footer'); "
            "return f.scrollWidth <= f.clientWidth + 1 }"), True)
        page.set_viewport_size({"width": 1400, "height": 900})

        # ── 停滯通知 ──
        prompt.fill("go")
        prompt.press("Enter")
        expect(fast).to_be_disabled()
        page.clock.run_for("04:00")
        page.evaluate("window.__chunk()")
        page.clock.run_for("04:00")
        r.eq("activity restarts the countdown", page.evaluate(STALLED), [False, 0])
        page.clock.run_for("02:00")
        r.eq("a silent running turn is reported as stalled", page.evaluate(STALLED), [True, 1])
        # 通知中心會併掉未讀的相同通知；先標已讀，下一次停滯才會是新的一筆。
        page.evaluate("async () => (await import('/src/store/notifications.ts')).useNotificationsStore.getState().markAllRead()")
        page.evaluate("window.__chunk()")
        r.eq("new activity clears the stalled flag", page.evaluate(STALLED), [False, 1])
        page.evaluate("window.__ask()")
        expect(pane.locator(".acp-permission")).to_be_visible()
        page.clock.run_for("10:00")
        r.eq("waiting for approval is not a stall", page.evaluate(STALLED), [False, 1])
        pane.locator(".acp-permission").get_by_role("button", name="Allow once").click()
        page.clock.run_for("04:00")
        r.eq("the countdown restarts after the reply", page.evaluate(STALLED), [False, 1])
        page.clock.run_for("02:00")
        r.eq("silence after the reply is a stall again", page.evaluate(STALLED), [True, 2])
        page.evaluate("window.__question()")
        question = pane.locator(".acp-elicitation")
        expect(question).to_be_visible()
        page.clock.run_for("10:00")
        page.evaluate("window.__chunk()")
        page.clock.run_for("10:00")
        r.eq("waiting for an answer is not a stall", page.evaluate(STALLED), [False, 2])
        question.locator("button.acp-primary").click()
        expect(question).to_have_count(0)
        page.clock.run_for("04:00")
        r.eq("the countdown restarts after the answer", page.evaluate(STALLED), [False, 2])
        page.evaluate("window.__finish()")
        expect(fast).to_be_enabled()
        page.clock.run_for("10:00")
        r.eq("a finished turn is never stalled", page.evaluate(STALLED), [False, 2])

        # ── Claude 與 Codex 的方案用量分開，沒宣告能力就不查詢 ──
        def open_acp(name):
            page.locator(".sidebar-session-launchers").first.click()
            page.get_by_role("menuitem", name="ACP", exact=True).click()
            page.get_by_role("menuitem", name=name, exact=True).click()
            expect(page.locator('.pane[data-active="true"] [data-agent-input]')).to_be_enabled()

        plan_usage = """async () => {
          const usage = (await import('/src/store/sessions.ts')).useSessionStore.getState().accountPlanUsage;
          return [usage.fiveHourLeftPercent, usage.sevenDayLeftPercent];
        }"""
        rollout = "([left, age]) => { window.__rollout = left === null ? undefined : { fiveHourLeftPercent: left, observedAt: Date.now() - age } }"
        page.evaluate(rollout, [43, 60_000])
        page.evaluate("window.__emptyQuota = true")
        open_acp("Codex (ACP)")
        page.wait_for_function("window.__acpWrites.filter((x) => x.method === 'quota/status').length === 2")
        page.locator(".tb-usage button").first.click()
        expect(meters).to_have_text(["5h 43%"])
        page.evaluate("window.__codexQuota(0, 100)")
        expect(meters).to_have_text(["5h 100%", "週 0%"])
        for label, value in [("an older rollout", [38, 60_000]), ("an empty rollout", [None, 0])]:
            page.evaluate(rollout, value)
            page.clock.run_for("00:31")
            r.eq(f"{label} does not replace the ACP quota", meters.all_inner_texts(), ["5h 100%", "週 0%"])
        page.evaluate(rollout, [88, 0])
        page.clock.run_for("00:31")
        expect(meters).to_have_text(["5h 88%"])
        page.locator(".tb-usage button").first.click()
        r.eq("another agent's quota does not replace the Claude account's", page.evaluate(plan_usage), [65, 59])
        page.evaluate("window.__noQuota = true")
        open_acp("Claude Code (ACP)")
        r.eq("quota is not requested without the capability", len(writes("quota/status")), 2)

        ctx.close()
        browser.close()
    return r.report("ACP config")


if __name__ == "__main__":
    sys.exit(main())
