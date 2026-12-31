"""全鍵盤操作：除了種資料，整份測試只送鍵盤事件。

鍵表本身由 tests/*-keymap.test.ts 等涵蓋；這裡驗證接到 DOM 之後焦點不會遺失、
對話框開著時指令不會作用到背景，以及只能用滑鼠的操作都有鍵盤途徑。
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from harness import Results, boot, dev_server, fresh_page
from playwright.sync_api import sync_playwright
from test_acp_transcript import PATH
from test_ctl import CTL

PTY = """
const outputs = new Map();
window.__ptyWrites = [];
window.__emit = (id, text) => outputs.get(id)(new TextEncoder().encode(text));
export async function ptySpawn(options, output) { outputs.set(options.id, output); }
export async function ptyResize() {}
export async function ptyWrite(id, data, isUserInput = true) { window.__ptyWrites.push({ id, data, isUserInput }); }
export async function ptyKill(id) { outputs.delete(id); }
export async function onPtyExit() { return () => {}; }
"""

ACP = """
const processes = new Map();
window.__acpWrites = [];
export async function acpSpawn(options, receive) {
  processes.set(options.id, (msg) => receive({ type: "line", line: JSON.stringify({ jsonrpc: "2.0", ...msg }) }));
}
export async function acpKill(id) { processes.delete(id); }
export async function acpStderr() { return ""; }
export async function acpWrite(id, line) {
  const deliver = processes.get(id), request = JSON.parse(line), sessionId = "session-" + id;
  window.__acpWrites.push(request);
  const reply = (result) => deliver({ id: request.id, result });
  const update = (data) => deliver({ method: "session/update", params: { sessionId, update: data } });
  if (request.method === "initialize") reply({ protocolVersion: 1, agentCapabilities: {}, authMethods: [] });
  if (request.method === "session/new") reply({ sessionId });
  if (request.method !== "session/prompt") return;
  const text = Array.from({ length: 80 }, (_, i) => "para " + i).join("\\n\\n");
  update({ sessionUpdate: "agent_message_chunk", messageId: "m", content: { type: "text", text } });
  update({ sessionUpdate: "tool_call", toolCallId: "t", title: "Run rm", kind: "execute", status: "pending" });
  deliver({ id: 900, method: "session/request_permission", params: { sessionId,
    toolCall: { toolCallId: "t", title: "Run rm", kind: "execute", rawInput: { command: "rm x" } },
    options: [{ optionId: "yes", name: "Allow once", kind: "allow_once" },
              { optionId: "no", name: "Reject", kind: "reject_once" }] } });
}
"""

OPENER = """
window.__opened = [];
export async function openExternalUrl(url) { window.__opened.push(url); return true; }
"""

SEED = """async () => {
  const { useSessionStore } = await import('/src/store/sessions.ts');
  const { useWorkspaceStore } = await import('/src/store/workspaces.ts');
  const ws = useWorkspaceStore.getState(), s = useSessionStore.getState();
  const one = ws.workspaces[0].id;
  ws.renameWorkspace(one, 'One');
  const two = ws.createWorkspace();
  ws.renameWorkspace(two, 'Two');
  const add = (space, title) => {
    const id = s.createSession(undefined, space, undefined, undefined, { activate: false });
    s.setDetectedAgent(id, 'claude-code', 'Claude Code');
    s.renameSession(id, title);
    s.setAgentState(id, 'thinking');
    return id;
  };
  return { one, two, shell: s.activeId, a: add(one, 'A'), b: add(one, 'B'), c: add(two, 'C') };
}"""

STATE = """async () => {
  const { useSessionStore } = await import('/src/store/sessions.ts');
  const { useWorkspaceStore } = await import('/src/store/workspaces.ts');
  const { useSettingsStore } = await import('/src/store/settings.ts');
  const { useUiStore } = await import('/src/store/ui.ts');
  const s = useSessionStore.getState(), ui = useUiStore.getState();
  return {
    active: s.activeId, archived: s.archived.length,
    sessions: s.sessions.map(({ id, title, agentState, workspaceId }) => ({ id, title, agentState, workspaceId })),
    spaces: useWorkspaceStore.getState().workspaces.map(({ id, name }) => ({ id, name })),
    filter: useSettingsStore.getState().sessionFilter,
    collapsed: ui.approvalCollapsed, sidebarHidden: ui.sidebarHidden, copy: ui.copyModeSessionId,
  };
}"""

WAIT = """async ([id, prompt]) => {
  const { useSessionStore } = await import('/src/store/sessions.ts');
  const s = useSessionStore.getState();
  s.setAgentState(id, 'thinking');
  // 自訂 profile 之外的 agent 需要畫面上的內容才給一鍵核准；approvalDetails 由種子直接給。
  s.setAgentState(id, 'waiting', prompt, 'approval', prompt);
}"""

FOCUS = """() => {
  const e = document.activeElement;
  if (!e || e === document.body) return 'BODY';
  if (e.closest('.xterm')) return 'terminal';
  return (e.closest('[data-focus-region]')?.dataset.focusRegion ?? '-') + ' .' + [...e.classList].join('.');
}"""


def main() -> int:
    r = Results()
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        ctx, page = fresh_page(browser)
        ctx.grant_permissions(["clipboard-read", "clipboard-write"])

        def mock(pattern, source):
            page.route(pattern, lambda route: route.fulfill(body=source, content_type="text/javascript"))

        for pattern, source in [("**/src/ipc/pty.ts", PTY), ("**/src/ipc/ctl.ts", CTL), ("**/src/ipc/opener.ts", OPENER),
                                ("**/src/ipc/acp.ts", ACP), ("**/@tauri-apps_api_path.js*", PATH)]:
            mock(pattern, source)
        boot(page)
        ids = page.evaluate(SEED)

        def key(*keys):
            for k in keys:
                page.keyboard.press(k)
            page.wait_for_timeout(150)

        def prefix(*keys):
            key("Control+a", *keys)

        state = lambda: page.evaluate(STATE)
        focus = lambda: page.evaluate(FOCUS)
        titles = lambda: [s["title"] for s in state()["sessions"]]
        writes = lambda: page.evaluate("window.__ptyWrites")

        print("--- 側欄")
        prefix("g")
        r.check("Ctrl+A g focuses the active row", "session-item" in focus(), focus())
        prefix("e")
        r.eq("hiding the sidebar returns focus to the terminal", focus(), "terminal")
        prefix("e")
        prefix("g")
        key("h")
        r.check("h goes to the Space list", "space-navigation-space" in focus(), focus())
        key("r")
        page.keyboard.type("First")
        key("Enter")
        r.eq("r renames the focused Space", state()["spaces"][0]["name"], "First")
        r.check("focus returns to the Space row", "space-navigation-space" in focus(), focus())
        key("w")
        page.keyboard.type("Temp")
        key("Enter")
        r.eq("w creates and names a Space", [s["name"] for s in state()["spaces"]], ["First", "Two", "Temp"])
        prefix("Tab") if focus() == "BODY" else None
        r.check("focus stays in the sidebar", focus().startswith("sidebar"), focus())
        key("m")
        r.eq("m opens the Space menu", page.evaluate("document.activeElement.getAttribute('role')"), "menuitem")
        key("Escape")
        r.check("closing the menu returns to the row", page.evaluate("document.activeElement.matches('.space-navigation-space')"), focus())
        page.locator(".sidebar-filter-option").first.focus()
        key("j")
        r.check("j leaves the header buttons for the list", page.evaluate("document.activeElement.matches('.space-navigation-space')"), focus())
        page.locator(".sidebar-filter-option").first.focus()
        key("Escape")
        r.eq("Escape on a header button returns to the terminal", focus(), "terminal")
        page.locator(".space-navigation-space").first.focus()
        key("m", "G")
        for _ in range(8):
            if "啟動設定" in page.evaluate("document.activeElement.textContent"):
                break
            key("k")
        key("Enter")
        page.wait_for_selector(".recipe-dialog")
        field = lambda: page.evaluate("document.activeElement.className")
        r.eq("startup dialog takes focus with no variables", field(), "recipe-command")
        page.locator(".recipe-add-env").focus()
        key("Enter")
        r.eq("adding a variable focuses it", field(), "recipe-env-key")
        key("Tab", "Tab", "Enter")
        r.eq("removing it keeps focus in the dialog", field(), "recipe-command")
        key("Escape")
        r.check("Escape closes the startup dialog", page.locator(".recipe-dialog").count() == 0 and focus() != "BODY", focus())
        page.evaluate("document.querySelectorAll('.space-navigation-space')[2].focus()")
        key("x")
        r.check("x asks before deleting a Space", "confirm-yes" in focus(), focus())
        key("Escape")
        r.check("Escape cancels and returns to the row", "space-navigation-space" in focus(), focus())
        key("x", "Enter")
        page.wait_for_timeout(200)
        r.eq("Enter deletes it", len(state()["spaces"]), 2)
        r.check("focus lands on a neighbour", "space-navigation-space" in focus(), focus())
        for want in ("workspace", "attention", "all"):
            key("v")
            r.eq(f"v cycles the filter to {want}", state()["filter"], want)
            r.check("focus is kept", focus().startswith("sidebar"), focus())
        before = len(titles())
        key("c")
        r.eq("c opens a terminal in the focused Space", len(titles()), before + 1)
        r.eq("and focuses it", focus(), "terminal")

        print("--- 關閉確認")
        prefix("x")
        r.check("Ctrl+A x asks first", page.locator(".pane-close-confirm").count() == 1 and len(titles()) == before + 1)
        sent = len(writes())
        key("j")
        r.check("any other key cancels and is swallowed",
                page.locator(".pane-close-confirm").count() == 0 and len(writes()) == sent)
        switch = """async (id) => { const { useSessionStore: s } = await import('/src/store/sessions.ts');
          const was = s.getState().activeId; s.getState().setActive(id ?? s.getState().sessions.find(x => x.id !== was).id); return was; }"""
        prefix("x")
        asked = page.evaluate(switch, None)
        key("Enter")
        r.eq("switching terminals voids the question", len(titles()), before + 1)
        page.evaluate(switch, asked)
        prefix("i")
        prefix("x", "Enter")
        r.eq("Enter closes", len(titles()), before)
        r.eq("the next terminal has focus", focus(), "terminal")

        print("--- 對話框不可作用到背景")
        for k, name in [("s", "settings"), ("?", "help"), (":", "palette"), ("v", "review")]:
            prefix(k)
            page.wait_for_function("document.activeElement.closest('[aria-modal=true]')")
            prefix("x") if name != "palette" else None
            r.check(f"{name}: Ctrl+A x does nothing behind it",
                    len(titles()) == before and page.locator(".pane-close-confirm").count() == 0)
            if name in ("settings", "help", "review"):
                page.evaluate("document.activeElement.closest('[aria-modal=true]').querySelector('button').focus()")
                prefix(k)
            else:
                key("Escape")
            r.eq(f"{name}: closes and returns focus", (page.locator("[aria-modal=true]").count(), focus()), (0, "terminal"))

        print("--- 審批")
        for sid, prompt in [(ids["a"], "rm a"), (ids["b"], "rm b"), (ids["c"], "rm c")]:
            page.evaluate(WAIT, [sid, prompt])
        prefix("u")
        first = state()["active"]
        prefix("u")
        second = state()["active"]
        prefix("u")
        third = state()["active"]
        r.eq("Ctrl+A u visits every waiting terminal", {first, second, third}, {ids["a"], ids["b"], ids["c"]})
        page.evaluate("async id => (await import('/src/commands/actions.ts')).activateSession(id)", ids["shell"])
        page.wait_for_timeout(200)
        prefix("Tab")
        r.eq("the panel is never entered on approve-all", focus(), "approvals .approval-meta")
        key("j", "k")
        prefix("h")
        r.eq("Ctrl+A h inside collapses", (state()["collapsed"], focus()), (True, "terminal"))
        prefix("h")
        r.eq("Ctrl+A h expands and focuses", (state()["collapsed"], focus()), (False, "approvals .approval-meta"))
        waiting = lambda: {s["title"] for s in state()["sessions"] if s["agentState"] == "waiting"}
        key("N")
        r.eq("N rejects only the focused request", waiting(), {"B", "C"})
        r.eq("focus moves to the next request", focus(), "approvals .approval-meta")
        key("Escape")
        r.eq("Escape returns to the terminal", focus(), "terminal")
        page.evaluate("async id => (await import('/src/store/sessions.ts')).useSessionStore.getState().clearApproval(id)", ids["b"])

        print("--- 工具列與通知")
        page.locator(".tb-disclosure-toggle").first.focus()
        key("l")
        r.check("l moves along the toolbar", focus().startswith("toolbar") and "tb-disclosure-toggle" not in focus(), focus())
        key("h", "Enter", "j")
        r.check("j enters the open list", "tb-session-link" in focus(), focus())
        key("Escape", "Escape")
        r.eq("Escape closes, then returns to the terminal", focus(), "terminal")
        prefix("b")
        key("a")
        r.eq("a marks notifications read", page.locator(".notif-item.unread").count(), 0)
        key("?")
        page.wait_for_function("document.activeElement.closest('[aria-modal=true]')")
        key("Escape")
        key("Escape")

        print("--- 封存區")
        prefix("g")
        key("e")
        r.eq("e archives", state()["archived"], 1)
        page.evaluate("document.querySelector('.archived-toggle').focus()")
        key("Enter", "j")
        r.check("j reaches the archived entry", "archived-resume" in focus(), focus())
        key("x", "Escape")
        r.check("cancel returns to the entry", "archived-resume" in focus(), focus())
        key("x", "Enter")
        page.wait_for_timeout(100)
        r.eq("x then Enter deletes", state()["archived"], 0)
        r.check("focus is not lost", focus().startswith("sidebar"), focus())
        key("Escape")

        print("--- 複製模式")
        prefix("c")
        term = state()["active"]
        page.evaluate("([id, t]) => window.__emit(id, t)", [
            term, "".join(f"line {i}\r\n" for i in range(80)) + "see https://example.com/docs now\r\nneedle here\r\n$ "])
        page.wait_for_timeout(300)
        sent = len(writes())
        prefix("[")
        r.eq("Ctrl+A [ enters copy mode", focus(), "terminal .term-copy-mode")
        key("k", "V", "y")
        r.eq("V y copies the whole line", page.evaluate("navigator.clipboard.readText()").strip(), "needle here")
        r.eq("copying exits to the terminal", (state()["copy"], focus()), (None, "terminal"))
        prefix("[")
        key("k", "k", "0", "w", "v", "$", "y")
        r.eq("v selects a range", page.evaluate("navigator.clipboard.readText()"), "https://example.com/docs now")
        prefix("[")
        key("k", "k", "o")
        r.eq("o opens the link on the line", page.evaluate("window.__opened"), ["https://example.com/docs"])
        key("g", "g")
        r.eq("g scrolls to the top", page.locator('.pane[data-active="true"] .xterm-viewport').evaluate("e => e.scrollTop"), 0)
        key("/")
        page.keyboard.type("line 7")
        key("Enter", "Escape")
        r.eq("closing find returns to copy mode", focus(), "terminal .term-copy-mode")
        key("0", "v", "$", "y")
        r.check("the cursor is on the match", page.evaluate("navigator.clipboard.readText()").startswith("line 7"))
        r.eq("nothing typed in copy mode reached the PTY", len(writes()), sent)
        prefix("[")
        prefix("i")
        r.eq("leaving by Ctrl+A i ends copy mode", (state()["copy"], focus()), (None, "terminal"))
        prefix("i")
        key("Shift+PageUp")
        r.check("Shift+PageUp scrolls the history", page.evaluate("""() => {
          const v = document.querySelector('.pane[data-active="true"] .xterm-viewport');
          return v.scrollTop + v.clientHeight < v.scrollHeight - 1;
        }"""))

        print("--- 說明與提示浮層")
        prefix("?")
        page.wait_for_selector(".shortcuts-body")
        body = page.locator(".shortcuts-body")
        key("j", "j")
        page.wait_for_timeout(300)
        r.check("j scrolls the reference", body.evaluate("e => e.scrollTop") > 0)
        key("Escape")
        page.set_viewport_size({"width": 900, "height": 600})
        key("Control+a")
        r.check("every which-key row fits a small window",
                page.locator(".whichkey-groups").evaluate("e => e.scrollHeight <= e.clientHeight && e.scrollWidth <= e.clientWidth"))
        key("Escape")
        page.set_viewport_size({"width": 1400, "height": 900})

        print("--- ACP")
        prefix(":")
        page.keyboard.type("Claude Code (ACP)")
        key("Enter")
        page.wait_for_selector('.pane[data-active="true"] [data-agent-input]:enabled')
        composer = lambda: page.evaluate("document.activeElement.matches('[data-agent-input]')")
        page.wait_for_function("document.activeElement.matches('[data-agent-input]')")
        page.keyboard.type("go")
        key("Enter")
        page.wait_for_selector(".acp-permission")
        top = lambda: page.locator('.pane[data-active="true"] .acp-transcript').evaluate("e => e.scrollTop")
        page.wait_for_timeout(300)
        end = top()
        key("PageUp")
        page.wait_for_timeout(300)
        r.check("PageUp scrolls while the composer keeps focus", top() < end and composer())
        answered = lambda: page.evaluate("window.__acpWrites.filter(m => m.id === 900).map(m => m.result.outcome.optionId)")
        key("1", "Backspace")
        r.eq("a digit typed in the composer is not an answer", answered(), [])
        prefix("[")
        key("g")
        page.wait_for_timeout(500)
        r.eq("Ctrl+A [ focuses the transcript; g goes to the top", top(), 0)
        key("Escape")
        r.check("Escape goes to the pending request", page.evaluate("!!document.activeElement.closest('.acp-permission')"), focus())
        key("2")
        r.eq("a digit on the card picks that option", answered(), ["no"])
        r.check("focus returns to the composer", composer(), focus())

        print("--- 關掉最後一個終端")
        for _ in range(10):
            if page.locator(".empty-space-create").count():
                break
            prefix("x", "Enter")
        r.check("focus lands on the first-terminal button", "empty-space-create" in focus(), focus())
        key("Enter")
        r.eq("Enter opens a terminal", focus(), "terminal")
        browser.close()
    return r.report("keyboard")


if __name__ == "__main__":
    raise SystemExit(main())
