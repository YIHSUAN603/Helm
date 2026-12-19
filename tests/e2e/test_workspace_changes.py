"""Changes reflects Git status even when no agent edits have been detected."""

from harness import boot, dev_server, fresh_page
from playwright.sync_api import expect, sync_playwright
from test_compact_ui import mock_module


def main() -> int:
    with dev_server(), sync_playwright() as p:
        browser = p.chromium.launch()
        _, page = fresh_page(browser, width=800, height=600)
        mock_module(page, "git", r"""
            export async function gitChangedFiles(baseDir) {
              if (baseDir === '/other') return { status: 'notARepo' };
              return {
                status: 'ok',
                repoRoot: baseDir,
                files: window.cleanRepo ? [] : [
                  { path: 'src/first.ts', op: 'modified' },
                  { path: 'new file.txt', op: 'untracked' },
                ],
              };
            }
            export async function gitDiffFile({ baseDir, path }) {
              const repoPath = path.replace(/^\.\//, '');
              return {
                status: 'ok',
                path: repoPath,
                patch: '@@ -0,0 +1 @@\n+' + baseDir + '/' + repoPath + '\n',
                truncated: false,
              };
            }
        """)
        boot(page)
        toggle = page.locator('[data-popover-toggle="files"]')
        panel = page.locator("#workspace-changes")
        toggle.click()
        expect(panel.get_by_role("status")).to_contain_text("設定 Git 資料夾")

        def set_folder(folder: str) -> None:
            page.evaluate("""async folder => {
              const { useSessionStore, focusedWorkspaceId } = await import('/src/store/sessions.ts');
              const { useWorkspaceStore } = await import('/src/store/workspaces.ts');
              useWorkspaceStore.getState().setWorkspaceFolder(
                focusedWorkspaceId(useSessionStore.getState()), folder,
              );
            }""", folder)

        set_folder("/project")
        expect(toggle).to_have_accessible_name("Git（2 個變更）")
        rows = panel.locator(".file-row")
        expect(rows).to_have_count(2)
        rows.first.focus()
        page.keyboard.press("ArrowDown")
        expect(rows.nth(1)).to_be_focused()
        page.keyboard.press("Enter")
        diff = page.get_by_role("dialog", name="檔案差異")
        expect(diff.locator(".diff-text")).to_have_text("+/project/new file.txt")
        diff.get_by_role("button", name="上一個檔案").click()
        expect(diff.locator(".diff-text")).to_have_text("+/project/src/first.ts")
        page.keyboard.press("Escape")
        expect(panel).to_be_visible()

        page.evaluate("window.cleanRepo = true")
        panel.get_by_role("button", name="重新整理 Git 變更").click()
        expect(panel.get_by_role("status")).to_have_text("Git 工作樹目前沒有變更。")
        expect(toggle).to_have_accessible_name("Git")
        expect(toggle.locator(".tb-files-count")).to_have_count(0)
        set_folder("/other")
        expect(panel.get_by_role("status")).to_have_text("這個資料夾不在 Git 儲存庫內。")
        expect(toggle).to_have_accessible_name("Git")
        browser.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
