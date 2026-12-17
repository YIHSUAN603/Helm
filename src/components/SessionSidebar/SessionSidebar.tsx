// Session 側欄看板：兩層階層 — workspace（可摺疊群組）→ session。
// 「⊞」新增 workspace（立即進入命名）；新增 session 由各 workspace 群組
// 自己的「+」launcher 負責（見 WorkspaceGroup）。session 只能在自己的
// workspace 內拖曳換位置（跨 workspace 搬移請用鍵盤或其他路徑）。
// Keyboard: roving focus over headers + items (arrows / Enter / Delete / F2),
// Esc back to the terminal; the launcher menu is fully arrow-navigable.
import { useMemo, useRef } from "react";
import { useSessionStore } from "../../store/sessions";
import { projectSidebarSessions } from "../../store/sidebarProjection";
import { useWorkspaceStore } from "../../store/workspaces";
import {
  groupSessions,
  clusterBySplitGroup,
  resolveFocusedWorkspace,
  DEFAULT_WORKSPACE_ID,
} from "../../store/workspaceGroups";
import { useLayoutStore } from "../../store/layout";
import { findTreeBySession } from "../../store/layoutTree";
import { useUiStore } from "../../store/ui";
import { newWorkspace } from "../../commands/actions";
import { runCommand } from "../../commands/registry";
import { WorkspaceGroup } from "./WorkspaceGroup";
import { NewSessionButton } from "./NewSessionButton";
import { SidebarDragProvider, useSidebarDragContext } from "./dragContext";
import { SidebarResizer } from "./SidebarResizer";
import { SessionPeek } from "./SessionPeek";
import { useSettingsStore } from "../../store/settings";
import { useT } from "../../i18n";
import "./SessionSidebar.css";

// The provider has to wrap the aside (every row below reads the drag context),
// but the drag controller also needs a live handle on the aside for the
// scrolling list and the `data-dragging` flag. So the provider owns the ref and
// this inner component -- which is inside the context -- attaches it. A wrapper
// element would have been simpler and wrong: `.app > .sidebar` is a
// direct-child selector and the aside is a flex item of `.app`.
export function SessionSidebar() {
  return (
    <SidebarDragProvider>
      <SessionSidebarBody />
    </SidebarDragProvider>
  );
}

function SessionSidebarBody() {
  const t = useT();
  // 投影 selector：usage tick 等非顯示欄位的變更回傳同一個參照，側欄零重繪。
  const sessions = useSessionStore((s) => projectSidebarSessions(s.sessions));
  const activeId = useSessionStore((s) => s.activeId);
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const trees = useLayoutStore((s) => s.trees);
  const setRenamingId = useUiStore((s) => s.setRenamingWorkspaceId);
  const settingsOpen = useUiStore((s) => s.settingsOpen);
  const setSettingsOpen = useUiStore((s) => s.setSettingsOpen);
  const setSidebarHidden = useUiStore((s) => s.setSidebarHidden);
  const shortcutsOpen = useUiStore((s) => s.shortcutsOpen);
  const sidebarWidth = useSettingsStore((s) => s.sidebarWidth);
  const listRef = useRef<HTMLDivElement>(null);
  const { rootRef: asideRef } = useSidebarDragContext();

  const groups = useMemo(() => {
    const groupIdOf = (id: string) => findTreeBySession(trees, id);
    return groupSessions(workspaces, sessions).map((g) => ({
      workspace: g.workspace,
      sessions: clusterBySplitGroup(g.sessions, groupIdOf),
    }));
  }, [workspaces, sessions, trees]);

  // Derived, never stored (see workspaceGroups): the active session's workspace
  // is the one panels scope to, so the sidebar gives its label full contrast.
  const focusedWorkspaceId = useMemo(
    () => resolveFocusedWorkspace(sessions, activeId),
    [sessions, activeId],
  );

  const addWorkspace = () => {
    setRenamingId(newWorkspace());
  };

  return (
    <>
      <aside
        ref={asideRef}
        className="sidebar"
        data-focus-region="sidebar"
        style={{ width: `${sidebarWidth}px` }}
      >
        <div className="sidebar-header">
          <NewSessionButton workspaceId={focusedWorkspaceId} />
          <div className="sidebar-actions">
            <button
              className="icon-btn"
              aria-label={t("sidebar.newWorkspace")}
              title={t("sidebar.newWorkspace")}
              onClick={addWorkspace}
            >
              ⊞
            </button>
            {/* 摺疊按鈕放在側欄右緣：位置本身就說明「收起這個面板」；
                收起後由 Toolbar 的 ☰（僅隱藏時顯示）帶回。 */}
            <button
              className="icon-btn"
              aria-label={t("sidebar.hide")}
              title={t("sidebar.hide")}
              onClick={() => setSidebarHidden(true)}
            >
              «
            </button>
          </div>
        </div>

        <div className="session-list" ref={listRef}>
          {groups.map((g, index) => (
            <WorkspaceGroup
              key={g.workspace.id}
              workspace={g.workspace}
              sessions={g.sessions}
              activeId={activeId}
              listRef={listRef}
              deletable={g.workspace.id !== DEFAULT_WORKSPACE_ID}
              focused={g.workspace.id === focusedWorkspaceId}
              regionEntry={!activeId && index === 0}
            />
          ))}
        </div>

        <div className="sidebar-footer">
          <div className="sidebar-footer-actions">
            <button
              className={`sidebar-help-btn ${shortcutsOpen ? "on" : ""}`}
              aria-pressed={shortcutsOpen}
              title={t("shortcut.title")}
              onClick={() => runCommand("help:shortcuts")}
            >
              ?
            </button>
            <button
              className={`settings-btn ${settingsOpen ? "on" : ""}`}
              aria-pressed={settingsOpen}
              onClick={() => setSettingsOpen(!settingsOpen)}
            >
              ⚙ {t("sidebar.settings")}
            </button>
          </div>
        </div>
      </aside>
      <SidebarResizer sidebarRef={asideRef} />
      <SessionPeek listRef={listRef} />
    </>
  );
}
