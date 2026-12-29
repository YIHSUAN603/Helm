"""側欄列的狀態燈名稱、經過時間與 hover 摘要卡（180 px 寬）。"""
import os
import sys

from harness import boot, dev_server, fresh_page
from playwright.sync_api import expect, sync_playwright

SEED = """async () => {
  const { useSessionStore } = await import('/src/store/sessions.ts');
  const { useSettingsStore } = await import('/src/store/settings.ts');
  useSettingsStore.getState().setSidebarWidth(180);
  const s = useSessionStore.getState();
  const first = s.activeId;
  const add = (title) => {
    const id = s.createSession(undefined, undefined, undefined, undefined, { activate: false });
    s.setDetectedAgent(id, 'claude-code', 'Claude Code');
    s.renameSession(id, title);
    return id;
  };
  return { first, busy: add('a busy session with a rather long title'),
           waiting: add('waiting'), done: add('finished') };
}"""

STATE = """async ([id, ...args]) => {
  const { useSessionStore } = await import('/src/store/sessions.ts');
  useSessionStore.getState().setAgentState(id, ...args);
}"""

PATCH = """async ([id, patch]) => {
  const { useSessionStore } = await import('/src/store/sessions.ts');
  useSessionStore.setState(s => ({ sessions: s.sessions.map(x => x.id === id ? { ...x, ...patch } : x) }));
}"""


def main() -> int:
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        context, page = fresh_page(browser, width=800, height=600)
        page.clock.install()
        boot(page)
        page.clock.run_for(1000)
        ids = page.evaluate(SEED)
        row = lambda key: page.locator(f'.session-item[data-session-id="{ids[key]}"]')
        dot = lambda key: row(key).locator(".status-dot")
        time = lambda key: row(key).locator(".session-elapsed")
        state = lambda key, *args: page.evaluate(STATE, [ids[key], *args])
        rows = page.locator(".session-list .session-item")
        heights = lambda: rows.evaluate_all("els => els.map(e => e.offsetHeight)")
        expect(rows).to_have_count(4)
        before = heights()

        state("busy", "thinking")
        state("waiting", "waiting", "npm install", "approval")
        state("done", "thinking")
        state("done", "done")
        expect(dot("busy")).to_have_attribute("aria-label", "思考中")
        expect(dot("busy")).to_have_attribute("role", "img")
        expect(dot("waiting")).to_have_attribute("aria-label", "待審批")
        expect(dot("done")).to_have_attribute("aria-label", "完成")
        expect(dot("first")).to_have_attribute("aria-label", "閒置")
        # 看過的 done 讀作閒置；提問讀作待回答。
        row("done").click()
        expect(dot("done")).to_have_attribute("aria-label", "閒置")
        row("first").click()
        state("first", "waiting", "xlsx or csv?", "question")
        expect(dot("first")).to_have_attribute("aria-label", "待回答")
        state("first", "thinking")
        state("first", "done")
        page.mouse.move(700, 500)

        # 未滿一分鐘不顯示；之後由共用計時器更新，thinking → tool 不歸零。
        expect(page.locator(".session-elapsed")).to_have_count(0)
        page.clock.run_for(75_000)
        expect(time("busy")).to_have_text("1m")
        # 整列只唸一次狀態：時間在狀態燈名稱裡，畫面上的數字不唸。
        expect(dot("busy")).to_have_attribute("aria-label", "思考中，已 1m")
        expect(time("busy")).to_have_attribute("aria-hidden", "true")
        expect(time("done")).to_have_count(0)
        state("busy", "tool")
        page.clock.run_for(120_000)
        expect(time("busy")).to_have_text("3m")
        expect(dot("busy")).to_have_attribute("aria-label", "執行中，已 3m")
        state("waiting", "thinking")
        expect(time("waiting")).to_have_count(0)

        # 直接指定起點：較大的單位。
        page.evaluate("""async id => {
          const { useSessionStore } = await import('/src/store/sessions.ts');
          useSessionStore.setState(s => ({ sessions: s.sessions.map(x =>
            x.id === id ? { ...x, agentState: 'waiting', stateSince: Date.now() - 2 * 3600e3 } : x) }));
        }""", ids["waiting"])
        expect(time("waiting")).to_have_text("2h")

        # 列高不變、時間在列內，清單不出現水平捲動。
        assert heights() == before, (heights(), before)
        assert page.locator(".session-list").evaluate("e => e.scrollWidth <= e.clientWidth")
        box, row_box = time("busy").bounding_box(), row("busy").bounding_box()
        assert box["x"] + box["width"] <= row_box["x"] + row_box["width"], (box, row_box)
        if shot := os.environ.get("HELM_SHOT"):
            page.screenshot(path=shot + "-rows.png", clip={"x": 0, "y": 0, "width": 260, "height": 600})

        # 摘要卡：最後回覆、工作目錄、經過時間，沒有改名提示。
        page.evaluate(PATCH, [ids["busy"], {
            "cwd": "/Users/someone/projects/a-very-long-folder-name/packages/web-client",
            "lastReply": {"text": "All tests pass. " * 20, "at": 1},
        }])
        row("busy").hover()
        page.clock.run_for(600)
        peek = page.locator(".session-peek")
        expect(peek.locator(".session-peek-meta")).to_have_text("Claude Code · 執行中，已 3m")
        expect(peek).to_contain_text("💬 All tests pass.")
        expect(peek).to_contain_text("📁 …/")
        expect(peek).to_contain_text("web-client")
        expect(peek).not_to_contain_text("重新命名")
        reply = peek.locator(".session-peek-clamp")
        assert reply.evaluate("e => e.scrollHeight > e.clientHeight")
        if shot:
            page.screenshot(path=shot + "-peek.png", clip={"x": 0, "y": 0, "width": 520, "height": 600})
        page.mouse.move(700, 500)
        row("first").hover()
        page.clock.run_for(600)
        expect(peek).not_to_contain_text("💬")

        # 跨 Space 清單：第二行的種類不再唸一次，列高維持 46px。
        page.mouse.move(700, 500)
        page.locator('[data-filter="attention"]').click()
        expect(dot("waiting")).to_have_attribute("aria-label", "待回答，已 2h")
        expect(row("waiting").locator(".session-detail-kind")).to_have_attribute("aria-hidden", "true")
        expect(time("waiting")).to_have_text("2h")
        assert row("waiting").evaluate("e => e.offsetHeight") == 46
        page.locator('[data-filter="all"]').click()

        # 英文介面的 ACP 待審批列：不顯示時間，清單不出現水平捲動。
        # 瀏覽器模式沒有轉接器，等啟動失敗的收尾做完再設定狀態。
        acp = page.evaluate("""async () => {
          const { useSessionStore } = await import('/src/store/sessions.ts');
          const { useLanguageStore } = await import('/src/store/language.ts');
          useLanguageStore.getState().setName('en');
          return useSessionStore.getState().createSession(
            { label: 'Claude Code', command: '', profileId: 'claude-code', acp: { command: 'x', args: [] } });
        }""")
        page.clock.run_for(800)
        page.wait_for_timeout(500)
        page.evaluate(STATE, [acp, "waiting", "run it", "approval"])
        page.clock.run_for(5 * 60_000 + 15_000)
        acp_row = page.locator(f'.session-item[data-session-id="{acp}"]')
        expect(acp_row.locator(".sidebar-mode[data-alert]")).to_have_attribute("aria-hidden", "true")
        expect(acp_row.locator(".status-dot")).to_have_attribute("aria-label", "Approval for 5m")
        expect(acp_row.locator(".session-elapsed")).to_be_hidden()
        widths = page.locator(".session-list").evaluate("e => [e.scrollWidth, e.clientWidth]")
        assert widths[0] <= widths[1], ("ACP approval row overflows", widths)
        if shot:
            page.screenshot(path=shot + "-acp.png", clip={"x": 0, "y": 0, "width": 260, "height": 600})

        context.close()
        browser.close()
    print("  ok - session row status names, elapsed time and hover card")
    return 0


if __name__ == "__main__":
    sys.exit(main())
