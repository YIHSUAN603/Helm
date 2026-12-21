"""Run a fake ACP agent through the real pane, ApprovalPanel, and helm-ctl."""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from harness import Results, boot, dev_server, fresh_page
from playwright.sync_api import expect, sync_playwright
from test_ctl import CTL, PTY
from test_notification_actions import NOTIFY

ACP = """
const processes = new Map();
window.__acpSpawns = [];
window.__acpWrites = [];
window.__acpKilled = [];
export async function acpSpawn(options, receive) {
  const deliver = (msg) => receive({ type: "line", line: JSON.stringify({ jsonrpc: "2.0", ...msg }) });
  processes.set(options.id, { deliver, turn: 0, command: options.command });
  window.__acpSpawns.push(options);
}
export async function acpKill(id) {
  processes.delete(id);
  window.__acpKilled.push(id);
}
export async function acpStderr() { return ""; }
export async function acpWrite(id, line) {
  const process = processes.get(id);
  const request = JSON.parse(line);
  window.__acpWrites.push({ id, ...request, processId: id });
  const { deliver } = process;
  const reply = (result) => deliver({ id: request.id, result });
  const sessionId = "session-" + id;
  const update = (data) => deliver({ method: "session/update", params: { sessionId, update: data } });
  if (request.method === "initialize") {
    const initialized = () => reply({ protocolVersion: 1 });
    if (process.command === "shared-acp") window.__finishAcpHandshake = initialized;
    else initialized();
  }
  const configOptions = () => [
    { id: "model", name: "Model", category: "model", type: "select", currentValue: process.model ?? "sample",
      options: [{ group: "recommended", name: "Recommended", options: [
        { value: "sample", name: "Sample model" }, { value: "fast", name: "Fast model" },
        { value: "unavailable", name: "Unavailable model" },
      ] }] },
    { id: "effort", name: "Effort", category: "thought_level", type: "select",
      currentValue: process.effort ?? "high",
      options: process.model === "fast" ? [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }]
        : [{ value: "high", name: "High" }] },
  ];
  if (request.method === "session/new") {
    reply({ sessionId, configOptions: process.command === "shared-acp" ? [] : configOptions() });
  }
  if (request.method === "session/set_config_option") {
    const { configId, value } = request.params;
    if (value === "unavailable") {
      deliver({ id: request.id, error: { code: -32602, message: "Model unavailable" } });
    } else if (configId === "model") {
      window.__finishModelUpdate = () => {
        process.model = value;
        process.effort = "low";
        reply({ configOptions: configOptions() });
      };
    } else if (configId === "effort") {
      process.effort = value;
      reply({ configOptions: configOptions() });
    }
  }
  if (request.method === "session/prompt") {
    process.prompt = request.id;
    const toolCall = {
      toolCallId: "edit-" + (++process.turn), title: "Edit sample.txt", kind: "edit",
      status: "pending", rawInput: { path: "/repo/sample.txt" },
    };
    process.toolCall = toolCall;
    update({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Preparing the edit." },
    });
    update({ sessionUpdate: "tool_call", ...toolCall });
    deliver({ id: "permission-" + process.turn, method: "session/request_permission", params: {
      sessionId, toolCall, options: [
        { optionId: "permit", name: "Allow this edit", kind: "allow_once" },
        { optionId: "deny", name: "Decline this edit", kind: "reject_once" },
      ],
    } });
  }
  if (request.result?.outcome) {
    if (request.result.outcome.optionId === "permit") {
      update({
        sessionUpdate: "tool_call_update", toolCallId: process.toolCall.toolCallId, status: "completed",
        content: [{ type: "diff", path: "/repo/sample.txt", oldText: null, newText: "Hello" }],
      });
      update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "The sample is updated." },
      });
    }
    const stopReason = request.result.outcome.outcome === "cancelled" ? "cancelled" : "end_turn";
    deliver({ id: process.prompt, result: { stopReason } });
  }
}
"""

PATH = """
export async function homeDir() { return "/repo"; }
export async function isAbsolute(path) { return path.startsWith("/"); }
export async function resolve(path) { return "/repo/" + path; }
"""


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
            ("**/src/ipc/notify.ts", NOTIFY),
            ("**/@tauri-apps_api_path.js*", PATH),
        ]:
            mock(pattern, source)
        boot(page)
        page.wait_for_function("window.__ctlListening && window.__ptySpawned?.length")
        caller = page.evaluate("window.__ptySpawned[0]")
        page.evaluate("""async () => (await import('/src/store/settings.ts')).useSettingsStore.setState({
          ctlAllowControl: true, ctlAllowApproval: false,
        })""")

        def ctl(cmd, args):
            req = page.evaluate("([caller, cmd, args]) => window.__ctlSend(caller, cmd, args)", [caller, cmd, args])
            page.wait_for_function("id => id in window.__ctlReplies", arg=req)
            return page.evaluate("id => window.__ctlReplies[id]", req)

        page.locator(".sidebar-session-launchers").first.click()
        claude_mark = '[data-agent-mark="claude-code"]'
        codex_mark = '[data-agent-mark="codex"]'
        claude_launcher = page.get_by_role("menuitem", name="Claude Code (ACP)", exact=True)
        expect(claude_launcher.locator(claude_mark)).to_be_visible()
        expect(page.get_by_role("menuitem", name="Codex (ACP)", exact=True).locator(codex_mark)).to_be_visible()
        expect(page.get_by_role("menuitem", name="Claude Code", exact=True).locator(claude_mark)).to_have_count(0)
        claude_launcher.click()
        prompt = page.locator('.pane[data-active="true"] [data-agent-input]')
        expect(prompt).to_be_enabled()
        header = page.locator('.pane[data-active="true"] .acp-header')
        transcript = page.locator('.pane[data-active="true"] .acp-transcript')
        expect(header.get_by_text("Claude Code", exact=True)).to_be_visible()
        expect(header.get_by_text("claude-agent-acp", exact=True)).to_be_visible()
        expect(header.locator(claude_mark)).to_be_visible()
        r.eq("an empty transcript is skipped when tabbing", transcript.evaluate("element => element.tabIndex"), -1)
        expect(header.locator(".acp-status")).to_have_attribute("data-state", "ready")
        target = page.evaluate("window.__acpSpawns[0].id")
        expect(page.locator(f'.session-item[data-session-id="{target}"]').locator(claude_mark)).to_be_visible()
        expect(page.locator(f'.session-item[data-session-id="{caller}"]').locator("[data-agent-mark]")).to_have_count(0)
        r.eq("StrictMode starts one ACP process", page.evaluate("window.__acpSpawns.length"), 1)
        r.eq("ACP launches the configured adapter", page.evaluate("window.__acpSpawns[0].command"), "claude-agent-acp")
        r.eq("ACP uses its own pane", page.locator('.pane[data-active="true"] .xterm').count(), 0)
        r.eq("ctl get identifies ACP", ctl("get", {"target": target})["result"]["session"]["kind"], "acp")

        prompt.fill("/model")
        prompt.press("Enter")
        picker = page.get_by_role("group", name="模型設定")
        model = picker.get_by_role("combobox", name="模型", exact=True)
        effort = picker.get_by_role("combobox", name="推理強度")
        expect(model).to_be_focused()
        expect(prompt).to_have_value("")
        expect(model).to_have_value("sample")
        expect(effort).to_have_value("high")
        model.select_option("unavailable")
        expect(picker.get_by_role("alert")).to_contain_text("Model unavailable")
        expect(model).to_have_value("sample")
        model.select_option("fast")
        expect(model).to_be_disabled()
        expect(effort).to_be_disabled()
        r.eq("ctl waits for ACP config before sending", ctl("send", {
            "target": target, "text": "extra",
        })["error"]["code"], "invalid_state")
        page.evaluate("window.__finishModelUpdate()")
        expect(effort).to_have_value("low")
        expect(effort.locator('option[value="high"]')).to_have_count(0)
        effort.select_option("medium")
        expect(page.locator('.pane[data-active="true"] .acp-model')).to_have_text("Fast model Medium")
        r.eq("ACP sets model and effort through configuration RPCs", page.evaluate("""() =>
          window.__acpWrites.filter(x => x.method === 'session/set_config_option').map(x => x.params)
        """), [
            {"sessionId": "session-" + target, "configId": "model", "value": "unavailable"},
            {"sessionId": "session-" + target, "configId": "model", "value": "fast"},
            {"sessionId": "session-" + target, "configId": "effort", "value": "medium"},
        ])
        page.keyboard.press("Escape")
        expect(picker).to_have_count(0)
        expect(prompt).to_be_focused()
        r.eq("/model opens locally without sending any prompt", page.evaluate(
            "window.__acpWrites.filter(x => x.method === 'session/prompt').length"
        ), 0)

        prompt.fill("Please edit the sample")
        prompt.press("Enter")
        approval = page.locator(".approval-panel")
        expect(approval.locator(".approval-preview")).to_contain_text("Edit sample.txt")
        expect(page.get_by_text("Preparing the edit.", exact=True)).to_be_visible()
        expect(header.get_by_text("Claude Code", exact=True)).to_be_visible()
        expect(header.locator(".acp-status")).to_have_attribute("data-state", "approval")
        pane = page.locator('.pane[data-active="true"]')
        cancel = pane.locator(".acp-composer").get_by_role("button")
        expect(cancel).to_be_focused()
        pane_style = pane.get_attribute("style")
        pane.evaluate("""element => {
          element.style.width = "264px";
          element.style.height = "175px";
        }""")
        adapter = header.get_by_text("claude-agent-acp", exact=True)
        r.check("the adapter name fits in a short split", adapter.evaluate(
            "element => element.scrollWidth <= element.clientWidth",
        ))
        for button in [
            pane.locator(".acp-permission").get_by_role("button", name="Allow this edit"),
            cancel,
        ]:
            button.click(trial=True)
            expect(header.get_by_text("Claude Code", exact=True)).to_be_in_viewport(ratio=1)
        pane.evaluate("element => { element.style.width = '160px'; }")
        expect(header.locator('.acp-status-symbol[data-symbol="!"]')).to_be_visible()
        expect(header.locator(".acp-status-label")).to_have_text("等待核准")
        expect(transcript).to_have_attribute("aria-label", "對話紀錄")
        pane.evaluate("""element => {
          element.style.height = "400px";
        }""")
        status_label = header.locator(".acp-status-label")
        r.check("a tall narrow split retains readable status text", status_label.evaluate(
            "element => element.getBoundingClientRect().width > 1",
        ))
        r.check("a tall narrow split can wrap the adapter name", adapter.evaluate(
            "element => element.scrollWidth <= element.clientWidth && element.scrollHeight <= element.clientHeight",
        ))
        pane.evaluate("element => { element.style.height = '455px'; }")
        history_height = transcript.evaluate("""element => {
          element.scrollTop = element.scrollHeight;
          element.dispatchEvent(new Event("scroll"));
          return element.clientHeight;
        }""")
        pane.evaluate("element => { element.style.height = '395px'; }")
        page.wait_for_function("""oldHeight => {
          const history = document.querySelector('.pane[data-active="true"] .acp-transcript');
          return history.clientHeight < oldHeight &&
            history.scrollHeight - history.scrollTop - history.clientHeight < 2;
        }""", arg=history_height)
        pane.evaluate("(element, style) => element.setAttribute('style', style ?? '')", pane_style)
        r.eq("ctl send while waiting rejects", ctl("send", {"target": target, "text": "extra"})["error"]["code"], "invalid_state")
        approval.locator(".approval-actions .approve").click()
        expect(prompt).to_be_enabled()
        reply = pane.get_by_text("The sample is updated.", exact=True)
        expect(reply).to_be_visible()
        page.locator(".settings-btn").click()
        page.get_by_role("tab", name="外觀").click()
        font_size = page.get_by_role("spinbutton", name="字型大小")
        for size in (32, 8, 13):
            font_size.fill(str(size))
            expect(prompt).to_have_css("font-size", f"{size}px")
            expect(reply).to_have_css("font-size", f"{size}px")
            expect(header.locator(".acp-status")).to_have_css("font-size", f"{size * .85:g}px")
        page.locator(".settings-close").click()
        replies = pane.locator(".acp-agent")
        expect(replies.first.locator(claude_mark)).to_be_visible()
        expect(replies.last.locator(claude_mark)).to_have_count(0)
        outcomes = "() => window.__acpWrites.filter(x => x.result?.outcome).map(x => x.result.outcome)"
        r.eq("ApprovalPanel chooses allow_once", page.evaluate(outcomes), [{"outcome": "selected", "optionId": "permit"}])
        state = ctl("get", {"target": target})["result"]["session"]["state"]
        r.eq("agent reaches done after end_turn", state, "done")
        changed = page.evaluate("""async (id) => {
          const { useSessionStore } = await import('/src/store/sessions.ts');
          return useSessionStore.getState().sessions.find(s => s.id === id).changedFiles;
        }""", target)
        r.eq("completed ACP diff records the changed file", changed, [
            {"path": "/repo/sample.txt", "source": "acp", "op": "create"},
        ])
        page.locator(".tb-git").click()
        page.locator('.file-row[data-file-path="/repo/sample.txt"]').click()
        expect(page.locator(".diff-card")).to_be_visible()
        r.eq("the changed-file row opens the absolute diff target", page.evaluate("""async () =>
          (await import('/src/store/ui.ts')).useUiStore.getState().diffTarget.path"""), "/repo/sample.txt")
        page.keyboard.press("Escape")
        page.locator(".tb-git").click()

        r.check("ctl send accepts a ready ACP session", ctl("send", {
            "target": target, "text": "second turn", "paste": True, "enter": True,
        })["ok"])
        sent = page.evaluate("window.__acpWrites.find(x => x.params?.prompt?.[0]?.text === 'second turn')")
        r.eq("ctl sends a JSON-RPC prompt with unchanged text", sent["params"]["prompt"], [
            {"type": "text", "text": "second turn"},
        ])
        r.eq("ctl never writes ACP prompts to the PTY", page.evaluate("window.__ptyWrites"), [])
        page.evaluate("""async () => (await import('/src/store/settings.ts')).useSettingsStore.setState({
          ctlAllowApproval: true,
        })""")
        r.check("ctl reject uses the ACP permission path", ctl("reject", {"target": target})["ok"])
        expect(prompt).to_be_enabled()
        r.eq("ctl reject chooses reject_once", page.evaluate(outcomes)[-1], {"outcome": "selected", "optionId": "deny"})

        prompt.fill("Cancel this turn")
        prompt.press("Enter")
        expect(page.locator(".acp-permission")).to_be_visible()
        page.locator(".acp-composer").get_by_role("button").press("Escape")
        expect(prompt).to_be_enabled()
        r.eq("escape cancels outstanding permissions", page.evaluate(outcomes)[-1], {"outcome": "cancelled"})

        page.evaluate("document.hasFocus = () => false")
        existing_toasts = page.evaluate("window.toasts.length")
        prompt.fill("Decide from the notification")
        prompt.press("Enter")
        page.wait_for_function("count => window.toasts.slice(count).some(toast => toast.buttons)", arg=existing_toasts)
        toast = page.evaluate("window.toasts.findLast(toast => toast.buttons).buttons")
        r.eq("notification offers the agent's one-time options", toast["labels"], ["Allow this edit", "Decline this edit"])
        choice = {"sessionId": target, "promptId": toast["promptId"], "index": 0}
        page.evaluate("choice => window.chooseNotification(choice)", choice)
        expect(prompt).to_be_enabled()
        r.eq("notification chooses allow_once", page.evaluate(outcomes)[-1], {"outcome": "selected", "optionId": "permit"})
        prompt.fill("Another turn")
        prompt.press("Enter")
        expect(page.locator(".acp-permission")).to_be_visible()
        page.evaluate("choice => window.chooseNotification(choice)", choice)
        r.eq("a stale notification leaves the new turn waiting", ctl("get", {"target": target})["result"]["session"]["state"], "waiting")

        r.check("ctl closes ACP", ctl("close", {"target": target})["ok"])
        page.wait_for_function("id => window.__acpKilled.includes(id)", arg=target)

        created = ctl("new", {"launcher": "Codex (ACP)", "prompt": "first prompt", "focus": True, "title": "Review the sample"})
        r.check("ctl new --prompt creates an ACP session", created["ok"])
        new_target = created["result"]["id"]
        page.wait_for_function("""id => window.__acpWrites.some(x => x.processId === id &&
          x.method === "session/prompt" && x.params.prompt[0].text === "first prompt")""", arg=new_target)
        r.eq("first prompt is sent after ACP handshake", ctl("get", {"target": new_target})["result"]["session"]["firstMessage"], "sent")
        expect(header.get_by_text("Codex", exact=True)).to_be_visible()
        expect(header.get_by_text("codex-acp", exact=True)).to_be_visible()
        expect(header.locator(codex_mark)).to_be_visible()
        expect(page.locator(f'.session-item[data-session-id="{new_target}"]').locator(codex_mark)).to_be_visible()

        page.evaluate("""async () => {
          const { newSession } = await import('/src/commands/actions.ts');
          newSession({
            label: "Local Review Agent",
            command: "",
            profileId: "generic",
            acp: { command: "shared-acp", args: ["review"] },
          }, undefined, { title: "Quarterly review" });
        }""")
        page.wait_for_function("typeof window.__finishAcpHandshake === 'function'")
        expect(header.get_by_text("Local Review Agent", exact=True)).to_be_visible()
        expect(header.get_by_text("shared-acp", exact=True)).to_be_visible()
        status = header.locator(".acp-status")
        expect(status).to_have_attribute("data-state", "starting")
        page.evaluate("""async () => {
          const { focusActiveTerminal } = await import('/src/focus/focusUtils.ts');
          focusActiveTerminal();
        }""")
        expect(status).to_be_focused()
        page.evaluate("window.__finishAcpHandshake()")
        expect(prompt).to_be_focused()
        expect(header.get_by_text("Local Review Agent", exact=True)).to_be_visible()
        prompt.fill("/model")
        prompt.press("Enter")
        expect(picker.get_by_role("status")).to_have_text("這個代理程式未提供模型或推理強度設定。")
        picker.get_by_role("button", name="完成").click()
        expect(prompt).to_be_focused()
        ctx.close()
        browser.close()
    return r.report("ACP session")


if __name__ == "__main__":
    sys.exit(main())
