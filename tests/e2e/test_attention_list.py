"""側欄篩選「待處理」：跨 Space 的單一清單（180 px 寬）。"""
import os
import sys

from harness import boot, dev_server, fresh_page
from playwright.sync_api import expect, sync_playwright

SEED = """async () => {
  const { useSessionStore } = await import('/src/store/sessions.ts');
  const { useWorkspaceStore } = await import('/src/store/workspaces.ts');
  const { useSettingsStore } = await import('/src/store/settings.ts');
  useSettingsStore.getState().setSidebarWidth(180);
  const ws = useWorkspaceStore.getState();
  const s = useSessionStore.getState();
  const helm = ws.workspaces[0].id;
  ws.renameWorkspace(helm, 'Helm');
  const api = ws.createWorkspace();
  ws.renameWorkspace(api, 'API Gateway with a long name');
  const add = (space, title, state, text, kind) => {
    const id = s.createSession(undefined, space, undefined, undefined, { activate: false });
    s.setDetectedAgent(id, 'claude-code', 'Claude Code');
    s.renameSession(id, title);
    s.setAgentState(id, 'thinking');
    if (state) s.setAgentState(id, state, text, kind);
    return id;
  };
  return {
    api,
    first: s.activeId,
    busy: add(helm, 'busy'),
    done: add(helm, 'finished', 'done'),
    error: add(api, 'broken', 'error'),
    waiting: add(api, 'a waiting session with a long title', 'waiting', 'npm install something', 'approval'),
    question: add(helm, 'asking', 'waiting', 'xlsx or csv?', 'question'),
  };
}"""

STATE = """async ([id, ...args]) => {
  const { useSessionStore } = await import('/src/store/sessions.ts');
  useSessionStore.getState().setAgentState(id, ...args);
}"""

ACTIVE = """async () => {
  const { useSessionStore } = await import('/src/store/sessions.ts');
  return useSessionStore.getState().activeId;
}"""

CLIPPED = "els => els.filter(e => e.scrollWidth > e.clientWidth).map(e => e.textContent)"


def main() -> int:
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        context, page = fresh_page(browser, width=800, height=600)
        boot(page)
        page.wait_for_timeout(500)
        ids = page.evaluate(SEED)
        option = page.locator('[data-filter="attention"]')
        expect(option).to_have_text("待處理 4")
        option.click()

        rows = page.locator(".session-list .session-item")
        order = lambda: rows.evaluate_all("els => els.map(e => e.dataset.sessionId)")
        row = lambda key: page.locator(f'.session-item[data-session-id="{ids[key]}"]')
        # 依狀態分段，段內依 Space 順序；取代 Space 導覽與目前 Space 的標題。
        assert order() == [ids[k] for k in ("question", "waiting", "error", "done")], order()
        expect(page.locator(".session-category")).to_have_text(["2 待回應", "1 錯誤", "1 待檢視"])
        expect(page.locator(".space-navigation, .workspace-head, .archived-section")).to_have_count(0)
        for part in ("API Gateway", "待審批", "npm install something"):
            expect(row("waiting").locator(".session-detail")).to_contain_text(part)
        expect(row("question").locator(".session-detail")).to_contain_text("待回答")
        expect(row("error").locator(".session-detail")).to_have_text("API Gateway with a long name")

        # 固定兩行高，窄側欄也不溢出；滑過與確認關閉都不改變列高。
        heights = rows.evaluate_all("els => els.map(e => e.offsetHeight)")
        assert len(set(heights)) == 1, heights
        assert page.locator(".session-list").evaluate("e => e.scrollWidth <= e.clientWidth")
        row("waiting").hover()
        if shot := os.environ.get("HELM_SHOT"):
            page.screenshot(path=shot, clip={"x": 0, "y": 0, "width": 260, "height": 600})
        row("waiting").locator(".close").click()
        height = row("waiting").evaluate("e => e.offsetHeight")
        assert height == heights[0], (height, heights)
        page.keyboard.press("Escape")
        expect(row("waiting").locator(".confirm-yes")).to_have_count(0)
        expect(rows).to_have_count(4)

        # 鍵盤：Ctrl+A g 進清單第一列，j 往下；排序鍵不作用。
        page.mouse.move(600, 300)
        page.locator('.pane[data-active="true"] .xterm-helper-textarea').focus()
        page.keyboard.press("Control+a")
        page.keyboard.press("g")
        expect(row("question")).to_be_focused()
        page.keyboard.press("Shift+J")
        assert order()[0] == ids["question"]
        page.keyboard.press("j")
        expect(row("waiting")).to_be_focused()

        # 有焦點的列換狀態 → 焦點跟著它；離開清單 → 落到同位置的列。
        page.evaluate(STATE, [ids["waiting"], "error"])
        expect(row("waiting")).to_be_focused()
        page.evaluate(STATE, [ids["waiting"], "thinking"])
        expect(row("waiting")).to_have_count(0)
        expect(row("done")).to_be_focused()
        expect(option).to_have_text("待處理 3")

        # 改名途中狀態改變：列留在原位、打到一半的字不會不見，列高也不變。
        page.keyboard.press("k")
        expect(row("error")).to_be_focused()
        page.keyboard.press("F2")
        rename = row("error").locator(".session-rename-input")
        rename.fill("half typed")
        assert row("error").evaluate("e => e.offsetHeight") == heights[0]
        page.evaluate(STATE, [ids["error"], "thinking"])
        expect(rename).to_be_focused()
        expect(rename).to_have_value("half typed")
        page.keyboard.press("Enter")
        expect(row("error")).to_have_count(0)
        page.evaluate(STATE, [ids["error"], "error"])
        expect(row("error").locator(".session-name")).to_have_text("half typed")

        # 點別的 Space 的列直接切過去。
        terminal = page.locator('.pane[data-active="true"] .xterm-helper-textarea')
        row("error").click()
        expect(row("error")).to_have_class("session-item active")
        expect(terminal).to_be_focused()
        # 未讀完成：看過後不計數，但留到切走為止，雙擊才不會落到補位的列。
        row("done").dblclick()
        expect(row("done").locator(".session-rename-input")).to_be_focused()
        page.keyboard.press("Escape")
        assert page.evaluate(ACTIVE) == ids["done"]
        expect(option).to_have_text("待處理 2")
        expect(row("done")).to_be_visible()
        row("error").click()
        expect(row("done")).to_have_count(0)
        expect(terminal).to_be_focused()

        # 看過的列又開始工作、再完成：人就在那個終端，不必再列出來。
        page.evaluate(STATE, [ids["done"], "thinking"])
        page.evaluate(STATE, [ids["done"], "done"])
        row("done").click()
        for state in ("thinking", "done"):
            page.evaluate("document.hasFocus = () => true")
            page.evaluate(STATE, [ids["done"], state])
        expect(row("done")).to_have_count(0)

        # 上方的列因第一下點擊而離開：連點的第二下不可切到或改名補位的列。
        for key in ("busy", "first"):
            page.evaluate(STATE, [ids[key], "thinking"])
        row("error").click()
        for key in ("busy", "done", "first"):
            page.evaluate(STATE, [ids[key], "thinking"])
            page.evaluate(STATE, [ids[key], "done"])
        finished = order()[-3:]
        page.locator(f'.session-item[data-session-id="{finished[0]}"]').click()
        page.wait_for_timeout(700)  # 超過雙擊間隔，下一次點擊重新計數
        # 誤觸的改名框會立刻被終端機搶走焦點而送出，畫面上看不到，所以監看狀態。
        page.evaluate("""async () => {
          const { useUiStore } = await import('/src/store/ui.ts');
          window.renamed = [];
          useUiStore.subscribe(s => { if (s.renamingSessionId) window.renamed.push(s.renamingSessionId); });
        }""")
        page.locator(f'.session-item[data-session-id="{finished[1]}"]').dblclick()
        page.wait_for_timeout(200)
        assert finished[0] not in order(), "precondition: the row above must have left"
        assert page.evaluate(ACTIVE) == finished[1]
        assert page.evaluate("window.renamed") == [], "the stray second press started a rename"
        for key in ("busy", "done", "first"):
            page.evaluate(STATE, [ids[key], "thinking"])

        # 焦點在終端機時，背景的狀態變化不搶焦點。
        page.evaluate(STATE, [ids["waiting"], "waiting", "again", "approval"])
        expect(row("waiting")).to_be_visible()
        expect(terminal).to_be_focused()

        # 英文介面的篩選標籤加上數量也不截斷。
        set_language = """async name => {
          const { useLanguageStore } = await import('/src/store/language.ts');
          useLanguageStore.getState().setName(name);
        }"""
        page.evaluate(set_language, "en")
        expect(option).to_have_text("Attention 3")
        clipped = page.locator(".sidebar-filter-option").evaluate_all(CLIPPED)
        assert clipped == [], clipped
        page.evaluate(set_language, "zh-TW")

        # 清單在有焦點時清空：顯示空訊息，焦點退到空訊息。
        row("question").focus()
        for key in ("waiting", "error", "question"):
            page.evaluate(STATE, [ids[key], "thinking"])
        expect(page.locator(".sidebar-filter-empty")).to_be_visible()
        expect(option).to_have_text("待處理")
        expect(page.locator(".sidebar-filter-empty")).to_be_focused()
        page.keyboard.press("Escape")
        expect(terminal).to_be_focused()
        page.keyboard.press("Control+a")
        page.keyboard.press("g")
        expect(page.locator(".sidebar-filter-empty")).to_be_focused()

        # 改名不在清單上的終端：切回「全部」，輸入框看得到。
        page.keyboard.press("Escape")
        page.keyboard.press("Control+a")
        page.keyboard.press("r")
        expect(page.locator(".session-rename-input")).to_be_focused()
        expect(page.locator('[data-filter="all"]')).to_have_attribute("aria-pressed", "true")
        page.keyboard.press("Escape")

        # 列上按 w 新增 Space 也一樣。
        page.evaluate(STATE, [ids["question"], "waiting", "again", "question"])
        option.click()
        row("question").focus()
        page.keyboard.press("w")
        expect(page.get_by_role("textbox", name="重新命名 Space")).to_be_focused()
        page.keyboard.press("Escape")
        option.click()

        # 新增 Space 要能命名：切回「全部」並開啟命名輸入框。
        page.get_by_role("button", name="新增 Space").click()
        page.get_by_role("menuitem", name="新增空白 Space").click()
        expect(page.get_by_role("textbox", name="重新命名 Space")).to_be_focused()
        expect(page.locator('[data-filter="all"]')).to_have_attribute("aria-pressed", "true")

        context.close()
        browser.close()
    print("  ok - cross-Space attention list: order, layout, keyboard, focus and activation")
    return 0


if __name__ == "__main__":
    sys.exit(main())
