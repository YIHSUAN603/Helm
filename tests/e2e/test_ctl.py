"""helm-ctl 前端接線：ctl://request -> handler -> store / PTY -> ctl_reply。

node 測試涵蓋了驗證、解析、授權、wait 條件這些純函式，但碰不到接線：
bootstrap 有沒有真的開始監聽、執行期記帳（stateSeq / prompt.seq）有沒有跟上
store、new 是不是真的沒有搶焦點、send 寫進 PTY 的位元組、approve 是否走
respondApproval、self_influence 在真實的 store 狀態下擋不擋得住，以及每個請求
都一定有回覆。

Rust 的 /ctl 與 helm-ctl CLI 不在這一層：這裡把 src/ipc/ctl.ts 換成替身，直接
餵 ctl://request 的 payload、收 ctl_reply 的回應。整條「pane 裡執行 helm-ctl
-> stdout」要等 Rust 與 CLI 合併後用 `npm run tauri dev` 驗。
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from harness import Results, boot, dev_server, fresh_page
from playwright.sync_api import sync_playwright

PTY = """
const outputs = new Map();
window.__ptyWrites = [];
window.__ptySpawned = [];
window.__ptySpawnOptions = [];
export async function ptySpawn(options, output) {
  outputs.set(options.id, output);
  window.__ptySpawned.push(options.id);
  window.__ptySpawnOptions.push(options);
}
export async function ptyResize() {}
export async function ptyWrite(id, data, isUserInput = true) {
  window.__ptyWrites.push({ id, data, isUserInput });
}
export async function ptyKill(id) { outputs.delete(id); window.__ptyKilled = (window.__ptyKilled ?? []).concat(id); }
export async function onPtyExit() { return () => {}; }
"""

CTL = """
let handler = null;
let seq = 0;
window.__ctlReplies = {};
window.__ctlSend = (caller, cmd, args) => {
  const reqId = `r${++seq}`;
  handler?.({ reqId, caller, cmd, args });
  return reqId;
};
export async function listenCtlRequest(cb) { handler = cb; window.__ctlListening = true; return () => {}; }
export async function ctlReply(reqId, response) { window.__ctlReplies[reqId] = response; }
"""


def main():
    r = Results()
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        ctx, page = fresh_page(browser)
        page.route("**/src/ipc/pty.ts", lambda route: route.fulfill(body=PTY, content_type="text/javascript"))
        page.route("**/src/ipc/ctl.ts", lambda route: route.fulfill(body=CTL, content_type="text/javascript"))
        boot(page)
        page.wait_for_function("window.__ctlListening === true && window.__ptySpawned?.length >= 1")
        sid = page.evaluate("window.__ptySpawned[0]")

        def send(cmd: str, args: dict, caller: str | None = None) -> str:
            return page.evaluate(
                "([c, cmd, args]) => window.__ctlSend(c, cmd, args)", [caller or sid, cmd, args]
            )

        def reply(req_id: str, timeout: int = 5000) -> dict:
            page.wait_for_function(f"window.__ctlReplies[{req_id!r}] !== undefined", timeout=timeout)
            return page.evaluate(f"window.__ctlReplies[{req_id!r}]")

        def call(cmd: str, args: dict, caller: str | None = None) -> dict:
            return reply(send(cmd, args, caller))

        def store(js: str, arg=None):
            return page.evaluate(
                "async ([js, arg]) => { const m = await import('/src/store/sessions.ts');"
                " const s = m.useSessionStore; return (new Function('s', 'arg', js))(s, arg); }",
                [js, arg],
            )

        def settings(**values):
            page.evaluate(
                "async (v) => (await import('/src/store/settings.ts')).useSettingsStore.setState(v)",
                values,
            )

        def code(resp: dict):
            return None if resp.get("ok") else resp["error"]["code"]

        # 1. spawn 帶 ctl 旗標（設定預設開）。
        opts = page.evaluate("window.__ptySpawnOptions[0]")
        r.eq("SpawnOptions.ctl = settings.ctlEnabled (default true)", opts.get("ctl"), True)

        # 2. 唯讀指令：list / get / workspaces，白名單欄位。
        resp = call("list", {})
        r.check("list ok", resp.get("ok") is True, str(resp))
        sessions = resp["result"]["sessions"]
        r.eq("list returns the one session", [s["id"] for s in sessions], [sid])
        r.check(
            "no env/note/goal/lastReply/changedFiles in the view",
            not any(k in sessions[0] for k in ("env", "note", "goal", "lastReply", "changedFiles")),
        )
        r.eq("@self resolves to the caller", call("get", {"target": "@self"})["result"]["session"]["id"], sid)
        r.eq("prefix resolves", call("get", {"target": sid[:6]})["result"]["session"]["id"], sid)
        r.eq("unknown target -> not_found", code(call("get", {"target": "ffffffff"})), "not_found")
        r.eq("bad args -> bad_request", code(call("wait", {"target": sid})), "bad_request")
        r.check("workspaces ok", call("workspaces", {}).get("ok") is True)

        # 3. 控制指令預設關閉。
        r.eq("new while control is off -> disabled", code(call("new", {})), "disabled")
        r.eq("send while control is off -> disabled", code(call("send", {"target": sid, "text": "x"})), "disabled")
        settings(ctlAllowControl=True)

        # 4. new：不搶焦點，記稽核，influencedBy(子) ∋ 呼叫者。
        resp = call("new", {"title": "worker-1"})
        r.check("new ok", resp.get("ok") is True, str(resp))
        child = resp["result"]["id"]
        r.eq("new does not steal focus", store("return s.getState().activeId"), sid)
        r.eq("new session exists with the locked title", store(
            "const x = s.getState().sessions.find(z => z.id === arg); return [x.title, x.titleLocked]", child
        ), ["worker-1", True])
        audit = page.evaluate(
            "async () => (await import('/src/store/notifications.ts')).useNotificationsStore.getState()"
            ".items.filter(n => n.kind === 'script').map(n => n.text)"
        )
        r.check("new is audited as a script entry", len(audit) == 1 and "worker-1" in audit[0], str(audit))
        r.eq("new with a missing launcher -> not_found", code(call("new", {"launcher": "no-such"})), "not_found")
        r.eq("new with a relative cwd -> bad_request", code(call("new", {"cwd": "rel/dir"})), "bad_request")

        # 5. send：bracketed paste + Enter，寫入前的 stateSeq，算使用者輸入。
        #    result 帶解析後的完整 id（CLI 的 send --wait 拿它去等，@active 不會被重新解析）。
        page.evaluate("window.__ptyWrites = []")
        resp = call("send", {"target": child[:8], "text": "line1\nline2", "paste": True, "enter": True})
        r.check("send ok", resp.get("ok") is True, str(resp))
        r.eq("send result carries the resolved full id", resp["result"].get("id"), child)
        before = resp["result"]["stateSeq"]
        writes = page.evaluate("window.__ptyWrites")
        r.eq(
            "send writes the bracketed paste and a trailing CR as user input",
            writes,
            [{"id": child, "data": "\x1b[200~line1\nline2\x1b[201~\r", "isUserInput": True}],
        )
        audit = page.evaluate(
            "async () => (await import('/src/store/notifications.ts')).useNotificationsStore.getState()"
            ".items.filter(n => n.kind === 'script').map(n => n.text)"
        )
        r.check(
            "send audit records only the length, never the text",
            len(audit) == 2 and " 12 " in audit[-1] and not any("line1" in t or "line2" in t for t in audit),
            str(audit),
        )

        # 6. wait --after：送出前殘留的狀態不算，之後的 done 邊緣才算。
        store("s.getState().setDetectedAgent(arg, 'claude-code', 'Claude Code')", child)
        pending = send("wait", {"target": child, "until": "done", "after": before, "pollMs": 4000})
        page.wait_for_timeout(150)
        r.check("wait is still pending before any transition", page.evaluate(f"window.__ctlReplies[{pending!r}] === undefined"))
        store("s.getState().setAgentState(arg, 'thinking')", child)
        page.wait_for_timeout(100)
        r.check("thinking does not satisfy done", page.evaluate(f"window.__ctlReplies[{pending!r}] === undefined"))
        store("s.getState().setAgentState(arg, 'done')", child)
        resp = reply(pending)
        r.check("done edge resolves the wait", resp.get("ok") and resp["result"]["matched"] is True, str(resp))
        r.check("wait reports a newer stateSeq", resp["result"]["stateSeq"] > before, str(resp))
        resp = call("wait", {"target": child, "until": "done", "after": resp["result"]["stateSeq"], "pollMs": 200})
        r.eq("poll expiry -> matched false (not an error)", resp["result"]["matched"], False)

        # 6b. split：套用 workspace recipe 的 env，但不執行 recipe 的 command
        #     （分割不是明確的新增 session，見 actions.ts 的 startupForWorkspace）。
        ws_id = store("return s.getState().sessions.find(z => z.id === arg).workspaceId", sid)
        page.evaluate(
            "async (id) => (await import('/src/store/workspaces.ts')).useWorkspaceStore.getState()"
            ".setWorkspaceRecipe(id, { env: { HELM_E2E_RECIPE: 'on' }, command: 'echo RECIPE_RAN' })",
            ws_id,
        )
        page.evaluate("window.__ptyWrites = []")
        resp = call("split", {"target": sid, "dir": "right"})
        r.check("split ok", resp.get("ok") is True, str(resp))
        split_id = resp["result"]["id"]
        page.wait_for_function(f"window.__ptySpawned.includes({split_id!r})")
        page.wait_for_timeout(200)
        split_opts = page.evaluate(
            f"window.__ptySpawnOptions.find(o => o.id === {split_id!r})"
        )
        r.eq("split pane gets the recipe env", (split_opts.get("env") or {}).get("HELM_E2E_RECIPE"), "on")
        r.eq("split pane has no launch command", store(
            "return s.getState().sessions.find(z => z.id === arg).launchCommand ?? null", split_id
        ), None)
        r.check(
            "split pane does not run the recipe command",
            not any("RECIPE_RAN" in w["data"] for w in page.evaluate("window.__ptyWrites")),
            str(page.evaluate("window.__ptyWrites")),
        )
        page.evaluate(
            "async (id) => (await import('/src/store/workspaces.ts')).useWorkspaceStore.getState()"
            ".setWorkspaceRecipe(id, undefined)",
            ws_id,
        )

        # 7. self_influence：子 session（有 agent）不能對父送話、不能核准父。
        store("s.getState().setDetectedAgent(arg, 'claude-code', 'Claude Code')", sid)
        r.eq(
            "child sending to its agent parent -> self_influence",
            code(call("send", {"target": sid, "text": "y"}, caller=child)),
            "self_influence",
        )
        settings(ctlAllowApproval=True)
        store("s.getState().setAgentState(arg, 'waiting', 'Bash: rm -rf /')", sid)
        r.eq(
            "child approving its parent -> self_influence",
            code(call("approve", {"target": sid}, caller=child)),
            "self_influence",
        )
        r.eq("approving yourself -> self_influence", code(call("approve", {"target": "@self"})), "self_influence")

        # 8. approve：父核准子，seq 檢查，走 respondApproval。
        r.eq("no pending approval -> no_approval", code(call("approve", {"target": child})), "no_approval")
        store("s.getState().setAgentState(arg, 'waiting', 'Pick one', 'question')", child)
        r.eq("question prompt -> not_approval", code(call("approve", {"target": child})), "not_approval")
        store("s.getState().setAgentState(arg, 'waiting', 'Bash: npm test')", child)
        prompt = call("get", {"target": child})["result"]["session"]["prompt"]
        r.eq("prompt carries kind and text", [prompt["kind"], prompt["text"]], ["approval", "Bash: npm test"])
        r.eq("stale seq -> stale", code(call("approve", {"target": child, "seq": prompt["seq"] - 1})), "stale")
        page.evaluate("window.__ptyWrites = []")
        resp = call("approve", {"target": child, "seq": prompt["seq"]})
        r.check("parent approves its child", resp.get("ok") is True, str(resp))
        r.eq("approval is cleared", store(
            "return s.getState().sessions.find(z => z.id === arg).pendingApproval ?? null", child
        ), None)
        r.eq("approve key went to the child's PTY", [w["id"] for w in page.evaluate("window.__ptyWrites")], [child])

        # 9. 設定立即生效。
        settings(ctlAllowApproval=False)
        r.eq("approval toggle off takes effect at once", code(call("reject", {"target": child})), "disabled")

        # 10. close：PTY 被結束；之後 wait --until exit 回 matched:true, session:null。
        resp = call("close", {"target": child})
        r.check("close ok", resp.get("ok") is True, str(resp))
        page.wait_for_timeout(300)
        r.check("closed session is gone from the store", store(
            "return s.getState().sessions.some(z => z.id === arg)", child
        ) is False)
        r.check("its PTY was killed", child in (page.evaluate("window.__ptyKilled ?? []") or []))
        resp = call("wait", {"target": child, "until": "exit", "pollMs": 200})
        r.check(
            "wait --until exit on a closed session -> matched, session null",
            resp.get("ok") and resp["result"]["matched"] is True and resp["result"]["session"] is None,
            str(resp),
        )
        r.eq("wait --until done on a closed session -> gone", code(call("wait", {"target": child, "until": "done", "pollMs": 200})), "gone")

        # 11. 稽核紀錄全部是 script，不會被當成待處理事件。
        kinds = page.evaluate(
            "async () => (await import('/src/store/notifications.ts')).useNotificationsStore.getState()"
            ".items.filter(n => n.kind === 'script').map(n => n.resolved)"
        )
        r.check("every control/approval action left a resolved script entry", len(kinds) >= 4 and all(kinds), str(kinds))

        browser.close()
    return r.report("helm-ctl frontend wiring")


if __name__ == "__main__":
    sys.exit(main())
