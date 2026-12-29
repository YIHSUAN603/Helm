"""helm-ctl 的 keys / read / wait --output / wait --children --since 接線。

重點是終端機輸出那一段：游標與文字比對靠真正的 xterm 緩衝區，node 測試載不進來。
PTY 用替身，直接餵位元組（清畫面的序列取自 ConPTY 實際輸出）。
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from harness import Results, boot, dev_server, fresh_page
from playwright.sync_api import sync_playwright
from test_ctl import CTL, PATHS, PTY

PTY_WITH_OUTPUT = PTY + """
window.__ptyOutput = (id, bytes) => outputs.get(id)(new Uint8Array(bytes));
"""
CLEAR = "\x1b[1;1H\x1b[H\x1b[2J\x1b[3J"


def serve(body):
    return lambda route: route.fulfill(body=body, content_type="text/javascript")


def main():
    r = Results()
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        ctx, page = fresh_page(browser)
        for path, body in (("pty", PTY_WITH_OUTPUT), ("ctl", CTL), ("paths", PATHS)):
            page.route(f"**/src/ipc/{path}.ts", serve(body))
        boot(page)
        page.wait_for_function("window.__ctlListening === true && window.__ptySpawned?.length >= 1")
        sid = page.evaluate("window.__ptySpawned[0]")

        def send(cmd, args, caller=None):
            return page.evaluate("([c, cmd, args]) => window.__ctlSend(c, cmd, args)", [caller or sid, cmd, args])

        def reply(req_id):
            page.wait_for_function("id => window.__ctlReplies[id] !== undefined", arg=req_id, timeout=6000)
            return page.evaluate("id => window.__ctlReplies[id]", req_id)

        def call(cmd, args, caller=None):
            return reply(send(cmd, args, caller))

        def pending(req_id):
            return page.evaluate("id => window.__ctlReplies[id] === undefined", req_id)

        def code(resp):
            return None if resp.get("ok") else resp["error"]["code"]

        def settings(**values):
            page.evaluate("async v => (await import('/src/store/settings.ts')).useSettingsStore.setState(v)", values)

        def state(target, value):
            page.evaluate(
                "async ([id, st]) => (await import('/src/store/sessions.ts')).useSessionStore.getState()"
                ".setAgentState(id, st, st === 'waiting' ? 'Bash: x' : undefined)", [target, value])

        def output(target, data):
            page.evaluate("([id, b]) => window.__ptyOutput(id, b)",
                          [target, list(data if isinstance(data, bytes) else data.encode())])

        def wait_out(text, poll=300, caller=None, **kw):
            return call("wait", {"target": "dev", "output": text, "pollMs": poll, **kw}, caller)

        def matched(resp):
            return resp["result"]["matched"] if resp.get("ok") else resp["error"]["code"]

        settings(ctlAllowControl=True)
        made = call("new", {"name": "dev", "shared": True, "command": "run"})["result"]
        dev = made["id"]
        r.eq("new returns a cursor at the very beginning", made["outputCursor"], 0)
        page.wait_for_function("id => window.__ptySpawned.includes(id)", arg=dev)
        page.wait_for_function("id => window.__ptyWrites.some(w => w.id === id)", arg=dev)

        # 1. 權限
        r.eq("read is off by default", code(call("read", {"target": "dev"})), "disabled")
        settings(ctlAllowRead=True)
        other = call("new", {"name": "other"})["result"]["id"]
        r.eq("another session can read a shared one", code(call("read", {"target": "dev"}, other)), None)
        r.eq("but not a sibling that is not shared", code(call("read", {"target": "other"}, dev)), "not_descendant")
        r.eq("nor the user's own terminal", code(call("read", {"target": sid}, other)), "not_descendant")

        # 2. 從 0 開始：等待前就出現的也算；中文被切在兩次讀取之間；空格以游標移動代替
        raw = "前後端啟動完成\r\n".encode()
        output(dev, raw[:4])
        output(dev, raw[4:])
        output(dev, "h\x1b[1C-\x1b[1C顯示此說明\r\n")
        first = wait_out("前後端啟動完成", since=0)
        r.eq("output printed before the wait counts from cursor 0", matched(first), True)
        cursor = first["result"]["outputCursor"]
        r.eq("the next line is still ahead of the returned cursor", matched(wait_out("h - 顯示此說明", since=cursor)), True)
        r.eq("the matched line itself is behind it", matched(wait_out("前後端啟動完成", since=cursor)), False)
        r.eq("without a cursor only later output counts", matched(wait_out("h - 顯示此說明")), False)

        # 3. keys：位元組、游標、稽核
        page.evaluate("window.__ptyWrites = []")
        output(dev, "後端 PID 1\r\n")
        pressed = call("keys", {"target": "dev", "keys": ["r"]})["result"]
        output(dev, "後端 PID 2\r\n")
        r.eq("keys writes the bytes as user input", page.evaluate("window.__ptyWrites"),
             [{"id": dev, "data": "r", "isUserInput": True}])
        r.eq("output before keys is not counted", matched(wait_out("後端 PID 1", since=pressed["outputCursor"])), False)
        r.eq("output between keys and wait is not missed", matched(wait_out("後端 PID 2", since=pressed["outputCursor"])), True)
        output(dev, "\x1b[?1h")
        page.wait_for_timeout(50)
        call("keys", {"target": "dev", "keys": ["up"]})
        r.eq("arrows follow application cursor mode", page.evaluate("window.__ptyWrites.at(-1).data"), "\x1bOA")

        # 4. 等待中出現；清畫面之後的輸出仍算
        waiting = send("wait", {"target": "dev", "output": "late", "pollMs": 4000})
        page.wait_for_timeout(200)
        r.check("still pending", pending(waiting))
        output(dev, "too late\r\n")
        r.eq("text arriving during the wait matches", matched(reply(waiting)), True)
        for name, clear in (("ConPTY clear", CLEAR), ("ESC c", "\x1bc")):
            output(dev, "\r\n".join(f"line {i}" for i in range(80)) + "\r\n")
            sent = call("send", {"target": "dev", "text": "cls", "enter": True})["result"]["outputCursor"]
            output(dev, clear + "after clear\r\nprompt> ")
            r.eq(f"{name}: output after it matches", matched(wait_out("after clear", since=sent)), True)
            r.eq(f"{name}: output before it does not", matched(wait_out("line 79", since=sent)), False)

        # 5. 折行的長行、大量輸出捲走游標後的內容
        cols = page.evaluate("id => window.__ptySpawnOptions.find(o => o.id === id).cols", dev)
        start = call("keys", {"target": "dev", "keys": ["enter"]})["result"]["outputCursor"]
        output(dev, "\r\n" + "x" * (cols * 2 - 3) + "WRAPPED\r\n")
        r.eq("text split by line wrapping matches", matched(wait_out("xWRAPPED", since=start)), True)

        # 6. read：最後幾行、去除控制序列
        output(dev, "\x1b[31m紅\x1b[0m 1\r\nlast\r\n")
        r.eq("read returns the last lines as plain text",
             call("read", {"target": "dev", "lines": 2}, other)["result"]["text"], "紅 1\nlast")
        r.eq("unknown cursor -> stale", matched(wait_out("x", since=999999)), "stale")

        # 6b. send：程式還在讀貼上的文字（持續重繪）時不按 Enter，安靜後才按
        page.evaluate("window.__ptyWrites = []")
        sending = send("send", {"target": "dev", "text": "x" * 500, "enter": True})
        for _ in range(8):
            page.wait_for_timeout(150)
            output(dev, "\x1b[0m")
        r.eq("Enter waits while the text is still being read", len(page.evaluate("window.__ptyWrites")), 1)
        r.eq("send ok once the terminal is quiet", reply(sending).get("ok"), True)
        r.eq("then Enter is pressed", page.evaluate("window.__ptyWrites.at(-1).data"), "\r")

        # 7. 結束：最後一批輸出算數，沒出現就立刻失敗，結束碼公開
        waiting = send("wait", {"target": "dev", "output": "never", "pollMs": 5000})
        lucky = send("wait", {"target": "dev", "output": "final words", "pollMs": 5000})
        page.wait_for_timeout(200)
        page.evaluate("""([id, b]) => { window.__ptyOutput(id, b); window.__ptyExit(id, 3); }""",
                      [dev, list(b"final words\r\n")])
        page.wait_for_timeout(900)
        r.check("an exit ends the wait long before the poll", not pending(waiting))
        r.eq("an exit without the text -> failed", matched(reply(waiting)), "failed")
        r.eq("text printed right before the exit still matches", matched(reply(lucky)), True)
        got = call("get", {"target": "dev"})["result"]["session"]
        r.eq("exit state is public", [got["exited"], got["exitCode"], got["shared"]], [True, 3, True])
        r.check("an exited terminal can still be read", "final words" in call("read", {"target": "dev"})["result"]["text"])
        r.eq("keys to an exited session -> invalid_state", code(call("keys", {"target": "dev", "keys": ["q"]})), "invalid_state")

        # 8. wait --children --since：看過的不再返回，之後才開的也算，結束只回報一次
        def children(since, poll=250):
            return call("wait", {"children": "any", "until": "finished,waiting", "since": since, "pollMs": poll})

        base = call("wait", {"children": "any", "until": "finished", "pollMs": 200})["result"]
        r.check("a plain --children result carries a cursor", isinstance(base.get("cursor"), int), str(base))
        cur = base["cursor"]
        r.eq("nothing new -> not matched", matched(children(cur)), False)
        late = call("new", {"name": "late"})["result"]["id"]
        state(late, "thinking")
        state(late, "waiting")
        resp = children(cur)["result"]
        r.eq("a child opened after the cursor asking for approval is reported",
             [x["id"] for x in resp["changed"]], [late])
        cur = resp["cursor"]
        r.eq("it is not reported again", matched(children(cur)), False)
        state(late, "thinking")
        state(late, "done")
        resp = children(cur)["result"]
        r.eq("its next result is", [x["id"] for x in resp["changed"]], [late])
        cur = resp["cursor"]
        call("close", {"target": "late"})
        resp = children(cur)["result"]
        r.eq("a closed child is reported once", resp["gone"], [late])
        r.eq("and only once", matched(children(resp["cursor"])), False)
        call("close", {"target": "dev"})
        r.eq("closing a child whose exit was reported is not news", matched(children(resp["cursor"])), False)
        cur = call("wait", {"children": "any", "until": "idle", "pollMs": 0})["result"]["cursor"]
        call("close", {"target": "other"})
        cur = children(cur)["result"]["cursor"]
        r.eq("no running child left -> gone instead of waiting forever", matched(children(cur)), "gone")

        # 9. 稽核只記數量
        audit = page.evaluate(
            "async () => (await import('/src/store/notifications.ts')).useNotificationsStore.getState()"
            ".items.filter(n => n.kind === 'script').map(n => n.text)")
        r.check("keys and read are audited", any("1 個鍵" in t for t in audit) and any("2 行" in t for t in audit), str(audit))
        r.check("without their content", not any("last" in t or "PID" in t for t in audit), str(audit))
        browser.close()
    return r.report("helm-ctl terminal output")


if __name__ == "__main__":
    sys.exit(main())
