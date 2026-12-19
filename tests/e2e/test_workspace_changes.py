"""The Git panel targets the selected worktree without switching the terminal."""

from harness import boot, dev_server, fresh_page
from playwright.sync_api import expect, sync_playwright
from test_compact_ui import mock_module


def main() -> int:
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        _, page = fresh_page(browser, width=800, height=600)
        mock_module(page, "git", r"""
            const worktree = (path, branch, isMain) => ({
              path, branch, isMain, bare: false, locked: false, detached: false, prunable: false,
            });
            let staged = 'modified';
            let projectBranch = 'feature/ui';
            export async function gitWorktrees(baseDir) {
              if (baseDir === '/other') return { status: 'notARepo' };
              return {
                status: 'ok', currentRoot: baseDir, primaryBranch: 'main',
                worktrees: [worktree('/main', 'main', true), worktree('/project', projectBranch, false)],
                branches: ['blocked', 'feature/ui', 'main', 'topic'],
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
        expect(branch).to_have_value("feature/ui")
        branch.select_option("blocked")
        panel.get_by_role("button", name="切換分支").click()
        expect(panel.get_by_role("alert")).to_contain_text("Local changes would be overwritten")
        expect(panel.locator("#git-branch-current")).to_contain_text("目前分支：feature/ui")
        branch.select_option("topic")
        panel.get_by_role("button", name="切換分支").click()
        expect(panel.locator("#git-branch-current")).to_have_text("目前分支：topic")
        expect(picker).to_have_value("/project")
        expect(page.locator(".session-item.active")).to_have_attribute("data-session-id", active_id)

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
        branch.select_option("main")
        expect(panel.locator("#git-branch-current")).to_contain_text("已在 /main 開啟")
        panel.get_by_role("button", name="開啟分支 Space").click()
        expect(picker).to_have_value("/main")
        assert page.evaluate("window.switchCalls") == [["/project", "blocked"], ["/project", "topic"]]
        browser.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
