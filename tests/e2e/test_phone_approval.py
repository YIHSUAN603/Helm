"""手機（Telegram）審批的接線：hook／畫面／ACP -> 手機訊息 -> 按鈕 -> PTY 位元組。

node 測試涵蓋了比對、訊息內容、按鈕檢查與佇列這些純函式，但碰不到：hook 與畫面掃描
有沒有接到 bridge、按下按鈕後真正寫進 PTY 的位元組、電腦先回答時代碼有沒有失效。
這裡以假的 __TAURI_INTERNALS__ 代替 Rust 的 telegram_* 指令與事件，PTY 與 ACP 用替身。
"""
import base64
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from harness import Results, boot, dev_server, fresh_page
from playwright.sync_api import expect, sync_playwright
from test_acp_session import ACP as ACP_STUB, PATH


def patched_acp() -> str:
    """同一個 ACP 替身，但工具呼叫與選項可以由測試指定。"""
    source = ACP_STUB
    for old, new in [
        ("    process.toolCall = toolCall;", "    Object.assign(toolCall, window.__acpTool);\n    process.toolCall = toolCall;"),
        ("toolCall, options: [", "toolCall, options: window.__acpOptions ?? ["),
    ]:
        assert source.count(old) == 1, old
        source = source.replace(old, new)
    return source


ACP = patched_acp()

TAURI = """
(() => {
  const callbacks = new Map(), handlers = new Map();
  let nextCallback = 0;
  const outputs = new Map();
  window.__ptyWrites = [];
  window.__ptySpawned = [];
  window.__ptyEmit = (id, text) => outputs.get(id)?.onmessage([...new TextEncoder().encode(text)]);
  const tg = window.tg = {
    status: { phase: 'online', error: null, bot: { name: 'Bot', username: 'bot' },
      paired: { id: 1, name: 'Me', username: null }, candidate: null, operatorConfirmed: true },
    messages: [], calls: [], answers: [], hold: null,
  };
  const commands = {
    telegram_status: () => tg.status,
    telegram_send: async ({ text, buttons }) => {
      tg.calls.push('send');
      if (tg.status.phase !== 'online') throw 'network';
      if (tg.hold) await tg.hold;
      return tg.messages.push({ text, buttons });
    },
    telegram_edit: async ({ messageId, text, buttons }) => {
      tg.calls.push('edit');
      if (tg.status.phase !== 'online') throw 'network';
      tg.messages[messageId - 1] = { text, buttons };
    },
    telegram_answer: async ({ callbackId, text }) => { tg.answers.push({ callbackId, text }); },
    // PTY 用真正的 src/ipc/pty.ts：按鈕失效的時機就在它的 ptyWrite 裡。
    pty_spawn: async ({ options, onOutput }) => { outputs.set(options.id, onOutput); window.__ptySpawned.push(options.id); },
    pty_write: async ({ id, data }) => {
      if (tg.deadPty === id) throw 'no pty session: ' + id;
      window.__ptyWrites.push({ id, data });
    },
    pty_resize: async () => {},
    pty_kill: async () => {},
    'plugin:event|listen': ({ event, handler }) => {
      handlers.set(event, [...(handlers.get(event) ?? []), callbacks.get(handler)]);
      return handler;
    },
    'plugin:event|unlisten': async () => {},
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    transformCallback(callback) { callbacks.set(++nextCallback, callback); return nextCallback; },
    async invoke(command, args) {
      if (!commands[command]) throw new Error('not available: ' + command);
      if (['telegram_send', 'telegram_edit', 'telegram_answer'].includes(command) &&
          args.expectedUserId !== tg.status.paired?.id) throw 'pairing_mismatch';
      return commands[command](args ?? {});
    },
  };
  window.emitTauri = (event, payload) => (handlers.get(event) ?? []).forEach((h) => h({ event, id: 0, payload }));
  window.listening = (event) => handlers.has(event);
  window.setPhone = (patch) => { tg.status = { ...tg.status, ...patch }; window.emitTauri('telegram://status', tg.status); };
})();
"""

SETUP = """async () => {
  const { useSessionStore } = await import('/src/store/sessions.ts');
  const { useNotificationsStore } = await import('/src/store/notifications.ts');
  // 預先載入同步操作，避免每次作答都讓 Chromium 等待可被回收的動態匯入 Promise。
  window.respondAcpPermission = (await import('/src/acp/runtime.ts')).respondAcpPermission;
  const store = () => useSessionStore.getState();
  window.newCodex = () => store().createSession({ profileId: 'codex', label: 'Codex', command: '' }, undefined, '/work/secret/app');
  window.newAcp = () => store().createSession({ profileId: 'claude-code', label: 'Claude Code (ACP)', command: '',
    acp: { id: 'claude-code', command: 'claude-agent-acp' } }, undefined, '/repo');
  window.access = (id, value) => store().setPhoneAccess(id, value);
  window.activate = (id) => store().setActive(id);
  const { registerPromptScreen } = await import('/src/store/promptNotifications.ts');
  // 代替 xterm 的畫面：沒有文字代表還在處理輸出。
  window.screenIs = (id, text) => registerPromptScreen(id, () => text === null ? undefined : { text, applicationCursorKeys: false });
  // 狀態仍是 waiting，但沒有提示文字。
  window.dropPrompt = (id) => useSessionStore.setState((state) => ({ sessions: state.sessions.map((s) =>
    s.id === id ? { ...s, pendingApproval: undefined, pendingPrompt: undefined } : s) }));
  window.question = (id, text) => store().setAgentState(id, 'waiting', text, 'question');
  const { promptButtons } = await import('/src/store/promptNotifications.ts');
  const { getProfile } = await import('/src/agents/registry.ts');
  // 按下桌面通知的第一個按鈕，事件與 Rust 送出的相同。
  window.pressDesktop = (id) => {
    const { buttons } = promptButtons(id, getProfile('codex'));
    window.emitTauri('notify://choose',{ sessionId: id, promptId: buttons.promptId, index: 0 });
  };
  window.activeId =() => store().activeId;
  window.stateOf = (id) => store().sessions.find((s) => s.id === id)?.agentState ?? null;
  window.audits = () => useNotificationsStore.getState().items.filter((n) => n.kind === 'phone').map((n) => n.text);
}"""

CLEAR = "\x1b[2J\x1b[H"


def dialog(*command: str) -> str:
    return CLEAR + "\r\n".join([
        "  Would you like to run the following command?", "",
        *[("  $ " if i == 0 else "    ") + line for i, line in enumerate(command)], "",
        "› 1. Yes, proceed (y)", "  2. No, and tell Codex what to do differently (esc)",
        "  Press enter to confirm or esc to cancel",
    ])


def main():
    r = Results()
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        ctx, page = fresh_page(browser)
        page.add_init_script(TAURI)
        for pattern, source in [
            ("**/src/ipc/acp.ts", ACP), ("**/@tauri-apps_api_path.js*", PATH),
        ]:
            page.route(pattern, lambda route, _request, body=source: route.fulfill(body=body, content_type="text/javascript"))
        boot(page)
        page.wait_for_function("window.listening('telegram://update') && window.listening('agent://hook')")
        page.evaluate(SETUP)

        def new_codex(access: str | None = "operate") -> str:
            sid = page.evaluate("window.newCodex()")
            page.wait_for_function("id => window.__ptySpawned.includes(id)", arg=sid)
            if access:
                page.evaluate("([id, access]) => window.access(id, access)", [sid, access])
            return sid

        def emit(sid: str, text: str) -> None:
            page.evaluate("([id, text]) => window.__ptyEmit(id, text)", [sid, text])

        def hook(sid: str, command: str, event: str = "PermissionRequest", call: str | None = None) -> None:
            page.evaluate("e => window.emitTauri('agent://hook', e)", {
                "sessionId": sid, "source": "codex",
                "payload": {"hook_event_name": event, "tool_name": "Bash", "tool_input": {"command": command},
                            **({"tool_use_id": call} if call else {})},
            })

        def messages() -> list[dict]:
            return page.evaluate("window.tg.messages")

        def wait_message(count: int, buttons: int) -> dict:
            page.wait_for_function(
                "([n, b]) => window.tg.messages.length === n && window.tg.messages[n - 1].buttons.length === b",
                arg=[count, buttons], timeout=5000,
            )
            return messages()[-1]

        def press(message_id: int, data: str) -> str:
            count = page.evaluate("window.tg.answers.length")
            page.evaluate("e => window.emitTauri('telegram://update', e)", {
                "kind": "callback", "callbackId": f"c{count}", "messageId": message_id, "data": data,
            })
            page.wait_for_function("n => window.tg.answers.length > n", arg=count)
            return page.evaluate("window.tg.answers.at(-1).text")

        def writes(sid: str) -> list[str]:
            return [w["data"] for w in page.evaluate("window.__ptyWrites") if w["id"] == sid]

        def ask(sid: str, command: str, *shown: str) -> dict:
            count = len(messages())
            hook(sid, command)
            emit(sid, dialog(*(shown or [command])))
            return wait_message(count + 1, 2)

        stale = "提示已改變，請查看最新訊息。"

        # 1. 沒開權限：什麼都不送。等待中才開啟時立即補送，提高權限後同一則訊息加上按鈕。
        sid = new_codex(access=None)
        hook(sid, "npm test")
        emit(sid, dialog("npm test"))
        page.wait_for_timeout(1000)
        r.eq("session without access sends nothing", page.evaluate("window.tg.calls.length"), 0)
        page.evaluate("id => window.access(id, 'notify')", sid)
        message = wait_message(1, 0)
        r.check("notify-only message says so", "只傳送通知" in message["text"], message["text"])
        page.evaluate("id => window.access(id, 'operate')", sid)
        message = wait_message(1, 2)
        r.eq("message shows the complete operation and only the last folder", message["text"],
             "🔐 等待核准 · Codex\n資料夾：app\nAgent：Codex\n\nBash\n\nnpm test")

        # 2. 核准：只寫一次 y，不切換電腦上的畫面，連按第二次無效。
        other = new_codex(access=None)
        approve, reject = (b["data"] for b in message["buttons"])
        r.eq("wrong message id is refused", press(99, approve), stale)
        r.eq("nothing written yet", writes(sid), [])
        r.eq("approve is acknowledged", press(1, approve), "已送出核准")
        r.eq("second press is refused", press(1, approve), stale)
        r.eq("reject after approve is refused", press(1, reject), stale)
        r.eq("approve writes exactly one y", writes(sid), ["y"])
        r.eq("active session is not switched", page.evaluate("window.activeId()"), other)
        message = wait_message(1, 0)
        r.check("message shows the result", message["text"].endswith("已送出核准"), message["text"])
        r.eq("audit has no command", page.evaluate("window.audits()"), ["從手機核准了 Codex"])
        # 選單殘影重繪不能讓同一個審批再送一次。
        emit(sid, dialog("npm test"))
        page.wait_for_timeout(1000)
        r.eq("stale repaint sends nothing", len(messages()), 1)
        emit(sid, CLEAR)

        # 3. 拒絕。
        sid = new_codex()
        message = ask(sid, "npm run build")
        r.eq("reject is acknowledged", press(2, message["buttons"][1]["data"]), "已送出拒絕")
        r.eq("reject writes Escape", writes(sid), ["\x1b"])

        # 4. OSC 9、hook 與畫面回報同一個對話框，只有一則訊息；電腦先回答後舊按鈕無效。
        sid = new_codex()
        emit(sid, "\x1b]9;Approval requested: npm run lint\x07")
        page.wait_for_function("() => window.tg.messages.length === 3")
        r.eq("prompt without the full command has no buttons", len(messages()[2]["buttons"]), 0)
        hook(sid, "npm run lint")
        emit(sid, dialog("npm run lint"))
        message = wait_message(3, 2)
        emit(sid, "\x1b]7501;state=working:app=codex\x1b\\")
        message_after = wait_message(3, 0)
        r.check("answered on the computer -> handled", message_after["text"].endswith("已處理"), message_after["text"])
        r.eq("old button is refused", press(3, message["buttons"][0]["data"]), stale)
        r.eq("nothing is written", writes(sid), [])

        # 5. 畫面顯示的是另一個指令：沒有按鈕。換成 hook 的那個才有。
        sid = new_codex()
        hook(sid, "npm test")
        emit(sid, dialog("rm -rf build"))
        message = wait_message(4, 0)
        r.check("mismatch explains itself", "無法確認完整的操作內容" in message["text"], message["text"])
        # 平行的第二個審批：另送一則，前一則標成已處理。
        emit(sid, dialog("npm test"))
        message = wait_message(5, 2)
        r.check("previous message is closed", messages()[3]["text"].endswith("已處理"))
        # 按下時畫面已經換掉（掃描還沒跑）。
        page.evaluate("([id, text]) => window.__ptyEmit(id, text)", [sid, dialog("rm -rf build")])
        r.eq("changed screen is refused", press(5, message["buttons"][0]["data"]), stale)
        r.eq("changed screen writes nothing", writes(sid), [])
        emit(sid, "\x1b]7501;state=working:app=codex\x1b\\" + CLEAR)
        page.wait_for_timeout(700)

        # 6. 關閉權限：按鈕移除、代碼失效。
        count = len(messages())
        sid = new_codex()
        message = ask(sid, "make")
        page.evaluate("id => window.access(id, undefined)", sid)
        r.eq("access removed: button is refused", press(count + 1, message["buttons"][0]["data"]), stale)
        message = wait_message(count + 1, 0)
        r.check("access removed: message says so", message["text"].endswith("已關閉手機操作"), message["text"])
        r.eq("access removed: nothing written", writes(sid), [])

        # 7. 送出途中就回答：訊息 ID 回來後仍會移除按鈕。
        sid = new_codex()
        page.evaluate("() => { window.tg.hold = new Promise((resolve) => { window.releaseSend = resolve; }); }")
        calls = page.evaluate("window.tg.calls.length")
        hook(sid, "make slow")
        emit(sid, dialog("make slow"))
        page.wait_for_function("n => window.tg.calls.length > n", arg=calls)
        emit(sid, "\x1b]7501;state=working:app=codex\x1b\\" + CLEAR)
        page.wait_for_function("id => window.stateOf(id) !== 'waiting'", arg=sid)
        page.evaluate("() => { window.tg.hold = null; window.releaseSend(); }")
        page.wait_for_function("() => window.tg.messages.at(-1).text.endsWith('已處理')")
        r.eq("late message id ends without buttons", messages()[-1]["buttons"], [])

        # 8. 斷線：只保留最新的等待與最新的其他事件，恢復後送出且可操作。
        count = len(messages())
        page.evaluate("window.setPhone({ phase: 'offline' })")
        hook(sid, "first")
        emit(sid, dialog("first"))
        page.wait_for_timeout(800)
        emit(sid, "\x1b]7501;state=done:app=codex\x1b\\" + CLEAR)
        page.wait_for_function("id => window.stateOf(id) === 'done'", arg=sid)
        hook(sid, "second")
        emit(sid, dialog("second"))
        page.wait_for_timeout(1000)
        r.eq("offline sends nothing", len(messages()), count)
        page.evaluate("window.setPhone({ phase: 'online' })")
        page.wait_for_function("n => window.tg.messages.length >= n", arg=count + 2)
        page.wait_for_timeout(200)
        flushed = messages()[count:]
        r.eq("reconnect sends the latest prompt and event only", len(flushed), 2)
        done = next(m for m in flushed if not m["buttons"])
        r.eq("done has no content", done["text"], "✅ 回合完成 · Codex\n資料夾：app\nAgent：Codex")
        at = next(i for i, m in enumerate(messages()) if i >= count and m["buttons"])
        r.eq("button works after reconnecting", press(at + 1, messages()[at]["buttons"][0]["data"]), "已送出核准")
        r.eq("reconnect: one y", writes(sid), ["y"])

        # 9. Codex 摺疊的長指令：手機顯示完整內容並可核准；配對對象未確認時沒有按鈕。
        sid = new_codex()
        count = len(messages())
        lines = ["cat > spike.txt <<'EOF'", *[f"MARK{i:03}" for i in range(70)], "EOF"]
        page.evaluate("window.setPhone({ operatorConfirmed: false })")
        hook(sid, "\n".join(lines))
        emit(sid, dialog(*lines[:8], "[… 64 lines] ⌃a view all"))
        wait_message(count + 1, 0)
        page.evaluate("window.setPhone({ operatorConfirmed: true })")
        message = wait_message(count + 1, 2)
        r.check("folded command is shown in full", "\n".join(lines) in message["text"])
        r.eq("folded command can be approved", press(count + 1, message["buttons"][0]["data"]), "已送出核准")
        r.eq("folded command: one y", writes(sid), ["y"])
        emit(sid, dialog(*lines[:8], "[… 64 lines] ⌃a view all"))
        page.wait_for_timeout(1000)
        r.eq("folded menu does not come back", page.evaluate("id => window.stateOf(id)", sid), None)

        # 10. ACP：依 allow_once 回答目前的請求。
        count = len(messages())
        sid = page.evaluate("window.newAcp()")
        page.evaluate("id => window.access(id, 'operate')", sid)
        prompt = page.locator('.pane[data-active="true"] [data-agent-input]')
        expect(prompt).to_be_enabled()

        def acp_ask(tool: dict | None, options: list | None, buttons: int) -> dict:
            """送出一則提示，讓 agent 要求核准；回傳手機上的訊息。"""
            page.evaluate("([tool, options]) => { window.__acpTool = tool; window.__acpOptions = options; }", [tool, options])
            n = len(messages())
            prompt.fill("Edit the sample")
            prompt.press("Enter")
            page.wait_for_function(
                "([id, n]) => window.stateOf(id) === 'waiting' && window.tg.messages.length > n", arg=[sid, n])
            page.wait_for_function("b => window.tg.messages.at(-1).buttons.length === b", arg=buttons)
            return messages()[-1]

        def acp_outcomes() -> list:
            return page.evaluate("window.__acpWrites.filter((w) => w.result?.outcome).map((w) => w.result.outcome.optionId)")

        def acp_done() -> None:
            page.wait_for_function("id => window.stateOf(id) !== 'waiting'", arg=sid)

        shell = {"title": "npm test", "kind": "execute", "rawInput": {"command": "npm test", "description": "Run tests"}}
        message = acp_ask(shell, None, 2)
        r.check("ACP shows the full input", message["text"].endswith('npm test\ndescription: "Run tests"\n\nnpm test'), message["text"])
        r.eq("ACP approve", press(count + 1, message["buttons"][0]["data"]), "已送出核准")
        r.eq("ACP second press", press(count + 1, message["buttons"][0]["data"]), stale)
        r.eq("ACP answers once with allow_once", page.evaluate(
            "window.__acpWrites.filter((w) => w.result?.outcome).map((w) => w.result.outcome)",
        ), [{"outcome": "selected", "optionId": "permit"}])
        acp_done()

        def desktop_answer(action: str) -> None:
            page.evaluate("([id, action]) => window.respondAcpPermission(id, action)", [sid, action])
            acp_done()

        # 10a. 連續兩個內容相同的請求：第一個在電腦上回答後，它的按鈕不能回答第二個。
        first = acp_ask(shell, None, 2)
        first_at = len(messages())
        desktop_answer("reject")
        second = acp_ask(shell, None, 2)
        answered = acp_outcomes()
        r.eq("ACP old button is refused", press(first_at, first["buttons"][0]["data"]), stale)
        r.eq("ACP old button answers nothing", acp_outcomes(), answered)
        r.eq("ACP reject from the phone", press(len(messages()), second["buttons"][1]["data"]), "已送出拒絕")
        r.eq("ACP reject picks reject_once", acp_outcomes(), [*answered, "deny"])
        acp_done()

        # 10b. 選的是提供按鈕當時的 optionId；只有核准時只有一個按鈕。
        once = {"optionId": "only-once", "name": "Yes", "kind": "allow_once"}
        message = acp_ask(shell, [{"optionId": "forever", "name": "Always", "kind": "allow_always"}, once], 1)
        r.eq("ACP single option", press(len(messages()), message["buttons"][0]["data"]), "已送出核准")
        r.eq("ACP picks the offered option", acp_outcomes()[-1], "only-once")
        acp_done()

        # 10c. 不符合條件：只通知，電腦上仍可核准。
        deny = {"optionId": "deny", "name": "No", "kind": "reject_once"}
        path = {"path": "/repo/sample.txt"}
        for name, tool, options, heading in [
            ("path only", None, None, "🔐"),
            ("diff not in the input", {"rawInput": {**path, "content": "x"}, "content": [
                {"type": "diff", "path": "/repo/sample.txt", "oldText": None, "newText": "hidden"}]}, None, "🔐"),
            ("no input", {**shell, "rawInput": None}, None, "🔐"),
            ("rewritten input", {**shell, "rawInput": {"command": "echo \u202e"}}, None, "🔐"),
            ("oversized input", {**shell, "rawInput": {"command": "x" * 16_001}}, None, "🔐"),
            ("unknown kind", {**shell, "kind": "surprise"}, None, "🔐"),
            ("plan", {"title": "Implement this plan?", "kind": "switch_mode", "rawInput": {"plan": "1. Edit"}}, None, "📋"),
            ("permission grant", {"title": "Additional sandbox permissions", "kind": "other", "rawInput": {"permissions": ["network"]}},
             [{**once, "name": "Yes, grant these permissions for this turn"}, {**once, "optionId": "strict"}, deny], "🔐"),
            ("two allow_once", shell, [once, {**once, "optionId": "second"}, deny], "🔐"),
        ]:
            message = acp_ask(tool, options, 0)
            page.wait_for_timeout(600)
            message = messages()[-1]
            r.eq(f"ACP {name}: notification only", [message["buttons"], message["text"][:1]], [[], heading])
            desktop_answer("approve")
            r.eq(f"ACP {name}: desktop still approves", acp_outcomes()[-1], (options or [{"optionId": "permit"}])[0]["optionId"])

        # 11. 文字：/status 只列出已連線的 session；其他文字與過期的不會送進終端機。
        page.wait_for_timeout(300)
        before = page.evaluate("window.__ptyWrites.length")

        def text(value: str, age: int = 0) -> None:
            page.evaluate("([text, age]) => window.emitTauri('telegram://update', "
                          "{ kind: 'text', messageId: 1, text, sentAt: Date.now() - age })", [value, age])

        count = len(messages())
        text("/status", 121_000)
        text("/status")
        page.wait_for_function("n => window.tg.messages.length === n", arg=count + 1)
        connected = page.evaluate("""async () => (await import('/src/store/sessions.ts')).useSessionStore
          .getState().sessions.filter((s) => s.phoneAccess).length""")
        r.eq("status lists connected sessions only", messages()[-1]["text"].count("•"), connected)
        text("rm -rf /")
        page.wait_for_function("n => window.tg.messages.length === n", arg=count + 2)
        r.eq("other text gets the hint", messages()[-1]["text"], "輸入 /status 查看已連線的終端。")
        r.eq("text never reaches a terminal", page.evaluate("window.__ptyWrites.length"), before)

        # 12. 電腦先回答、TUI 還沒重繪：畫面完全沒變，手機的按鈕也必須失效。
        def focus(sid: str) -> None:
            page.evaluate("id => window.activate(id)", sid)
            page.locator('.pane[data-active="true"] .xterm-helper-textarea').focus()

        def keyboard(sid: str) -> None:
            focus(sid)
            page.keyboard.press("y")

        def desktop_notification(sid: str) -> None:
            page.evaluate("id => window.pressDesktop(id)", sid)

        for name, answer in [("keyboard", keyboard), ("desktop notification", desktop_notification)]:
            sid = new_codex()
            count = len(messages())
            message = ask(sid, f"deploy {name}")
            # 焦點回報是 xterm 自動送出的，不算有人操作。
            page.evaluate("async id => (await import('/src/ipc/pty.ts')).ptyWrite(id, '\\x1b[O', false)", sid)
            r.eq(f"{name}: focus report keeps the buttons", len(messages()[-1]["buttons"]), 2)
            before = len(writes(sid))
            answer(sid)
            r.eq(f"{name}: phone press is refused", press(count + 1, message["buttons"][0]["data"]), stale)
            local = [w for w in writes(sid)[before:] if w not in ("\x1b[I", "\x1b[O")]
            r.eq(f"{name}: only the local answer is written", local, ["y"])
            wait_message(count + 1, 0)
            # 同一個畫面重繪，不會再提供按鈕。
            emit(sid, dialog(f"deploy {name}"))
            page.wait_for_timeout(700)
            r.eq(f"{name}: unchanged dialog gets no new buttons", [len(m["buttons"]) for m in messages()[count:]], [0])
            # 狀態真的改變後，相同的指令是新的審批。
            emit(sid, "\x1b]7501;state=working:app=codex\x1b\\" + CLEAR)
            page.wait_for_timeout(500)
            ask(sid, f"deploy {name}")

        # 12b. agent 開啟滑鼠回報（Claude Code 會）：滑鼠滑過終端機不是回答，點擊才算。
        sid = new_codex()
        page.evaluate("id => window.activate(id)", sid)
        emit(sid, "\x1b[?1003h\x1b[?1006h")
        box = page.locator('.pane[data-active="true"] .xterm-screen').bounding_box()
        page.mouse.move(box["x"] + 40, box["y"] + 40)
        message = ask(sid, "touch hover.txt")
        at = len(messages())
        page.mouse.move(box["x"] + 200, box["y"] + 120, steps=5)
        page.wait_for_timeout(300)
        r.check("hover: the terminal reports mouse movement", any(w.startswith("\x1b[<35;") for w in writes(sid)))
        r.eq("hover keeps the buttons", len(messages()[-1]["buttons"]), 2)
        r.eq("hover: approve from the phone", press(at, message["buttons"][0]["data"]), "已送出核准")
        r.eq("hover: approval is written", writes(sid)[-1], "y")
        sid = new_codex()
        page.evaluate("id => window.activate(id)", sid)
        emit(sid, "\x1b[?1003h\x1b[?1006h")
        message = ask(sid, "touch click.txt")
        at = len(messages())
        page.mouse.click(box["x"] + 200, box["y"] + 120)
        wait_message(at, 0)
        r.check("click is reported", any(w.startswith("\x1b[<0;") for w in writes(sid)))
        r.eq("click on the computer: press is refused", press(at, message["buttons"][0]["data"]), stale)
        r.check("click: nothing is approved", "y" not in writes(sid))

        # 13. agent 結束、畫面還沒重繪：按鈕失效。
        sid = new_codex()
        emit(sid, "\x1b]7501;state=idle:app=codex\x1b\\")
        message = ask(sid, "terraform apply")
        at = len(messages())
        emit(sid, "\x1b]7501;state=clear\x1b\\")
        wait_message(at, 0)
        r.eq("agent ended: still waiting on screen", page.evaluate("id => window.stateOf(id)", sid), "waiting")
        r.eq("agent ended: press is refused", press(at, message["buttons"][0]["data"]), stale)
        r.eq("agent ended: nothing written", writes(sid), [])
        # 同一個終端換成另一個 agent。
        sid = new_codex()
        message = ask(sid, "terraform destroy")
        at = len(messages())
        emit(sid, "\x1b]7501;state=idle:app=claude-code\x1b\\")
        wait_message(at, 0)
        r.eq("agent changed: press is refused", press(at, message["buttons"][0]["data"]), stale)
        r.eq("agent changed: nothing written", writes(sid), [])

        # 14. 離線取得完整指令後關閉權限：重連也不會送出。
        sid = new_codex()
        count = len(messages())
        emit(sid, "\x1b]9;Approval requested: long command\x07")
        wait_message(count + 1, 0)
        page.evaluate("window.setPhone({ phase: 'offline' })")
        hook(sid, "SECRET=1 ./run")
        emit(sid, dialog("SECRET=1 ./run"))
        page.wait_for_timeout(800)
        page.evaluate("id => window.access(id, undefined)", sid)
        page.evaluate("window.setPhone({ phase: 'online' })")
        page.wait_for_function("n => window.tg.messages[n].text.endsWith('已關閉手機操作')", arg=count)
        page.wait_for_timeout(300)
        r.eq("undelivered command is never sent", [m["text"] for m in messages() if "SECRET" in m["text"]], [])

        # 15. 連續兩個提問各送一則，附上提示文字、沒有按鈕；重送同一個提問不會多一則。
        sid = new_codex()
        count = len(messages())
        ask_question = "([id, text]) => window.question(id, text)"
        page.evaluate(ask_question, [sid, "Which database?"])
        message = wait_message(count + 1, 0)
        r.check("question includes its text", "\n\nWhich database?\n\n" in message["text"], message["text"])
        page.evaluate(ask_question, [sid, "Which database?"])
        page.evaluate(ask_question, [sid, "Add tests?"])
        message = wait_message(count + 2, 0)
        r.check("second question is a new message", "Add tests?" in message["text"], message["text"])
        r.check("first question is closed", messages()[count]["text"].endswith("已處理"))
        page.evaluate(ask_question, [sid, "Add tests?"])
        page.wait_for_timeout(700)
        r.eq("repeated question sends nothing", len(messages()), count + 2)

        # 15a. 手機權限關閉時在電腦上回答，重繪前才開啟：沒有按鈕。
        for name, before_access in [("never enabled", None), ("turned off first", "operate")]:
            sid = new_codex(access=before_access)
            count = len(messages())
            if before_access:
                ask(sid, f"local {name}")
                count += 1
                page.evaluate("id => window.access(id, undefined)", sid)
            else:
                hook(sid, f"local {name}")
                emit(sid, dialog(f"local {name}"))
                page.wait_for_function("id => window.stateOf(id) === 'waiting'", arg=sid)
                page.wait_for_timeout(400)
            keyboard(sid)
            page.evaluate("id => window.access(id, 'operate')", sid)
            wait_message(count + 1, 0)
            page.wait_for_timeout(700)
            r.eq(f"answered while access was off ({name}): no buttons", messages()[-1]["buttons"], [])
            page.evaluate("id => window.access(id, undefined)", sid)
            # 回答過的紀錄在離開 waiting 後解除，不影響之後相同的審批。
            emit(sid, "\x1b]7501;state=working:app=codex\x1b\\" + CLEAR)
            page.wait_for_timeout(500)
            page.evaluate("id => window.access(id, 'operate')", sid)
            ask(sid, f"local {name}")

        # 15b. Claude Code 的 OSC 7501 只說 "permission prompt"，完整 hook 晚一點才到：同一則訊息。
        sid = new_codex()
        count = len(messages())
        generic = base64.b64encode(b"permission prompt").decode()
        emit(sid, f"\x1b]7501;state=blocked:app=claude-code:kind=permission:msg={generic}\x1b\\")
        wait_message(count + 1, 0)
        page.evaluate("e => window.emitTauri('agent://hook', e)", {
            "sessionId": sid, "source": "claude-code",
            "payload": {"hook_event_name": "PermissionRequest", "tool_name": "Bash",
                        "tool_input": {"command": "npm test", "description": "Run tests"}},
        })
        rule = "╌" * 40
        emit(sid, CLEAR + "\r\n".join([
            "─" * 40, " Bash command", " Run tests", rule, " │ npm test", rule, " Do you want to proceed?",
            " ❯ 1. Yes", "   2. Yes, and don't ask again", "   3. No", "", " tab to amend · esc to cancel",
        ]))
        message = wait_message(count + 1, 2)
        r.check("late hook upgrades the generic prompt", message["text"].endswith("\n\nnpm test"), message["text"])
        r.eq("Claude Code approve", press(count + 1, message["buttons"][0]["data"]), "已送出核准")
        r.eq("Claude Code approve writes Enter", writes(sid), ["\r"])

        # 15b-2. Claude Code 以 Enter 核准，會選中反白的選項：滑過之後仍可核准，反白移走就不行。
        def claude_dialog(selected: int) -> str:
            options = ["1. Yes", "2. Yes, and don't ask again", "3. No"]
            return CLEAR + "\r\n".join([
                "─" * 40, " Bash command", " Run tests", rule, " │ npm test", rule, " Do you want to proceed?",
                *[(" ❯ " if i == selected else "   ") + o for i, o in enumerate(options)],
                "", " tab to amend · esc to cancel",
            ])

        for selected, answer in [(0, "已送出核准"), (1, stale)]:
            sid = new_codex()
            count = len(messages())
            page.evaluate("id => window.activate(id)", sid)
            emit(sid, "\x1b[?1003h\x1b[?1006h\x1b]7501;state=blocked:app=claude-code:kind=permission\x1b\\")
            page.evaluate("e => window.emitTauri('agent://hook', e)", {
                "sessionId": sid, "source": "claude-code",
                "payload": {"hook_event_name": "PermissionRequest", "tool_name": "Bash",
                            "tool_input": {"command": "npm test", "description": "Run tests"}},
            })
            emit(sid, claude_dialog(0))
            message = wait_message(count + 1, 2)
            page.mouse.move(box["x"] + 60, box["y"] + 60 + selected * 40, steps=3)
            if selected:
                emit(sid, claude_dialog(selected))
                wait_message(count + 1, 0)
            r.check(f"Claude Code hover {selected}: movement is reported", any("\x1b[<35;" in w for w in writes(sid)))
            r.eq(f"Claude Code hover {selected}: phone press", press(count + 1, message["buttons"][0]["data"]), answer)
            r.eq(f"Claude Code hover {selected}: Enter", "\r" in writes(sid), selected == 0)

        # 15b-3. 實際擷取的 Claude Code 2.1.358 畫面：每一種都要能從手機核准，並附上 Claude 的提醒。
        fixtures = Path(__file__).parents[1] / "fixtures" / "claude-2.1.358-approvals.json"
        page.set_viewport_size({"width": 1700, "height": 1000})
        for sample in json.loads(fixtures.read_text(encoding="utf-8")):
            name, screen = sample["name"], sample["screen"]
            sid = new_codex()
            page.evaluate("id => window.activate(id)", sid)
            page.wait_for_timeout(300)
            count = len(messages())
            emit(sid, "\x1b]7501;state=blocked:app=claude-code:kind=permission\x1b\\")
            page.evaluate("e => window.emitTauri('agent://hook', e)", {
                "sessionId": sid, "source": "claude-code",
                "payload": {"hook_event_name": "PermissionRequest", "tool_name": "Bash", "tool_input": sample["input"]},
            })
            emit(sid, CLEAR + screen.replace("\n", "\r\n"))
            message = wait_message(count + 1, 2)
            r.eq(f"real screen, {name}: warning is shown", "❗" in message["text"], "can't be checked" in screen)
            r.eq(f"real screen, {name}: approve", press(count + 1, message["buttons"][0]["data"]), "已送出核准")
            r.eq(f"real screen, {name}: Enter", writes(sid)[-1], "\r")

        # 15c. 離線取得完整指令後在電腦上回答：重連只更新結果，不補送指令。
        sid = new_codex()
        count = len(messages())
        emit(sid, "\x1b]9;Approval requested: short text\x07")
        wait_message(count + 1, 0)
        page.evaluate("window.setPhone({ phase: 'offline' })")
        hook(sid, "HIDDEN=1 ./run")
        emit(sid, dialog("HIDDEN=1 ./run"))
        page.wait_for_timeout(800)
        emit(sid, "\x1b]7501;state=working:app=codex\x1b\\" + CLEAR)
        page.wait_for_function("id => window.stateOf(id) !== 'waiting'", arg=sid)
        page.evaluate("window.setPhone({ phase: 'online' })")
        page.wait_for_function("n => window.tg.messages[n].text.endsWith('已處理')", arg=count)
        page.wait_for_timeout(300)
        r.eq("offline result has no undelivered command", [m["text"] for m in messages() if "HIDDEN" in m["text"]], [])

        # 15d. 寫入 PTY 失敗：不能回報成功，也不留成功的紀錄。
        sid = new_codex()
        message = ask(sid, "npm publish")
        at = len(messages())
        audits = page.evaluate("window.audits().length")
        page.evaluate("id => { window.tg.deadPty = id; }", sid)
        r.eq("failed write is not reported as sent", press(at, message["buttons"][0]["data"]), "請回到電腦上回答。")
        message = wait_message(at, 0)
        r.check("failed write: message says so", message["text"].endswith("請回到電腦上回答。"), message["text"])
        r.eq("failed write: no audit", page.evaluate("window.audits().length"), audits)

        # 15e. 內容相同的兩次工具呼叫：A 完成後，A 的按鈕不能核准 B。
        for name, b_first in [("B before A completes", True), ("B after A completes", False)]:
            sid = new_codex()
            at = len(messages()) + 1
            hook(sid, "npm test", call="A")
            emit(sid, dialog("npm test"))
            message = wait_message(at, 2)
            if b_first:
                hook(sid, "npm test", call="B")
                wait_message(at, 0)
                hook(sid, "npm test", "PostToolUse", "A")
            else:
                hook(sid, "npm test", "PostToolUse", "A")
                wait_message(at, 0)
                hook(sid, "npm test", call="B")
            r.eq(f"{name}: old button is refused", press(at, message["buttons"][0]["data"]), stale)
            emit(sid, dialog("npm test"))
            page.wait_for_timeout(700)
            r.eq(f"{name}: unchanged screen gets no buttons", [m for m in messages()[at - 1:] if m["buttons"]], [])
            r.eq(f"{name}: nothing written", writes(sid), [])
            emit(sid, "\x1b]7501;state=working:app=codex\x1b\\" + CLEAR)
            page.wait_for_timeout(500)
            count = len(messages())
            hook(sid, "npm test", call="C")
            emit(sid, dialog("npm test"))
            wait_message(count + 1, 2)

        # 15f. 離線時排入 A，提示換成 B 而畫面還讀不到：重連不送出 A，讀到畫面後只送 B。
        sid = new_codex()
        count = len(messages())
        page.evaluate("window.setPhone({ phase: 'offline' })")
        hook(sid, "OLD=1 ./run")
        emit(sid, dialog("OLD=1 ./run"))
        page.wait_for_timeout(1000)
        page.evaluate("id => window.screenIs(id, null)", sid)
        hook(sid, "NEW=1 ./run")
        page.evaluate("window.setPhone({ phase: 'online' })")
        page.wait_for_timeout(500)
        r.eq("unreadable screen: stale prompt is not sent", len(messages()), count)
        page.evaluate("([id, text]) => window.screenIs(id, text)",
                      [sid, dialog("NEW=1 ./run").removeprefix(CLEAR).replace("\r\n", "\n")])
        emit(sid, dialog("NEW=1 ./run"))
        message = wait_message(count + 1, 2)
        r.check("readable again: only the new prompt is sent", message["text"].endswith("NEW=1 ./run"), message["text"])
        r.eq("old prompt never reaches the phone", [m["text"] for m in messages() if "OLD=1" in m["text"]], [])

        # 15g. 等待期間提示文字短暫消失，計時器剛好到期：之後的審批仍會送出。
        sid = new_codex()
        count = len(messages())
        page.evaluate("id => window.question(id, 'Loading')", sid)
        page.evaluate("id => window.dropPrompt(id)", sid)
        page.wait_for_timeout(800)
        r.eq("missing prompt sends nothing", len(messages()), count)
        ask(sid, "npm run late")

        # 16. 配對成功訊息：只在電腦上確認新的配對時送一次。
        connected = "已與 Helm 配對"
        r.eq("no pairing message on startup", [m for m in messages() if connected in m["text"]], [])
        me = {"id": 2, "name": "New", "username": None}
        before_switch = len(messages())
        page.evaluate("me => window.setPhone({ candidate: me })", me)
        page.evaluate("me => window.setPhone({ paired: me, candidate: null, operatorConfirmed: true })", me)
        page.wait_for_function("text => window.tg.messages.some((m) => m.text.includes(text))", arg=connected)
        page.evaluate("window.setPhone({ phase: 'offline' })")
        page.evaluate("window.setPhone({ phase: 'online' })")
        page.wait_for_timeout(500)
        r.eq("new account receives only the pairing message", len(messages()), before_switch + 1)
        r.eq("pairing message is sent once", len([m for m in messages() if connected in m["text"]]), 1)

        ctx.close()
        browser.close()
    return r.report("phone approval (Telegram)")


if __name__ == "__main__":
    sys.exit(main())
