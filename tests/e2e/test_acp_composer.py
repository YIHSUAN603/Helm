"""ACP 輸入框：排隊／插話、`!` shell 模式、`@` 檔案提及、外部編輯器、快速切換。

純函式（提及解析、模糊比對、shell 附件、最近模型）由 tests/acp-composer.test.ts
涵蓋；這裡驗證它們接到真正的 AcpView 與 runtime 之後的行為。Rust 端（真正執行
shell、git ls-files、讀行範圍、開編輯器）以 src/ipc/composer.ts 的替身取代，
那部分由 `cargo test` 的 composer 模組測試涵蓋。
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from harness import Results, boot, dev_server, fresh_page
from playwright.sync_api import expect, sync_playwright
from test_ctl import CTL, PTY
from test_notification_actions import NOTIFY

ACP = """
const processes = new Map();
window.__acpWrites = [];
export async function acpSpawn(options, receive) {
  const deliver = (msg) => receive({ type: "line", line: JSON.stringify({ jsonrpc: "2.0", ...msg }) });
  processes.set(options.id, { deliver, model: "sample", mode: "default" });
}
export async function acpKill(id) { processes.delete(id); }
export async function acpStderr() { return ""; }
export async function acpWrite(id, line) {
  const process = processes.get(id);
  const request = JSON.parse(line);
  window.__acpWrites.push(request);
  const { deliver } = process;
  const reply = (result) => deliver({ id: request.id, result });
  const sessionId = "session-" + id;
  const update = (data) => deliver({ method: "session/update", params: { sessionId, update: data } });
  const configOptions = () => [
    { id: "model", name: "Model", category: "model", type: "select", currentValue: process.model,
      options: [{ value: "sample", name: "Sample model" }, { value: "fast", name: "Fast model" },
        { value: "deep", name: "Deep model" }] },
    { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: process.mode,
      options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }] },
  ];
  if (request.method === "initialize") {
    reply({ protocolVersion: 1, authMethods: [],
      agentCapabilities: { promptCapabilities: { embeddedContext: true } } });
  }
  if (request.method === "session/new") reply({ sessionId, configOptions: configOptions() });
  if (request.method === "session/set_config_option") {
    if (request.params.configId === "model") process.model = request.params.value;
    if (request.params.configId === "mode") process.mode = request.params.value;
    reply({ configOptions: configOptions() });
  }
  if (request.method === "session/cancel" && process.pending !== undefined) {
    // 有些 adapter 收到 cancel 後仍回 end_turn。
    deliver({ id: process.pending, result: { stopReason: window.__endTurnOnCancel ? "end_turn" : "cancelled" } });
    process.pending = undefined;
  }
  if (request.method === "session/prompt") {
    const text = request.params.prompt.find((block) => block.type === "text")?.text ?? "";
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply: " + text.slice(0, 40) } });
    if (text.startsWith("slow")) {
      process.pending = request.id;
      window.__finishTurn = (stopReason = "end_turn") => {
        deliver({ id: process.pending, result: { stopReason } });
        process.pending = undefined;
      };
    } else {
      reply({ stopReason: "end_turn" });
    }
  }
}
"""

COMPOSER = """
window.__shellRuns = [];
window.__edits = [];
window.__lineReads = [];
export async function composerRunShell(cwd, command, shell) {
  window.__shellRuns.push({ cwd, command, shell });
  return { exitCode: command.includes("fail") ? 2 : 0, stdout: "out of " + command + "\\n", stderr: "",
    truncated: false, timedOut: false };
}
export async function composerListFiles(cwd) {
  return { files: ["README.md", "docs/guide.md", "src/app/domain.ts", "src/main.rs"], truncated: false, git: true };
}
export async function composerReadLines(cwd, path, start, end) {
  window.__lineReads.push({ cwd, path, start, end });
  return { path: cwd + "/" + path, text: "line " + start + "\\nline " + end + "\\n", start, end, truncated: false };
}
export function composerEditText(text, editor, cwd) {
  window.__edits.push({ text, editor, cwd });
  return new Promise((resolve) => { window.__finishEdit = (value) => resolve({ text: value, returnedEarly: false }); });
}
"""

PATH = """
export async function homeDir() { return "/repo"; }
export async function isAbsolute(path) { return path.startsWith("/"); }
export async function resolve(path) { return "/repo/" + path; }
"""

PROMPTS = "() => window.__acpWrites.filter(x => x.method === 'session/prompt').map(x => x.params.prompt)"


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
            ("**/src/ipc/composer.ts", COMPOSER),
            ("**/src/ipc/notify.ts", NOTIFY),
            ("**/@tauri-apps_api_path.js*", PATH),
        ]:
            mock(pattern, source)
        boot(page)
        page.evaluate("""async () => (await import('/src/store/settings.ts')).useSettingsStore.setState({
          acpEditor: 'code --wait',
        })""")
        page.locator(".sidebar-session-launchers").first.click()
        page.get_by_role("menuitem", name="ACP", exact=True).click()
        page.get_by_role("menuitem", name="Claude Code (ACP)", exact=True).click()
        pane = page.locator('.pane[data-active="true"]')
        prompt = pane.locator("[data-agent-input]")
        expect(prompt).to_be_enabled()
        expect(prompt).to_be_focused()
        expect(pane.locator(".acp-model")).to_have_text("Sample model")

        # ── 1. 執行中送出：Enter 排隊（只有一格），本輪結束後自動送出 ──
        prompt.fill("slow first")
        prompt.press("Enter")
        expect(pane.locator(".acp-cancel")).to_be_visible()
        expect(prompt).to_be_enabled()
        expect(prompt).to_be_focused()
        expect(prompt).to_have_attribute("placeholder", "代理程式處理中，Enter 排隊、Ctrl+Enter 插話給 Claude Code")
        queued = pane.locator(".acp-queued")
        prompt.fill("queued one")
        prompt.press("Enter")
        expect(queued).to_contain_text("queued one")
        expect(prompt).to_have_value("")
        prompt.fill("queued two")
        prompt.press("Enter")
        expect(queued).to_have_count(1)
        expect(queued).to_contain_text("queued two")
        r.eq("queued messages wait for the turn", page.evaluate(PROMPTS + ".length"), 1)
        queued.get_by_role("button", name="取消排隊的訊息").click()
        expect(queued).to_have_count(0)
        prompt.fill("/clear")
        prompt.press("Enter")
        expect(queued).to_contain_text("/clear")
        prompt.fill("queued three")
        prompt.press("Enter")
        page.evaluate("window.__finishTurn()")
        expect(queued).to_have_count(0)
        page.wait_for_function(PROMPTS + ".length === 2")
        r.eq("the queued message is sent when the turn ends", page.evaluate(PROMPTS + "[1]"),
             [{"type": "text", "text": "queued three"}])

        # ── 2. Ctrl+Enter 插話：取消本輪後立刻送出 ──
        prompt.fill("slow second")
        prompt.press("Enter")
        expect(pane.locator(".acp-cancel")).to_be_visible()
        prompt.fill("interject now")
        prompt.press("Control+Enter")
        page.wait_for_function(PROMPTS + ".length === 4")
        r.check("interjecting cancels the running turn first", page.evaluate(
            "() => window.__acpWrites.some(x => x.method === 'session/cancel')"))
        r.eq("the interjection is sent after the cancel", page.evaluate(PROMPTS + "[3]"),
             [{"type": "text", "text": "interject now"}])
        expect(pane.locator(".acp-cancel")).to_have_count(0)

        # ── 3. ! shell 模式 ──
        field = pane.locator(".acp-compose-field")
        prompt.press("!")
        expect(field).to_have_attribute("data-mode", "shell")
        expect(pane.locator(".acp-shell-badge")).to_have_text("本機指令")
        expect(prompt).to_have_value("")
        prompt.press("Backspace")
        expect(field).not_to_have_attribute("data-mode", "shell")
        prompt.press("!")
        prompt.press_sequentially("git status")
        prompt.press("Escape")
        expect(field).not_to_have_attribute("data-mode", "shell")
        prompt.fill("")
        prompt.press("!")
        prompt.press_sequentially("ls -la")
        prompt.press("Enter")
        shell_entry = pane.locator(".acp-shell")
        expect(shell_entry).to_contain_text("ls -la")
        expect(shell_entry).to_contain_text("out of ls -la")
        expect(shell_entry).to_contain_text("結束碼 0")
        r.eq("shell runs in the session cwd", page.evaluate("window.__shellRuns[0]"),
             {"cwd": "/repo", "command": "ls -la", "shell": ""})
        r.eq("a shell run is not sent to the agent", page.evaluate(PROMPTS + ".length"), 4)
        expect(field).not_to_have_attribute("data-mode", "shell")
        chips = pane.locator(".acp-shell-chip")
        expect(chips).to_have_text(["$ ls -la×"])
        prompt.press("!")
        prompt.press_sequentially("make fail")
        prompt.press("Enter")
        expect(chips).to_have_count(2)
        chips.nth(1).get_by_role("button").click()
        expect(chips).to_have_count(1)
        prompt.fill("check this")
        prompt.press("Enter")
        page.wait_for_function(PROMPTS + ".length === 5")
        sent = page.evaluate(PROMPTS + "[4]")
        r.eq("the shell result is attached as a second text block", [b["type"] for b in sent], ["text", "text"])
        r.check("the attachment carries command, exit code and output",
                "$ ls -la" in sent[1]["text"] and "Exit code: 0" in sent[1]["text"] and "out of ls -la" in sent[1]["text"])
        expect(chips).to_have_count(0)
        expect(pane.locator(".acp-user").last).to_contain_text("$ ls -la")

        # ── 4. @ 檔案提及 ──
        mentions = pane.get_by_role("listbox", name="檔案")
        prompt.fill("")
        prompt.press_sequentially("look @mai")
        expect(mentions.get_by_role("option").first).to_contain_text("src/main.rs")
        prompt.press("Enter")
        expect(prompt).to_have_value("look @src/main.rs ")
        expect(mentions).to_have_count(0)
        prompt.press_sequentially("@READ")
        prompt.press("Tab")
        expect(prompt).to_have_value("look @src/main.rs @README.md ")
        prompt.fill("fix @src/main.rs#3-4 and @README.md, ask @someone")
        prompt.press("Enter")
        page.wait_for_function(PROMPTS + ".length === 6")
        sent = page.evaluate(PROMPTS + "[5]")
        r.eq("mentions become an embedded range and a resource link", sent, [
            {"type": "text", "text": "fix @src/main.rs#3-4 and @README.md, ask @someone"},
            {"type": "resource", "resource": {"uri": "file:///repo/src/main.rs#L3-4", "mimeType": "text/plain",
                                              "text": "line 3\nline 4\n"}},
            {"type": "resource_link", "name": "README.md", "uri": "file:///repo/README.md"},
        ])
        r.eq("only the ranged mention is read", page.evaluate("window.__lineReads"),
             [{"cwd": "/repo", "path": "src/main.rs", "start": 3, "end": 4}])

        # ── 5. Ctrl+E 外部編輯器 ──
        prompt.fill("draft text")
        prompt.press("Control+e")
        expect(pane.locator(".acp-editing")).to_be_visible()
        r.check("the composer is read-only while editing", prompt.evaluate("element => element.readOnly"))
        r.eq("the editor gets the draft and the configured command", page.evaluate("window.__edits[0]"),
             {"text": "draft text", "editor": "code --wait", "cwd": "/repo"})
        page.evaluate("window.__finishEdit('edited\\r\\nsecond line\\r\\n')")
        expect(prompt).to_have_value("edited\nsecond line")
        expect(pane.locator(".acp-editing")).to_have_count(0)
        r.check("the composer is editable again", not prompt.evaluate("element => element.readOnly"))
        prompt.fill("")

        # ── 6. Shift+Tab 模式、F2 模型 ──
        mode = pane.get_by_role("combobox", name="權限模式")
        expect(mode).to_have_value("default")
        prompt.press("Shift+Tab")
        expect(mode).to_have_value("plan")
        expect(pane.locator(".acp-flash")).to_have_text("已切換模式：Plan")
        expect(prompt).to_be_focused()
        prompt.press("Shift+Tab")
        expect(mode).to_have_value("default")
        model = pane.locator(".acp-model")
        prompt.press("F2")
        expect(model).to_have_text("Fast model")
        expect(pane.locator(".acp-flash")).to_have_text("已切換模型：Fast model")
        prompt.press("F2")
        expect(model).to_have_text("Deep model")
        # F2 不改最近清單；明確在選單選擇才算「最近使用」，之後 F2 只在最近用過的模型間循環。
        model.click()
        pane.get_by_role("group", name="代理程式設定").get_by_role("button", name="Fast model").click()
        expect(model).to_have_text("Fast model")
        prompt.focus()
        prompt.press("F2")
        expect(model).to_have_text("Sample model")
        prompt.press("F2")
        expect(model).to_have_text("Fast model")
        recent = page.evaluate("JSON.parse(localStorage.getItem('helm.acpRecentModels'))")
        r.eq("recent models are stored per launcher, newest first", list(recent.values()), [["fast", "sample"]])

        # ── 7. 使用者取消或本輪失敗時，一般排隊的訊息保留不送 ──
        count = page.evaluate(PROMPTS + ".length")
        prompt.fill("slow third")
        prompt.press("Enter")
        expect(pane.locator(".acp-cancel")).to_be_visible()
        prompt.fill("after cancel")
        prompt.press("Enter")
        expect(queued).to_contain_text("已排隊")
        prompt.press("Escape")
        expect(pane.locator(".acp-cancel")).to_have_count(0)
        expect(queued).to_have_attribute("data-held", "true")
        expect(queued).to_contain_text("未送出：本輪已取消")
        page.wait_for_timeout(300)
        r.eq("Esc keeps the queued message unsent", page.evaluate(PROMPTS + ".length"), count + 1)
        prompt.fill("typed meanwhile")
        queued.get_by_role("button", name="放回草稿").click()
        expect(queued).to_have_count(0)
        expect(prompt).to_have_value("after cancel\ntyped meanwhile")

        prompt.fill("slow fourth")
        prompt.press("Enter")
        prompt.fill("after end_turn cancel")
        prompt.press("Enter")
        page.evaluate("window.__endTurnOnCancel = true")
        pane.locator(".acp-cancel").click()
        expect(queued).to_contain_text("未送出：本輪已取消")
        page.evaluate("window.__endTurnOnCancel = false")
        r.eq("a cancel answered with end_turn still holds the message", page.evaluate(PROMPTS + ".length"), count + 2)
        queued.get_by_role("button", name="送出", exact=True).click()
        expect(queued).to_have_count(0)
        page.wait_for_function(f"{PROMPTS}.length === {count + 3}")
        r.eq("Send releases a held message", page.evaluate(PROMPTS + ".at(-1)"),
             [{"type": "text", "text": "after end_turn cancel"}])

        prompt.fill("slow fifth")
        prompt.press("Enter")
        prompt.fill("after refusal")
        prompt.press("Enter")
        page.evaluate("window.__finishTurn('refusal')")
        expect(queued).to_contain_text("未送出：本輪失敗")
        r.eq("a refused turn holds the message", page.evaluate(PROMPTS + ".length"), count + 4)
        queued.get_by_role("button", name="取消排隊的訊息").click()
        expect(queued).to_have_count(0)

        ctx.close()
        browser.close()
    return r.report("ACP composer")


if __name__ == "__main__":
    sys.exit(main())
