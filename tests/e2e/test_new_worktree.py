"""「在新的 git worktree 中開啟」：選單／命令面板 → 對話框 → 建立 → 新 session。

只替換 src/ipc/git.ts 的 invoke；對話框、store、側欄與窗格標題都是真的。
設定環境變數 HELM_E2E_SHOTS=<目錄> 會另存寬、窄兩種截圖。
"""
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from harness import Results, boot, dev_server, fresh_page
from playwright.sync_api import sync_playwright

FAKE = """
  window.__git = { repo: true, calls: [], fail: false };
  window.__gitInvoke = async (cmd, args) => {
    const g = window.__git;
    g.calls.push({ cmd, args });
    if (cmd === 'git_worktrees') return g.repo ? {
      status: 'ok', currentRoot: 'C:/code/repo', primaryBranch: 'main',
      branches: ['main', 'topic', 'feature/taken'], remoteBranches: [], hasRemotes: false,
      worktrees: [{ path: 'C:/code/repo', branch: 'topic', isMain: true }],
    } : { status: 'notARepo' };
    if (cmd === 'git_worktree_status')
      return { status: 'ok', repoRoot: 'C:/code/repo', files: [{ path: 'a.ts', op: 'modified' }] };
    if (cmd === 'git_worktree_check')
      return { status: 'ok', problem: args.branch === 'feature/taken' ? 'branchExists' : null };
    if (cmd === 'git_worktree_add') {
      await new Promise(resolve => g.release = resolve);
      if (g.fail) throw 'git worktree failed: fatal: boom';
      return { status: 'ok', path: args.path };
    }
    throw new Error('unexpected ' + cmd);
  };
"""


def instrument_git(route):
    response = route.fetch()
    source, count = re.subn(
        r"import \{ invoke \} from [^;]+;",
        "const invoke = (cmd, args) => window.__gitInvoke(cmd, args);",
        response.text(), count=1,
    )
    assert count == 1, "git IPC import changed"
    route.fulfill(response=response, body=source)


def shot(page, name):
    folder = os.environ.get("HELM_E2E_SHOTS")
    if folder:
        page.screenshot(path=str(Path(folder) / f"{name}.png"))


def adds(page):
    return page.evaluate("__git.calls.filter(c => c.cmd === 'git_worktree_add')")


def main():
    r = Results()
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        ctx, page = fresh_page(browser)
        page.add_init_script(FAKE)
        page.add_init_script(
            "localStorage.setItem('helm.workspaces', JSON.stringify("
            "[{id:'default',name:'repo',collapsed:false,folder:'C:/code/repo'}]))"
        )
        page.route("**/src/ipc/git.ts*", instrument_git)
        boot(page)
        rows = page.locator(".session-item")
        dialog = page.get_by_role("dialog", name="在 git worktree 中新增終端")
        create = dialog.get_by_role("button", name="建立")
        name = dialog.get_by_label("名稱", exact=True)
        branch = dialog.get_by_label("新分支")
        folder = dialog.get_by_label("worktree 資料夾")
        trigger = page.locator(".sidebar-session-launchers").first

        def open_from_menu():
            trigger.click()
            page.get_by_role("menuitem", name="在獨立分支開新終端（git worktree）…").click()
            dialog.wait_for()

        # ACP 與其他 launcher 同組；worktree 在分隔線之後，是最後一項。
        trigger.click()
        tail = page.locator(".sidebar-launcher-menu > *").evaluate_all(
            "els => els.slice(-3).map(e => e.tagName === 'HR' ? '---' : e.textContent)")
        r.eq("menu groups", tail, ["ACP", "---", "在獨立分支開新終端（git worktree）…"])
        shot(page, "worktree-launcher-menu")
        page.keyboard.press("Escape")

        # 非 git 資料夾：說明原因並停用建立。
        page.evaluate("__git.repo = false")
        open_from_menu()
        dialog.get_by_text("不是 git 版本庫").wait_for()
        name.fill("x")
        r.check("non-git folder disables create", create.get_attribute("aria-disabled") == "true")
        page.keyboard.press("Escape")
        dialog.wait_for(state="hidden")
        page.wait_for_timeout(100)
        r.check("Escape returns focus to the opener",
                trigger.evaluate("e => e === document.activeElement"))

        page.evaluate("__git.repo = true")
        open_from_menu()
        r.check("name field is focused", name.evaluate("e => e === document.activeElement"))
        dialog.get_by_text("尚未 commit 的變更").wait_for()
        name.fill("修正 登入")
        r.eq("default branch", branch.input_value(), "feature/修正-登入")
        r.eq("default folder", folder.input_value(), "C:/code/repo-修正-登入")
        r.eq("start options", dialog.get_by_label("起點").locator("option").all_inner_texts(),
             ["目前 HEAD（topic）", "主分支（main）"])
        branch.fill("feature/taken")
        dialog.get_by_text("同名分支已存在").wait_for()
        r.check("conflict disables create", create.get_attribute("aria-disabled") == "true")
        create.click(force=True)
        r.eq("conflicting request is not sent", len(adds(page)), 0)
        branch.fill("feature/login")
        page.wait_for_function(
            "document.querySelector('.worktree-footer .primary').getAttribute('aria-disabled') === null")
        name.fill("登入")
        r.eq("edited branch stays", branch.input_value(), "feature/login")
        r.eq("unedited folder follows name", folder.input_value(), "C:/code/repo-登入")
        dialog.get_by_label("起點").select_option("main")
        page.wait_for_function(
            "document.querySelector('.worktree-footer .primary').getAttribute('aria-disabled') === null")
        shot(page, "worktree-dialog-wide")
        page.set_viewport_size({"width": 400, "height": 760})
        shot(page, "worktree-dialog-narrow")
        box = page.locator(".worktree-dialog").bounding_box()
        r.check("dialog fits a 400px window", box["x"] >= 0 and box["x"] + box["width"] <= 400, str(box))
        page.set_viewport_size({"width": 1400, "height": 900})

        # 失敗：顯示後端訊息，可以重試。
        page.evaluate("__git.fail = true")
        name.press("Enter")
        page.wait_for_function("typeof __git.release === 'function'")
        name.press("Enter")
        name.press("Escape")
        r.check("dialog stays open while creating", dialog.is_visible())
        r.eq("repeated submit is ignored", len(adds(page)), 1)
        page.evaluate("__git.release()")
        dialog.get_by_text("fatal: boom").wait_for()
        r.eq("no session on failure", rows.count(), 1)

        page.evaluate("__git.fail = false; __git.release = undefined")
        create.click()
        page.wait_for_function("typeof __git.release === 'function'")
        page.evaluate("__git.release()")
        dialog.wait_for(state="hidden")
        r.eq("add request", adds(page)[-1]["args"], {
            "baseDir": "C:/code/repo", "branch": "feature/login",
            "path": "C:/code/repo-登入", "start": "main",
        })
        r.eq("session added to the same space", rows.count(), 2)
        row = page.locator(".session-item.active")
        r.eq("session is titled after the name", row.locator(".session-name").inner_text(), "登入")
        badge = page.locator('.pane[data-active="true"] .pane-badge-worktree')
        r.eq("pane shows the branch", badge.inner_text(), "⑂ feature/login")
        r.check("badge tooltip has the folder", "C:/code/repo-登入" in badge.get_attribute("title"))
        shot(page, "worktree-pane-wide")
        page.set_viewport_size({"width": 660, "height": 700})
        shot(page, "worktree-pane-narrow")
        pane = page.locator('.pane[data-active="true"]').bounding_box()
        close = page.locator('.pane[data-active="true"] .pane-close').bounding_box()
        r.check("narrow pane keeps its close button",
                close["x"] + close["width"] <= pane["x"] + pane["width"] + 0.5, f"{pane} {close}")
        page.set_viewport_size({"width": 1400, "height": 900})

        # 分割：沿用 worktree 與分支標示；一般 session 仍用 Space 的資料夾。
        def split_active():
            return page.evaluate("""async () => {
              const { useSessionStore } = await import('/src/store/sessions.ts');
              const { splitActivePane } = await import('/src/commands/actions.ts');
              const before = useSessionStore.getState().activeId;
              splitActivePane('row');
              const { sessions, activeId } = useSessionStore.getState();
              const { cwd, worktreeBranch } = sessions.find((s) => s.id === activeId);
              return [activeId !== before, cwd, worktreeBranch ?? null]; }""")
        r.eq("splitting a worktree pane stays in the worktree", split_active(),
             [True, "C:/code/repo-登入", "feature/login"])
        rows.first.click()
        r.eq("splitting an ordinary pane uses the space folder", split_active(), [True, "C:/code/repo", None])

        # 命令面板入口。
        page.keyboard.press("Control+Shift+P")
        page.get_by_role("textbox", name="搜尋命令").fill("worktree 中新增")
        page.keyboard.press("Enter")
        dialog.wait_for()
        r.check("command palette opens the dialog", dialog.is_visible())
        page.keyboard.press("Escape")
        dialog.wait_for(state="hidden")

        # Git 面板入口：目前終端在別的 repo 時，仍以面板顯示的 repo 為準。
        page.evaluate("""async () => {
          const { newSession } = await import('/src/commands/actions.ts');
          newSession(undefined, 'default', { cwd: 'C:/other/repo' });
          const { useUiStore } = await import('/src/store/ui.ts');
          useUiStore.getState().setFilesOpen(true); }""")
        add = page.locator(".files-panel").get_by_role("button", name="新增 Worktree…")
        add.click()
        dialog.wait_for()
        name.fill("panel")
        page.wait_for_function(
            "document.querySelector('.worktree-footer .primary').getAttribute('aria-disabled') === null")
        r.eq("Git panel entry uses the panel's repo", page.evaluate(
            "__git.calls.filter(c => c.cmd === 'git_worktree_check').at(-1).args.baseDir"), "C:/code/repo")
        page.keyboard.press("Escape")
        dialog.wait_for(state="hidden")
        page.wait_for_timeout(100)
        r.check("Escape returns focus to the Git panel button", add.evaluate("e => e === document.activeElement"))
        shot(page, "worktree-git-panel")
        browser.close()
    return r.report("test_new_worktree")


if __name__ == "__main__":
    raise SystemExit(main())
