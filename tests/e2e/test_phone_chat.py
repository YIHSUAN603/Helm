"""手機（Telegram）對話模式的接線：文字 -> ACP 提示 -> 同一則訊息變成結果。

權限、文字解讀、按鈕與分段由 tests/phone-chat.test.ts 與 tests/phone-questions.test.ts 涵蓋；這裡驗證
它們接到真正的 ACP runtime、排隊、提問、審批與傳送佇列之後的行為。Telegram 與轉接器都是替身。
"""
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from harness import Results, boot, dev_server, fresh_page
from playwright.sync_api import sync_playwright
from test_acp_session import PATH
from test_phone_approval import TAURI

# 每個 pane 的轉接器由測試控制：不會自己回覆或結束回合。
ACP = """
const acp = window.acp = { writes: [] };
export async function acpSpawn(options, receive) {
  const deliver = (msg) => receive({ type: "line", line: JSON.stringify({ jsonrpc: "2.0", ...msg }) });
  const sessionId = "session-" + options.id;
  const update = (data) => deliver({ method: "session/update", params: { sessionId, update: data } });
  acp[options.id] = {
    deliver, sessionId, prompts: [], answers: {}, cancels: 0,
    say: (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }),
    think: (text) => update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } }),
    edit: (path) => update({ sessionUpdate: "tool_call", toolCallId: path, title: "TOOL " + path, kind: "edit", status: "completed",
      content: [{ type: "diff", path, oldText: "a", newText: "DIFF" }] }),
    finish(stopReason = "end_turn") { deliver({ id: this.prompt, result: { stopReason } }); },
    fail() { deliver({ id: this.prompt, error: { code: -32603, message: "SECRET failure" } }); },
    ask: (id, params) => deliver({ id, method: "elicitation/create", params: { sessionId, mode: "form", ...params } }),
    withdraw: (requestId) => deliver({ method: "$/cancel_request", params: { requestId } }),
    approve: (id, command) => deliver({ id, method: "session/request_permission", params: { sessionId,
      toolCall: { toolCallId: id, title: command, kind: "execute", status: "pending", rawInput: { command } },
      options: [{ optionId: "permit", name: "Yes", kind: "allow_once" }, { optionId: "deny", name: "No", kind: "reject_once" }] } }),
    exit: () => receive({ type: "exit", code: 1 }),
  };
}
export async function acpKill() {}
export async function acpStderr() { return ""; }
export async function acpWrite(id, line) {
  const message = JSON.parse(line), pane = acp[id];
  if (!message.method) { pane.answers[message.id] = message.result ?? message.error; return; }
  const reply = (result) => pane.deliver({ id: message.id, result });
  if (message.method === "initialize") reply({ protocolVersion: 1, agentCapabilities: {}, authMethods: [] });
  if (message.method === "session/new") {
    pane.deliver({ method: "session/update", params: { sessionId: pane.sessionId, update: { sessionUpdate: "available_commands_update",
      availableCommands: [{ name: "clear", description: "Clear" }] } } });
    reply({ sessionId: pane.sessionId });
  }
  if (message.method === "session/prompt") {
    pane.prompt = message.id;
    pane.prompts.push(message.params.prompt.at(-1).text);
  }
  if (message.method === "session/cancel") { pane.cancels++; }
}
"""

SETUP = """async () => {
  const { useSessionStore } = await import('/src/store/sessions.ts');
  const { useNotificationsStore } = await import('/src/store/notifications.ts');
  const runtime = window.runtime = await import('/src/acp/runtime.ts');
  const { useAcpAutoApprove } = await import('/src/store/acpAutoApprove.ts');
  const store = () => useSessionStore.getState();
  window.rename = (id, title) => store().renameSession(id, title);
  // 替身先把訊息送到手機，再遺失回應。編輯可獨立暫停，用來重現換題時撤回。
  const invoke = window.__TAURI_INTERNALS__.invoke;
  window.__TAURI_INTERNALS__.invoke = async (command, ...args) => {
    const tg = window.tg;
    if (command === 'telegram_edit' && tg.holdEdit) await tg.holdEdit;
    if (command === 'telegram_send' && tg.rejectNext) {
      tg.rejectNext = false;
      throw 'rejected';
    }
    if (command === 'telegram_send' && tg.loseNext) {
      const lost = tg.loseNext;
      tg.loseNext = null;
      await invoke(command, ...args);
      await lost;
      throw 'network';
    }
    return invoke(command, ...args);
  };
  window.newAcp = (title, cwd) => {
    const id = store().createSession({ profileId: 'claude-code', label: 'Claude Code (ACP)', command: '',
      acp: { id: 'claude-code', command: 'claude-agent-acp' } }, undefined, cwd);
    store().renameSession(id, title);
    return id;
  };
  window.closePane = id => store().closeSession(id);
  window.ptyQuestion = (id, text) => store().setAgentState(id, text ? 'waiting' : 'done', text, 'question');
  window.newPty = () => store().createSession({ profileId: 'codex', label: 'Codex', command: '' }, undefined, '/synthetic/pty');
  window.access = (id, value) => store().setPhoneAccess(id, value);
  // 正常入口會阻擋互斥設定（test_phone_settings.py）。直接模擬狀態衝突，確認執行前會再檢查。
  window.auto = (id, on) => {
    if (!on) return useAcpAutoApprove.getState().set(id, false);
    useAcpAutoApprove.setState(({ ids }) => ({ ids: { ...ids, [id]: true } }));
  };
  window.view = (id) => { const { phase, busy, queued } = runtime.getAcpView(id); return { phase, busy, queued: queued?.text ?? null, held: !!queued?.held }; };
  window.audits = () => useNotificationsStore.getState().items.filter((n) => n.kind === 'phone').map((n) => n.text);
  // 只有測試裡的時鐘往前走，驗證時間門檻不必真的等待。
  const realNow = Date.now.bind(Date);
  let skew = 0;
  Date.now = () => realNow() + skew;
  window.advance = (ms) => { skew += ms; };
}"""

STALE = "提示已改變，請查看最新訊息。"
PLAN = {"type": "string", "title": "Plan", "oneOf": [
    {"const": "fast", "title": "Fast", "description": "Skip the tests"}, {"const": "safe", "title": "Safe"}]}
NAME = {"type": "string", "title": "Name", "maxLength": 5}


ASYNC = {"_meta": {"codex": {"delivery": "async"}}}


def form(message: str, properties: dict, required: list | None = None, **extra) -> dict:
    return {"message": message, "requestedSchema": {"properties": properties, "required": required or []}, **extra}


def main(*, pagination_only=False):
    r = Results()
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        ctx, page = fresh_page(browser)
        errors = []
        page.on("pageerror", lambda error: errors.append(error.stack or str(error)))

        def check_page_errors():
            r.check("no uncaught browser errors", not errors, "\n".join(errors))

        page.add_init_script(TAURI)
        for pattern, source in [("**/src/ipc/acp.ts", ACP), ("**/@tauri-apps_api_path.js*", PATH)]:
            page.route(pattern, lambda route, _request, body=source: route.fulfill(body=body, content_type="text/javascript"))
        boot(page)
        page.wait_for_function("window.listening('telegram://update')")
        page.evaluate(SETUP)
        next_id = [9000]

        def new_acp(title: str, access: str | None = "chat") -> str:
            sid = page.evaluate("([title, cwd]) => window.newAcp(title, cwd)", [title, f"/secret/{title.lower()}"])
            page.wait_for_function("id => window.view(id).phase === 'ready'", arg=sid)
            if access:
                page.evaluate("([id, access]) => window.access(id, access)", [sid, access])
            return sid

        def text(value: str, reply_to: int | None = None, age: int = 0, message_id: int | None = None) -> int:
            """message_id：預設比所有手機訊息都新；傳入較小的值代表在那之前就輸入。"""
            next_id[0] += 1
            page.evaluate("([messageId, text, age, replyTo]) => window.emitTauri('telegram://update', "
                          "{ kind: 'text', messageId, text, sentAt: Date.now() - age, ...(replyTo && { replyTo }) })",
                          [message_id or next_id[0], value, age, reply_to])
            return message_id or next_id[0]

        def messages() -> list[dict]:
            return page.evaluate("window.tg.messages")

        def wait_text(part: str, after: int = 0) -> int:
            """等到編號大於 after 的訊息含有 part，回傳它的 message ID。"""
            try:
                page.wait_for_function("([part, n]) => window.tg.messages.slice(n).some((m) => m.text.includes(part))",
                                       arg=[part, after], timeout=5000)
            except Exception:
                raise AssertionError(f"no message with {part!r} after {after}") from None
            return max(i for i, m in enumerate(messages(), 1) if i > after and part in m["text"])

        def press(message_id: int, index: int | None = None, data: str | None = None) -> str:
            data = data or messages()[message_id - 1]["buttons"][index]["data"]
            count = page.evaluate("window.tg.answers.length")
            page.evaluate("e => window.emitTauri('telegram://update', e)",
                          {"kind": "callback", "callbackId": f"c{count}", "messageId": message_id, "data": data})
            page.wait_for_function("n => window.tg.answers.length > n", arg=count)
            return page.evaluate("window.tg.answers.at(-1).text")

        def agent(sid: str, call: str, *args) -> None:
            page.evaluate("([id, call, args]) => window.acp[id][call](...args)", [sid, call, list(args)])

        def prompts(sid: str) -> list[str]:
            return page.evaluate("id => window.acp[id].prompts", sid)

        def view(sid: str) -> dict:
            return page.evaluate("id => window.view(id)", sid)

        def answer(sid: str, key: str):
            return page.evaluate("([id, key]) => window.acp[id].answers[key] ?? null", [sid, key])

        def wait_answer(sid: str, key: str):
            page.wait_for_function("([id, key]) => window.acp[id].answers[key]", arg=[sid, key])
            return answer(sid, key)

        def at(message_id: int) -> dict:
            return messages()[message_id - 1]

        def phone(**patch) -> None:
            page.evaluate("patch => window.setPhone(patch)", patch)

        def hold_sends() -> None:
            page.evaluate("() => { window.tg.hold = new Promise((resolve) => { window.releaseSend = resolve; }); }")

        def release_sends() -> None:
            page.evaluate("() => { window.tg.hold = null; window.releaseSend(); }")

        def count() -> int:
            page.wait_for_timeout(100)
            return len(messages())

        def check_pagination():
            # 一次建立清單，直接啟動替身，不依賴 32 次畫面切換與元件掛載。
            many = page.evaluate("""() => Array.from({length: 32}, (_, i) => {
              const title = 'List' + String(i).padStart(2, '0') + 'x'.repeat(72);
              const id = window.newAcp(title, '/synthetic/' + title);
              window.runtime.startAcp(id);
              window.access(id, 'chat');
              return id;
            })""")
            page.wait_for_function("ids => ids.every(id => window.view(id).phase === 'ready')", arg=many)
            n = count()
            text("visible only")
            pick = wait_text("選擇後會送出", n)
            r.check("the last entry does not fit", "32. " not in at(pick)["text"])
            text("/use 32")
            wait_text("沒有這個編號", pick)
            r.check("an invisible entry cannot submit", all(not prompts(sid) for sid in many))

            def flip(mid, label, heading):
                button = next(b for b in at(mid)["buttons"] if b["label"] == label)
                press(mid, data=button["data"])
                following = wait_text(heading, mid)
                r.eq("navigation is one-shot", press(mid, data=button["data"]), STALE)
                return following

            last = flip(pick, "下一頁", "32. List31")
            r.check("the last page keeps the pending note", "選擇後會送出" in at(last)["text"])
            for kwargs in [{"reply_to": pick}, {"message_id": last - 1}]:
                n = count()
                text("/use 32", **kwargs)
                wait_text("這不是目前的清單", n)
            page_one = flip(last, "上一頁", "1. List00")
            last = flip(page_one, "下一頁", "32. List31")
            data = at(last)["buttons"][0]["data"]
            page.evaluate("id => window.access(id, 'notify')", many[0])
            wait_text("剛才輸入的文字沒有送出", last)
            r.eq("revocation on another page invalidates all choices", press(last, data=data), STALE)
            r.check("the revoked list sent nothing", all(not prompts(sid) for sid in many))
            page.evaluate("id => window.access(id, 'chat')", many[0])

            n = count()
            page.evaluate("id => window.runtime.sendAcpPrompt(id, 'turn before paging')", many[-1])
            text("/stop", age=45000)
            late = wait_text("要停止哪個終端", n)
            last = flip(late, "下一頁", "32. List31")
            text("/use 32", reply_to=last)
            wait_text("沒有停止任何工作", last)
            r.check("paging keeps the time of the delayed stop", view(many[-1])["busy"] and
                    not any("要停止「" in m["text"] for m in messages()[last:]))
            n = count()
            text("/stop")
            pick = wait_text("要停止哪個終端", n)
            agent(many[-1], "finish")
            page.evaluate("window.advance(1000)")
            page.evaluate("id => window.runtime.sendAcpPrompt(id, 'turn after paging')", many[-1])
            last = flip(pick, "下一頁", "32. List31")
            text("/use 32", reply_to=last)
            wait_text("沒有停止任何工作", last)
            r.check("paging preserves the original stop snapshot", view(many[-1])["busy"])
            agent(many[-1], "finish")

            n = count()
            text("last page request")
            pick = wait_text("選擇後會送出", n)
            last = flip(pick, "下一頁", "32. List31")
            text("/use 32", reply_to=last)
            wait_text("⏳ 處理中", last)
            r.eq("the last page submits the pending text once", prompts(many[-1]).count("last page request"), 1)

        if pagination_only:
            check_pagination()
            check_page_errors()
            ctx.close()
            browser.close()
            return r.report("phone chat pagination")

        # 1. 沒有「對話」終端：說明，不送出。
        api = new_acp("API", "operate")
        text("/use")
        wait_text("沒有可以對話的終端")
        text("hello")
        wait_text("輸入 /status")
        r.eq("operate access does not accept requests", prompts(api), [])

        # 2. 單一對象：同一則訊息從處理中變成結果；短回合不另外通知。
        page.evaluate("id => window.access(id, 'chat')", api)
        text("Fix the login")
        first = wait_text("⏳ 處理中 · API")
        r.eq("the request reaches the agent", prompts(api), ["Fix the login"])
        agent(api, "say", "Looking around.")
        agent(api, "think", "PRIVATE thought")
        agent(api, "edit", "/secret/api/a.ts")
        agent(api, "say", "Login is fixed.")
        n = count()
        agent(api, "finish")
        r.eq("the result replaces the same message", wait_text("✅ 完成 · API"), first)
        r.eq("the result has only the last reply, files and time", re.sub(r"耗時 \d+s", "耗時 #", at(first)["text"]),
             "✅ 完成 · API\n\nLogin is fixed.\n\n修改 1 個檔案 · 耗時 #")
        r.eq("a short turn sends no separate notice", count(), n)

        # 2a. 超過 30 秒另送一則不含回覆的通知；電腦上開始的回合維持原本的通知。
        text("Long one")
        long = wait_text("⏳ 處理中 · API", first)
        page.evaluate("window.advance(31000)")
        agent(api, "say", "Long reply.")
        agent(api, "finish")
        notice = wait_text("回合完成 · API", long)
        r.check("a long turn sends a short notice", "Long reply" not in at(notice)["text"], at(notice)["text"])
        r.check("a long turn still edits its message", "Long reply." in at(long)["text"], at(long)["text"])
        page.evaluate("window.advance(11000)")
        page.evaluate("id => window.runtime.sendAcpPrompt(id, 'from the computer')", api)
        agent(api, "say", "Computer only.")
        agent(api, "finish")
        wait_text("回合完成 · API", notice)
        r.check("a computer turn does not send its reply", not any("Computer only" in m["text"] for m in messages()))

        # 3. 斜線指令：只回說明，不清除對話，也不送給 agent。
        before = prompts(api)
        n = count()
        for command in ["/clear", "/compact now"]:
            text(command)
        page.wait_for_function("n => window.tg.messages.length === n", arg=n + 2)
        r.check("unknown commands get help", all("/use 選擇終端" in m["text"] for m in messages()[n:]))
        r.eq("commands never reach the agent", prompts(api), before)
        r.check("/clear does not clear the conversation", page.evaluate(
            "id => window.runtime.getAcpView(id).transcript.entries.length > 0", api))

        # 4. 忙碌 → 排隊 → 自己的結果；佇列已滿就拒絕。
        text("Task A")
        a = wait_text("⏳ 處理中 · API", n)
        text("Task B")
        b = wait_text("🕒 已排入佇列 · API", a)
        text("Task C")
        wait_text("佇列已有一則訊息", b)
        r.eq("a full queue is not overwritten", view(api)["queued"], "Task B")
        agent(api, "say", "Result A")
        agent(api, "finish")
        page.wait_for_function("id => window.acp[id].prompts.at(-1) === 'Task B'", arg=api)
        wait_text("⏳ 處理中 · API", b - 1)
        r.check("A keeps its own result", "Result A" in at(a)["text"], at(a)["text"])
        agent(api, "say", "Result B")
        agent(api, "finish")
        r.eq("B gets its own result", wait_text("Result B"), b)
        r.check("A is not touched by B", "Result A" in at(a)["text"])
        r.check("the refused text is never sent", "Task C" not in prompts(api))

        # 4a. 佇列在電腦上被移除、取代；取消後保留，再由電腦送出。
        def queue_behind(value: str) -> int:
            m = count()
            page.evaluate("id => window.runtime.sendAcpPrompt(id, 'computer work')", api)
            text(value)
            return wait_text("🕒 已排入佇列", m)

        q = queue_behind("Removed later")
        page.evaluate("id => window.runtime.clearAcpQueue(id)", api)
        r.eq("removed on the computer", wait_text("從佇列移除"), q)
        text("Replaced later")
        q = wait_text("🕒 已排入佇列", q)
        page.evaluate("id => window.runtime.queueAcpPrompt(id, { text: 'local', files: [], context: [], labels: [] })", api)
        r.eq("replaced on the computer", wait_text("換成另一則"), q)
        page.evaluate("id => window.runtime.clearAcpQueue(id)", api)
        text("Held then sent")
        q = wait_text("🕒 已排入佇列", q)
        page.evaluate("id => window.runtime.cancelAcpTurn(id)", api)
        agent(api, "finish", "cancelled")
        r.eq("held after a cancelled turn", wait_text("⏸ 保留在佇列"), q)
        page.evaluate("id => window.runtime.sendAcpQueued(id)", api)
        wait_text("⏳ 處理中", q - 1)
        agent(api, "say", "Held result")
        agent(api, "finish")
        r.eq("sent later from the computer: its own result", wait_text("Held result"), q)

        # 4b. 錯誤的回合：不含錯誤細節。
        text("Will fail")
        q = wait_text("⏳ 處理中", q)
        agent(api, "fail")
        r.eq("error result", wait_text("❌ 發生錯誤 · API\n請在電腦上"), q)
        r.check("error details stay on the computer", not any("SECRET" in m["text"] for m in messages()))

        # 5. /stop：再按一次才中斷，而且只中斷詢問當時的回合。
        n = count()
        text("/stop")
        wait_text("沒有進行中的工作", n)
        text("Stop me")
        q = wait_text("⏳ 處理中", n)
        text("/stop", age=45000)
        wait_text("沒有停止任何工作", q)
        r.check("a late stop cannot ask to cancel a newer turn", not any("要停止「" in m["text"] for m in messages()[q:]))
        text("/stop")
        ask = wait_text("要停止「API」", q)
        r.eq("/stop alone does nothing", page.evaluate("id => window.acp[id].cancels", api), 1)
        data = at(ask)["buttons"][0]["data"]
        r.eq("wrong message id is refused", press(1, data=data), STALE)
        for suffix in ("42", "00"):
            r.eq("only the offered stop callback works", press(ask, data=data.split(":")[0] + ":" + suffix), STALE)
        r.eq("forged callbacks do not stop the turn", page.evaluate("id => window.acp[id].cancels", api), 1)
        r.eq("confirming stops", press(ask, 0), "已要求停止。")
        r.eq("second press is refused", press(ask, data=data), STALE)
        r.eq("one cancel is sent", page.evaluate("id => window.acp[id].cancels", api), 2)
        # 有些轉接器取消後仍回 end_turn。
        agent(api, "finish", "end_turn")
        r.eq("the stopped turn says so", wait_text("⏹ 已停止 · API"), q)
        text("Next turn")
        wait_text("⏳ 處理中", ask)
        text("/stop")
        ask = wait_text("要停止「API」", ask)
        data = at(ask)["buttons"][0]["data"]
        agent(api, "finish")
        wait_text("沒有停止任何工作", ask - 1)
        page.evaluate("id => window.runtime.sendAcpPrompt(id, 'another turn')", api)
        r.eq("an old stop button is refused", press(ask, data=data), STALE)
        r.eq("the newer turn keeps running", [page.evaluate("id => window.acp[id].cancels", api), view(api)["busy"]], [2, True])
        agent(api, "finish")

        # 5a. 取消長回合時，兩種轉接器回傳值都只能有一則停止通知。
        for reason in ["cancelled", "end_turn"]:
            n = count()
            text("Long work")
            job = wait_text("⏳ 處理中 · API", n)
            page.evaluate("window.advance(31000)")
            text("/stop")
            confirm = wait_text("要停止「API」", job)
            press(confirm, 0)
            n = count()
            agent(api, "finish", reason)
            wait_text("⏹ 已停止 · API", n)
            r.check(f"{reason}: the original result says stopped", at(job)["text"].startswith("⏹ 已停止 · API"))
            r.eq(f"{reason}: exactly one matching notice", [count() - n, at(n + 1)["text"]], [1, "⏹ 已停止 · API"])

        # 6. 看全文：分成多則，按鈕只能用一次。
        n = count()
        text("Write a lot")
        q = wait_text("⏳ 處理中", n)
        agent(api, "say", "HEAD " + "字" * 6000 + " TAIL")
        agent(api, "finish")
        wait_text("✅ 完成", q - 1)
        r.check("a long reply is clipped", len(at(q)["text"]) < 1000 and "TAIL" not in at(q)["text"])
        data = at(q)["buttons"][0]["data"]
        r.eq("a forged full-text index is refused", press(q, data=data[:-1] + "3"), STALE)
        r.eq("view full text", press(q, 0), "已送出全文")
        tail = wait_text("TAIL", q)
        r.check("the full text is numbered", "(2/2)" in at(tail)["text"] and "(1/2)" in at(tail - 1)["text"])
        r.eq("full text button works once", [press(q, data=data), at(q)["buttons"]], [STALE, []])

        # 7. 提問：按鈕、文字、輸入錯誤、多題表單。
        text("Ask me")
        q = wait_text("⏳ 處理中", tail)
        agent(api, "ask", "q1", form("Choose a plan", {"plan": PLAN}, ["plan"]))
        ask = wait_text("Choose a plan", q)
        r.check("options are listed in full", "1. Fast — Skip the tests\n2. Safe" in at(ask)["text"], at(ask)["text"])
        text("something else")
        again = wait_text("⚠️ 請按編號", ask)
        r.eq("wrong text is not queued as a request", view(api)["queued"], None)
        r.eq("the old question loses its buttons", at(ask)["buttons"], [])
        data = at(again)["buttons"][1]["data"]
        r.eq("an unoffered answer preserves the question", press(again, data=data[:-1] + "7"), STALE)
        press(again, 1)
        r.eq("answer by button", wait_answer(api, "q1"), {"action": "accept", "content": {"plan": "safe"}})
        r.eq("a used answer button is refused", press(again, data=data), STALE)
        page.wait_for_timeout(700)
        r.check("no duplicate 'answer on the computer' message", not any("請回到電腦上回答" in m["text"] for m in messages()[q:]))

        n = count()
        agent(api, "ask", "replicas", form("Replica count?", {"size": {"type": "string", "enum": ["3", "2", "1"]}}, ["size"]))
        numeric = wait_text("Replica count?", n)
        text("3")
        wait_text("這個數字也是其他選項的名稱", numeric)
        r.check("an ambiguous number does not submit", answer(api, "replicas") is None)
        text("#3")
        r.eq("explicit choice by number", wait_answer(api, "replicas")["content"], {"size": "1"})
        n = count()
        agent(api, "ask", "q2", form("Tell me more", {
            "plan": PLAN, "plan_custom": {"type": "string", "title": "Other"}, "name": NAME,
            "count": {"type": "integer", "title": "Count", "minimum": 1}, "ship": {"type": "boolean", "title": "Ship"},
        }, ["name", "ship"]))
        wait_text("第 1／4 題", n)
        text("my own plan")
        step = wait_text("第 2／4 題", n)
        text("too long name")
        step = wait_text("最多 5 個字元", step)
        # 回覆題目訊息就是回答那一題。
        text("Ann", reply_to=step)
        step = wait_text("第 3／4 題", step)
        press(step, 0)
        step = wait_text("第 4／4 題", step)
        r.eq("nothing is sent before the last answer", answer(api, "q2"), None)
        text("否")
        r.eq("the form is sent together", wait_answer(api, "q2"),
             {"action": "accept", "content": {"plan_custom": "my own plan", "name": "Ann", "ship": False}})
        done = wait_text("已把回答送給「API」", step)
        text("late", reply_to=step)
        wait_text("這個問題已經結束", done)
        r.eq("answers never became requests", [prompts(api)[-1], view(api)["queued"]], ["Ask me", None])

        # 7a. 電腦先回答、agent 撤回：按鈕移除，舊按鈕無效。
        for key, close in [
            ("q3", "(id) => { const [e] = window.runtime.getAcpView(id).elicitations; window.runtime.respondAcpElicitation(id, e, { action: 'decline' }); }"),
            ("q4", "(id) => window.acp[id].withdraw('q4')"),
        ]:
            n = count()
            agent(api, "ask", key, form("Which one?", {"plan": PLAN}))
            ask = wait_text("Which one?", n)
            data = at(ask)["buttons"][0]["data"]
            page.evaluate(close, api)
            wait_text("已處理", ask - 1)
            settled = answer(api, key)
            r.eq(f"{key}: closed elsewhere", [at(ask)["buttons"], press(ask, data=data), answer(api, key)], [[], STALE, settled])

        # 7b. 不能從手機回答：只通知，文字也不能變成需求。
        for name, properties, extra in [
            ("multi", {"a": {"type": "array", "title": "Areas", "items": {"type": "string", "enum": ["x"]}}}, {}),
            ("secret", {"a": {**NAME, "_meta": {"codex": {"isSecret": True}}}}, {}),
            ("secret number", {"a": {"type": "integer", "default": 1234, "_meta": {"codex": {"isSecret": True}}}}, {}),
            ("hidden", {"a": {"type": "string", "enum": ["sa\u200bfe", "safe"]}}, {}),
            ("url", {}, {"mode": "url", "elicitationId": "e1", "url": "https://example.com/login"}),
            ("bidi", {"a": {"type": "string", "enum": ["sa\u202efe", "safe"]}}, {}),
            ("async secret", {"a": {**NAME, "_meta": {"codex": {"isSecret": True}}}}, ASYNC),
            ("async multi", {"a": {"type": "array", "title": "Areas", "items": {"type": "string", "enum": ["x"]}}}, ASYNC),
            ("async url", {}, {"mode": "url", "elicitationId": "e2", "url": "https://example.com/login", **ASYNC}),
        ]:
            n = count()
            agent(api, "ask", name, form(f"Question {name}", properties, **extra))
            ask = wait_text("請回到電腦上回答", n)
            r.eq(f"{name}: no buttons", at(ask)["buttons"], [])
            r.eq(f"{name}: one message", count(), ask)
            text("hunter2")
            told = wait_text("只能在電腦上處理", ask)
            # 回覆提問，或回覆同一個終端的其他訊息，都不能變成需求。
            for reply_to in [ask, first]:
                text("hunter2", reply_to=reply_to)
                told = wait_text("只能在電腦上處理", told)
            r.eq(f"{name}: text is not sent", view(api)["queued"], None)
            page.evaluate("id => { const [e] = window.runtime.getAcpView(id).elicitations; window.runtime.respondAcpElicitation(id, e, { action: 'cancel' }); }", api)
            wait_text("已處理", ask - 1)
            m = count()
            text("hunter2", reply_to=ask)
            wait_text("這個問題已經結束", m)
            r.eq(f"{name}: a late reply is not sent", view(api)["queued"], None)
        r.check("a typed secret is stored nowhere", not page.evaluate("""id => JSON.stringify([
            window.acp[id].prompts, window.runtime.getAcpView(id), window.audits(), window.tg.messages]).includes('hunter2')""", api))

        # 7c. 不阻塞回合的提問（Codex）：一樣可以回答，也不會重複通知。
        n = count()
        agent(api, "ask", "async", form("Which environment?", {"name": NAME}, _meta={"codex": {"delivery": "async"}}))
        ask = wait_text("Which environment?", n)
        r.eq("an async question sends one message", count(), n + 1)
        text("prod")
        r.eq("async answer", wait_answer(api, "async"), {"action": "accept", "content": {"name": "prod"}})

        # 7d. 下一題還沒送達時輸入的文字不是答案；送達前就輸入的也一樣。
        n = count()
        agent(api, "ask", "late", form("Two parts", {"name": NAME, "city": {"type": "string", "title": "City"}}, ["name", "city"]))
        step = wait_text("第 1／2 題", n)
        hold_sends()
        text("Ann")
        page.wait_for_function("i => window.tg.messages[i].text.includes('已記下')", arg=step - 1)
        text("too soon")
        r.eq("text before the next question arrives is not an answer", [answer(api, "late"), view(api)["queued"]], [None, None])
        release_sends()
        told = wait_text("你輸入時它還沒送達", step)
        step = wait_text("第 2／2 題", step)
        text("typed earlier", message_id=step - 1)
        wait_text("你輸入時它還沒送達", told)
        r.eq("text older than the question is not an answer", answer(api, "late"), None)
        text("Taipei")
        r.eq("the question stays open", wait_answer(api, "late"), {"action": "accept", "content": {"name": "Ann", "city": "Taipei"}})

        # 7e. 第一題還沒送達時輸入：不送出，也不變成需求。
        n = count()
        hold_sends()
        agent(api, "ask", "new", form("Brand new?", {"name": NAME}))
        text("unrelated")
        release_sends()
        ask = wait_text("Brand new?", n)
        wait_text("你輸入時它還沒送達", ask)
        r.eq("text before a new question arrives is not used", [answer(api, "new"), view(api)["queued"]], [None, None])
        text("Ann", reply_to=ask)
        r.eq("a reply still answers", wait_answer(api, "new"), {"action": "accept", "content": {"name": "Ann"}})

        # 7e2. 手機完成最後一題，結束狀態尚未送達或後續文字延遲抵達都不可排入需求。
        for via in ["button", "text"]:
            key = "final-" + via
            n = count()
            agent(api, "ask", key, form(key, {"flag": {"type": "boolean"}}, ["flag"]))
            ask = wait_text(key, n)
            page.evaluate("window.advance(2000)")
            phone(phase="offline")
            if via == "button":
                press(ask, 0)
            else:
                text("是")
            r.eq(f"{via}: first answer accepted", wait_answer(api, key)["content"], {"flag": True})
            text("否")
            r.check(f"{via}: nothing queued before closing edit", view(api)["queued"] is None)
            phone(phase="online")
            page.wait_for_function("i => window.tg.messages[i].text.includes('已記下')", arg=ask - 1)
            told = wait_text("這個問題已經結束", ask)
            text("否", age=1000)
            wait_text("這個問題已經結束", told)
            r.check(f"{via}: delayed answer never becomes a request", view(api)["queued"] is None and prompts(api)[-1] == "Ask me")

        # 7f. 問題已在電腦上結束，但手機還沒顯示：文字可能是答案，不能變成需求。
        n = count()
        agent(api, "ask", "race", form("Password?", {"a": {**NAME, "_meta": {"codex": {"isSecret": True}}}}))
        ask = wait_text("Password?", n)
        phone(phase="offline")
        agent(api, "withdraw", "race")
        text("hunter3")
        phone(phase="online")
        wait_text("這個問題已經結束", ask)
        wait_text("已處理", ask - 1)
        text("hunter3", age=5000)
        page.wait_for_function("n => window.tg.messages.slice(n).filter((m) => m.text.includes('這個問題已經結束')).length === 2", arg=ask)
        r.eq("text typed before the closing is shown is not sent", view(api)["queued"], None)

        # 7g. 在瀏覽器內產生測試輸入，失敗時也只回報布林值，不印出輸入或訊息。
        def delayed_secret(sid, key, targets):
            n = count()
            agent(sid, "ask", key, form("Private field?", {"a": {**NAME, "_meta": {"codex": {"isSecret": True}}}}, **ASYNC))
            ask = wait_text("Private field?", n)
            page.evaluate("window.advance(2000)")
            agent(sid, "withdraw", key)
            wait_text("已處理", ask - 1)
            private_input(key, targets)

        def private_input(key, targets, active=False):
            next_id[0] += 1
            safe = page.evaluate("""async ([messageId, ids, active]) => {
              const value = crypto.randomUUID();
              const start = window.tg.messages.length;
              window.emitTauri('telegram://update', {kind: 'text', messageId, text: value, sentAt: Date.now() - (active ? 0 : 1000)});
              await new Promise(resolve => setTimeout(resolve, 100));
              return window.tg.messages.slice(start).some(m => m.text.includes(active ? '有問題只能在電腦上回答' : '這個問題已經結束')) &&
                !JSON.stringify([window.tg.messages, window.audits(), ...ids.map(id =>
                  [window.acp[id].prompts, window.acp[id].answers, window.runtime.getAcpView(id)])]).includes(value);
            }""", [next_id[0], targets, active])
            if not r.check(f"{key}: delayed text is refused without disclosure", safe):
                raise AssertionError("delayed text was not safely refused")

        agent(api, "ask", "ordinary", form("Ordinary question?", {"name": {"type": "string"}}))
        ordinary = wait_text("Ordinary question?")
        delayed_secret(api, "same-session", [api])
        r.check("the ordinary question stays open", answer(api, "ordinary") is None)
        text("Amy", reply_to=ordinary)
        r.check("an explicit reply still works", wait_answer(api, "ordinary")["action"] == "accept")

        # 7h. 上一題仍在編輯時撤回尚未送出的下一題或重問。
        for key, value in [("next-step", "Amy"), ("invalid-step", "too-long")]:
            agent(api, "ask", key, form(key, {"a": NAME, "b": NAME}, ["a", "b"]))
            step = wait_text(key)
            page.evaluate("() => { window.tg.holdEdit = new Promise(r => window.releaseEdit = r); }")
            text(value, reply_to=step)
            agent(api, "withdraw", key)
            text("sample")
            r.check(f"{key}: withdrawal keeps the previous step protected", view(api)["queued"] is None)
            page.evaluate("() => { window.tg.holdEdit = null; window.releaseEdit(); }")
            wait_text("這個問題已經結束", step)
            private_input(key, [api])

        # 7i. 接受後遺失回應，分別在等待重試、重試成功及仍在傳送時撤回。
        for mode in ["backoff", "duplicate", "inflight"]:
            key = "uncertain-" + mode
            if mode == "inflight":
                page.evaluate("() => { window.tg.loseNext = new Promise(r => window.lose = r); }")
            else:
                page.evaluate("() => { window.tg.loseNext = Promise.resolve(); }")
            agent(api, "ask", key, form(key, {"a": {**NAME, "_meta": {"codex": {"isSecret": True}}}}, **ASYNC))
            original = wait_text(key)
            if mode == "duplicate":
                phone(phase="offline")
                phone(phase="online")
                wait_text(key, original)
            hold_sends()
            agent(api, "withdraw", key)
            if mode == "inflight":
                page.evaluate("window.lose()")
            page.wait_for_timeout(50)
            text("sample")
            r.check(f"{mode}: blocks input while notice is pending", view(api)["queued"] is None)
            release_sends()
            notice = wait_text("先前的題目已關閉", original)
            r.check(f"{mode}: closure omits question and session", key not in at(notice)["text"] and "API" not in at(notice)["text"])
            wait_text("這個問題已經結束", notice)
            private_input(key, [api])
            page.evaluate("window.advance(2000)")
            before = len(messages())
            text("sample", message_id=notice - 1)
            wait_text("這個問題已經結束", before)
            r.check(f"{mode}: message order protects delayed input despite clock skew", view(api)["queued"] is None)

        # 7j. 結束通知被拒絕，下一次文字只觸發通知重送。確認送達後恢復直接作答。
        page.evaluate("() => { window.tg.loseNext = Promise.resolve(); }")
        agent(api, "ask", "reject", form("Rejected notice?", {"a": NAME}, **ASYNC))
        original = wait_text("Rejected notice?")
        page.evaluate("window.tg.rejectNext = true")
        agent(api, "withdraw", "reject")
        page.wait_for_function("!window.tg.rejectNext")
        text("sample")
        notice = wait_text("先前的題目已關閉", original)
        r.check("rejected closure cannot release direct input", view(api)["queued"] is None)
        agent(api, "ask", "fresh", form("Fresh answer?", {"a": NAME}, ["a"], **ASYNC))
        wait_text("Fresh answer?", notice)
        text("Amy")
        r.eq("fresh direct answer after confirmed closure", wait_answer(api, "fresh")["content"], {"a": "Amy"})

        # 8. 對話回合中的審批：沿用核准一次／拒絕。
        n = count()
        agent(api, "approve", "p1", "npm test")
        page.wait_for_function("n => window.tg.messages[n]?.buttons.length === 2", arg=n)
        r.eq("approval works during a chat turn", press(n + 1, 0), "已送出核准")
        r.eq("allow_once is chosen", wait_answer(api, "p1"), {"outcome": {"outcome": "selected", "optionId": "permit"}})
        # 8a. 開啟自動核准後，審批按鈕立即失效；關閉後才重新提供。
        n = count()
        agent(api, "approve", "p2", "npm publish")
        page.wait_for_function("n => window.tg.messages[n]?.buttons.length === 2", arg=n)
        data = at(n + 1)["buttons"][0]["data"]
        page.evaluate("id => window.auto(id, true)", api)
        r.eq("an approval button is refused under auto-approve", [press(n + 1, data=data), answer(api, "p2")], [STALE, None])
        wait_text("開著自動核准", n)
        r.eq("the approval buttons are removed", at(n + 1)["buttons"], [])
        page.evaluate("id => window.auto(id, false)", api)
        page.wait_for_function("n => window.tg.messages[n].buttons.length === 2", arg=n)
        press(n + 1, 1)
        r.eq("rejecting works again", wait_answer(api, "p2"), {"outcome": {"outcome": "selected", "optionId": "deny"}})
        agent(api, "say", "Approved work")
        agent(api, "finish")
        r.eq("the original request gets the result", wait_text("Approved work"), q)

        # 9. 過期的文字、開著自動核准、未確認帳號：說明，不執行。
        before = prompts(api)
        n = count()
        text("too old", age=121_000)
        wait_text("超過 2 分鐘", n)
        page.evaluate("id => window.auto(id, true)", api)
        text("unattended")
        wait_text("開著自動核准", n)
        page.evaluate("id => window.auto(id, false)", api)
        page.evaluate("id => window.runtime.sendAcpPrompt(id, 'computer')", api)
        text("queued, then auto")
        q = wait_text("🕒 已排入佇列", n)
        page.evaluate("id => window.auto(id, true)", api)
        r.eq("auto-approve removes the queued request", wait_text("開著自動核准", q - 1), q)
        r.eq("the queue is empty", view(api)["queued"], None)
        page.evaluate("id => window.auto(id, false)", api)
        agent(api, "finish")
        phone(operatorConfirmed=False)
        n = count()
        text("not confirmed")
        wait_text("確認這個 Telegram 帳號", n)
        phone(operatorConfirmed=True)
        r.eq("none of them is sent", prompts(api), [*before, "computer"])

        # 10. 多個對象：選一次後沿用，/use 可切換，回覆則送到該則訊息的終端。
        web = new_acp("Web")
        n = count()
        text("/stop")
        wait_text("要停止哪個終端", n)
        n = count()
        text("older text")
        old = wait_text("選擇後會送出", n)
        text("newer text")
        pick = wait_text("更早那則", old)
        r.eq("the older list loses its buttons", at(old)["buttons"], [])
        r.check("the list shows only folder names", "2. Web · web" in at(pick)["text"] and "secret" not in at(pick)["text"], at(pick)["text"])
        r.eq("nothing is sent before choosing", prompts(web), [])
        data = at(pick)["buttons"][1]["data"]
        press(pick, 1)
        web_message = wait_text("⏳ 處理中 · Web", pick)
        r.eq("only the newer text is sent", prompts(web), ["newer text"])
        r.eq("a choice works once", press(pick, data=data), STALE)
        agent(web, "say", "Web result")
        agent(web, "finish")
        wait_text("Web result", web_message - 1)
        text("again")
        m = wait_text("⏳ 處理中 · Web", web_message)
        r.eq("the choice is remembered", prompts(web)[-1], "again")
        agent(web, "finish")
        text("/use")
        pick = wait_text("要和哪個終端對話", m)
        press(pick, 0)
        text("to api")
        m = wait_text("⏳ 處理中 · API", pick)
        agent(api, "finish")
        text("/use 2")
        m = wait_text("已選擇「Web」", m)
        text("reply to api", reply_to=first)
        m = wait_text("⏳ 處理中 · API", m)
        r.eq("a reply goes to that message's session", prompts(api)[-2:], ["to api", "reply to api"])
        agent(api, "finish")
        text("reply to unknown", reply_to=4242)
        m = wait_text("找不到這則訊息所屬的終端", m)

        # 10a. 等待選擇的文字過期：不送出。
        page.evaluate("id => window.access(id, 'notify')", web)
        page.evaluate("id => window.access(id, 'chat')", web)
        text("expires")
        pick = wait_text("選擇後會送出", m)
        page.evaluate("window.advance(121000)")
        press(pick, 1)
        m = wait_text("超過 2 分鐘", pick)
        r.check("an expired pending text is not sent", "expires" not in prompts(web))

        # 10b. 回覆的終端已不能對話：說明，不改送別處。
        page.evaluate("id => window.access(id, 'notify')", api)
        api_prompts, web_prompts = prompts(api), prompts(web)
        text("wrong place", reply_to=first)
        m = wait_text("已不能從手機對話", m)
        r.eq("no fallback to another session", [prompts(api), prompts(web)], [api_prompts, web_prompts])
        r.check("delivered results stay readable", "Login is fixed." in at(first)["text"])
        page.evaluate("id => window.access(id, 'chat')", api)

        # 10c. 兩個終端都在提問：不猜，要求回覆特定題目。
        page.evaluate("id => window.access(id, 'notify')", web)
        page.evaluate("id => window.access(id, 'chat')", web)
        for sid, key in [(api, "qa"), (web, "qb")]:
            page.evaluate("id => window.runtime.sendAcpPrompt(id, 'computer')", sid)
            agent(sid, "ask", key, form(f"Name {key}?", {"name": NAME}))
        qa, qb = wait_text("Name qa?", m), wait_text("Name qb?", m)
        text("Bob")
        wait_text("好幾個問題", qb)
        r.eq("no question is guessed", [answer(api, "qa"), answer(web, "qb")], [None, None])
        text("Bob", reply_to=qa)
        r.eq("a reply answers that question", wait_answer(api, "qa"), {"action": "accept", "content": {"name": "Bob"}})
        r.eq("the other question is untouched", answer(web, "qb"), None)
        text("Eve")
        r.eq("the only open question takes plain text", wait_answer(web, "qb"), {"action": "accept", "content": {"name": "Eve"}})
        agent(api, "finish")
        agent(web, "finish")

        # 10d. 可用終端曾改變，先取得新清單再選 API。
        n = count()
        text("/use")
        n = wait_text("要和哪個終端對話", n)
        text("/use 1")
        m = wait_text("已選擇「API」", n)
        page.evaluate("id => window.runtime.sendAcpPrompt(id, 'computer')", web)
        agent(web, "ask", "qc", form("Name qc?", {"name": NAME}))
        qc = wait_text("Name qc?", m)
        api_prompts, web_prompts = prompts(api), prompts(web)
        text("Zed")
        explain = wait_text("因為「Web」正在等你回答問題", qc)
        r.check("the chosen session is named too", "要送新需求給「API」" in at(explain)["text"], at(explain)["text"])
        r.eq("a question elsewhere: nothing is sent anywhere",
             [answer(web, "qc"), prompts(api), prompts(web), view(api)["queued"], view(web)["queued"]],
             [None, api_prompts, web_prompts, None, None])
        for reply_to, value in [(first, "request for api"), (explain, "via the explanation")]:
            text(value, reply_to=reply_to)
            m = wait_text("⏳ 處理中 · API", m)
            r.eq(f"{value}: goes to the chosen session", [prompts(api)[-1], answer(web, "qc")], [value, None])
            agent(api, "finish")
        text("Zed", reply_to=qc)
        r.eq("a reply to the question answers it", wait_answer(web, "qc"), {"action": "accept", "content": {"name": "Zed"}})
        agent(web, "finish")

        # 已選 API，Web 關閉密碼題後才到的答案不能送到 API。
        before = len(prompts(api))
        delayed_secret(web, "other-session", [api, web])
        r.check("no request reaches the selected session", len(prompts(api)) == before and view(api)["queued"] is None)

        # 10d2. 提問已送達或還在傳送時撤權、關閉終端，延遲輸入都不能跑到 API。
        for action in ["downgrade", "close", "in-flight"]:
            sid = new_acp("Private")
            n = count()
            if action == "in-flight":
                hold_sends()
                calls = page.evaluate("window.tg.calls.length")
            agent(sid, "ask", action, form("Private test?", {"a": {**NAME, "_meta": {"codex": {"isSecret": True}}}}, **ASYNC))
            if action == "in-flight":
                page.wait_for_function("n => window.tg.calls.slice(n).includes('send')", arg=calls)
            else:
                wait_text("Private test?", n)
            page.evaluate("window.advance(2000)")
            if action == "close":
                page.evaluate("id => window.closePane(id)", sid)
            elif action == "downgrade":
                phone(phase="offline")
                page.evaluate("id => window.access(id, 'notify')", sid)
                phone(phase="online")
            else:
                page.evaluate("id => window.access(id, undefined)", sid)
                release_sends()
            page.wait_for_function("n => /已關閉手機操作|已處理/.test(window.tg.messages[n]?.text)", arg=n)
            private_input(action, [api, web])
            if action != "close":
                page.evaluate("id => window.closePane(id)", sid)

        # 10d3. 只通知的非同步提問與可操作的 PTY 提問也必須保護直接輸入。
        for kind in ["notify", "pty"]:
            sid = new_acp("Notify", "notify") if kind == "notify" else page.evaluate("window.newPty()")
            n = count()
            if kind == "pty":
                page.evaluate("id => { window.ptyQuestion(id, 'Computer test?'); window.access(id, 'operate'); }", sid)
            else:
                agent(sid, "ask", "notify", form("Computer test?", {"a": NAME}, **ASYNC))
            question = wait_text("Computer test?", n)
            private_input(kind, [api, web], active=True)
            hint = wait_text("有問題只能在電腦上回答", question)
            r.check("the refusal identifies the destination and how to switch", "API" in at(hint)["text"] and "/use" in at(hint)["text"])
            text("intentional", reply_to=hint)
            wait_text("⏳ 處理中 · API", question)
            r.check("an explicit reply still reaches API", prompts(api)[-1] == "intentional")
            key = "mixed-" + kind
            agent(api, "ask", key, form(key, {"a": NAME}, ["a"], **ASYNC))
            mobile = wait_text(key)
            text("prod")
            guide = wait_text("請直接回覆可作答的那則題目", mobile)
            text("prod", reply_to=guide)
            wait_text("找不到這則訊息所屬的終端", guide)
            r.check(f"{kind}: mixed guidance cannot receive a request", view(api)["queued"] is None and answer(api, key) is None)
            text("prod", reply_to=mobile)
            r.eq(f"{kind}: explicit reply answers the mobile question", wait_answer(api, key)["content"], {"a": "prod"})
            agent(api, "finish")
            page.evaluate("window.advance(2000)")
            if kind == "pty":
                page.evaluate("id => window.ptyQuestion(id)", sid)
            else:
                agent(sid, "withdraw", "notify")
            page.wait_for_function("i => window.tg.messages[i].text.endsWith('已處理')", arg=question - 1)
            private_input(kind + "-closed", [api, web])
            page.evaluate("id => window.closePane(id)", sid)

        # 10d3b. 撤權後即使立刻改名並重新授權，也不能補送含舊名稱的跨終端說明。
        sid = new_acp("FormerSession", "notify")
        agent(sid, "ask", "old-name", form("Old name?", {"a": NAME}, **ASYNC))
        n = wait_text("Old name?")
        hold_sends()
        text("/help")
        text("sample")
        page.evaluate("id => { window.access(id, undefined); window.rename(id, 'Renamed'); }", sid)
        agent(sid, "withdraw", "old-name")
        page.evaluate("id => window.access(id, 'notify')", sid)
        release_sends()
        text("sample", reply_to=999999)
        wait_text("找不到這則訊息所屬的終端", n)
        r.check("regrant cannot revive deferred mentions", not any("FormerSession" in m["text"] for m in messages()[n:]))
        page.evaluate("id => window.closePane(id)", sid)

        # 10e. 等著選擇終端的文字：/stop 只問要不要停止，不會把它送出。
        def forget_choice() -> int:
            """讓目前的對象失效，之後的文字要重新選擇終端。"""
            for sid in [api, web]:
                page.evaluate("id => window.access(id, 'notify')", sid)
                page.evaluate("id => window.access(id, 'chat')", sid)
            return count()

        # 10d4. 實際送出 OSC 9 通知，沒有 waiting 狀態也要攔截到該回合結束。
        n = forget_choice()
        osc = page.evaluate("window.newPty()")
        page.wait_for_function("id => window.__ptySpawned.includes(id)", arg=osc)
        page.evaluate("id => window.access(id, 'notify')", osc)

        def osc9(value):
            page.evaluate("([id, value]) => window.__ptyEmit(id, value)", [osc, "\x1b]9;" + value + "\x07"])

        osc9("Question: Synthetic field?")
        notice = wait_text("Synthetic field?", n)
        r.check("OSC 9 does not enter waiting", page.evaluate("""async id =>
          (await import('/src/store/sessions.ts')).useSessionStore.getState().sessions.find(s => s.id === id).agentState !== 'waiting'""", osc))
        private_input("osc9", [api, web], active=True)
        hint = wait_text("有問題只能在電腦上回答", notice)
        r.check("the unselected hint names the source and explains /use", all(part in at(hint)["text"] for part in ["Codex", "/use", "已選擇"]))
        text("/use")
        pick = wait_text("要和哪個終端對話", hint)
        press(pick, 0)
        selected = wait_text("已選擇「API」", pick)
        text("via selection", reply_to=selected)
        explicit = wait_text("⏳ 處理中 · API", selected)
        agent(api, "finish")
        private_input("osc9-selected", [api, web], active=True)
        hint = wait_text("有問題只能在電腦上回答", explicit)
        text("via OSC hint", reply_to=hint)
        wait_text("⏳ 處理中 · API", hint)
        agent(api, "finish")
        page.evaluate("window.advance(2000)")
        osc9("Agent turn complete")
        page.wait_for_function("i => window.tg.messages[i].text.endsWith('已處理')", arg=notice - 1)
        private_input("osc9-closed", [api, web])
        n = count()
        text("after OSC")
        wait_text("⏳ 處理中 · API", n)
        r.check("plain text resumes after OSC completion", prompts(api)[-1] == "after OSC")
        agent(api, "finish")
        page.evaluate("id => window.closePane(id)", osc)

        m = forget_choice()
        page.evaluate("id => window.runtime.sendAcpPrompt(id, 'computer')", api)
        cancels = page.evaluate("id => window.acp[id].cancels", api)
        text("pending before stop")
        old = wait_text("選擇後會送出", m)
        text("/stop")
        pick = wait_text("要停止哪個終端", old)
        r.check("/stop says the pending text is not sent", "剛才輸入的文字沒有送出" in at(pick)["text"], at(pick)["text"])
        r.eq("/stop replaces the older list", at(old)["buttons"], [])
        press(pick, 0)
        ask = wait_text("要停止「API」", pick)
        r.eq("choosing a session to stop sends nothing", [prompts(api)[-1], view(api)["queued"]], ["computer", None])
        press(ask, 0)
        r.eq("the stop button still works", page.evaluate("id => window.acp[id].cancels", api), cancels + 1)
        agent(api, "finish", "cancelled")

        # 10e2. 停止清單送出後換了回合：選擇時拒絕。
        m = forget_choice()
        page.evaluate("id => window.runtime.sendAcpPrompt(id, 'turn one')", api)
        text("/stop")
        pick = wait_text("要停止哪個終端", m)
        agent(api, "finish")
        page.evaluate("window.advance(1000)")
        page.evaluate("id => window.runtime.sendAcpPrompt(id, 'turn two')", api)
        press(pick, 0)
        wait_text("沒有停止任何工作", pick)
        r.eq("a turn started after the list is not stopped",
             [page.evaluate("id => window.acp[id].cancels", api), view(api)["busy"], any("要停止「API」" in x["text"] for x in messages()[pick:])],
             [cancels + 1, True, False])
        agent(api, "finish")

        # 10e3. `/use 編號` 只認目前的清單：回覆舊清單、未知訊息，或清單送達前輸入的都不算。
        m = forget_choice()
        text("first pending")
        old = wait_text("選擇後會送出", m)
        text("second pending")
        pick = wait_text("更早那則", old)
        before = [prompts(api), prompts(web)]
        bogus = at(pick)["buttons"][0]["data"][:-1] + "42"
        r.eq("unoffered callback preserves the pending text", press(pick, data=bogus), STALE)
        for name, args in [("old list", {"reply_to": old}), ("unknown message", {"reply_to": 4242}), ("typed before the list", {"message_id": pick - 1})]:
            m = count()
            text("/use 1", **args)
            wait_text("這不是目前的清單", m)
            r.eq(f"/use from {name}: nothing is sent", [prompts(api), prompts(web)], before)
        text("/use 1", reply_to=pick)
        wait_text("⏳ 處理中 · API", pick)
        r.eq("/use on the current list sends the pending text", prompts(api)[-1], "second pending")
        agent(api, "finish")

        # 10f. 可選的終端改變：舊清單失效，等待中的文字不會之後又被送出。
        m = forget_choice()
        text("pending before change")
        pick = wait_text("選擇後會送出", m)
        data = at(pick)["buttons"][0]["data"]
        page.evaluate("id => window.access(id, 'notify')", web)
        wait_text("剛才輸入的文字沒有送出", pick)
        wait_text("這份清單不能再用", pick - 1)
        r.eq("the old list has no names or buttons", ["Web" in at(pick)["text"], at(pick)["buttons"]], [False, []])
        r.eq("the old list is refused", press(pick, data=data), STALE)
        text("/use 1")
        wait_text("沒有這個編號", pick)
        text("fresh")
        wait_text("⏳ 處理中 · API", pick)
        r.eq("only the new text is sent", [prompts(api)[-1], "pending before change" in prompts(api)], ["fresh", False])
        agent(api, "finish")

        # 10g. 直接回覆某個終端的新需求會取消更早的文字。
        m = forget_choice()
        text("pending before reply")
        pick = wait_text("選擇後會送出", m)
        data = at(pick)["buttons"][1]["data"]
        text("direct", reply_to=first)
        wait_text("還在等你選擇終端的文字已取消", pick)
        wait_text("⏳ 處理中 · API", pick)
        r.eq("the older pending text cannot be sent", [press(pick, data=data), "pending before reply" in prompts(web)], [STALE, False])
        agent(api, "finish")

        # 10h. 清單還沒送達就關閉權限：重連後不能帶出名稱與資料夾。
        m = forget_choice()
        phone(phase="offline")
        text("/use")
        page.evaluate("id => window.access(id, 'notify')", web)
        phone(phase="online")
        count()
        r.check("an undelivered list never names a withdrawn session", not any("Web" in x["text"] for x in messages()[m:]), messages()[m:])
        page.evaluate("id => window.access(id, 'chat')", web)

        # 10i. 全文逐則送出：第一則還在送時關閉權限，其餘都不送。
        n = count()
        text("Write even more", reply_to=first)
        q = wait_text("⏳ 處理中 · API", n)
        agent(api, "say", "長" * 15000)
        agent(api, "finish")
        wait_text("✅ 完成", q - 1)
        n = count()
        hold_sends()
        press(q, 0)
        page.wait_for_timeout(100)
        page.evaluate("id => window.access(id, 'notify')", api)
        release_sends()
        wait_text("(1/", n)
        r.eq("the remaining parts are not sent", count(), n + 1)

        # 10j. 最後一個「對話」終端也關閉：回覆舊訊息要說明沒有送出。
        page.evaluate("id => window.access(id, 'notify')", web)
        for reply_to, reason in [(first, "已不能從手機對話"), (4242, "找不到這則訊息所屬的終端")]:
            n = count()
            before = [prompts(api), prompts(web)]
            text("too late", reply_to=reply_to)
            m = wait_text(reason, n)
            r.check(f"{reason}: says the text was not sent", "文字沒有送出" in at(m)["text"], at(m)["text"])
            r.eq(f"{reason}: nothing is sent", [prompts(api), prompts(web)], before)
        for sid in [api, web]:
            page.evaluate("id => window.access(id, 'chat')", sid)

        # 11. 斷線期間完成：恢復後同一則訊息直接變成結果；離線才送出的只送結果。
        n = count()
        text("offline work", reply_to=first)
        q = wait_text("⏳ 處理中 · API", n)
        phone(phase="offline")
        agent(api, "say", "Offline result")
        agent(api, "finish")
        page.wait_for_timeout(200)
        r.check("nothing changes while offline", "處理中" in at(q)["text"])
        phone(phase="online")
        r.eq("the final result arrives after reconnecting", wait_text("Offline result"), q)

        # 12. 執行途中關閉權限：不再送出內容，排隊中的需求也收回。
        n = count()
        text("leaky work", reply_to=first)
        q = wait_text("⏳ 處理中 · API", n)
        text("leaky queue", reply_to=first)
        queued = wait_text("🕒 已排入佇列", q)
        agent(api, "ask", "leak", form("LEAK question", {"plan": PLAN}))
        ask = wait_text("LEAK question", queued)
        data = at(ask)["buttons"][0]["data"]
        page.evaluate("id => window.access(id, undefined)", api)
        for message_id in [q, queued, ask]:
            wait_text("這個終端已關閉手機操作", message_id - 1)
        n = count()
        r.eq("a question button is refused", [press(ask, data=data), answer(api, "leak")], [STALE, None])
        r.eq("the queued request is withdrawn", view(api)["queued"], None)
        agent(api, "say", "LEAKED result")
        agent(api, "finish")
        r.eq("nothing is sent afterwards", count(), n)
        r.check("no content leaks", not any("LEAKED" in m["text"] or "LEAK question" in m["text"] for m in messages()))
        r.check("the queued request never runs", "leaky queue" not in prompts(api))

        # 12a. 先前的對象已關閉，只剩別的終端：先問，不默默改送。之後離線完成才關閉權限：重連也不送出結果。
        web_prompts = prompts(web)
        text("secret work")
        pick = wait_text("選擇後會送出", n)
        r.eq("text is not redirected to the remaining session", prompts(web), web_prompts)
        press(pick, 0)
        q = wait_text("⏳ 處理中 · Web", n)
        phone(phase="offline")
        agent(web, "say", "LEAKED offline")
        agent(web, "finish")
        page.evaluate("id => window.access(id, 'notify')", web)
        phone(phase="online")
        r.eq("offline result is withdrawn", wait_text("這個終端已關閉手機操作", q - 1), q)
        r.check("offline content never leaks", not any("LEAKED" in m["text"] for m in messages()))
        page.evaluate("id => window.access(id, 'chat')", web)

        # 13. 轉接器結束：回合標成中斷，排隊的說明沒有送出，之後的文字不代為啟動。
        n = count()
        text("dies")
        q = wait_text("⏳ 處理中 · Web", n)
        text("never sent")
        queued = wait_text("🕒 已排入佇列", q)
        agent(web, "exit")
        wait_text("工作被中斷 · Web\n\n", q - 1)
        r.check("the request itself is marked", "中斷" in at(q)["text"], at(q)["text"])
        wait_text("沒有送出：agent 已結束", queued - 1)
        text("after exit")
        wait_text("尚未啟動或已結束", queued)
        r.eq("nothing is started from the phone", view(web)["phase"], "exited")

        # 14. 稽核紀錄不含內容。
        audits = page.evaluate("window.audits()")
        r.eq("audit entries", sorted(set(audits)), sorted([
            "從手機送出需求給 API", "從手機送出需求給 Web", "從手機回答了 API 的提問", "從手機回答了 Web 的提問",
            "從手機停止了 API", "從手機核准了 API", "從手機拒絕了 API"]))

        # 15. 換配對帳號：舊訊息的歸屬不沿用。
        phone(paired={"id": 2, "name": "New", "username": None})
        page.evaluate("id => window.access(id, 'chat')", web)
        n = count()
        text("old thread", reply_to=web_message)
        wait_text("找不到這則訊息所屬的終端", n)

        # 16. 用新配對測試分頁。
        page.evaluate("id => window.access(id, undefined)", web)
        check_pagination()
        check_page_errors()

        ctx.close()
        browser.close()
    return r.report("phone chat (Telegram)")


if __name__ == "__main__":
    sys.exit(main())
