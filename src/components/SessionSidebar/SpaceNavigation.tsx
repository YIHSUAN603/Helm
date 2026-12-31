import {
  Fragment,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type Ref,
} from "react";
import { newEmptyWorkspace, newSession } from "../../commands/actions";
import { chooseWorkspaceFolder } from "../../commands/workspaceFolder";
import { focusActiveTerminal } from "../../focus/focusUtils";
import { useT } from "../../i18n";
import { useSettingsStore } from "../../store/settings";
import { neighborWorkspaceId } from "../../store/sidebarOrder";
import type { SidebarSession } from "../../store/sidebarProjection";
import type { WorkspaceGroup } from "../../store/workspaceGroups";
import { useUiStore } from "../../store/ui";
import { useWorkspaceStore } from "../../store/workspaces";
import { useSidebarDragContext, type ActiveDrag } from "./dragContext";
import { blockInsertIndex } from "./dropPosition";
import { resolveSidebarShortcut } from "./sidebarKeymap";
import {
  resolveSpaceFocus,
  spaceNavigationLayout,
  type SpaceActivity,
  type SpaceRow,
} from "./spaceNavigationLayout";
import "./SpaceNavigation.css";

/** 拖曳控制器裡 Space 清單的註冊鍵；workspace id 是 UUID 或 "default"，不會撞名。 */
const DROP_TARGET_ID = "space-list";

/** 一則提示的身分：同一個終端換了提示種類或內容就算新的。 */
function promptKey({ id, pendingApproval, promptKind, promptText }: SidebarSession): string {
  return JSON.stringify(
    pendingApproval ? [id, "approval", pendingApproval] : [id, promptKind, promptText],
  );
}

export interface SpaceNavigationHandle {
  focusSpace(id: string): void;
}

interface SpaceNavigationProps {
  ref?: Ref<SpaceNavigationHandle>;
  groups: readonly WorkspaceGroup<SidebarSession>[];
  selectedId: string;
  onSelect: (id: string) => void;
  onSelectSession: (id: string) => void;
}

export function SpaceNavigation({
  ref,
  groups,
  selectedId,
  onSelect,
  onSelectSession,
}: SpaceNavigationProps) {
  const t = useT();
  const root = useRef<HTMLElement>(null);
  const height = useSettingsStore((s) => s.spaceNavHeight);
  const { spaces, rows, orderedIds } = useMemo(
    () => spaceNavigationLayout(groups),
    [groups],
  );
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const entry = rows.find((row) => row.key === focusKey) ?? rows[0];
  const lastFocus = useRef<{ row: SpaceRow; index: number } | null>(null);
  const previousWaiting = useRef<ReadonlySet<string>>(new Set());

  const reorderWorkspace = useWorkspaceStore((s) => s.reorderWorkspace);
  const { active, startDrag, registerGroup } = useSidebarDragContext();
  // 插入線的位置（第幾個區塊之前）；undefined 表示指標不在這份清單上。
  const [dropIndex, setDropIndex] = useState<number>();
  const dropRef = useRef<number>(undefined);
  const orderRef = useRef(orderedIds);
  useLayoutEffect(() => {
    orderRef.current = orderedIds;
  }, [orderedIds]);

  // 只清畫面、不清 ref：控制器在呼叫 drop() 之前會先呼叫 clear()。drop() 只會給
  // 最後一次 over() 過的目標，所以 ref 不會是過期值。
  const clearDrag = useCallback(() => setDropIndex(undefined), []);
  const onDragOver = useCallback((clientY: number) => {
    const blocks = root.current?.querySelectorAll(".space-block") ?? [];
    const index = blockInsertIndex(clientY, [...blocks].map((el) => el.getBoundingClientRect()));
    dropRef.current = index;
    setDropIndex(index);
  }, []);
  const onDrop = useCallback((drag: ActiveDrag) => {
    const index = dropRef.current;
    const ids = orderRef.current;
    if (index === undefined || ids.length === 0) return;
    if (index < ids.length) reorderWorkspace(drag.id, ids[index], "before");
    else reorderWorkspace(drag.id, ids[ids.length - 1], "after");
  }, [reorderWorkspace]);

  useEffect(
    () => registerGroup(DROP_TARGET_ID, {
      accepts: "space",
      element: () => root.current,
      over: onDragOver,
      drop: onDrop,
      clear: clearDrag,
    }),
    [registerGroup, onDragOver, onDrop, clearDrag],
  );

  useImperativeHandle(ref, () => ({
    focusSpace(id) {
      const index = rows.findIndex((row) => row.kind === "space" && row.space.id === id);
      if (index >= 0) root.current?.querySelectorAll("button")[index]?.focus();
    },
  }), [rows]);

  useLayoutEffect(() => {
    const nav = root.current;
    if (!nav) return;
    const fresh = rows.findIndex(
      (row) => row.kind === "session" && !previousWaiting.current.has(promptKey(row.session)),
    );
    previousWaiting.current = new Set(
      rows.flatMap((row) => (row.kind === "session" ? [promptKey(row.session)] : [])),
    );
    if (lastFocus.current && (nav.contains(document.activeElement) || document.activeElement === document.body)) {
      // A row can move or disappear mid-navigation. Never take focus from a terminal.
      const row = resolveSpaceFocus(rows, lastFocus.current);
      if (!row) return;
      const index = rows.indexOf(row);
      const button = nav.querySelectorAll("button")[index];
      if (button !== document.activeElement) button?.focus();
      else if (index !== lastFocus.current.index) button.scrollIntoView({ block: "nearest" });
      lastFocus.current = { row, index };
    } else if (fresh >= 0) {
      // 背景出現新的提示：只把那一列捲進畫面，不搶焦點。
      nav.querySelectorAll("button")[fresh]?.scrollIntoView({ block: "nearest" });
    }
  }, [rows]);

  const onSpaceKeyDown = (event: KeyboardEvent<HTMLButtonElement>, id: string) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    const action = resolveSidebarShortcut(event);
    const ui = useUiStore.getState();
    // 改名、刪除與選單都在標題列進行，標題列只顯示選取中的 Space，所以先選取這一列。
    switch (action) {
      case "rename":
        event.preventDefault();
        onSelect(id);
        ui.setRenamingWorkspaceId(id);
        return;
      case "request-delete":
        event.preventDefault();
        if (groups.length < 2) return;
        onSelect(id);
        ui.setSidebarPendingAction({ kind: "delete-workspace", id });
        return;
      case "new-session":
        event.preventDefault();
        newSession(undefined, id);
        requestAnimationFrame(focusActiveTerminal);
        return;
      case "new-workspace":
        event.preventDefault();
        ui.setRenamingWorkspaceId(newEmptyWorkspace());
        return;
      case "choose-folder":
        event.preventDefault();
        void chooseWorkspaceFolder(id);
        return;
      case "manage-space":
        // 選單由 SessionSidebar 開啟（事件會繼續冒泡）。
        onSelect(id);
        return;
      case "move-up":
      case "move-down":
        event.preventDefault();
        break;
      default:
        return;
    }
    const delta = action === "move-up" ? -1 : 1;
    // 到頭尾時沒有鄰居，什麼都不做（夾住，不繞回）。
    const target = neighborWorkspaceId(useWorkspaceStore.getState().workspaces, id, delta);
    if (!target) return;
    const button = event.currentTarget;
    reorderWorkspace(id, target, delta < 0 ? "before" : "after");
    requestAnimationFrame(() => button.scrollIntoView({ block: "nearest" }));
  };

  // 等待數不放徽章：等待中的 session 已逐列列在這個 Space 底下。
  const badges = (space: SpaceActivity) => ([
    ["busy", "agent-thinking", space.busy, "toolbar.fleetBusy"],
    ["error", "agent-error", space.error, "toolbar.fleetError"],
    ["done", "agent-done", space.done, "toolbar.fleetDone"],
  ] as const).map(([kind, dot, count, key]) => {
    if (count === 0) return null;
    const label = t(key, { count });
    return (
      <span key={kind} className={`space-navigation-badge ${kind}`} role="img" aria-label={label} title={label}>
        <span className={`status-dot ${dot}`} />
        {count}
      </span>
    );
  });

  if (!rows.length) return null;

  const rowProps = (row: SpaceRow) => ({
    tabIndex: row === entry ? 0 : -1,
    "data-region-entry": row === entry ? "true" : undefined,
    onFocus: () => {
      lastFocus.current = { row, index: rows.indexOf(row) };
      setFocusKey(row.key);
    },
  });

  const spaceRow = (row: SpaceRow, space: SpaceActivity) => (
    <button
      key={row.key}
      {...rowProps(row)}
      type="button"
      className="space-navigation-button space-navigation-space"
      aria-current={space.id === selectedId ? "true" : undefined}
      title={space.name}
      onPointerDown={(event) => startDrag("space", space.id, null, event)}
      onKeyDown={(event) => onSpaceKeyDown(event, space.id)}
      onClick={(event) => {
        event.currentTarget.focus();
        onSelect(space.id);
      }}
    >
      <span className="space-navigation-name">{space.name}</span>
      {badges(space)}
    </button>
  );

  const sessionRow = (row: Extract<SpaceRow, { kind: "session" }>) => {
    const { space, session } = row;
    const agent = session.agentLabel ?? session.activeAgentId ?? t("toolbar.defaultAgent");
    const kind = t(session.pendingApproval ? "sidebar.spaceApproval" : "sidebar.spaceReply");
    const prompt = session.pendingApproval || session.promptText || session.title;
    const label = [space.name, agent, kind, session.title, prompt !== session.title && prompt]
      .filter(Boolean).join(" · ");
    return (
      <button
        key={row.key}
        {...rowProps(row)}
        type="button"
        className="space-navigation-button space-navigation-session"
        aria-label={label}
        title={label}
        onClick={() => onSelectSession(session.id)}
      >
        <span className="space-navigation-name">{agent}</span>
        <span className="space-navigation-status waiting">{kind}</span>
        <span className="space-navigation-name space-navigation-prompt">{prompt}</span>
      </button>
    );
  };

  return (
    <nav
      ref={root}
      className="space-navigation"
      aria-label={t("sidebar.spaces")}
      style={height === null ? undefined : { height }}
      onBlur={(event) => {
        if (event.currentTarget.contains(event.relatedTarget)) return;
        // Removing a focused button may fire blur before the replacement is mounted.
        queueMicrotask(() => {
          if (!root.current?.contains(document.activeElement)) {
            lastFocus.current = null;
            setFocusKey(null);
          }
        });
      }}
    >
      {spaces.map((space, i) => (
        <Fragment key={space.id}>
          {dropIndex === i && <div className="sidebar-drop-line" />}
          {/* 一個 Space 與它的等待列是一個拖放區塊，插入線只會落在區塊之間。 */}
          <div
            className="space-block"
            data-waiting={space.waiting.length > 0 || undefined}
            data-dragging={active?.kind === "space" && active.id === space.id ? "true" : undefined}
          >
            {rows.map((row) => {
              if (row.space !== space) return null;
              return row.kind === "session" ? sessionRow(row) : spaceRow(row, space);
            })}
          </div>
        </Fragment>
      ))}
      {dropIndex === spaces.length && <div className="sidebar-drop-line" />}
    </nav>
  );
}
