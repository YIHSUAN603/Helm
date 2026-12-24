"""Run a fake ACP agent through the real pane, ApprovalPanel, and helm-ctl."""

import sys
from contextlib import contextmanager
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
  window.__acpSpawns.push(options);
  if (options.command === window.__missingAcpCommand) {
    throw { kind: "commandNotFound", message: "系統找不到指定的檔案。" };
  }
  const deliver = (msg) => receive({ type: "line", line: JSON.stringify({ jsonrpc: "2.0", ...msg }) });
  processes.set(options.id, { deliver, turn: 0, command: options.command });
  (window.__acpDeliver ??= {})[options.id] = deliver;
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
  const originalSessionId = "session-" + id + (window.__switchTest ? "-" + process.command : "");
  const sessionId = process.replacingSession ? originalSessionId + "-replacement" : originalSessionId;
  const update = (data) => deliver({ method: "session/update", params: { sessionId, update: data } });
  if (request.method === "initialize") {
    const initialized = () => reply({
      protocolVersion: 1, agentCapabilities: window.__switchTest ? { loadSession: true } : {},
      authMethods: process.command === window.__authAcpCommand ? [
        { id: "provider", name: "Provider sign-in", type: "agent" },
        { id: "terminal", name: "Terminal sign-in", type: "terminal", args: ["--login"] },
      ] : [],
    });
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
    { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: process.mode ?? "default",
      options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }] },
  ];
  if (request.method === "authenticate" && request.params.methodId === "provider") {
    process.authenticated = true;
    reply({});
  }
  if (request.method === "session/new") {
    if (process.command === window.__authAcpCommand && !process.authenticated) {
      deliver({ id: request.id, error: { code: -32000, message: "Error" } });
    } else {
      update({ sessionUpdate: "available_commands_update", availableCommands: [
        { name: "review", description: "Review a file and summarize relevant findings, proposed changes, and related test coverage for the selected path.", input: { hint: "path" } },
        ...Array.from({ length: 10 }, (_, index) => ({ name: "tool-" + index, description: "Sample tool" })),
      ] });
      reply({ sessionId, configOptions: process.command === "shared-acp" ? [] : configOptions() });
    }
  }
  if (request.method === "session/load") {
    if (process.command === "codex-acp" && request.params.sessionId === window.__missingCodexSession) {
      process.replacingSession = true;
      deliver({ id: request.id, error: { code: -32603, message: "Internal error",
        data: { details: "no rollout found for thread id " + request.params.sessionId } } });
      return;
    }
    update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "Original project task" } });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Completed an initial pass." } });
    reply({ configOptions: configOptions() });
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
    } else if (configId === "mode") {
      process.mode = value;
      reply({ configOptions: configOptions() });
    }
  }
  if (request.method === "session/prompt") {
    process.prompt = request.id;
    const sentText = request.params.prompt[0]?.text ?? "";
    process.held = sentText.startsWith("hold");
    process.cancelReason = sentText.startsWith("hold, then finish") ? "end_turn" : "cancelled";
    process.denyCancels = sentText.startsWith("deny ends as cancelled");
    if (process.held) return;
    if (sentText.startsWith("echo") || sentText.startsWith("/review echo")) {
      reply({ stopReason: "end_turn" });
      return;
    }
    if (window.__switchTest) {
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text",
        text: request.params.prompt[0]?.text?.startsWith("/review ") ? "Review command executed." :
          process.command === "claude-agent-acp" ? "Completed an initial pass." : "Picked up the work." },
      });
      reply({ stopReason: "end_turn" });
      return;
    }
    if (request.params.prompt[0].text === "Check working status") {
      window.__finishAcpTurn = () => reply({ stopReason: "end_turn" });
      return;
    }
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
  if (request.method === "session/cancel" && process.held) {
    process.held = false;
    deliver({ id: process.prompt, result: { stopReason: process.cancelReason } });
  }
  if (request.result?.outcome) {
    if (request.result.outcome.optionId === "permit") {
      update({
        sessionUpdate: "tool_call_update", toolCallId: process.toolCall.toolCallId, status: "completed",
        content: [{ type: "diff", path: "/repo/sample.txt", oldText: null, newText: "Hello" }],
      });
      update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "The sample is **updated**." },
      });
      update({ sessionUpdate: "usage_update", used: 25, size: 100 });
    }
    const stopReason = request.result.outcome.outcome === "cancelled" ||
      (process.denyCancels && request.result.outcome.optionId === "deny") ? "cancelled" : "end_turn";
    deliver({ id: process.prompt, result: { stopReason } });
  }
}
"""

PATH = """
export async function homeDir() { return "/repo"; }
export async function isAbsolute(path) { return path.startsWith("/"); }
export async function resolve(path) { return "/repo/" + path; }
"""


@contextmanager
def open_app(browser):
    """載入 app 並換掉 IPC，提供 (ctx, page, caller, ctl)。"""
    ctx, page = fresh_page(browser)
    try:
        def mock(pattern, source):
            page.route(pattern, lambda route: route.fulfill(body=source, content_type="text/javascript"))

        for pattern, source in [
            ("**/src/ipc/pty.ts", PTY),
            ("**/src/ipc/ctl.ts", CTL),
            ("**/src/ipc/acp.ts", ACP),
            ("**/src/ipc/dialog.ts", """
                export async function pickFiles() { return window.__noPick ? [] : ["/repo/spec #1.txt"]; }
                export async function pickFolder() { return null; }
                export async function pickImage() { return null; }
                export async function pickSpriteSheet() { return null; }
                export async function pickSoundFile() { return null; }
            """),
            ("**/src/ipc/opener.ts", """
                export async function openExternalUrl(url) {
                    (window.__acpExternalUrls ??= []).push(url);
                }
            """),
            ("**/src/ipc/notify.ts", NOTIFY),
            ("**/@tauri-apps_api_path.js*", PATH),
        ]:
            mock(pattern, source)
        mock("**/src/ipc/acpRegistry.ts", """
            export async function fetchAcpCatalog() {
                return [
                  { id: "registry-example", name: "Registry Example", version: "1.2.3",
                    distribution: { runtime: "npx", package: "example-acp@1.2.3", args: ["acp"] } },
                  { id: "registry-native", name: "Registry Native", version: "1.2.3" },
                ];
            }
        """)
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

        yield ctx, page, caller, ctl
    finally:
        ctx.close()


def check_session(r, browser):
    with open_app(browser) as (ctx, page, caller, ctl):
        page.locator(".sidebar-session-launchers").first.click()
        claude_mark = '[data-agent-mark="claude-code"]'
        codex_mark = '[data-agent-mark="codex"]'
        expect(page.get_by_role("menuitem", name="Claude Code", exact=True).locator(claude_mark)).to_be_visible()
        page.get_by_role("menuitem", name="ACP", exact=True).click()
        claude_launcher = page.get_by_role("menuitem", name="Claude Code (ACP)", exact=True)
        expect(claude_launcher.locator(claude_mark)).to_be_visible()
        expect(page.get_by_role("menuitem", name="Codex (ACP)", exact=True).locator(codex_mark)).to_be_visible()
        expect(claude_launcher.locator(".sidebar-mode")).to_have_text("ACP")
        page.get_by_role("menuitem", name="瀏覽 ACP Registry", exact=True).click()
        catalog = page.get_by_role("dialog", name="瀏覽 ACP Registry")
        expect(catalog.get_by_text("Registry Example", exact=True)).to_be_visible()
        catalog.get_by_role("button", name="開啟官方 Registry 網站").click()
        catalog.get_by_role("button", name="關閉", exact=True).click()
        page.locator(".sidebar-session-launchers").first.click()
        page.get_by_role("menuitem", name="ACP", exact=True).click()
        page.get_by_role("menuitem", name="設定自訂代理程式", exact=True).click()
        r.eq("ACP menu opens catalog and custom setup without starting an adapter", page.evaluate(
            "() => [window.__acpExternalUrls, window.__acpSpawns.length]",
        ), [[
            "https://agentclientprotocol.com/get-started/registry",
            "https://github.com/YIHSUAN603/Helm#supported-agents--customization",
        ], 0])
        page.locator(".sidebar-session-launchers").first.click()
        page.get_by_role("menuitem", name="ACP", exact=True).click()
        claude_launcher.click()
        prompt = page.locator('.pane[data-active="true"] [data-agent-input]')
        expect(prompt).to_be_enabled()
        expect(prompt).to_be_focused()
        pane = page.locator('.pane[data-active="true"]')
        header = pane.locator(".acp-header")
        transcript = pane.locator(".acp-transcript")
        connection = header.locator(".acp-connection > summary")
        expect(header.get_by_text("Claude Code", exact=True)).to_be_visible()
        expect(header.get_by_text("claude-agent-acp", exact=True)).to_be_hidden()
        connection.click()
        expect(header.get_by_text("claude-agent-acp", exact=True)).to_be_visible()
        connection.click()
        expect(header.locator(claude_mark)).to_be_visible()
        expect(page.locator('.pane[data-active="true"] .acp-compose-mark')).to_have_text("›")
        expect(page.locator('.pane[data-active="true"] .acp-context')).to_have_count(0)
        expect(page.locator('.pane[data-active="true"] .acp-model')).to_have_text("Sample model High")
        expect(header.locator(".acp-cwd")).to_have_text("/repo")
        expect(header.locator(".acp-cwd")).to_have_attribute("title", "/repo")
        r.eq("an empty transcript is skipped when tabbing", transcript.evaluate("element => element.tabIndex"), -1)
        expect(header.locator(".acp-status")).to_have_attribute("data-state", "ready")
        target = page.evaluate("window.__acpSpawns[0].id")
        expect(page.locator(f'.session-item[data-session-id="{target}"]').locator(claude_mark)).to_be_visible()
        expect(page.locator(f'.session-item[data-session-id="{caller}"]').locator("[data-agent-mark]")).to_have_count(0)
        r.eq("StrictMode starts one ACP process", page.evaluate("window.__acpSpawns.length"), 1)
        r.eq("ACP launches the configured adapter", page.evaluate("window.__acpSpawns[0].command"), "claude-agent-acp")
        r.eq("ACP uses its own pane", page.locator('.pane[data-active="true"] .xterm').count(), 0)
        r.eq("ctl get identifies ACP", ctl("get", {"target": target})["result"]["session"]["kind"], "acp")

        commands = pane.get_by_role("listbox", name="代理程式指令")
        command_button = pane.get_by_role("button", name="代理程式指令", exact=True)
        command_button.click()
        expect(commands).to_be_visible()
        expect(prompt).to_have_value("/")
        expect(prompt).to_be_focused()
        prompt.fill("/tool-")
        expect(commands.get_by_role("option", name="/tool-9")).to_be_visible()
        prompt.press("ArrowUp")
        selected_command = commands.get_by_role("option", selected=True)
        expect(selected_command).to_contain_text("/tool-9")
        expect(selected_command).to_be_in_viewport()
        expect(prompt).to_have_attribute("aria-activedescendant", selected_command.get_attribute("id"))
        prompt.press("ArrowDown")
        expect(selected_command).to_contain_text("/tool-0")
        prompt.press("Escape")
        expect(commands).to_be_hidden()
        expect(prompt).to_have_value("/tool-")
        expect(prompt).to_be_focused()
        prompt.fill('"spec #1.txt"')
        command_button.click()
        commands.get_by_role("option", name="/review path").click()
        expect(prompt).to_have_value('/review "spec #1.txt"')
        expect(prompt).to_be_focused()
        prompt.fill("/rev")
        expect(commands).to_contain_text("/review path")
        review = commands.get_by_role("option", name="/review path", exact=False)
        description = review.locator(".acp-command-description")
        expect(description).to_have_css("white-space", "nowrap")
        expect(description).to_have_css("text-overflow", "ellipsis")
        expect(review).to_have_attribute("title", description.inner_text())
        r.check("long slash command descriptions are truncated", description.evaluate(
            "element => element.scrollWidth > element.clientWidth",
        ))
        prompt.press("Enter")
        expect(prompt).to_have_value("/review ")
        prompt.press_sequentially('"spec #1.txt"')
        expect(prompt).to_have_value('/review "spec #1.txt"')
        expect(commands).to_be_hidden()
        prompt.fill("/model")
        prompt.press("Enter")
        picker = page.get_by_role("group", name="代理程式設定")
        models = picker.get_by_role("list", name="模型", exact=True)
        efforts = picker.get_by_role("list", name="推理強度")
        current_model = models.get_by_role("button", name="Sample model")
        fast_model = models.get_by_role("button", name="Fast model")
        unavailable_model = models.get_by_role("button", name="Unavailable model")
        expect(current_model).to_be_focused()
        expect(current_model).to_have_attribute("aria-current", "true")
        expect(prompt).to_have_value("")
        expect(efforts).to_have_count(0)
        expect(picker.get_by_role("combobox")).to_have_count(0)
        expect(pane.get_by_role("combobox", name="權限模式")).to_have_value("default")
        page.keyboard.press("ArrowUp")
        expect(unavailable_model).to_be_focused()
        page.keyboard.press("Enter")
        expect(picker.get_by_role("alert")).to_contain_text("Model unavailable")
        expect(current_model).to_have_attribute("aria-current", "true")
        page.keyboard.press("ArrowUp")
        expect(fast_model).to_be_focused()
        page.keyboard.press("Enter")
        expect(fast_model).to_be_disabled()
        expect(efforts).to_have_count(0)
        r.eq("ctl waits for ACP config before sending", ctl("send", {
            "target": target, "text": "extra",
        })["error"]["code"], "invalid_state")
        page.evaluate("window.__finishModelUpdate()")
        expect(models).to_have_count(0)
        expect(efforts.get_by_role("button", name="Low")).to_be_focused()
        expect(efforts.get_by_role("button", name="High")).to_have_count(0)
        page.keyboard.press("ArrowDown")
        expect(efforts.get_by_role("button", name="Medium")).to_be_focused()
        page.keyboard.press("Enter")
        expect(picker).to_have_count(0)
        expect(prompt).to_be_focused()
        expect(page.locator('.pane[data-active="true"] .acp-model')).to_have_text("Fast model Medium")
        r.eq("ACP sets model and effort through configuration RPCs", page.evaluate("""() =>
          window.__acpWrites.filter(x => x.method === 'session/set_config_option').map(x => x.params)
        """), [
            {"sessionId": "session-" + target, "configId": "model", "value": "unavailable"},
            {"sessionId": "session-" + target, "configId": "model", "value": "fast"},
            {"sessionId": "session-" + target, "configId": "effort", "value": "medium"},
        ])
        prompt.fill("/model")
        prompt.press("Enter")
        expect(fast_model).to_be_focused()
        page.keyboard.press("Enter")
        expect(efforts.get_by_role("button", name="Medium")).to_be_focused()
        page.keyboard.press("Escape")
        expect(prompt).to_be_focused()
        prompt.fill("unsent draft")
        pane.get_by_role("button", name="代理程式設定", exact=True).click()
        expect(fast_model).to_be_focused()
        page.keyboard.press("Escape")
        expect(prompt).to_be_focused()
        expect(prompt).to_have_value("unsent draft")
        r.eq("/model opens locally without sending any prompt", page.evaluate(
            "window.__acpWrites.filter(x => x.method === 'session/prompt').length"
        ), 0)

        prompt.fill("請修改範例")
        prompt.dispatch_event("keydown", {"key": "Enter", "isComposing": True})
        prompt.evaluate("""element => {
          const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true });
          Object.defineProperty(event, 'keyCode', { value: 229 });
          element.dispatchEvent(event);
        }""")
        expect(prompt).to_have_value("請修改範例")
        r.eq("IME confirmation sends no prompt", page.evaluate(
            "window.__acpWrites.filter(x => x.method === 'session/prompt').length"
        ), 0)
        prompt.press("Shift+Enter")
        page.keyboard.insert_text("Please edit the sample")
        expect(prompt).to_have_value("請修改範例\nPlease edit the sample")
        prompt.press("Enter")
        r.eq("Enter submits the committed multiline prompt once", page.evaluate("""() =>
          window.__acpWrites.filter(x => x.method === 'session/prompt').map(x => x.params.prompt)
        """), [[{"type": "text", "text": "請修改範例\nPlease edit the sample"}]])
        approval = page.locator(".approval-panel")
        expect(approval.locator(".approval-preview")).to_contain_text("Edit sample.txt")
        expect(page.get_by_text("Preparing the edit.", exact=True)).to_be_visible()
        expect(header.get_by_text("Claude Code", exact=True)).to_be_visible()
        expect(header.locator(".acp-status")).to_have_attribute("data-state", "approval")
        expect(page.locator(f'.session-item[data-session-id="{target}"] .sidebar-mode')).to_have_text("等待核准")
        cancel = pane.locator(".acp-cancel")
        # 執行中輸入框仍可使用（Enter 排隊、Ctrl+Enter 插話），焦點留在輸入框。
        expect(prompt).to_be_enabled()
        expect(prompt).to_be_focused()
        expect(cancel).to_be_visible()
        page.evaluate("""async () => {
          const { focusActiveTerminal } = await import('/src/focus/focusUtils.ts');
          focusActiveTerminal();
        }""")
        permission = pane.locator(".acp-permission")
        expect(permission.locator(".acp-permission-prompt")).to_be_focused()
        page.keyboard.press("Enter")
        expect(permission).to_be_visible()
        page.keyboard.press("Tab")
        expect(permission.get_by_role("button", name="Allow this edit")).to_be_focused()
        pane_style = pane.get_attribute("style")
        pane.evaluate("""element => {
          element.style.width = "264px";
          element.style.height = "175px";
        }""")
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
            expect(header.locator(".acp-status")).to_have_css("font-size", f"{size * .92:g}px")
        page.locator(".settings-close").click()
        expect(pane.locator(".acp-markdown strong")).to_have_text("updated")
        tool = pane.locator('details.acp-tool[data-status="completed"]')
        expect(tool.locator(".acp-diff pre")).to_be_hidden()
        tool.locator("summary").first.click()
        expect(tool.locator(".acp-diff pre")).to_be_visible()
        expect(tool.locator(".acp-diff pre")).to_have_text("Hello")
        transcript_diff = tool.get_by_role("button", name="檢視變更：/repo/sample.txt")
        transcript_diff.click()
        expect(page.locator(".diff-card")).to_be_visible()
        page.keyboard.press("Escape")
        expect(transcript_diff).to_be_focused()
        replies = pane.locator(".acp-agent")
        expect(pane.locator(".acp-user .acp-message-mark")).to_have_text("›")
        r.check("history prompts align with the composer", pane.locator(".acp-user").evaluate("""element => {
          const pane = element.closest('.acp-pane');
          const historyMark = element.querySelector('.acp-message-mark').getBoundingClientRect();
          const composerMark = pane.querySelector('.acp-compose-mark').getBoundingClientRect();
          return Math.abs(historyMark.left - composerMark.left) < 1;
        }"""))
        expect(replies.first.locator(".acp-message-mark")).to_have_text("•")
        expect(replies.last.locator(".acp-message-mark")).to_be_empty()
        expect(header.locator(".acp-context")).to_contain_text("75%")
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

        prompt.fill("Check working status")
        prompt.press("Enter")
        expect(pane.locator(".acp-working")).to_contain_text("Esc 中斷")
        page.evaluate("window.__finishAcpTurn()")
        expect(pane.locator(".acp-working")).to_have_count(0)
        expect(prompt).to_be_focused()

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
        page.locator(".acp-composer .acp-cancel").press("Escape")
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
        connection.click()
        expect(header.get_by_text("codex-acp", exact=True)).to_be_visible()
        connection.click()
        expect(header.locator(codex_mark)).to_be_visible()
        expect(page.locator(f'.session-item[data-session-id="{new_target}"]').locator(codex_mark)).to_be_visible()

        review_id = page.evaluate("""async (id) => {
          const { splitPane } = await import('/src/commands/actions.ts');
          return splitPane(id, "row", {
            label: "Local Review Agent",
            command: "",
            profileId: "generic",
            acp: { command: "shared-acp", args: ["review"] },
          });
        }""", new_target)
        assert review_id is not None
        page.wait_for_function("typeof window.__finishAcpHandshake === 'function'")
        expect(header.get_by_text("Local Review Agent", exact=True)).to_be_visible()
        status = header.locator(".acp-status")
        expect(status).to_have_attribute("data-state", "starting")
        expect(status).to_be_focused()
        page.evaluate("window.__finishAcpHandshake()")
        expect(prompt).to_be_focused()

        review_header = page.locator('.pane[data-in-layout="true"] .acp-header').filter(has_text="Local Review Agent")
        review_connection = review_header.locator(".acp-connection > summary")
        other_row = page.locator(f'.session-item[data-session-id="{new_target}"]')
        other_row.click()
        review_connection.click()
        expect(review_connection).to_be_focused()
        expect(review_header.get_by_text("shared-acp", exact=True)).to_be_visible()
        other_row.click()
        review_header.locator(".acp-cwd").click()
        expect(prompt).to_be_focused()
        page.keyboard.insert_text("Ready to type")
        expect(prompt).to_have_value("Ready to type")
        prompt.fill("/model")
        prompt.press("Enter")
        expect(picker.get_by_role("status")).to_have_text("這個代理程式未提供模型或推理強度設定。")
        picker.get_by_role("button", name="完成").click()
        expect(prompt).to_be_focused()

        ctx.grant_permissions(["clipboard-read", "clipboard-write"])
        active_pane = page.locator('.pane[data-active="true"]')
        retry = active_pane.get_by_role("button", name="重試連線")
        page.evaluate("window.__missingAcpCommand = 'codex-acp'")
        failed = ctl("new", {"launcher": "Codex (ACP)", "focus": True})["result"]["id"]
        expect(active_pane.get_by_role("alert")).to_have_text("找不到 ACP 指令：codex-acp")
        copy_install = active_pane.get_by_role("button", name="複製安裝指令")
        copy_install.click()
        expect(active_pane.get_by_role("button", name="已複製")).to_be_visible()
        r.eq("the install button copies the Codex command", page.evaluate("navigator.clipboard.readText()"),
             "npm install -g @agentclientprotocol/codex-acp")
        active_pane.get_by_text("錯誤詳情").click()
        expect(active_pane.get_by_text("系統找不到指定的檔案。")).to_be_visible()
        page.evaluate("window.__missingAcpCommand = undefined")
        retry.click()
        expect(prompt).to_be_enabled()
        expect(prompt).to_be_focused()
        expect(active_pane.get_by_role("alert")).to_have_count(0)
        r.eq("retry starts the same Helm session", page.evaluate(
            "id => window.__acpSpawns.filter(options => options.id === id).length", failed), 2)

        page.evaluate("window.__authAcpCommand = 'claude-agent-acp'")
        sign_in = ctl("new", {"launcher": "Claude Code (ACP)", "focus": True})["result"]["id"]
        expect(active_pane.get_by_text("claude auth login", exact=True)).to_be_visible()
        expect(copy_install).to_have_count(0)
        expect(retry).to_be_enabled()
        expect(active_pane.get_by_role("button", name="Terminal sign-in")).to_have_count(0)
        active_pane.get_by_role("button", name="Provider sign-in").click()
        expect(prompt).to_be_enabled()
        r.eq("explicit sign-in authenticates then starts the same Helm session", page.evaluate(
            """id => window.__acpWrites.filter(x => x.processId === id)
              .map(x => [x.method, x.params?.methodId ?? null])""", sign_in),
            [["initialize", None], ["session/new", None],
             ["initialize", None], ["authenticate", "provider"], ["session/new", None]])
        page.evaluate("""() => {
          window.__authAcpCommand = undefined;
          window.__switchTest = true;
        }""")
        switching = ctl("new", {"launcher": "Claude Code (ACP)", "focus": True})["result"]["id"]
        expect(prompt).to_be_enabled()
        prompt.fill("Original project task")
        prompt.press("Enter")
        expect(transcript.get_by_text("Completed an initial pass.", exact=True)).to_be_visible()
        header.get_by_role("button", name="切換代理程式").click()
        header.get_by_role("menuitem", name="Codex (ACP)").click()
        expect(header.locator(codex_mark)).to_be_visible()
        expect(prompt).to_be_enabled()
        expect(active_pane.get_by_text("已開啟新的 Codex 工作階段")).to_be_visible()
        expect(transcript.get_by_text("Completed an initial pass.", exact=True)).to_be_visible()
        page.evaluate("id => window.__missingCodexSession = 'session-' + id + '-codex-acp'", switching)
        header.get_by_role("button", name="切換代理程式").click()
        header.get_by_role("menuitem", name="Claude Code (ACP)").click()
        expect(active_pane.get_by_text("已接續 Claude Code 原本的工作階段")).to_be_visible()
        header.get_by_role("button", name="切換代理程式").click()
        header.get_by_role("menuitem", name="Codex (ACP)").click()
        expect(active_pane.get_by_text("原工作階段無法接續，已開啟新的 Codex 工作階段")).to_be_visible()
        expect(active_pane.get_by_role("alert")).to_have_count(0)
        expect(prompt).to_be_enabled()
        expect(transcript.get_by_text("Completed an initial pass.", exact=True)).to_have_count(1)
        prompt.fill("/rev")
        prompt.press("Tab")
        expect(prompt).to_be_focused()
        expect(prompt).to_have_value("/review ")
        page.keyboard.insert_text('"spec #1.txt"')
        expect(active_pane.get_by_text("執行斜線指令時，交接內容會保留到下一則訊息。")).to_be_visible()
        prompt.press("Enter")
        expect(transcript.get_by_text("Review command executed.", exact=True)).to_be_visible()
        command_prompt = page.evaluate("""id => window.__acpWrites.filter(x => x.processId === id &&
          x.method === 'session/prompt').at(-1).params.prompt""", switching)
        r.eq("an advertised slash command precedes and defers the handoff", command_prompt,
             [{"type": "text", "text": '/review "spec #1.txt"'}])
        active_pane.locator(".acp-handoff summary").click()
        expect(active_pane.locator(".acp-handoff pre")).to_contain_text("Original project task")
        prompt.fill("Continue the project task")
        prompt.press("Enter")
        expect(transcript.get_by_text("Picked up the work.", exact=True)).to_be_visible()
        handoff = page.evaluate("""id => window.__acpWrites.find(x => x.processId === id &&
          x.params?.prompt?.some(block => block.text === 'Continue the project task')).params.prompt""", switching)
        r.check("the next prompt receives bounded prior context", "Original project task" in handoff[0]["text"])
        r.eq("the current prompt is a distinct block", handoff[-1]["text"], "Continue the project task")
        r.eq("an unpersisted Codex session is replaced and the next prompt uses its new ID", page.evaluate(
            """id => window.__acpWrites.find(x => x.processId === id &&
              x.params?.prompt?.some(block => block.text === 'Continue the project task')).params.sessionId""",
            switching,
        ), "session-" + switching + "-codex-acp-replacement")
        header.get_by_role("button", name="切換代理程式").click()
        header.get_by_role("menuitem", name="Claude Code (ACP)").click()
        expect(header.locator(claude_mark)).to_be_visible()
        expect(prompt).to_be_enabled()
        expect(active_pane.get_by_text("已接續 Claude Code 原本的工作階段")).to_be_visible()
        expect(transcript.get_by_text("Completed an initial pass.", exact=True)).to_have_count(1)
        r.check("switching back loads the prior ACP session in the same pane", page.evaluate(
            """id => window.__acpWrites.some(x => x.processId === id && x.method === 'session/load' &&
              x.params.sessionId === 'session-' + id + '-claude-agent-acp')""", switching,
        ))
        r.eq("all switched processes keep the same workspace directory", page.evaluate(
            "id => window.__acpSpawns.filter(x => x.id === id).map(x => x.cwd)", switching,
        ), ["/repo"] * 5)

        page.evaluate("window.__missingAcpCommand = 'codex-acp'")
        header.get_by_role("button", name="切換代理程式").click()
        header.get_by_role("menuitem", name="Codex (ACP)").click()
        expect(active_pane.get_by_role("alert")).to_have_text("找不到 ACP 指令：codex-acp")
        expect(retry).to_be_enabled()
        active_pane.get_by_role("button", name="切回原代理程式").click()
        expect(header.locator(claude_mark)).to_be_visible()
        expect(prompt).to_be_enabled()
        expect(transcript.get_by_text("Completed an initial pass.", exact=True)).to_have_count(1)
        expect(transcript.get_by_text("Picked up the work.", exact=True)).to_be_visible()
        r.eq("rollback reconnects to the same Claude ACP ID", page.evaluate(
            """id => window.__acpWrites.filter(x => x.processId === id && x.method === 'session/load' &&
                x.params.sessionId.endsWith('-claude-agent-acp'))
              .map(x => x.params.sessionId)""", switching,
        ), ["session-" + switching + "-claude-agent-acp"] * 3)

        active_pane.get_by_role("checkbox", name="只送出這則訊息").check()
        active_pane.get_by_role("button", name="附加檔案").click()
        expect(active_pane.get_by_role("button", name="移除 spec #1.txt")).to_be_visible()
        prompt.fill("Continue without previous context")
        prompt.press("Enter")
        expect(prompt).to_be_enabled()
        skipped = page.evaluate("""id => window.__acpWrites.filter(x => x.processId === id &&
          x.method === 'session/prompt').at(-1).params.prompt""", switching)
        r.eq("skipping a handoff sends only the draft and selected file", skipped, [
            {"type": "text", "text": "Continue without previous context"},
            {"type": "resource_link", "uri": "file:///repo/spec%20%231.txt", "name": "spec #1.txt"},
        ])
        active_pane.locator(".acp-handoff summary").click()
        expect(active_pane.locator(".acp-handoff pre")).to_contain_text("Picked up the work.")
        expect(active_pane.locator(".acp-handoff pre")).not_to_contain_text("Continue without previous context")

        page.locator(".sidebar-session-launchers").first.click()
        page.get_by_role("menuitem", name="ACP", exact=True).click()
        page.get_by_role("menuitem", name="瀏覽 ACP Registry", exact=True).click()
        catalog.get_by_role("searchbox").fill("Registry Example")
        expect(catalog.get_by_text("Registry Native", exact=True)).to_have_count(0)
        catalog.get_by_role("button", name="使用 npx 安裝並啟動 Registry Example（example-acp@1.2.3）").click()
        page.wait_for_function("window.__acpSpawns.at(-1)?.command === 'npx'")
        r.eq("Registry selection starts the explicit pinned package and keeps it as a launcher", page.evaluate(
            """() => [window.__acpSpawns.at(-1).args, JSON.parse(localStorage.getItem('helm.acp.registryAgents'))[0].id]""",
        ), [["--yes", "--", "example-acp@1.2.3", "acp"], "registry-example"])
        page.locator(".sidebar-session-launchers").first.click()
        page.get_by_role("menuitem", name="ACP", exact=True).click()
        expect(page.get_by_role("menuitem", name="Registry Example (ACP)", exact=True)).to_be_visible()

        page.evaluate("window.__switchTest = false")
        composing = ctl("new", {"launcher": "Claude Code (ACP)", "focus": True})["result"]["id"]
        expect(prompt).to_be_enabled()
        cancel_turn = active_pane.get_by_role("button", name="取消本輪")
        chips = active_pane.locator(".acp-attachments li")
        attach = active_pane.get_by_role("button", name="附加檔案")
        sent_count = """id => window.__acpWrites.filter(x => x.processId === id &&
          x.method === 'session/prompt').length"""
        caret_at_end = "e => e.selectionStart === e.value.length && e.selectionEnd === e.value.length"

        def send(text):
            prompt.fill(text)
            prompt.press("Enter")
            expect(prompt).to_be_enabled()
            expect(prompt).to_have_value("")

        r.check("prompt suggestions are advertised by default", page.evaluate("""id =>
          !!window.__acpWrites.find(x => x.processId === id && x.method === 'initialize')
            .params.clientCapabilities.session?.promptSuggestions""", composing))

        attach.click()
        send("echo one")
        send("echo two\nsecond line")
        send("/review echo")
        prompt.fill("my draft")
        attach.click()
        prompt.press("Shift+ArrowUp")
        expect(prompt).to_have_value("my draft")
        prompt.evaluate("e => e.setSelectionRange(e.value.length, e.value.length)")
        prompt.press("ArrowUp")
        expect(prompt).to_have_value("/review echo")
        expect(active_pane.locator(".acp-command-list")).to_have_count(0)
        expect(chips).to_have_count(0)
        # 取消選檔不能結束瀏覽，之後仍要走得回原本的草稿。
        page.evaluate("window.__noPick = true")
        attach.click()
        expect(prompt).to_be_focused()
        page.evaluate("window.__noPick = false")
        prompt.press("ArrowUp")
        expect(prompt).to_have_value("echo two\nsecond line")
        r.check("recall puts the caret at the end", prompt.evaluate(caret_at_end))
        # 游標在第二行，第一次按只會移動游標。
        prompt.press("ArrowUp")
        expect(prompt).to_have_value("echo two\nsecond line")
        prompt.evaluate("e => e.setSelectionRange(0, 0)")
        prompt.press("ArrowUp")
        expect(prompt).to_have_value("echo one")
        expect(chips).to_have_count(1)
        prompt.press("ArrowUp")
        expect(prompt).to_have_value("echo one")
        prompt.press("ArrowDown")
        prompt.press("ArrowDown")
        expect(prompt).to_have_value("/review echo")
        prompt.press("ArrowDown")
        expect(prompt).to_have_value("my draft")
        expect(chips).to_have_count(1)

        prompt.fill("hold this")
        prompt.press("Enter")
        expect(chips).to_have_count(0)
        cancel_turn.press("Enter")
        expect(prompt).to_have_value("hold this")
        expect(chips).to_have_count(1)
        expect(prompt).to_be_focused()
        r.check("cancel restore puts the caret at the end", prompt.evaluate(caret_at_end))
        active_pane.get_by_role("button", name="移除 spec #1.txt").click()

        def watch_restore():
            page.evaluate("""async id => {
              const { getAcpView, subscribeAcp } = await import('/src/acp/runtime.ts');
              window.__restoreSeen = false;
              const stop = subscribeAcp(id, () => {
                if (!getAcpView(id).restore) return;
                window.__restoreSeen = true;
                stop();
              });
            }""", composing)

        def settle():
            """等回合真的結束、待還原的提示已取用，畫面也更新完。"""
            page.evaluate("""async id => {
              const { getAcpView } = await import('/src/acp/runtime.ts');
              const frame = () => new Promise(requestAnimationFrame);
              while (getAcpView(id).busy || getAcpView(id).restore) await frame();
              await frame();
              await frame();
            }""", composing)
            expect(prompt).to_be_enabled()

        def cancel_ctl_turn():
            """取消由 ctl 送出的回合，並等到待還原的提示確實出現且被取用。"""
            ctl("send", {"target": composing, "text": "hold from ctl"})
            expect(cancel_turn).to_be_visible()
            watch_restore()
            cancel_turn.press("Enter")
            page.wait_for_function("window.__restoreSeen")
            settle()

        def expect_nothing_restored(label):
            settle()
            r.eq(label, [page.evaluate("window.__restoreSeen"), prompt.input_value(), chips.count()],
                 [False, "", 0])

        prompt.fill("deny ends as cancelled")
        watch_restore()
        prompt.press("Enter")
        decline = active_pane.locator(".acp-permission").get_by_role("button", name="Decline this edit")
        decline.press("Enter")
        expect_nothing_restored("a rejected permission ending as cancelled restores nothing")

        prompt.fill("hold, then finish anyway")
        watch_restore()
        prompt.press("Enter")
        cancel_turn.press("Enter")
        expect_nothing_restored("a cancel answered with end_turn restores nothing")

        prompt.fill("unsent draft")
        cancel_ctl_turn()
        expect(prompt).to_have_value("unsent draft")

        prompt.fill("")
        attach.click()
        expect(chips).to_have_count(1)
        cancel_ctl_turn()
        r.eq("a files-only composer is not overwritten", [prompt.input_value(), chips.count()], ["", 1])
        active_pane.get_by_role("button", name="移除 spec #1.txt").click()

        send("echo completed")
        r.eq("a completed turn restores nothing", [prompt.input_value(), chips.count()], ["", 0])

        def suggest(*texts, target_id=None):
            page.evaluate("""([id, suggestions]) => window.__acpDeliver[id]({ method: "session/update", params: {
              sessionId: "session-" + id,
              update: { sessionUpdate: "prompt_suggestions_update", suggestions },
            } })""", [target_id or composing, [{"prompt": [{"type": "text", "text": text}]} for text in texts]])

        fill_button = active_pane.get_by_role("button", name="填入建議的提示")
        suggest("Run the tests")
        expect(prompt).to_have_attribute("placeholder", "Run the tests")
        before = page.evaluate(sent_count, composing)
        prompt.press("Enter")
        # Shift+Tab 是切換模式，不能填入建議。
        prompt.press("Shift+Tab")
        expect(prompt).to_be_focused()
        expect(prompt).to_have_value("")
        prompt.press("Tab")
        expect(prompt).to_have_value("Run the tests")
        expect(prompt).to_be_focused()
        expect(fill_button).to_have_count(0)
        r.eq("filling a suggestion sends nothing", page.evaluate(sent_count, composing), before)
        prompt.fill("")
        prompt.press("ArrowRight")
        expect(prompt).to_have_value("Run the tests")
        prompt.fill("")
        suggest("/rev")
        fill_button.click()
        expect(prompt).to_have_value("/rev")
        expect(prompt).to_be_focused()
        expect(active_pane.locator(".acp-command-list")).to_have_count(0)
        prompt.fill("")
        suggest()
        expect(fill_button).to_have_count(0)
        suggest("Stale suggestion")
        expect(fill_button).to_be_visible()
        send("echo clears the suggestion")
        expect(fill_button).to_have_count(0)

        set_suggestions = """async on => (await import('/src/store/settings.ts'))
          .useSettingsStore.getState().setPromptSuggestions(on)"""
        page.evaluate(set_suggestions, False)
        suggest("Still on for this connection")
        expect(fill_button).to_be_visible()
        muted = ctl("new", {"launcher": "Claude Code (ACP)", "focus": True})["result"]["id"]
        expect(prompt).to_be_enabled()
        page.evaluate(set_suggestions, True)
        suggest("Ignored by this connection", target_id=muted)
        r.check("a connection started with suggestions off ignores them", page.evaluate(
            "async id => !(await import('/src/acp/runtime.ts')).getAcpView(id).suggestions", muted))
        expect(fill_button).to_have_count(0)


def check_scroll_and_workers(r, page, ctl):
    """捲動跟隨，以及 subagent 與 helm-ctl 子 session 的 worker 列。"""
    target = ctl("new", {"launcher": "Claude Code (ACP)", "focus": True})["result"]["id"]
    pane = page.locator('.pane[data-active="true"]')
    prompt = pane.locator("[data-agent-input]")
    transcript = pane.locator(".acp-transcript")
    latest = pane.get_by_role("button", name="回到最新訊息")
    strip = pane.locator(".acp-workers")
    rows = strip.locator(".acp-worker")
    expect(prompt).to_be_enabled()

    def deliver(*updates):
        page.evaluate("""([id, updates]) => updates.forEach(update => window.__acpDeliver[id]({
          method: "session/update", params: { sessionId: "session-" + id, update } }))""", [target, list(updates)])

    def finish():
        page.evaluate("""id => window.__acpDeliver[id]({
          id: window.__acpWrites.filter(x => x.processId === id && x.method === "session/prompt").at(-1).id,
          result: { stopReason: "end_turn" } })""", target)
        expect(prompt).to_be_enabled()

    def stream(frames):
        """每個 frame 送一段文字，等畫面更新完才回來。"""
        page.evaluate("""async ([id, frames]) => {
          const frame = () => new Promise(requestAnimationFrame);
          for (let i = 0; i < frames; i++) {
            window.__acpDeliver[id]({ method: "session/update", params: { sessionId: "session-" + id, update: {
              sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Streamed paragraph.\\n\\n" } } } });
            await frame();
          }
          for (let i = 0; i < 4; i++) await frame();
        }""", [target, frames])

    def gap():
        return transcript.evaluate("e => e.scrollHeight - e.scrollTop - e.clientHeight")

    def at_end(label):
        try:
            page.wait_for_function("""() => {
              const e = document.querySelector('.pane[data-active="true"] .acp-transcript');
              return e.scrollHeight > e.clientHeight && e.scrollHeight - e.scrollTop - e.clientHeight < 3;
            }""", timeout=3000)
            r.check(label, True)
        except Exception:
            r.check(label + f" (gap {gap()})", False)

    def stays_put(label):
        # 等平滑捲動停下來再取基準位置。
        transcript.evaluate("""async e => {
          for (let top = NaN, still = 0; still < 10; still = e.scrollTop === top ? still + 1 : 0) {
            top = e.scrollTop;
            await new Promise(requestAnimationFrame);
          }
        }""")
        top = transcript.evaluate("e => e.scrollTop")
        stream(20)
        r.check(label, abs(transcript.evaluate("e => e.scrollTop") - top) < 2 and gap() > 32)

    prompt.fill("hold while streaming")
    prompt.press("Enter")
    stream(60)
    at_end("streamed output is followed")

    transcript.hover()

    def stream_in_background():
        """串流約一秒，不等它結束。"""
        page.evaluate("""id => { (async () => {
          for (let i = 0; i < 60; i++) {
            window.__acpDeliver[id]({ method: "session/update", params: { sessionId: "session-" + id, update: {
              sessionUpdate: "agent_message_chunk", content: { type: "text", text: "More.\\n\\n" } } } });
            await new Promise(requestAnimationFrame);
          }
        })(); }""", target)

    # 串流進行中往上滾一小格，不能被拉回結尾。
    stream_in_background()
    page.mouse.wheel(0, -20)
    expect(latest).to_be_visible()
    stays_put("a small wheel step during streaming is not pulled back")
    latest.click()
    at_end("jump to latest returns to the end")
    stream(10)
    at_end("jump to latest resumes following")
    transcript.press("PageUp")
    expect(latest).to_be_visible()
    stays_put("keyboard scrolling stops following")
    transcript.press("End")
    expect(latest).to_have_count(0)
    stream(10)
    at_end("returning to the end resumes following")

    def drag_scrollbar(delta):
        """拖曳捲軸滑塊；先算出滑塊目前的位置。"""
        x, y, width = transcript.evaluate("""e => {
          const box = e.getBoundingClientRect();
          const middle = (e.scrollTop + e.clientHeight / 2) / e.scrollHeight;
          return [box.right - (e.offsetWidth - e.clientWidth) / 2, box.top + middle * box.height,
            e.offsetWidth - e.clientWidth];
        }""")
        r.check("the transcript has a scrollbar to drag", width > 0)
        page.mouse.move(x, y)
        page.mouse.down()
        page.mouse.move(x, y + delta, steps=5)
        page.mouse.up()

    drag_scrollbar(-120)
    expect(latest).to_be_visible()
    stays_put("dragging the scrollbar stops following")
    stream_in_background()
    drag_scrollbar(400)
    expect(latest).to_have_count(0)
    page.wait_for_timeout(1000)
    at_end("dragging back to the end while streaming resumes following")
    transcript.press("PageUp")
    expect(latest).to_be_visible()
    stream_in_background()
    transcript.press("End")
    page.wait_for_timeout(1200)
    at_end("pressing End while streaming resumes following")

    # 瀏覽器夾住位置後、捲動事件送達前內容又恢復或成長，不算使用者捲動。
    for height in ("60px", "400px"):
        transcript.evaluate("""async (e, height) => {
          const entries = e.querySelector(".acp-entries");
          const spacer = entries.appendChild(document.createElement("div"));
          spacer.style.height = "60px";
          for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
          spacer.style.height = "0px";
          void e.scrollTop;
          spacer.style.height = height;
          for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame);
          spacer.remove();
        }""", height)
        stream(5)
        at_end(f"a clamped position does not stop following ({height})")
    transcript.evaluate("e => { e.scrollTop -= 300; }")
    at_end("a programmatic scroll does not stop following")

    page.evaluate("async id => (await import('/src/store/sessions.ts')).useSessionStore.getState().setActive(id)",
                  page.evaluate("window.__ptySpawned[0]"))
    stream(20)
    page.evaluate("async id => (await import('/src/store/sessions.ts')).useSessionStore.getState().setActive(id)", target)
    at_end("a pane that streamed while hidden is shown at the end")
    finish()

    transcript.press("Home")
    expect(latest).to_be_visible()
    prompt.fill("hold for workers")
    prompt.press("Enter")
    at_end("sending after scrolling up lands at the end")
    stream(20)
    at_end("the new turn is followed")
    expect(strip).to_have_count(0)

    def meta(**claude):
        return {"_meta": {"claudeCode": claude}}

    def launch(tool_id, title):
        return {"sessionUpdate": "tool_call", "toolCallId": tool_id, "title": title, "kind": "think",
                "status": "in_progress", **meta(toolName="Agent")}

    def child(tool_id, parent, title):
        return {"sessionUpdate": "tool_call", "toolCallId": tool_id, "title": title, "kind": "read",
                "status": "in_progress", **meta(toolName="Read", parentToolUseId=parent)}

    deliver(launch("fg", "Review the parser"), launch("bg", "Audit the docs"),
            child("fg-1", "fg", "Read parser.ts"),
            {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Subagent note"},
             **meta(parentToolUseId="fg")},
            {"sessionUpdate": "tool_call_update", "toolCallId": "bg", "status": "completed",
             **meta(toolName="Agent", toolResponse={"status": "async_launched"})})
    expect(rows).to_have_count(2)
    expect(strip.locator("summary")).to_have_text("Worker：2 個執行中")
    expect(rows.nth(0)).to_contain_text("Review the parser")
    expect(rows.nth(0)).to_contain_text("Read parser.ts")
    expect(rows.nth(1)).to_contain_text("背景執行中")
    at_end("the worker strip keeps the end in view")
    # 連續的工具呼叫收成一組，執行中的組會自動展開。
    launched = transcript.locator(".acp-tool-group-body > .acp-tool")
    expect(launched).to_have_count(2)
    expect(launched.nth(1)).to_contain_text("已在背景啟動")
    expect(launched.nth(0).locator(".acp-subagent")).to_contain_text("Subagent note")

    page.evaluate("""id => window.__acpDeliver[id]({ id: "bg-permission", method: "session/request_permission", params: {
      sessionId: "session-" + id,
      toolCall: { toolCallId: "bg-1", title: "Write notes.md", _meta: { claudeCode: { parentToolUseId: "bg" } } },
      options: [{ optionId: "once", name: "Allow it", kind: "allow_once" }],
    } })""", target)
    expect(rows.nth(0)).to_contain_text("Audit the docs")
    expect(rows.nth(0)).to_contain_text("等待核准")
    at_end("the approval box keeps the end in view")
    # 這個替身把任何核准結果都當成回合結束，所以核准後整輪結束，worker 也要離開。
    pane.get_by_role("button", name="Allow it").click()
    expect(prompt).to_be_enabled()
    expect(strip).to_have_count(0)

    prompt.fill("hold until cancelled")
    prompt.press("Enter")
    deliver(launch("fg-2", "Doomed worker"))
    expect(rows).to_have_count(1)

    # 看得見但沒有焦點的分割 pane 要繼續計時；隱藏後再出現要立即更新。
    set_active = "async id => (await import('/src/store/sessions.ts')).useSessionStore.getState().setActive(id)"
    neighbour = ctl("split", {"target": target, "dir": "right", "launcher": "Codex (ACP)", "focus": True})["result"]["id"]
    beside = page.locator('.pane[data-in-layout="true"][data-active="false"]')
    clocks = beside.locator(".acp-worker-time, .acp-working")
    expect(clocks).to_have_count(2)
    before = clocks.all_text_contents()
    page.wait_for_timeout(2200)
    after = clocks.all_text_contents()
    r.check("an unfocused split pane keeps its clocks running", all(a != b for a, b in zip(before, after)))
    page.evaluate(set_active, page.evaluate("window.__ptySpawned[0]"))
    page.wait_for_timeout(2200)
    page.evaluate(set_active, neighbour)
    page.wait_for_timeout(200)
    r.check("clocks refresh as soon as the pane is shown again",
            all(a != b for a, b in zip(after, clocks.all_text_contents())))
    ctl("close", {"target": neighbour})
    page.evaluate(set_active, target)
    pane.get_by_role("button", name="取消本輪").click()
    expect(strip).to_have_count(0)

    child_id = page.evaluate("""async parent => {
      const id = window.__ctlSend(parent, "new", { launcher: "Claude Code (ACP)", name: "reviewer" });
      while (!(id in window.__ctlReplies)) await new Promise(requestAnimationFrame);
      return window.__ctlReplies[id].result.id;
    }""", target)
    # 建立後不再有任何狀態變化，名稱也要出現。
    expect(rows).to_have_count(1)
    expect(rows.first).to_contain_text("reviewer")
    page.evaluate("""async id => (await import('/src/store/sessions.ts')).useSessionStore.getState()
      .setAgentState(id, "waiting", "Bash: npm test\\nsecond line", "approval")""", child_id)
    expect(strip.locator("summary")).to_have_text("Worker：1 個等待中")
    expect(rows.first).to_contain_text("Bash: npm test")
    expect(rows.first).not_to_contain_text("second line")
    pane_style = pane.get_attribute("style")
    pane.evaluate("e => { e.style.width = '200px'; e.style.height = '300px'; }")
    rows.first.click(trial=True)
    r.check("the strip fits a narrow pane", strip.evaluate("e => e.scrollWidth <= e.clientWidth"))
    pane.evaluate("(e, style) => e.setAttribute('style', style ?? '')", pane_style)
    rows.first.press("Enter")
    r.eq("choosing a session worker activates it", page.evaluate(
        "async () => (await import('/src/store/sessions.ts')).useSessionStore.getState().activeId"), child_id)


def check_workers(r, browser):
    with open_app(browser) as (_, page, _, ctl):
        page.set_default_timeout(8000)
        check_scroll_and_workers(r, page, ctl)


PARTS = {"session": check_session, "workers": check_workers}


def main():
    """預設全部執行；給名稱就只跑那一部分，例如 `test_acp_session.py workers`。"""
    r = Results()
    with dev_server(), sync_playwright() as p:
        # headless 預設隱藏捲軸，拖曳測試需要它。
        browser = p.chromium.launch(ignore_default_args=["--hide-scrollbars"])
        for name in sys.argv[1:] or PARTS:
            PARTS[name](r, browser)
        browser.close()
    return r.report("ACP session")


if __name__ == "__main__":
    sys.exit(main())
