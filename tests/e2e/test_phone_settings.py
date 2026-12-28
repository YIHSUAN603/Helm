"""手機（Telegram）設定與 session 權限：以假的 __TAURI_INTERNALS__ 取代 Rust。

設定環境變數 HELM_E2E_SHOTS=<目錄> 會另存深淺主題的截圖。
"""
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from harness import Results, boot, dev_server, fresh_page
from playwright.sync_api import expect, sync_playwright

FAKE = """
(() => {
  const callbacks = new Map(), listeners = {};
  let next = 1;
  const off = () => ({ phase: 'off', error: null, bot: null, paired: null, candidate: null, operatorConfirmed: false });
  const tg = window.__tg = {
    status: off(), calls: [], fail: {}, ttl: 60000,
    hooks: { claudeHooks: true, claudePermissionHook: false, claudeStatusline: 'helm', codexHooks: false, codexHooksDisabled: false },
    emit(patch) {
      tg.status = { ...tg.status, ...patch };
      for (const id of listeners['telegram://status'] || []) callbacks.get(id)({ event: 'telegram://status', id, payload: tg.status });
    },
  };
  const set = (patch) => { tg.emit(patch); return tg.status; };
  const handlers = {
    telegram_status: () => tg.status,
    telegram_connect: ({ token }) => {
      if (token !== 'good-token') throw 'invalid_token';
      return set({ phase: 'online', error: null, bot: { name: 'Helm Bot', username: 'helm_bot' } });
    },
    telegram_begin_pairing: () => {
      set({ candidate: null });
      return { link: 'https://t.me/helm_bot?start=abc', expiresAt: Date.now() + tg.ttl };
    },
    telegram_confirm_pairing: ({ userId }) => {
      if (tg.status.candidate?.id !== userId) throw 'pairing_mismatch';
      return set({ paired: tg.status.candidate, candidate: null });
    },
    telegram_reject_pairing: () => set({ candidate: null }),
    telegram_confirm_operator: () => {
      if (!tg.hold) return set({ operatorConfirmed: true });
      // 回覆帶的是請求當下的快照，之後換人也不會跟著變。
      const snapshot = { ...tg.status, operatorConfirmed: true };
      return new Promise(resolve => { tg.release = () => resolve(snapshot); });
    },
    telegram_disconnect: () => set(off()),
    integration_status: () => ({ ...tg.hooks }),
    install_claude_hooks: () => { if (!tg.installNoop) tg.hooks.claudePermissionHook = true; },
  };
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } },
    transformCallback(cb) { const id = next++; callbacks.set(id, cb); return id; },
    unregisterCallback(id) { callbacks.delete(id); },
    convertFileSrc: (path) => path,
    async invoke(cmd, args) {
      if (cmd === 'plugin:event|listen') { (listeners[args.event] ||= []).push(args.handler); return args.handler; }
      if (cmd === 'plugin:event|unlisten') {
        listeners[args.event] = (listeners[args.event] || []).filter(id => id !== args.eventId);
        return;
      }
      if (!handlers[cmd]) throw 'not available: ' + cmd;
      if (cmd.startsWith('telegram_')) tg.calls.push({ cmd, args });
      if (tg.fail[cmd]) throw tg.fail[cmd];
      return handlers[cmd](args || {});
    },
  };
})();
"""

SESSIONS = "(await import('/src/store/sessions.ts')).useSessionStore"


def shots(page, name):
    folder = os.environ.get("HELM_E2E_SHOTS")
    if not folder:
        return
    for theme in ("light", "dark"):
        page.evaluate(f"async () => (await import('/src/store/theme.ts')).useThemeStore.getState().setName('{theme}')")
        page.screenshot(path=str(Path(folder) / f"{name}-{theme}.png"))


CONTRAST = """el => {
  const rgba = c => c.match(/[\\d.]+/g).map(Number);
  const lum = c => c.slice(0, 3).map(v => v / 255)
    .map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  let node = el, bg;
  do { bg = rgba(getComputedStyle(node).backgroundColor); node = node.parentElement; }
  while (node && bg[3] === 0);
  const [a, b] = [lum(rgba(getComputedStyle(el).color)), lum(bg)].sort((x, y) => y - x);
  return (a + 0.05) / (b + 0.05);
}"""


def contrast(r, page, where, container):
    # 配對對象是使用者核對身分的依據，深淺主題都要看得清楚（WCAG AA 4.5:1）。
    for theme in ("light", "dark"):
        page.evaluate(f"async () => (await import('/src/store/theme.ts')).useThemeStore.getState().setName('{theme}')")
        values = container.locator(".phone-user dd")
        ratios = [round(values.nth(i).evaluate(CONTRAST), 2) for i in range(values.count())]
        r.check(f"{where} identity is readable ({theme})", len(ratios) == 3 and min(ratios) >= 4.5, str(ratios))


def access(page):
    return page.evaluate(f"async () => ({SESSIONS}).getState().sessions.map(s => s.phoneAccess ?? 'off')")


def chat(r, browser):
    """「對話」權限，以及它與自動核准的互斥。"""
    ctx, page = fresh_page(browser)
    page.add_init_script(FAKE + """
      __tg.emit({ phase: 'online', paired: { id: 42, name: 'Aries', username: 'aries' } });
    """)
    boot(page)
    row = page.locator(".session-item").first
    dialog = page.get_by_role("dialog", name="手機權限")
    radio = lambda name: dialog.get_by_role("radio", name=name, exact=True)
    switch = page.locator(".acp-auto-toggle")
    yes = dialog.get_by_role("button", name="是我，允許操作")

    def open_dialog():
        row.click(button="right")
        expect(dialog).to_be_visible()

    def auto(on):
        page.evaluate(f"""async () => {{
          const id = ({SESSIONS}).getState().sessions[0].id;
          (await import('/src/store/acpAutoApprove.ts')).useAcpAutoApprove.getState().set(id, {str(on).lower()});
        }}""")

    def set_access(value):
        page.evaluate(f"""async () => {{
          const s = ({SESSIONS}).getState();
          s.setPhoneAccess(s.sessions[0].id, {value});
        }}""")

    open_dialog()
    expect(radio("對話")).to_be_disabled()
    expect(radio("對話")).to_have_accessible_description(re.compile("只有 ACP 終端可以對話"))
    expect(radio("可操作")).not_to_have_accessible_description(re.compile("對話。"))
    page.keyboard.press("Escape")

    page.evaluate(f"""async () => {{
      const s = {SESSIONS};
      s.setState({{ sessions: s.getState().sessions.map(x => ({{ ...x, kind: 'acp', restored: true }})) }});
    }}""")
    auto(True)
    open_dialog()
    expect(radio("對話")).to_be_disabled()
    expect(dialog.get_by_text("關閉後才能選「對話」")).to_be_visible()
    expect(radio("可操作")).to_be_enabled()
    shots(page, "access-chat-blocked")
    auto(False)
    expect(radio("對話")).to_be_enabled()
    expect(dialog.get_by_text("關閉後才能選「對話」")).to_have_count(0)

    # 首次（滑鼠）：兩段隱私說明；取消保留原值。
    radio("對話").click()
    expect(dialog.get_by_text("經過 Telegram")).to_be_visible()
    expect(dialog.get_by_text("已解鎖手機")).to_be_visible()
    expect(dialog.get_by_text("@aries")).to_be_visible()
    shots(page, "access-chat-confirm")
    dialog.get_by_role("button", name="取消", exact=True).click()
    r.eq("chat cancel keeps the old value", access(page), ["off"])

    # 確認等待中自動核准被開啟，或配對換人：都不套用。
    for label, abort, restore in (
        ("auto-approve", lambda: auto(True), lambda: auto(False)),
        ("paired change", lambda: page.evaluate("__tg.emit({ paired: { id: 7, name: 'Other', username: null } })"),
         lambda: None),
    ):
        page.evaluate("__tg.hold = true; __tg.emit({ operatorConfirmed: false })")
        radio("對話").click()
        yes.click()
        abort()
        page.evaluate("__tg.release()")
        expect(radio("對話")).to_be_visible()
        r.eq(f"chat not applied after {label}", access(page), ["off"])
        restore()
    page.evaluate("__tg.hold = false")

    # 可操作的「說明過」不代表對話的也說明過；鍵盤路徑。
    page.evaluate("localStorage.setItem('helm.phoneOperateExplained', '1'); __tg.emit({ operatorConfirmed: true })")
    radio("關閉").focus()
    page.keyboard.press("End")
    expect(radio("對話")).to_be_focused()
    page.keyboard.press("Enter")
    expect(dialog.get_by_text("已解鎖手機")).to_be_visible()
    yes.click()
    expect(dialog).to_have_count(0)
    r.eq("chat applied by keyboard", access(page), ["chat"])
    expect(row.get_by_role("img", name="手機：對話")).to_be_visible()
    shots(page, "access-chat-icon")

    # 對話中不能開啟自動核准：開關與命令面板都一樣。
    expect(switch).to_have_attribute("aria-disabled", "true")
    expect(switch).to_have_accessible_description("手機權限是「對話」時不能開啟自動核准。")
    switch.click(force=True)
    expect(switch).to_have_attribute("aria-checked", "false")
    search = page.get_by_role("textbox", name="搜尋命令")
    command = page.get_by_role("option", name="切換這個終端的自動核准")

    def search_command():
        page.keyboard.press("Control+Shift+P")
        expect(search).to_be_focused()  # 命令面板是延遲載入的
        search.fill("auto approve")

    search_command()
    expect(command).to_have_count(0)
    page.keyboard.press("Escape")
    expect(search).to_have_count(0)

    # 已說明過：直接套用。關閉對話後開關恢復可用。
    set_access("undefined")
    expect(switch).not_to_have_attribute("aria-disabled", "true")
    # 離開對話後，同樣的搜尋找得到並能執行。
    search_command()
    expect(command).to_have_count(1)
    page.keyboard.press("Enter")
    expect(switch).to_have_attribute("aria-checked", "true")
    switch.click()
    expect(switch).to_have_attribute("aria-checked", "false")
    open_dialog()
    radio("對話").click()
    expect(dialog).to_have_count(0)
    r.eq("chat applies directly once explained", access(page), ["chat"])
    set_access("'notify'")
    switch.click()
    expect(switch).to_have_attribute("aria-checked", "true")
    ctx.close()


def main():
    r = Results()
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        # 讀回舊帳號快照時，手機狀態可能先到，也可能晚於快照。
        for peer, delay, scenario, expected in (
            (42, 0, "online", "notify"), (42, 250, "online", "notify"),
            (99, 0, "online", "off"), (99, 250, "online", "off"),
            (42, 0, "offline", "notify"), (42, 0, "rejected", "off"),
            (42, 0, "changed", "off"),
        ):
            ctx, restored = fresh_page(browser)
            restored.add_init_script(FAKE + f"""
              localStorage.setItem('helm.restoreSessions', 'true');
              const scenario = '{scenario}';
              __tg.emit({{ phase: 'online', paired: {{ id: {peer}, name: 'Me' }} }});
              if (scenario === 'offline') __tg.emit({{ phase: 'offline', error: 'network' }});
              const invoke = window.__TAURI_INTERNALS__.invoke;
              let snapshotRead = false;
              window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {{
                if (cmd === 'telegram_status') {{
                  const status = __tg.status;
                  if (snapshotRead && scenario === 'rejected') throw 'network';
                  if (snapshotRead && scenario === 'changed')
                    __tg.emit({{ paired: {{ id: 99, name: 'Other' }} }});
                  await new Promise(resolve => setTimeout(resolve, {delay}));
                  return status;
                }}
                if (cmd === 'read_app_file' && args.name === 'sessions.json') {{
                  await new Promise(resolve => setTimeout(resolve, {250 - delay}));
                  snapshotRead = true;
                  return JSON.stringify({{ version: 1, savedAt: Date.now(), activeId: 'restored',
                    phoneAccessOwnerId: 42, groups: [], sessions: [{{ id: 'restored', title: 'Saved', agentId: null,
                      status: 'idle', workspaceId: 'default', createdAt: Date.now(), phoneAccess: 'operate' }}] }});
                }}
                return invoke(cmd, args);
              }};
            """)
            boot(restored)
            expect(restored.locator(".session-item")).to_contain_text("Saved")
            r.eq(f"restore {scenario}, peer {peer}, status delay {delay}", access(restored), [expected])
            ctx.close()

        _, page = fresh_page(browser)
        page.add_init_script(FAKE)
        boot(page)
        rows = page.locator(".session-item")
        row = rows.first
        dialog = page.get_by_role("dialog", name="手機權限")
        radio = lambda name: dialog.get_by_role("radio", name=name, exact=True)

        def open_from_row():
            row.click(button="right")
            expect(dialog).to_be_visible()

        # 未配對：選項停用，按鈕帶到設定的手機分頁。
        open_from_row()
        # 冷啟動（設定頁 CSS 還沒載入）時按鈕就要有樣式。
        expect(dialog.get_by_role("button", name="關閉視窗")).to_have_css("border-radius", "6px")
        shots(page, "access-unpaired")
        expect(radio("可操作")).to_be_disabled()
        expect(radio("只通知")).to_be_disabled()
        expect(dialog.get_by_text("只有 ACP 終端可以對話")).to_be_visible()
        expect(radio("對話")).to_have_accessible_description(re.compile("只有 ACP 終端可以對話"))
        expect(dialog.get_by_text("尚未偵測到 agent")).to_have_count(0)
        dialog.get_by_role("button", name="開啟手機設定").click()
        settings = page.get_by_role("dialog", name="設定")
        panel = settings.get_by_role("tabpanel")
        expect(settings.get_by_role("tab", name="手機")).to_have_attribute("aria-selected", "true")

        token = panel.get_by_label("Bot token")
        connect = panel.get_by_role("button", name="連接", exact=True)
        r.eq("token input type", token.get_attribute("type"), "password")
        r.eq("token autocomplete", token.get_attribute("autocomplete"), "off")
        token.fill("bad-token")
        connect.click()
        expect(panel.get_by_text("Telegram 不接受這組 token")).to_be_visible()
        r.eq("token cleared after a failure", token.input_value(), "")
        shots(page, "settings-token")
        token.fill("good-token")
        connect.click()
        start = panel.get_by_role("button", name="開始配對")
        expect(start).to_be_visible()
        r.check("token is not left in the DOM", "good-token" not in page.content()
                and page.locator("input[type=password]").count() == 0)

        shots(page, "settings-unpaired")

        # 過期回到「開始配對」；候選人已出現、後端還沒清掉時也一樣。
        page.evaluate("__tg.ttl = 1500")
        start.click()
        expect(panel.get_by_text("https://t.me/helm_bot?start=abc")).to_be_visible()
        page.evaluate("__tg.emit({ candidate: { id: 9, name: 'Late', username: null } })")
        expect(panel.get_by_text("Late")).to_be_visible()
        expect(panel.get_by_text("配對連結已過期")).to_be_visible(timeout=5000)
        expect(panel.get_by_text("Late")).to_have_count(0)
        expect(panel.get_by_role("button", name="確認", exact=True)).to_have_count(0)
        expect(start).to_be_visible()

        # 衝突停止輪詢：不解除配對就能重新貼 token。
        page.evaluate("__tg.emit({ phase: 'error', error: 'conflict' })")
        expect(panel.get_by_text("另一個程式正在使用這個 bot")).to_be_visible()
        expect(start).to_have_count(0)
        token.fill("good-token")
        connect.click()
        expect(start).to_be_visible()
        expect(token).to_have_count(0)

        page.evaluate("__tg.ttl = 60000")
        start.click()
        expect(panel.get_by_text("剩餘")).to_be_visible()
        expect(panel.get_by_role("button", name="開啟連結")).to_be_visible()
        expect(panel.get_by_role("button", name="複製連結")).to_be_visible()
        page.evaluate("__tg.emit({ candidate: { id: 1, name: 'Mallory', username: null } })")
        expect(panel.get_by_text("Mallory")).to_be_visible()
        # 確認前換人：畫面送出看到的 ID，Rust 回 mismatch。
        page.evaluate("__tg.status.candidate = { id: 42, name: 'Aries', username: 'aries' }")
        panel.get_by_role("button", name="確認", exact=True).click()
        expect(panel.get_by_text("等待配對的帳號換了")).to_be_visible()
        expect(panel.get_by_text("@aries")).to_be_visible()
        panel.get_by_role("button", name="拒絕").click()
        expect(panel.get_by_text("@aries")).to_have_count(0)
        page.evaluate("__tg.emit({ candidate: { id: 42, name: 'Aries', username: 'aries' } })")
        contrast(r, page, "candidate", panel)
        shots(page, "settings-candidate")
        # 啟動時失去配對，快照卻還帶著原帳號的通知權限。
        page.evaluate(f"""async () => {{
          const s = ({SESSIONS}).getState();
          s.setPhoneAccess(s.sessions[0].id, 'notify');
        }}""")
        panel.get_by_role("button", name="確認", exact=True).click()
        expect(panel.get_by_text("已配對的使用者")).to_be_visible()
        r.eq("fresh pairing drops restored access", access(page), ["off"])
        r.eq("confirmed id", page.evaluate(
            "__tg.calls.filter(c => c.cmd === 'telegram_confirm_pairing').at(-1).args.userId"), 42)
        contrast(r, page, "paired", panel)
        shots(page, "settings-paired")
        page.keyboard.press("Escape")
        expect(settings).to_have_count(0)

        # 滑鼠：沒有 agent 時不可操作；缺 hook 指向整合頁。
        open_from_row()
        expect(radio("可操作")).to_be_disabled()
        expect(dialog.get_by_text("尚未偵測到 agent")).to_be_visible()
        page.keyboard.press("Escape")
        expect(dialog).to_have_count(0)
        expect(row).to_be_focused()

        page.evaluate(f"""async () => {{
          const s = {SESSIONS};
          s.setState({{ sessions: s.getState().sessions.map(x => ({{ ...x, agentId: 'claude-code', agentRunning: true }})) }});
        }}""")
        open_from_row()
        expect(dialog.get_by_text("PermissionRequest hook")).to_be_visible()
        expect(radio("可操作")).to_be_disabled()
        dialog.get_by_role("button", name="開啟 Agent 整合").click()
        add_hook = panel.get_by_role("button", name="加入", exact=True)
        expect(panel.get_by_text("手機操作用的 PermissionRequest hook")).to_be_visible()
        page.evaluate("__tg.installNoop = true")
        add_hook.click()
        expect(panel.get_by_text("hook 仍未加入")).to_be_visible()
        page.evaluate("__tg.installNoop = false")
        add_hook.click()
        expect(add_hook).to_have_count(0)
        expect(panel.get_by_text("hook 仍未加入")).to_have_count(0)
        page.keyboard.press("Escape")
        expect(settings).to_have_count(0)
        open_from_row()
        expect(radio("可操作")).to_be_enabled()
        radio("只通知").click()
        expect(dialog).to_have_count(0)
        expect(row.get_by_role("img", name="手機：只通知")).to_be_visible()

        # 分割出的第二個終端不受影響；鍵盤路徑走命令面板。
        page.locator(".pane.focused").get_by_title("向右分割", exact=False).click()
        expect(rows).to_have_count(2)
        page.evaluate(f"""async () => {{
          const s = {SESSIONS};
          s.getState().setActive(s.getState().sessions[0].id);
        }}""")
        # 有 agent 的終端會排到自己的分類，之後用 id 定位原本那一列。
        first_id = page.evaluate(f"async () => ({SESSIONS}).getState().sessions[0].id")
        row = page.locator(f'.session-item[data-session-id="{first_id}"]')
        terminal = page.locator(".pane.focused .xterm-helper-textarea")

        def open_from_palette():
            page.keyboard.press("Control+Shift+P")
            search = page.get_by_role("textbox", name="搜尋命令")
            expect(search).to_be_focused()  # 命令面板是延遲載入的
            search.fill("手機權限")
            page.keyboard.press("Enter")
            expect(dialog).to_be_visible()

        terminal.focus()
        open_from_palette()
        expect(radio("只通知")).to_be_focused()
        page.keyboard.press("ArrowDown")
        expect(radio("可操作")).to_be_focused()
        expect(radio("可操作")).to_be_enabled()
        page.keyboard.press("Enter")
        expect(dialog.get_by_text("@aries")).to_be_visible()
        expect(dialog.get_by_text("42")).to_be_visible()
        expect(dialog.get_by_text("經過 Telegram")).to_be_visible()
        contrast(r, page, "operator confirmation", dialog)
        shots(page, "access-confirm")
        page.evaluate("__tg.fail.telegram_confirm_operator = 'pairing_mismatch'")
        dialog.get_by_role("button", name="是我，允許操作").click()
        expect(dialog.get_by_text("等待配對的帳號換了")).to_be_visible()
        r.eq("failed confirmation keeps the access", access(page), ["notify", "off"])
        page.keyboard.press("Escape")
        expect(terminal).to_be_focused()

        page.evaluate("delete __tg.fail.telegram_confirm_operator")

        # 回覆延遲：取消、關閉、配對換人之後才到的成功回覆都不可生效。
        yes = dialog.get_by_role("button", name="是我，允許操作")
        for label, abort in (
            ("cancel", lambda: dialog.get_by_role("button", name="取消", exact=True).click()),
            ("close", lambda: page.keyboard.press("Escape")),
            ("paired change", lambda: page.evaluate(
                "__tg.emit({ paired: { id: 7, name: 'Other', username: null } })")),
        ):
            page.evaluate("__tg.hold = true; __tg.emit({ operatorConfirmed: false })")
            open_from_palette()
            radio("可操作").click()
            yes.click()
            abort()
            page.evaluate("async () => { __tg.release(); await new Promise(r => setTimeout(r, 50)); }")
            expected = ["off", "off"] if label == "paired change" else ["notify", "off"]
            r.eq(f"late reply after {label} is ignored", access(page), expected)
            stored = page.evaluate("""async () => {
              const s = (await import('/src/phone/status.ts')).usePhoneStatus.getState().status;
              return [s.paired.id, s.operatorConfirmed];
            }""")
            r.eq(f"stale snapshot after {label} is not stored", stored,
                 [7 if label == "paired change" else 42, False])
            if dialog.count():
                page.keyboard.press("Escape")
            expect(dialog).to_have_count(0)
        page.evaluate("""__tg.hold = false; __tg.emit({ operatorConfirmed: false,
            paired: { id: 42, name: 'Aries', username: 'aries' } })""")

        open_from_palette()
        radio("可操作").click()
        dialog.get_by_role("button", name="是我，允許操作").click()
        expect(dialog).to_have_count(0)
        r.eq("only this session can operate", access(page), ["operate", "off"])
        expect(row.get_by_role("img", name="手機：可操作")).to_be_visible()

        # pane 標題列的圖示也能開，Esc 還原到該按鈕。
        title_icon = page.locator(".pane.focused .pane-phone")
        title_icon.click()
        expect(radio("可操作")).to_have_attribute("aria-checked", "true")
        shots(page, "access-dialog")
        page.keyboard.press("Escape")
        expect(title_icon).to_be_focused()
        shots(page, "session-row")

        # 三種初始權限下 Tab／Shift+Tab 都留在對話框內。
        for option in ("off", "notify", "operate"):
            page.evaluate(f"""async () => {{
              const s = ({SESSIONS}).getState();
              s.setPhoneAccess(s.sessions[0].id, {'undefined' if option == 'off' else repr(option)});
            }}""")
            open_from_palette()
            inside = []
            for key in ["Shift+Tab"] * 4 + ["Tab"] * 4:
                page.keyboard.press(key)
                inside.append(dialog.evaluate("d => d.contains(document.activeElement)"))
            r.check(f"tab stays inside ({option})", all(inside), str(inside))
            page.keyboard.press("Escape")

        # 最窄側欄：hover／聚焦時手機圖示不被操作按鈕或遮罩蓋掉。
        page.evaluate("""async () => {
          (await import('/src/store/settings.ts')).useSettingsStore.getState().setSidebarWidth(1);
          const s = (await import('/src/store/sessions.ts')).useSessionStore.getState();
          s.togglePinned(s.sessions[0].id);
        }""")
        icon = row.get_by_role("img", name="手機：可操作")
        for state, act in (("hover", row.hover), ("focus", row.focus)):
            act()
            box = icon.bounding_box()
            actions = row.locator(".session-actions").bounding_box()
            r.check(f"narrow {state}: icon is clear of the actions",
                    box["width"] > 0 and box["x"] + box["width"] <= actions["x"], f"{box} {actions}")
            r.check(f"narrow {state}: icon is outside the masked label",
                    icon.evaluate("e => !e.closest('.session-label')"))
            shots(page, f"narrow-{state}")

        # 從非作用中窗格開啟：不切換 active，下一幀焦點仍在對話框。
        other = page.locator(".pane:not(.focused)")
        other.hover()
        button = other.get_by_role("button", name="手機權限")
        button.click()
        page.evaluate("() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))")
        r.check("focus stays in the dialog from an inactive pane",
                dialog.evaluate("d => d.contains(document.activeElement)"))
        r.eq("opening does not switch the active session",
             page.evaluate(f"async () => ({SESSIONS}).getState().activeId"), first_id)
        page.keyboard.press("Escape")
        expect(button).to_be_focused()

        # 解除配對要先確認，成功後所有終端都關閉。
        page.get_by_role("button", name="設定", exact=True).click()
        settings.get_by_role("tab", name="手機").click()
        # 切分頁期間候選人逾期（Rust 在查詢時清掉，不一定送事件）。
        def switch_tabs():
            settings.get_by_role("tab", name="一般").click()
            settings.get_by_role("tab", name="手機").click()

        late = panel.get_by_text("Late")
        page.evaluate("__tg.emit({ candidate: { id: 9, name: 'Late', username: null } })")
        expect(late).to_be_visible()
        expect(panel.get_by_text("確認更換帳號後，所有終端的手機權限都會關閉。")).to_be_visible()
        page.evaluate("__tg.status = { ...__tg.status, candidate: null }")
        switch_tabs()
        expect(late).to_have_count(0)

        # 不知道期限的候選人：確認時回 pairing_expired 就不再顯示。
        page.evaluate("""__tg.emit({ candidate: { id: 9, name: 'Late', username: null } });
            __tg.fail.telegram_confirm_pairing = 'pairing_expired'""")
        switch_tabs()
        panel.get_by_role("button", name="確認", exact=True).click()
        expect(panel.get_by_text("配對連結已過期")).to_be_visible()
        expect(late).to_have_count(0)
        page.evaluate("delete __tg.fail.telegram_confirm_pairing; __tg.emit({ candidate: null })")

        unpair = panel.get_by_role("button", name="解除配對並中斷連線")
        unpair.click()
        page.keyboard.press("Escape")
        expect(unpair).to_be_visible()
        r.eq("cancel keeps access", access(page), ["operate", "off"])
        page.evaluate(f"""async () => {{
          const s = ({SESSIONS}).getState();
          s.setPhoneAccess(s.sessions[1].id, 'notify');
          __tg.emit({{ paired: {{ ...__tg.status.paired }} }});
        }}""")
        r.eq("same account keeps access", access(page), ["operate", "notify"])
        page.evaluate(f"""async () => {{
          const sessions = {SESSIONS};
          const store = (await import('/src/phone/status.ts')).usePhoneStatus;
          const stop = store.subscribe(({{status}}) => {{
            if (status.paired?.id === 99)
              window.accessAtSwitch = sessions.getState().sessions.map(s => s.phoneAccess ?? 'off');
          }});
          __tg.emit({{ paired: {{ id: 99, name: 'New', username: null }}, operatorConfirmed: true }});
          stop();
        }}""")
        r.eq("access is cleared before publishing the new account",
             page.evaluate("window.accessAtSwitch"), ["off", "off"])
        r.eq("new account inherits no access", access(page), ["off", "off"])
        page.evaluate(f"""async () => {{
          const s = ({SESSIONS}).getState();
          s.setPhoneAccess(s.sessions[0].id, 'operate');
        }}""")
        unpair.click()
        panel.get_by_role("button", name="解除配對", exact=True).click()
        expect(token).to_be_visible()
        r.eq("unpair turns every session off", access(page), ["off", "off"])
        chat(r, browser)
        browser.close()
    return r.report("phone settings")


if __name__ == "__main__":
    raise SystemExit(main())
