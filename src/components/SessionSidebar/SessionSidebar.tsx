import { useCallback, useMemo, useRef, type KeyboardEvent } from "react";
import { focusedWorkspaceId, useSessionStore } from "../../store/sessions";
import { projectSidebarSessions } from "../../store/sidebarProjection";
import { useWorkspaceStore } from "../../store/workspaces";
import { groupSessions } from "../../store/workspaceGroups";
import {
  attentionSections,
  sessionListSections,
  SESSION_FILTERS,
} from "../../store/sessionListSections";
import { useLayoutStore } from "../../store/layout";
import { findTreeBySession } from "../../store/layoutTree";
import { useUiStore } from "../../store/ui";
import { focusActiveTerminal, focusRegion } from "../../focus/focusUtils";
import { handleListKey, hasNonShiftModifier, listNavigationKey } from "../../focus/listNav";
import { activateSession, newEmptyWorkspace, openFolderSession, removeWorkspace } from "../../commands/actions";
import { pickFolder } from "../../ipc/dialog";
import { runCommand } from "../../commands/registry";
import { AttentionList } from "./AttentionList";
import { WorkspaceGroup } from "./WorkspaceGroup";
import { CurrentSpaceHeader } from "./CurrentSpaceHeader";
import { SpaceAddMenu } from "./SpaceAddMenu";
import { SpaceNavigation, type SpaceNavigationHandle } from "./SpaceNavigation";
import { SidebarDragProvider, useSidebarDragContext } from "./dragContext";
import { SidebarResizer } from "./SidebarResizer";
import { SessionPeek } from "./SessionPeek";
import { ArchivedSection } from "./ArchivedSection";
import { useSettingsStore } from "../../store/settings";
import { useT } from "../../i18n";
import "./SessionSidebar.css";

const SPACE_ROW_SELECTOR = ".space-navigation-button";
const SESSION_ROW_SELECTOR = ".session-list .session-item";
const EMPTY_SPACE_SELECTOR = ".workspace-head .sidebar-session-create";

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
  const selectedId = useSessionStore(focusedWorkspaceId);
  const selectWorkspace = useSessionStore((s) => s.selectWorkspace);
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const trees = useLayoutStore((s) => s.trees);
  const setRenamingId = useUiStore((s) => s.setRenamingWorkspaceId);
  const settingsOpen = useUiStore((s) => s.settingsOpen);
  const setSettingsOpen = useUiStore((s) => s.setSettingsOpen);
  const setSidebarHidden = useUiStore((s) => s.setSidebarHidden);
  const shortcutsOpen = useUiStore((s) => s.shortcutsOpen);
  const sidebarWidth = useSettingsStore((s) => s.sidebarWidth);
  const filter = useSettingsStore((s) => s.sessionFilter);
  const setFilter = useSettingsStore((s) => s.setSessionFilter);
  const listRef = useRef<HTMLDivElement>(null);
  const navigation = useRef<SpaceNavigationHandle>(null);
  const { rootRef: asideRef } = useSidebarDragContext();

  const groups = useMemo(() => {
    return groupSessions(workspaces, sessions);
  }, [workspaces, sessions]);
  const selected = groups.find((group) => group.workspace.id === selectedId) ?? groups[0];
  const groupIdOf = useCallback((id: string) => findTreeBySession(trees, id), [trees]);
  // 排序與切換順序一律以這份完整的區段為準，不受篩選影響
  // （sessionIdsInSidebarOrder 走同一個 sessionListSections）。
  const sections = useMemo(() => {
    if (!selected) return [];
    return sessionListSections(selected.sessions, groupIdOf);
  }, [selected, groupIdOf]);
  const attentionCount = useMemo(
    () => attentionSections(groups, groupIdOf).reduce((n, section) => n + section.rows.length, 0),
    [groups, groupIdOf],
  );
  // 「待處理」是跨 Space 的單一清單，取代 Space 導覽與目前 Space 的標題、清單。
  const showAttention = filter === "attention";
  const hasRows = showAttention || sections.length > 0;
  // 「只看目前 Space」收起 Space 導覽，只留目前 Space 的標題與清單。
  const showNavigation = filter === "all";

  const deleteSpace = (id: string) => {
    const neighbor = navigation.current?.adjacentSpace(id);
    removeWorkspace(id, neighbor);
    if (neighbor) requestAnimationFrame(() => navigation.current?.focusSpace(neighbor));
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 ||
        hasNonShiftModifier(event) || !(event.target instanceof HTMLElement)) return;
    const sidebar = event.currentTarget;
    const sessionSelector = hasRows ? SESSION_ROW_SELECTOR : EMPTY_SPACE_SELECTOR;
    const inSpaces = event.target.matches(SPACE_ROW_SELECTOR);
    const inSessions = event.target.matches(sessionSelector);
    if (event.key === "Escape" && event.target.matches(".sidebar-filter-empty")) {
      event.preventDefault();
      focusActiveTerminal();
      return;
    }
    if (!inSpaces && !inSessions) return;

    const key = listNavigationKey(event.key);
    if (key) {
      const selector = key === "Home" || key === "End"
        ? (inSpaces ? SPACE_ROW_SELECTOR : sessionSelector)
        : `${SPACE_ROW_SELECTOR}, ${sessionSelector}`;
      if (handleListKey(key, sidebar, selector)) event.preventDefault();
    } else if (inSpaces && (event.key === "ArrowRight" || event.key === "l")) {
      const entry = sidebar.querySelector<HTMLElement>(`${sessionSelector}[tabindex="0"]`)
        ?? sidebar.querySelector<HTMLElement>(sessionSelector);
      if (entry) {
        event.preventDefault();
        entry.focus();
      }
    } else if (!hasRows && inSessions && (event.key === "ArrowLeft" || event.key === "h")) {
      event.preventDefault();
      focusRegion("sidebar");
    } else if (event.key === "Escape") {
      event.preventDefault();
      focusActiveTerminal();
    }
  };

  return (
    <>
      <aside
        ref={asideRef}
        className="sidebar"
        data-focus-region="sidebar"
        style={{ width: `${sidebarWidth}px` }}
        onKeyDown={onKeyDown}
      >
        <div className="sidebar-header">
          <span className="sidebar-spaces-title">{t("sidebar.spaces")}</span>
          <div className="sidebar-actions">
            <SpaceAddMenu
              onCreateEmpty={() => setRenamingId(newEmptyWorkspace())}
              onOpenFolder={async () => {
                const folder = await pickFolder();
                if (folder) openFolderSession(folder);
              }}
            />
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

        <div className="sidebar-filter" role="group" aria-label={t("sidebar.filter")}>
          {SESSION_FILTERS.map((option) => (
            <button
              key={option}
              type="button"
              className="sidebar-filter-option"
              data-filter={option}
              aria-pressed={filter === option}
              title={t(`sidebar.filter.${option}`)}
              onClick={() => setFilter(option)}
            >
              {t(`sidebar.filter.${option}`)}
              {option === "attention" && attentionCount > 0 && (
                <>{" "}<span className="sidebar-filter-count">{attentionCount}</span></>
              )}
            </button>
          ))}
        </div>

        {showNavigation && (
          <SpaceNavigation
            ref={navigation}
            groups={groups}
            selectedId={selectedId}
            onSelect={selectWorkspace}
            onSelectSession={activateSession}
          />
        )}
        {selected && !showAttention && (
          <CurrentSpaceHeader
            key={selected.workspace.id}
            workspace={selected.workspace}
            sessionCount={selected.sessions.length}
            deletable={workspaces.length > 1}
            onDelete={() => deleteSpace(selected.workspace.id)}
          />
        )}
        <div className="session-list" ref={listRef}>
          {showAttention && (
            <AttentionList groups={groups} groupIdOf={groupIdOf} activeId={activeId} listRef={listRef} />
          )}
          {selected && !showAttention && (
            <WorkspaceGroup
              key={selected.workspace.id}
              workspace={selected.workspace}
              sections={sections}
              activeId={activeId}
              listRef={listRef}
              regionEntry={!showNavigation}
            />
          )}
          {selected && !showAttention && <ArchivedSection workspaceId={selected.workspace.id} />}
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
