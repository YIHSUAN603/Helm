"""The Git panel targets the selected worktree without switching the terminal."""

from harness import boot, dev_server, fresh_page
from playwright.sync_api import expect, sync_playwright
from test_compact_ui import mock_module
from test_notification_actions import PTY


# Stateful git mock for the keyboard-only suites: three unstaged files, and
# stage / commit calls are recorded on `window`.
KEYBOARD_GIT = r"""
    const worktree = (path, branch, isMain) => ({
      path, branch, isMain, bare: false, locked: false, detached: false, prunable: false,
    });
    const staged = new Set();
    const paths = ['src/a.ts', 'src/b.ts', 'src/c.ts'];
    export async function gitWorktrees(baseDir) {
      return {
        status: 'ok', currentRoot: baseDir, primaryBranch: 'main',
        worktrees: [worktree('/project', 'feature/ui', true), worktree('/linked tree', 'topic', false)],
        branches: ['feature/ui', 'main'],
        remoteBranches: [], hasRemotes: false,
      };
    }
    export async function gitWorktreeStatus(baseDir) {
      return {
        status: 'ok', repoRoot: baseDir,
        files: (window.cleanRepo ? [] : paths).map(path => staged.has(path)
          ? { path, op: 'modified', staged: 'modified' }
          : { path, op: 'modified', unstaged: 'modified' }),
      };
    }
    export async function gitDiffFile({ baseDir, path, scope }) {
      return {
        status: 'ok', path, truncated: false,
        patch: window.diffVersion
          ? '@@ -1,101 +1,101 @@\n-const before = 0;\n+const after = ' + window.diffVersion
            + '; // ' + path + ' ' + scope + '\n' + ' context\n'.repeat(100)
          : '@@ -1,3 +1,3 @@\n ctx\n-old ' + path + '\n+new ' + path + ' ' + scope + '\n',
      };
    }
    export async function gitStageFile(baseDir, path, stage) {
      (window.stageCalls ??= []).push([baseDir, path, stage]);
      if (stage) staged.add(path); else staged.delete(path);
    }
    export async function gitCommitStaged(baseDir, message, branch) {
      (window.commitCalls ??= []).push([baseDir, message, branch]);
      staged.clear();
    }
    export async function gitSwitchBranch() {}
    export async function gitTrackBranch() {}
    export async function gitFetch() {}
    export async function gitPush() {}
    export async function gitPull() {}
"""


LAZYGIT_PTY = PTY.replace(
    "outputs.set(options.id, output);",
    """window.spawns ??= [];
    window.spawns.push(options);
    if (options.program === 'lazygit' && window.missingLazyGit) throw 'lazygit_not_found';
    outputs.set(options.id, output);""",
).replace(
    "export async function onPtyExit() { return () => {}; }",
    """const exits = new Map();
    window.exitPty = (id) => exits.get(id)(0);
    export async function onPtyExit(id, callback) {
      exits.set(id, callback);
      return () => { if (exits.get(id) === callback) exits.delete(id); };
    }""",
)


def keyboard_page(browser, mock_pty=None):
    _, page = fresh_page(browser, width=1100, height=700)
    mock_module(page, "git", KEYBOARD_GIT)
    if mock_pty is not None:
        mock_module(page, "pty", mock_pty)
    boot(page)
    page.evaluate("""async () => {
      const { useSessionStore, focusedWorkspaceId } = await import('/src/store/sessions.ts');
      const { useWorkspaceStore } = await import('/src/store/workspaces.ts');
      useWorkspaceStore.getState().setWorkspaceFolder(
        focusedWorkspaceId(useSessionStore.getState()), '/project',
      );
    }""")
    return page


def prefix_f(page) -> None:
    page.keyboard.press("Control+a")
    page.keyboard.press("f")
    page.wait_for_timeout(300)


def in_panel(page) -> bool:
    return page.evaluate(
        "Boolean(document.activeElement?.closest('[data-focus-region=\"files\"]'))"
    )


def keyboard_flow(browser) -> None:
    """Every step of stage -> diff -> commit is reachable without the mouse."""
    page = keyboard_page(browser)
    panel = page.locator("#workspace-changes")
    unstaged = panel.get_by_role("region", name="未暫存").locator(".file-row")
    staged = panel.get_by_role("region", name="已暫存").locator(".file-row")
    diff = page.get_by_role("dialog", name="檔案差異")

    prefix_f(page)
    expect(panel).to_be_visible()
    expect(unstaged).to_have_count(3)
    assert in_panel(page)

    # Opening lands straight on the first file row; j/k move within the list.
    active = lambda: page.evaluate("document.activeElement?.getAttribute('aria-label') || ''")
    expect(unstaged.nth(0)).to_be_focused()
    page.keyboard.press("j")
    expect(unstaged.nth(1)).to_be_focused()
    page.keyboard.press("k")
    expect(unstaged.nth(0)).to_be_focused()
    page.keyboard.press("j")

    # `s` stages b.ts; focus stays in the unstaged section on the next row (c.ts).
    page.keyboard.press("s")
    expect(staged).to_have_count(1)
    assert page.evaluate("window.stageCalls") == [["/project", "src/b.ts", True]]
    expect(unstaged).to_have_count(2)
    expect(unstaged.nth(1)).to_be_focused()
    assert "src/c.ts" in active()

    # Enter opens the diff; j and ] act inside it.
    page.keyboard.press("Enter")
    expect(diff).to_be_visible()
    expect(diff).to_contain_text("new src/c.ts unstaged")
    page.keyboard.press("j")
    expect(diff).to_be_visible()
    page.keyboard.press("[")
    expect(diff).to_contain_text("new src/a.ts unstaged")
    page.keyboard.press("]")
    expect(diff).to_contain_text("new src/c.ts unstaged")
    page.keyboard.press("Escape")
    expect(diff).to_have_count(0)
    assert in_panel(page)

    # `c` focuses the message box; Ctrl+Enter commits; Esc returns to the list.
    expect(unstaged.nth(1)).to_be_focused()
    page.keyboard.press("c")
    message = panel.get_by_label("提交訊息")
    expect(message).to_be_focused()
    page.keyboard.type("keyboard commit")
    page.keyboard.press("Control+Enter")
    expect(message).to_have_value("")
    assert page.evaluate("window.commitCalls") == [["/project", "keyboard commit", "feature/ui"]]
    page.keyboard.press("Escape")
    assert in_panel(page) and not message.evaluate("el => el === document.activeElement")
    expect(panel).to_be_visible()
    page.keyboard.press("Escape")
    expect(panel).to_have_count(0)


def diff_review_flow(browser) -> None:
    page = keyboard_page(browser)
    page.evaluate("window.diffVersion = 1")
    prefix_f(page)
    page.keyboard.press("Enter")
    diff = page.get_by_role("dialog", name="檔案差異")
    body = diff.locator(".diff-body")
    expect(body).to_have_attribute("data-layout", "split")
    expect(body.locator(".diff-row").first.locator(".diff-cell")).to_have_count(2)
    expect(body.locator(".hljs-keyword").first).to_have_text("const")
    page.set_viewport_size({"width": 780, "height": 600})
    expect(body).to_have_attribute("data-layout", "unified")
    diff.get_by_role("button", name="左右對照").click()
    expect(body).to_have_attribute("data-layout", "split")
    diff.get_by_role("button", name="單欄").click()
    expect(body.locator(".diff-row").first.locator(".diff-cell")).to_have_count(1)
    for label, scope in [("全部未提交", "all"), ("已暫存", "staged"), ("未暫存", "unstaged")]:
        diff.get_by_role("button", name=label, exact=True).click()
        expect(body).to_contain_text(f"src/a.ts {scope}")

    all_changes = diff.get_by_role("button", name="全部未提交", exact=True)
    all_changes.click()
    expect(body).to_contain_text("src/a.ts all")
    body.evaluate("el => el.scrollTop = 400")
    page.evaluate("""() => {
      window.diffVersion = 2;
      window.dispatchEvent(new Event('focus'));
    }""")
    expect(body).to_contain_text("after = 2")
    expect(body).to_have_js_property("scrollTop", 400)
    page.keyboard.press("Escape")
    page.keyboard.press("Enter")
    expect(all_changes).to_have_attribute("aria-pressed", "true")
    expect(body).to_have_js_property("scrollTop", 400)
    page.keyboard.press("s")
    expect(body).to_contain_text("src/a.ts staged")
    page.keyboard.press("]")
    expect(body).to_contain_text("src/b.ts unstaged")
    expect(body).to_have_js_property("scrollTop", 0)
    page.close()


def prefix_f_three_step(browser) -> None:
    """Ctrl+A f: open+focus, then focus-only, then close."""
    page = keyboard_page(browser)
    panel = page.locator("#workspace-changes")
    expect(panel).to_have_count(0)
    prefix_f(page)
    expect(panel).to_be_visible()
    assert in_panel(page)

    # Focus leaves the panel (back to the terminal): the panel stays, f only focuses.
    page.evaluate("document.activeElement?.blur()")
    page.locator(".session-item.active").focus()
    assert not in_panel(page)
    prefix_f(page)
    expect(panel).to_be_visible()
    assert in_panel(page)

    prefix_f(page)
    expect(panel).to_have_count(0)


def lazygit_flow(browser) -> None:
    page = keyboard_page(browser, LAZYGIT_PTY)
    panel = page.locator("#workspace-changes")
    sessions = page.locator(".session-item")
    active = page.locator(".session-item.active")
    original_id = active.get_attribute("data-session-id")
    prefix_f(page)
    picker = panel.get_by_label("Worktree", exact=True)
    picker.select_option("/linked tree")
    panel.locator(".file-row").first.focus()
    page.keyboard.press("g")
    dialog = page.get_by_role("dialog", name="LazyGit")
    expect(dialog).to_be_visible()
    page.wait_for_function("window.spawns.some(s => s.program === 'lazygit')")
    assert active.get_attribute("data-session-id") == original_id
    expect(sessions).to_have_count(1)
    assert page.evaluate("window.spawns.find(s => s.program === 'lazygit').cwd") == "/linked tree"
    # The panel shortcut still works, and opening the dialog does not create a session.
    expect(panel).to_be_visible()
    dialog.locator(".icon-btn").click()
    expect(dialog).to_have_count(0)
    expect(panel.locator(".file-row").first).to_be_focused()
    page.keyboard.press("g")
    expect(dialog).to_be_visible()
    page.wait_for_function("window.spawns.filter(s => s.program === 'lazygit').length === 2")

    # A successful native exit (LazyGit's q path) closes the dialog and refreshes
    # the linked worktree, including removal of the formerly focused file row.
    page.evaluate("window.cleanRepo = true")
    lazygit_id = dialog.get_attribute("data-pty-id")
    page.evaluate("id => window.exitPty(id)", lazygit_id)
    expect(dialog).to_have_count(0)
    expect(sessions).to_have_count(1)
    expect(active).to_have_attribute("data-session-id", original_id)
    expect(picker).to_have_value("/linked tree")
    expect(panel.get_by_role("status")).to_have_text("Git 工作樹目前沒有變更。")

    panel.get_by_role("button", name="關閉", exact=True).click()
    expect(panel).to_have_count(0)
    terminal = page.locator('.pane[data-active="true"] .xterm-helper-textarea')
    terminal.focus()

    def toggle_popup():
        page.keyboard.press("Control+a")
        page.keyboard.press("l")

    toggle_popup()
    expect(dialog.locator(".xterm-helper-textarea")).to_be_focused()
    page.wait_for_function("window.spawns.filter(s => s.program === 'lazygit').length === 3")
    overlay_pty = dialog.get_attribute("data-pty-id")
    page.keyboard.press("Escape")
    page.keyboard.press("Tab")
    page.wait_for_function(
        "id => ['\\x1b', '\\t'].every(key => terminalWrites.some(w => w.id === id && w.data === key))",
        arg=overlay_pty,
    )
    expect(dialog).to_be_visible()
    toggle_popup()
    expect(dialog).to_have_count(0)
    expect(terminal).to_be_focused()
    expect(panel).to_have_count(0)

    page.evaluate("window.isTauri = true; window.missingLazyGit = true")
    toggle_popup()
    expect(dialog).to_be_visible()
    expect(dialog.locator(".terminal-launch-error")).to_contain_text("winget install")
    expect(sessions).to_have_count(1)
    assert page.evaluate("window.spawns.filter(s => s.program === 'lazygit').every(s => s.cwd === '/linked tree')")
    page.context.close()


def main() -> int:
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        keyboard_flow(browser)
        diff_review_flow(browser)
        prefix_f_three_step(browser)
        lazygit_flow(browser)
        _, page = fresh_page(browser, width=800, height=600)
        mock_module(page, "git", r"""
            const worktree = (path, branch, isMain) => ({
              path, branch, isMain, bare: false, locked: false, detached: false, prunable: false,
            });
            let staged = 'modified';
            let projectBranch = 'feature/ui';
            let fetched = false;
            let trackedBranch;
            export async function gitWorktrees(baseDir) {
              if (baseDir === '/other') return { status: 'notARepo' };
              return {
                status: 'ok', currentRoot: baseDir, primaryBranch: 'main',
                worktrees: [worktree('/main', 'main', true), worktree('/project', projectBranch, false)],
                branches: [...new Set(['blocked', 'feature/ui', 'main', 'topic', projectBranch, trackedBranch].filter(Boolean))],
                remoteBranches: fetched ? ['origin/topic/remote'] : [],
                hasRemotes: true,
              };
            }
            export async function gitWorktreeStatus(baseDir) {
              return {
                status: 'ok',
                repoRoot: baseDir,
                files: window.cleanRepo || baseDir === '/main' ? [] : [
                  { path: 'src/first.ts', op: 'modified', staged, unstaged: 'modified' },
                  { path: 'src/second.ts', op: 'modified', unstaged: 'modified' },
                  { path: 'new file.txt', op: 'untracked', unstaged: 'untracked' },
                ],
              };
            }
            export async function gitDiffFile({ baseDir, path, scope }) {
              return {
                status: 'ok',
                path,
                patch: '@@ -0,0 +1 @@\n+' + baseDir + '/' + path + ' ' + scope + '\n',
                truncated: false,
              };
            }
            export async function gitStageFile(baseDir, path, stage) {
              window.stageCall = [baseDir, path, stage];
              staged = stage ? 'modified' : undefined;
            }
            export async function gitCommitStaged(baseDir, message, branch) {
              window.commitCall = [baseDir, message, branch];
              staged = undefined;
            }
            export async function gitSwitchBranch(baseDir, branch) {
              (window.switchCalls ??= []).push([baseDir, branch]);
              if (branch === 'blocked') throw new Error('Local changes would be overwritten');
              projectBranch = branch;
            }
            export async function gitPush() {}
            export async function gitPull() {}
            export async function gitFetch(baseDir) {
              window.fetchCall = baseDir;
              fetched = true;
            }
            export async function gitTrackBranch(baseDir, branch) {
              window.trackCall = [baseDir, branch];
              trackedBranch = 'topic/remote';
              return trackedBranch;
            }
        """)
        boot(page)
        toggle = page.locator(".tb-git")
        panel = page.locator("#workspace-changes")
        terminal = page.locator(".terminal-area")
        active_id = page.locator(".session-item.active").get_attribute("data-session-id")
        terminal_width = terminal.bounding_box()["width"]
        toggle.click()
        expect(panel.get_by_role("status")).to_contain_text("設定 Git 資料夾")
        assert terminal.bounding_box()["width"] < terminal_width

        def set_folder(folder: str) -> None:
            page.evaluate("""async folder => {
              const { useSessionStore, focusedWorkspaceId } = await import('/src/store/sessions.ts');
              const { useWorkspaceStore } = await import('/src/store/workspaces.ts');
              useWorkspaceStore.getState().setWorkspaceFolder(
                focusedWorkspaceId(useSessionStore.getState()), folder,
              );
            }""", folder)

        set_folder("/project")
        picker = panel.get_by_label("Worktree", exact=True)
        expect(picker).to_have_value("/main")
        picker.select_option("/project")
        expect(page.locator(".session-item.active")).to_have_attribute("data-session-id", active_id)
        expect(toggle).to_have_accessible_name("Git（3 個變更）")
        panel.get_by_role("region", name="已暫存").locator(".file-row").click()
        diff = page.get_by_role("dialog", name="檔案差異")
        expect(diff.locator(".diff-text")).to_have_text("+/project/src/first.ts staged")
        page.keyboard.press("Escape")
        rows = panel.get_by_role("region", name="未暫存").locator(".file-row")
        expect(rows).to_have_count(2)
        rows.first.focus()
        page.keyboard.press("ArrowDown")
        expect(rows.nth(1)).to_be_focused()
        page.keyboard.press("Enter")
        expect(diff.locator(".diff-text")).to_have_text("+/project/src/second.ts unstaged")
        diff.get_by_role("button", name="上一個檔案").click()
        expect(diff.locator(".diff-text")).to_have_text("+/project/src/first.ts unstaged")
        page.keyboard.press("Escape")
        expect(panel).to_be_visible()

        unstage = panel.get_by_role("button", name="取消暫存 src/first.ts")
        unstage.click()
        expect(unstage).to_have_count(0)
        assert page.evaluate("window.stageCall") == ["/project", "src/first.ts", False]
        panel.get_by_role("button", name="暫存 src/first.ts", exact=True).click()
        expect(unstage).to_be_visible()
        assert page.evaluate("window.stageCall") == ["/project", "src/first.ts", True]
        message = panel.get_by_label("提交訊息")
        message.fill("Git panel test")
        panel.get_by_role("button", name="提交", exact=True).click()
        expect(message).to_have_value("")
        assert page.evaluate("window.commitCall") == ["/project", "Git panel test", "feature/ui"]

        branch = panel.get_by_label("分支", exact=True)
        expect(branch).to_have_value("local:feature/ui")
        branch.select_option("local:blocked")
        panel.get_by_role("button", name="切換分支").click()
        expect(panel.get_by_role("alert")).to_contain_text("Local changes would be overwritten")
        expect(panel.locator("#git-branch-current")).to_contain_text("目前分支：feature/ui")
        branch.select_option("local:topic")
        panel.get_by_role("button", name="切換分支").click()
        expect(panel.locator("#git-branch-current")).to_have_text("目前分支：topic")
        expect(picker).to_have_value("/project")
        expect(page.locator(".session-item.active")).to_have_attribute("data-session-id", active_id)

        remote_branch = branch.locator("optgroup[label='遠端分支'] option")
        expect(remote_branch).to_have_count(0)
        panel.get_by_role("button", name="取得遠端分支").click()
        expect(remote_branch).to_have_text("origin/topic/remote")
        expect(branch).to_have_value("local:topic")
        assert page.evaluate("window.fetchCall") == "/project"
        branch.select_option("remote:origin/topic/remote")
        panel.get_by_role("button", name="建立追蹤分支").click()
        expect(branch).to_have_value("local:topic/remote")
        assert page.evaluate("window.trackCall") == ["/project", "origin/topic/remote"]
        expect(panel.locator("#git-branch-current")).to_have_text("目前分支：topic")
        panel.get_by_role("button", name="切換分支").click()
        expect(panel.locator("#git-branch-current")).to_have_text("目前分支：topic/remote")

        page.evaluate("window.cleanRepo = true")
        panel.get_by_role("button", name="重新整理 Git 變更").click()
        expect(panel.get_by_role("status")).to_have_text("Git 工作樹目前沒有變更。")
        expect(toggle).to_have_accessible_name("Git")
        expect(toggle.locator(".tb-files-count")).to_have_count(0)
        set_folder("/other")
        expect(panel.get_by_role("status")).to_have_text("這個資料夾不在 Git 儲存庫內。")
        expect(toggle).to_have_accessible_name("Git")
        toggle.click()
        expect(panel).to_have_count(0)
        assert terminal.bounding_box()["width"] == terminal_width

        set_folder("/project")
        toggle.click()
        expect(picker).to_have_value("/project")
        branch.select_option("local:main")
        expect(panel.locator("#git-branch-current")).to_contain_text("已在 /main 開啟")
        panel.get_by_role("button", name="查看 Worktree").click()
        expect(picker).to_have_value("/main")
        expect(page.locator(".session-item.active")).to_have_attribute("data-session-id", active_id)
        expect(panel.locator(".files-worktree").get_by_role("button", name="在 Space 開啟")).to_be_visible()
        assert page.evaluate("window.switchCalls") == [
            ["/project", "blocked"], ["/project", "topic"], ["/project", "topic/remote"],
        ]
        browser.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
