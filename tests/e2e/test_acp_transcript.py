"""ACP 對話紀錄：工具分組、思考內容切換、tokens/秒、時間軸、審批展開與自動核准。

純函式（分組、時間軸、選項挑選、截斷、速度）由 tests/acp-*.test.ts 涵蓋；這裡驗證它們
接到真正的 AcpView、命令面板、WhichKey 與通知中心之後的行為。轉接器以替身取代。
"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from harness import Results, boot, dev_server, fresh_page
from playwright.sync_api import expect, sync_playwright
from test_ctl import CTL, PTY
from test_notification_actions import NOTIFY

BACKGROUND = """
export async function readImageDataUrl(path) {
  if (path.includes("missing")) throw new Error("not found");
  return "data:image/svg+xml," + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="40" height="80" fill="teal"/><rect x="40" width="40" height="80" fill="purple"/></svg>');
}
"""

ACP = """
const processes = new Map();
window.__acpWrites = [];
export async function acpSpawn(options, receive) {
  const deliver = (msg) => receive({ type: "line", line: JSON.stringify({ jsonrpc: "2.0", ...msg }) });
  processes.set(options.id, { deliver });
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
  const text = (value) => ({ type: "text", text: value });
  if (request.method === "initialize") reply({ protocolVersion: 1, agentCapabilities: {}, authMethods: [] });
  if (request.method === "session/new") reply({ sessionId });
  if (request.method === "session/prompt") {
    const prompt = request.params.prompt[0].text;
    if (prompt === "tools") {
      update({ sessionUpdate: "agent_thought_chunk", messageId: "th", content: text("secret reasoning") });
      for (const n of ["one", "two", "three"]) {
        update({ sessionUpdate: "tool_call", toolCallId: n, title: "Read " + n, kind: "read", status: "pending" });
        update({ sessionUpdate: "tool_call_update", toolCallId: n, status: "completed",
          content: [{ type: "content", content: text("output of " + n) }] });
      }
      update({ sessionUpdate: "agent_message_chunk", messageId: "m", content: text("All read.") });
      setTimeout(() => reply({ stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 50, totalTokens: 60 } }), 1200);
    } else if (prompt === "running") {
      update({ sessionUpdate: "tool_call", toolCallId: "r1", title: "Search a", kind: "search", status: "completed" });
      update({ sessionUpdate: "tool_call", toolCallId: "r2", title: "Search b", kind: "search", status: "in_progress" });
      window.__finishRunning = () => {
        update({ sessionUpdate: "tool_call_update", toolCallId: "r2", status: "completed" });
        reply({ stopReason: "end_turn" });
      };
    } else if (prompt.startsWith("perm")) {
      const long = Array.from({ length: 30 }, (_, i) => "echo line " + i).join("\\n");
      const toolCall = { toolCallId: "p-" + prompt, title: "Run script", kind: "execute", status: "pending",
        rawInput: long };
      update({ sessionUpdate: "tool_call", ...toolCall });
      const options = prompt === "perm-auto" ? [
        { optionId: "always", name: "Always allow", kind: "allow_always" },
        { optionId: "once", name: "Allow once", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ] : [
        { optionId: "always", name: "Always allow", kind: "allow_always" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ];
      window.__permissionAnswer = undefined;
      deliver({ id: "perm-" + prompt, method: "session/request_permission", params: { sessionId, toolCall, options } });
      window.__finishPerm = () => reply({ stopReason: "end_turn" });
    } else if (prompt === "stream") {
      // 約 28KB 的回覆，每 16ms 一塊。
      const part = (i) => `## Part ${i}\\n\\nSome **bold** text with \\`code\\` and [a link](https://example.com/${i}) `
        + "that keeps going. ".repeat(8) + `\\n\\n- item one\\n- item two\\n\\n| a | b |\\n|---|---|\\n| ${i} | x |\\n\\n`;
      let rest = Array.from({ length: 100 }, (_, i) => part(i)).join("").slice(0, 30_000) + "\\n\\nSTREAM-END";
      window.__streamChunks = Math.ceil(rest.length / 200);
      const timer = setInterval(() => {
        update({ sessionUpdate: "agent_message_chunk", messageId: "s", content: text(rest.slice(0, 200)) });
        rest = rest.slice(200);
        if (!rest) { clearInterval(timer); reply({ stopReason: "end_turn" }); }
      }, 16);
    } else if (prompt === "manual") {
      // 由測試決定每一塊何時送達。
      window.__push = (value) => update({ sessionUpdate: "agent_message_chunk", messageId: "manual", content: text(value) });
      window.__end = () => reply({ stopReason: "end_turn" });
    } else {
      update({ sessionUpdate: "agent_message_chunk", messageId: "x" + request.id, content: text("ok " + prompt) });
      reply({ stopReason: "end_turn" });
    }
  }
  if (request.result?.outcome) {
    window.__permissionAnswer = request.result.outcome;
    update({ sessionUpdate: "tool_call_update", toolCallId: "p-" + (request.id.slice(5)), status: "completed" });
    window.__finishPerm?.();
  }
}
"""

PATH = """
export async function homeDir() { return "/repo"; }
export async function isAbsolute(path) { return path.startsWith("/"); }
export async function resolve(path) { return "/repo/" + path; }
"""


def count_markdown_renders(route):
    """包住 react-markdown 的預設匯出，計算實際解析次數（DOM 沒變的重繪也算）。"""
    url = route.request.url
    if url.endswith("&raw"):
        route.continue_()
        return
    route.fulfill(content_type="text/javascript", body=f"""
import Markdown from "{url}&raw";
export * from "{url}&raw";
export default function Counted(props) {{
  window.__markdownRenders = (window.__markdownRenders || 0) + 1;
  return Markdown(props);
}}
""")


def main():
    r = Results()
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        ctx, page = fresh_page(browser)

        def mock(pattern, source):
            page.route(pattern, lambda route: route.fulfill(body=source, content_type="text/javascript"))

        for pattern, source in [
            ("**/src/ipc/pty.ts", PTY), ("**/src/ipc/ctl.ts", CTL), ("**/src/ipc/acp.ts", ACP),
            ("**/src/ipc/notify.ts", NOTIFY), ("**/src/ipc/background.ts", BACKGROUND), ("**/@tauri-apps_api_path.js*", PATH),
        ]:
            mock(pattern, source)
        page.route("**/deps/react-markdown.js*", count_markdown_renders)
        boot(page)
        shell_id = page.evaluate("""async () => (await import('/src/store/sessions.ts')).useSessionStore.getState().activeId""")
        page.locator(".sidebar-session-launchers").first.click()
        page.get_by_role("menuitem", name="ACP", exact=True).click()
        page.get_by_role("menuitem", name="Claude Code (ACP)", exact=True).click()
        pane = page.locator('.pane[data-active="true"]')
        prompt = pane.locator("[data-agent-input]")
        expect(prompt).to_be_enabled()

        def send(text):
            prompt.fill(text)
            prompt.press("Enter")

        def idle():
            expect(pane.locator(".acp-status")).to_have_attribute("data-state", "ready", timeout=10_000)

        # ── 工具分組、思考內容、tokens/秒 ──
        send("tools")
        expect(pane.locator(".acp-tool-group")).to_have_count(1)
        idle()
        heading = pane.locator(".acp-tool-group-heading")
        expect(heading).to_contain_text("3 個工具呼叫")
        expect(heading).to_contain_text("3 個完成")
        r.eq("a finished group is collapsed by default", pane.locator(".acp-tool-group .acp-tool").count(), 0)
        heading.click()
        expect(pane.locator(".acp-tool-group .acp-tool")).to_have_count(3)
        heading.click()
        expect(pane.locator(".acp-tool-group .acp-tool")).to_have_count(0)
        expect(pane.locator(".acp-thought-hidden")).to_have_text("… 已隱藏思考內容")
        r.eq("hidden thinking does not render its text", pane.locator(".acp-thought").count(), 0)
        tps = pane.locator(".acp-tps")
        expect(tps).to_have_count(1)
        expect(tps).to_contain_text("tok/s")
        r.eq("the speed is the reported tokens over the turn time", page.evaluate(
            "() => { const m = document.querySelector('.pane[data-active=true] .acp-tps').title.match(/(\\d+) 個 token，耗時 ([\\d.]+) 秒/); "
            "return m ? [m[1], Number(m[2]) >= 1.1] : null }"), ["50", True])
        pane.get_by_role("button", name="思考", exact=True).click()
        expect(pane.locator(".acp-thought")).to_have_count(1)
        expect(pane.locator(".acp-thought-hidden")).to_have_count(0)
        r.eq("the thinking toggle is a global setting stored in localStorage",
             page.evaluate("localStorage.getItem('helm.acpShowThoughts')"), "true")
        pane.get_by_role("button", name="思考", exact=True).click()
        expect(pane.locator(".acp-thought-hidden")).to_have_count(1)

        send("plain")
        idle()
        r.eq("no reported tokens means no speed is shown", pane.locator(".acp-tps").count(), 0)

        # ── 長回覆串流：降低 Markdown 重新解析次數，結尾仍完整出現 ──
        page.evaluate("window.__markdownRenders = 0")
        send("stream")
        idle()
        expect(pane.locator(".acp-markdown").last).to_contain_text("STREAM-END", timeout=2_000)
        renders = page.evaluate("window.__markdownRenders")
        # 開發模式的 StrictMode 會讓每次解析計為兩次。
        chunks = page.evaluate("window.__streamChunks")
        r.check(f"{chunks} chunks cause far fewer Markdown renders", 0 < renders < 100, str(renders))
        r.check("the transcript still follows the end", page.evaluate(
            """() => { const el = document.querySelector('.pane[data-active=true] .acp-transcript');
            return el.scrollHeight - el.scrollTop - el.clientHeight < 2 }"""))

        # ── 節流中：持續增長的程式碼不上色，複製鈕仍拿到已收到的全部內容 ──
        send("manual")
        page.wait_for_function("window.__push !== undefined")
        early = page.evaluate("""async () => {
          const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
          window.__push("long text. ".repeat(3000) + "\\n\\n```js\\n");
          let spans = 0;
          for (let i = 0; i < 30; i++) {
            window.__push(`const v${i} = ${i};\\n`);
            await sleep(50);
            spans = Math.max(spans, document.querySelectorAll('.pane[data-active=true] code.language-js span').length);
          }
          return spans;
        }""")
        r.eq("growing code is not highlighted while text is pending", early, 0)
        stale, copied = page.evaluate("""async () => {
          Object.defineProperty(navigator, 'clipboard', { configurable: true,
            value: { writeText: async (value) => { window.__copied = value; } } });
          const code = () => [...document.querySelectorAll('.pane[data-active=true] code.language-js')].at(-1);
          const frame = () => new Promise((done) => requestAnimationFrame(done));
          window.__push("const LAST_A = 1;\\n");
          const deadline = performance.now() + 5_000;
          while (!code().textContent.includes("LAST_A")) {
            if (performance.now() > deadline) throw new Error("LAST_A was never rendered");
            await frame();
          }
          window.__push("const LAST_B = 2;\\n");
          await frame(); await frame();
          const stale = !code().textContent.includes("LAST_B");
          code().closest('.acp-code-block').querySelector('.acp-copy').click();
          return [stale, window.__copied];
        }""")
        r.check("the screen was behind when copying", stale)
        r.check("the code copy button includes all received text",
                "const v0 = 0;" in copied and "const LAST_B = 2;" in copied, copied[-80:])
        page.evaluate("window.__end()")
        idle()
        expect(pane.locator("code.language-js span").first).to_be_visible()

        # ── 已閉合的程式碼區塊：後面的文字還在串流也照常上色 ──
        page.evaluate("window.__push = undefined")
        send("manual")
        page.wait_for_function("window.__push !== undefined")
        closed = page.evaluate("""async () => {
          const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
          window.__push("long text. ".repeat(3000) + "\\n\\n```js\\nconst closed = 1;\\n```\\n\\n");
          let spans = 0;
          for (let i = 0; i < 30; i++) {
            window.__push("more prose. ");
            await sleep(50);
            const code = [...document.querySelectorAll('.pane[data-active=true] code.language-js')].at(-1);
            if (code?.textContent.includes("closed")) spans = Math.max(spans, code.querySelectorAll('span').length);
          }
          return spans;
        }""")
        r.check("a closed code block is highlighted while later prose streams", closed > 0, str(closed))
        page.evaluate("window.__end()")
        idle()

        # ── 執行中的工具不能被藏在收合的組裡 ──
        send("running")
        expect(pane.locator(".acp-tool-group .acp-tool")).to_have_count(2)
        page.evaluate("window.__finishRunning()")
        idle()
        r.eq("the group collapses again once nothing is running",
             pane.locator(".acp-tool-group").nth(1).locator(".acp-tool").count(), 0)

        # ── 審批：長內容在原地展開 ──
        send("perm-manual")
        permission = pane.locator(".acp-permission")
        expect(permission).to_be_visible()
        before = permission.locator("pre").inner_text()
        expand = permission.get_by_role("button", name="展開全部")
        expect(expand).to_be_visible()
        r.eq("long details are cut", "echo line 29" not in before, True)
        expand.click()
        expect(permission.locator("pre")).to_contain_text("echo line 29")
        permission.get_by_role("button", name="收合").click()
        r.eq("collapsing restores the preview", "echo line 29" not in permission.locator("pre").inner_text(), True)
        permission.get_by_role("button", name="Deny").click()
        idle()

        # ── 自動核准 ──
        auto = pane.get_by_role("switch", name="自動核准")
        r.eq("auto-approve starts off", auto.get_attribute("aria-checked"), "false")
        r.eq("no pane warning before it is on", page.locator(".pane-badge-auto").count(), 0)
        auto.click()
        expect(pane.get_by_role("switch", name="⚠ 自動核准中")).to_have_attribute("aria-checked", "true")
        expect(page.locator('.pane[data-active="true"] .pane-badge-auto')).to_be_visible()
        send("perm-auto")
        page.wait_for_function("window.__permissionAnswer !== undefined")
        r.eq("auto-approve selects allow_once, never allow_always",
             page.evaluate("window.__permissionAnswer"), {"outcome": "selected", "optionId": "once"})
        r.eq("no approval is shown for an auto-approved request", pane.locator(".acp-permission").count(), 0)
        idle()
        stored = page.evaluate("""async () => (await import('/src/store/notifications.ts')).useNotificationsStore.getState().items
          .filter((n) => n.kind === 'script').map((n) => n.text)""")
        r.check("the auto-approval is recorded in the notification center naming the tool",
                len(stored) == 1 and "Run script" in stored[0], str(stored))
        r.eq("auto-approve is never persisted", page.evaluate(
            "Object.keys(localStorage).filter((k) => /auto.?approve/i.test(k))"), [])
        send("perm-noonce")
        expect(pane.locator(".acp-permission")).to_be_visible()
        r.eq("without an allow_once option the approval is shown as usual",
             pane.locator(".acp-permission-options button").count(), 2)
        pane.locator(".acp-permission").get_by_role("button", name="Deny").click()
        idle()
        pane.get_by_role("switch", name="⚠ 自動核准中").click()
        expect(page.locator(".pane-badge-auto")).to_have_count(0)

        # ── 命令面板切換自動核准 ──
        page.keyboard.press("Control+Shift+P")
        page.locator(".palette input").fill("自動核准")
        page.keyboard.press("Enter")
        expect(pane.get_by_role("switch", name="⚠ 自動核准中")).to_be_visible()
        pane.get_by_role("switch", name="⚠ 自動核准中").click()

        # ── 時間軸 ──
        # 新版 Chromium 的 scrollIntoView 回傳 Promise，CI 固定的舊版不會；在這裡模擬，
        # 才抓得到「effect 直接回傳它，React 當成清理函式呼叫而崩潰」。
        page.evaluate("""() => {
          const scroll = Element.prototype.scrollIntoView;
          Element.prototype.scrollIntoView = function (...args) {
            scroll.apply(this, args);
            return Promise.resolve();
          };
        }""")
        prompt.focus()
        page.keyboard.press("Control+a")
        page.keyboard.press("j")
        dialog = page.get_by_role("dialog", name="跳到你送過的訊息")
        expect(dialog).to_be_visible()
        options = dialog.get_by_role("option")
        sent = page.evaluate("window.__acpWrites.filter((x) => x.method === 'session/prompt').length")
        r.eq("the timeline lists every message sent", options.count(), sent)
        expect(options.last).to_have_attribute("aria-selected", "true")
        dialog.press("k")
        dialog.press("g")
        expect(options.first).to_have_attribute("aria-selected", "true")
        expect(options.first).to_contain_text("tools")
        dialog.press("Enter")
        expect(dialog).to_have_count(0)
        expect(pane.locator(".acp-user.acp-jump-flash")).to_have_count(1)
        r.eq("the jump scrolled the first message into view", page.evaluate(
            """() => { const el = document.querySelector('.pane[data-active=true] .acp-user'); const box = el.getBoundingClientRect();
            const host = document.querySelector('.pane[data-active=true] .acp-transcript').getBoundingClientRect();
            return box.top >= host.top - 1 && box.bottom <= host.bottom }"""), True)
        page.keyboard.press("Control+a")
        page.keyboard.press("j")
        expect(dialog).to_be_visible()
        dialog.press("Escape")
        expect(dialog).to_have_count(0)

        # ── 背景圖：ACP 窗格與終端機一樣透出圖 ──
        def set_background(path):
            page.evaluate("""async (path) => (await import('/src/store/settings.ts'))
              .useSettingsStore.getState().setBackgroundImage(path)""", path)

        def alphas():
            return page.evaluate("""() => {
              const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
              return ['.acp-pane', '.acp-composer', '.acp-drawer', '.acp-header'].map((selector) => {
                const element = document.querySelector('.pane[data-active=true] ' + selector);
                ctx.clearRect(0, 0, 1, 1);
                ctx.fillStyle = getComputedStyle(element).backgroundColor;
                ctx.fillRect(0, 0, 1, 1);
                return Math.round(ctx.getImageData(0, 0, 1, 1).data[3] / 2.55);
              });
            }""")

        prompt.focus()
        page.keyboard.press("Control+a")
        page.keyboard.press("d")
        expect(pane.locator(".acp-drawer")).to_be_visible()
        r.eq("without a background image the ACP pane is opaque", alphas(), [100, 100, 100, 100])
        set_background("/bg.svg")
        expect(page.locator('.app[data-bg-image="true"]')).to_have_count(1)
        r.eq("the background image shows through the ACP pane, composer, drawer and header",
             alphas(), [0, 0, 0, 68])
        set_background("/missing.png")
        expect(page.locator('.app[data-bg-image="true"]')).to_have_count(0)
        r.eq("an unreadable background image leaves the ACP pane opaque", alphas(), [100, 100, 100, 100])
        set_background("")

        # ── 不是 ACP 時停用 ──
        page.locator(f'.session-item[data-session-id="{shell_id}"]').click()
        page.keyboard.press("Control+a")
        expect(page.locator(".whichkey-row[data-enabled='false']").filter(has_text="跳到你送過的訊息")).to_have_count(1)
        page.keyboard.press("j")
        expect(page.get_by_role("dialog", name="跳到你送過的訊息")).to_have_count(0)

        ctx.close()
        browser.close()
    return r.report("ACP transcript")


if __name__ == "__main__":
    sys.exit(main())
