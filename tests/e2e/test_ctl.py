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
from harness import Results, boot, dev_server, fresh_page, sidebar_order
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
const exits = new Map();
window.__ptyExit = (id, code) => exits.get(id)(code);
export async function onPtyExit(id, callback) { exits.set(id, callback); return () => {}; }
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


PATHS = """
export function dirExists() {
  if (!window.__holdDirExists) return Promise.resolve(true);
  return new Promise((resolve) => { window.__releaseDirExists = () => resolve(true); });
}
"""

# r-other 排在 r-kid 之前：沒有巢狀的話，r-kid 會落在最後。
APP_STORE = """
export const SNAPSHOT_FILE = 'sessions.json';
export const SCROLLBACK_PREFIX = 'scrollback-';
export const JOURNAL_FILE = 'events.jsonl';
export const scrollbackFileName = id => `scrollback-${id}.txt`;
const snapshot = JSON.stringify({version: 1, savedAt: Date.now(), activeId: 'r-boss', groups: [],
  sessions: ['r-boss', 'r-other', 'r-kid'].map(id => ({id, title: id, status: 'idle',
    createdAt: Date.now(), workspaceId: 'default', agentId: null})),
  spawnedBy: {'r-kid': 'r-boss'}});
window.__snapshots = [];
export const readAppFileOr = async (name, fallback = '') => fallback;
export const readAppFile = async name => ({ok: true, text: name === SNAPSHOT_FILE ? snapshot : null});
export const listAppFiles = async () => [];
export const writeAppFile = async (name, contents) => {
  if (name === SNAPSHOT_FILE) window.__snapshots.push(contents);
  return true;
};
export const appendAppFile = async () => true;
export const deleteAppFile = async () => true;
export const forgetPersistedState = async () => true;
"""


def main():
    r = Results()
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        ctx, page = fresh_page(browser)
        page.route("**/src/ipc/pty.ts", lambda route: route.fulfill(body=PTY, content_type="text/javascript"))
        page.route("**/src/ipc/ctl.ts", lambda route: route.fulfill(body=CTL, content_type="text/javascript"))
        page.route("**/src/ipc/paths.ts", lambda route: route.fulfill(body=PATHS, content_type="text/javascript"))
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
            "send writes the bracketed paste, then Enter separately, as user input",
            writes,
            [{"id": child, "data": "\x1b[200~line1\nline2\x1b[201~", "isUserInput": True},
             {"id": child, "data": "\r", "isUserInput": True}],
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
        # send 進正在等回答的 session 等於回答它：審批開關關閉時一樣要擋。
        store("s.getState().setAgentState(arg, 'waiting', 'Bash: rm -rf build')", child)
        page.evaluate("window.__ptyWrites = []")
        r.eq(
            "send Enter into a waiting session with approvals off -> disabled",
            code(call("send", {"target": child, "text": "", "enter": True})),
            "disabled",
        )
        r.check("nothing reached the waiting session's PTY", page.evaluate("window.__ptyWrites").__len__() == 0)
        store("s.getState().setAgentState(arg, 'thinking')", child)

        # 文字與 Enter 之間跳出的審批不能被那個 Enter 按掉；審批開關開著也一樣。
        settings(ctlAllowApproval=True)
        pending = send("send", {"target": child, "text": "next", "enter": True})
        page.wait_for_function("window.__ptyWrites.length === 1")
        store("s.getState().setAgentState(arg, 'waiting', 'Bash: rm -rf dist', 'approval')", child)
        r.eq("a prompt that appears before Enter blocks it", code(reply(pending)), "invalid_state")
        r.eq("only the text was written", [w["data"] for w in page.evaluate("window.__ptyWrites")], ["next"])
        store("s.getState().setAgentState(arg, 'thinking')", child)
        settings(ctlAllowApproval=False)

        # 同時送兩則：第二則要等第一則按完 Enter。
        page.evaluate("window.__ptyWrites = []")
        both = [send("send", {"target": child, "text": t, "enter": True}) for t in ("one", "two")]
        r.check("both sends ok", all(reply(b).get("ok") for b in both))
        r.eq("concurrent sends do not interleave", [w["data"] for w in page.evaluate("window.__ptyWrites")], ["one", "\r", "two", "\r"])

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

        # 12. v2（設計稿 §12.3）：名稱、--command、--children、close --tree。
        #     控制開關在第 3 段已經打開。
        def program_status(target: str, status: dict):
            page.evaluate(
                "async ([id, st]) => (await import('/src/store/scanState.ts')).setProgramStatus(id, st)",
                [target, status],
            )

        page.evaluate("window.__ptyWrites = []")
        resp = call("new", {"name": "w-a", "command": "echo hi"})
        r.check("new with a name and a command ok", resp.get("ok") is True, str(resp))
        wa = resp["result"]["id"]
        r.eq("new result carries the name and no first message", [resp["result"]["name"], resp["result"]["firstMessage"]], ["w-a", None])
        page.wait_for_function(f"window.__ptyWrites.some(w => w.id === {wa!r})")
        r.check(
            "--command is written into the new PTY",
            any(w["id"] == wa and w["data"] == "echo hi\r" for w in page.evaluate("window.__ptyWrites")),
            str(page.evaluate("window.__ptyWrites")),
        )
        r.eq("duplicate name -> name_taken", code(call("new", {"name": "w-a"})), "name_taken")
        r.eq("id-like name -> bad_name", code(call("new", {"name": "beef"})), "bad_name")
        r.eq("get by name", call("get", {"target": "w-a"})["result"]["session"]["id"], wa)

        resp = call("split", {"target": "w-a", "dir": "down", "name": "w-b"})
        r.check("split with a name ok", resp.get("ok") is True, str(resp))
        wb = resp["result"]["id"]
        resp = call("new", {"name": "w-a1"}, caller=wa)
        wa1 = resp["result"]["id"]
        r.eq("grandchild records its creator", call("get", {"target": "w-a1"})["result"]["session"]["spawnedBy"], wa)

        kids = [x["id"] for x in call("list", {"children": True})["result"]["sessions"]]
        r.check("list --children has the caller's children", wa in kids and wb in kids, str(kids))
        r.check("list --children excludes grandchildren and the caller", wa1 not in kids and sid not in kids, str(kids))

        # wait --children --any：任一個子 session 進入 done 就返回。
        store("s.getState().setDetectedAgent(arg, 'claude-code', 'Claude Code')", wb)
        pending = send("wait", {"children": "any", "until": "done", "pollMs": 4000})
        page.wait_for_timeout(150)
        r.check("wait --children is pending while no child is done", page.evaluate(f"window.__ctlReplies[{pending!r}] === undefined"))
        store("s.getState().setAgentState(arg, 'done')", wb)
        resp = reply(pending)
        r.check("a child reaching done resolves --any", resp.get("ok") and resp["result"]["matched"] is True, str(resp))
        r.eq("changed lists only the matching child", [x["id"] for x in resp["result"]["changed"]], [wb])
        seqs = resp["result"]["stateSeqs"]
        r.check("stateSeqs covers the snapshot", wa in seqs and wb in seqs and wa1 not in seqs, str(seqs))

        # close --tree：由葉往根，呼叫者不在樹裡。
        resp = call("close", {"target": "w-a", "tree": True})
        r.eq("close --tree closes leaves first", resp["result"]["closed"], [wa1, wa])
        page.wait_for_timeout(200)
        r.check("the tree is gone from the store", store(
            "return s.getState().sessions.filter(z => arg.includes(z.id)).length", [wa, wa1]
        ) == 0)

        # 帶回 after 表：w-a 已關閉，finished 算成立、done 則不可能。
        resp = call("wait", {"children": "all", "until": "finished", "after": {wa: seqs[wa], wb: seqs[wb]}, "pollMs": 200})
        r.check(
            "--all finished counts the closed child and the done child",
            resp.get("ok") and resp["result"]["matched"] is True and resp["result"]["gone"] == [wa],
            str(resp),
        )
        r.eq(
            "--all done with a closed child -> gone",
            code(call("wait", {"children": "all", "until": "done", "after": {wa: seqs[wa], wb: seqs[wb]}, "pollMs": 200})),
            "gone",
        )
        r.eq("no children -> not_found", code(call("wait", {"children": "any", "until": "done", "pollMs": 200}, caller=wb)), "not_found")

        # 13. new --prompt：blocked 不算就緒，idle 才送；逾時變 expired。
        page.evaluate("window.__ptyWrites = []")
        resp = call("new", {"name": "w-p", "prompt": "do it", "promptTimeoutMs": 5000})
        wp = resp["result"]["id"]
        r.eq("new --prompt starts pending", resp["result"]["firstMessage"], "pending")
        pending = send("wait", {"target": wp, "until": "prompted", "pollMs": 4000})
        program_status(wp, {"state": "blocked", "kind": "approval"})
        page.wait_for_timeout(600)
        r.check("blocked (trust dialog) is not ready", page.evaluate(f"window.__ctlReplies[{pending!r}] === undefined"))
        r.check("nothing was written while blocked", not any(w["id"] == wp for w in page.evaluate("window.__ptyWrites")))
        program_status(wp, {"state": "idle"})
        resp = reply(pending)
        r.eq("idle sends the first message", resp["result"]["session"]["firstMessage"], "sent")
        r.eq(
            "first message is a bracketed paste, then Enter, as user input",
            [w for w in page.evaluate("window.__ptyWrites") if w["id"] == wp],
            [{"id": wp, "data": "\x1b[200~do it\x1b[201~", "isUserInput": True},
             {"id": wp, "data": "\r", "isUserInput": True}],
        )
        audit = page.evaluate(
            "async () => (await import('/src/store/notifications.ts')).useNotificationsStore.getState()"
            ".items.filter(n => n.kind === 'script').map(n => n.text)"
        )
        r.check("first message audit has no text", not any("do it" in t for t in audit), str(audit))

        resp = call("new", {"name": "w-x", "prompt": "never", "promptTimeoutMs": 500})
        wx = resp["result"]["id"]
        resp = call("wait", {"target": wx, "until": "prompted", "pollMs": 3000})
        r.eq("no ready signal -> expired", resp["result"]["session"]["firstMessage"], "expired")

        # 14. new 在等 dirExists 時目標 Space 被刪掉 -> not_found，不留孤兒。
        doomed = page.evaluate("""async () => {
          const { useWorkspaceStore } = await import('/src/store/workspaces.ts');
          return useWorkspaceStore.getState().createWorkspace();
        }""")
        page.evaluate("window.__holdDirExists = true")
        pending = send("new", {"workspace": doomed, "cwd": "/tmp"})
        page.wait_for_function("typeof window.__releaseDirExists === 'function'")
        page.evaluate("""async id => {
          const { removeWorkspace } = await import('/src/commands/actions.ts');
          removeWorkspace(id);
          // 另一個 Space 的名稱剛好等於被刪掉的 id：不可因為同名而放行。
          const { useWorkspaceStore } = await import('/src/store/workspaces.ts');
          const ws = useWorkspaceStore.getState();
          ws.renameWorkspace(ws.createWorkspace(), id);
          window.__holdDirExists = false;
          window.__releaseDirExists();
        }""", doomed)
        r.eq("new into a Space deleted mid-request -> not_found", code(reply(pending)), "not_found")
        r.eq("and no session points at it", store(
            "return s.getState().sessions.filter(x => x.workspaceId === arg).length", doomed), 0)

        # 15. store 的防線：未知的 Space 不會寫進 session 或 emptyWorkspaceId。
        r.eq("createSession with an unknown Space lands in an existing one", store("""
          const id = s.getState().createSession(undefined, 'ghost');
          const made = s.getState().sessions.find(x => x.id === id).workspaceId;
          s.getState().closeSession(id);
          return made === 'ghost';
        """), False)
        r.eq("closeSession never stores a missing emptyWorkspaceId", store("""
          const id = s.getState().createSession();
          s.setState({
            sessions: s.getState().sessions.map(x => x.id === id ? { ...x, workspaceId: 'ghost' } : x),
          });
          s.getState().setActive(id);
          s.getState().closeSession(id);
          return s.getState().emptyWorkspaceId === 'ghost';
        """), False)

        # 16. 跑完自動關閉：結束碼 0 才關，等待中的 wait 照樣成立。
        exists = "return s.getState().sessions.some(x => x.id === arg)"
        for exit_code, kept in ((0, False), (1, True), (None, True)):
            worker = call("new", {"command": "claude -p hi ; exit"})["result"]["id"]
            page.wait_for_function("id => window.__ptySpawned.includes(id)", arg=worker)
            waiting = send("wait", {"target": worker, "until": "finished", "pollMs": 4000})
            store("s.getState().setAgentState(arg, 'tool')", worker)
            page.evaluate("([id, code]) => window.__ptyExit(id, code)", [worker, exit_code])
            r.eq(f"worker exit {exit_code} -> session kept: {kept}", store(exists, worker), kept)
            r.eq(f"wait --until finished matches on exit {exit_code}", reply(waiting)["result"]["matched"], True)
            r.eq(f"interrupted alert on exit {exit_code}: {kept}", page.evaluate(
                "async (id) => (await import('/src/store/notifications.ts')).useNotificationsStore.getState()"
                ".items.some(n => n.kind === 'interrupted' && n.sessionId === id)", worker), kept)

        # 17. 側欄：ctl 開出的終端緊接在開啟者下方；開啟者關閉後仍留在清單上。
        def row(target: str):
            return page.locator(f'.session-item[data-session-id="{target}"]')

        def run_agent(target: str, agent: str):
            store("s.getState().setDetectedAgent(arg[0], arg[1], arg[1]);"
                  " s.getState().setAgentRunning(arg[0], true)", [target, agent])

        opener = store("const id = s.getState().createSession(); s.getState().renameSession(id, 'boss'); return id")
        tail = store("return s.getState().createSession()")
        kid = call("new", {"title": "kid"}, caller=opener)["result"]["id"]
        row(kid).wait_for()
        order = sidebar_order(page)
        r.eq("a ctl session is directly beneath its opener, before later roots",
             order[order.index(opener):][:3], [opener, kid, tail])
        r.eq("depths of opener and worker",
             [row(x).get_attribute("data-depth") for x in (opener, kid)], [None, "1"])
        r.eq("the worker row is described by its opener",
             row(kid).evaluate("e => document.getElementById(e.getAttribute('aria-describedby'))?.textContent"),
             "由 boss 開啟")
        r.eq("a root row has no opener description", row(opener).get_attribute("aria-describedby"), None)

        run_agent(opener, "claude-code")
        run_agent(kid, "claude-code")
        page.wait_for_timeout(100)
        r.eq("same agent as the opener -> no mark", row(kid).locator(".agent-mark").count(), 0)
        run_agent(kid, "codex")
        page.wait_for_timeout(100)
        r.eq("different agent -> exactly one mark", row(kid).locator(".agent-mark").evaluate_all(
            "els => els.map(e => e.dataset.agentMark)"), ["codex"])

        r.check("closing the opener ok", call("close", {"target": opener}).get("ok") is True)
        row(opener).wait_for(state="detached")
        r.eq("the worker stays listed as a root",
             [row(kid).count(), row(kid).get_attribute("data-depth")], [1, None])
        ctx.close()

        # 18. 重啟：快照的 spawnedBy 還原成巢狀，之後寫出的快照仍保留它。
        ctx, page = fresh_page(browser)
        page.add_init_script("localStorage.setItem('helm.restoreSessions', 'true')")
        page.route("**/src/ipc/pty.ts", lambda route: route.fulfill(body=PTY, content_type="text/javascript"))
        page.route("**/src/ipc/ctl.ts", lambda route: route.fulfill(body=CTL, content_type="text/javascript"))
        page.route("**/src/ipc/paths.ts", lambda route: route.fulfill(body=PATHS, content_type="text/javascript"))
        page.route("**/src/ipc/appStore.ts", lambda route: route.fulfill(body=APP_STORE, content_type="text/javascript"))
        boot(page)
        page.wait_for_function("window.__ctlListening === true")
        r.eq("the restored child is nested beneath its opener", sidebar_order(page), ["r-boss", "r-kid", "r-other"])
        r.eq("the restored child has depth 1", row("r-kid").get_attribute("data-depth"), "1")
        r.eq("list --children returns the restored child",
             [x["id"] for x in call("list", {"children": True}, caller="r-boss")["result"]["sessions"]], ["r-kid"])
        store("s.getState().renameSession('r-other', 'renamed')")
        page.wait_for_function("window.__snapshots.some(t => t.includes('renamed'))")
        r.eq("the next written snapshot still has spawnedBy",
             page.evaluate("JSON.parse(window.__snapshots.at(-1)).spawnedBy"), {"r-kid": "r-boss"})

        browser.close()
    return r.report("helm-ctl frontend wiring")


if __name__ == "__main__":
    sys.exit(main())
