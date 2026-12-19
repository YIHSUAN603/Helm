import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSessionStore } from "../../store/sessions";
import { groupSidebarSessions, type SidebarSession } from "../../store/sidebarProjection";
import { insertIndexAt, type OrderRow } from "../../store/sidebarOrder";
import type { SplitClusterInfo, Workspace } from "../../store/workspaceGroups";
import { useT } from "../../i18n";
import { SessionItem } from "./SessionItem";
import { pointerHalf } from "./dropPosition";
import { useSidebarDragContext, type ActiveDrag } from "./dragContext";

interface WorkspaceGroupProps {
  workspace: Workspace;
  sessions: { session: SidebarSession; cluster: SplitClusterInfo }[];
  activeId: string | null;
  listRef: React.RefObject<HTMLDivElement | null>;
}

export const WorkspaceGroup = memo(function WorkspaceGroup({
  workspace: { id: workspaceId },
  sessions,
  activeId,
  listRef,
}: WorkspaceGroupProps) {
  const t = useT();
  const reorderSession = useSessionStore((s) => s.reorderSession);
  const groupRef = useRef<HTMLDivElement>(null);
  const { registerGroup } = useSidebarDragContext();
  // A numeric index draws an insertion line. Null highlights a drop on
  // the group itself, and undefined means the pointer is outside the target.
  const [dropIndex, setDropIndex] = useState<number | null>();
  const categories = useMemo(() => {
    const byId = new Map(sessions.map((row) => [row.session.id, row]));
    return groupSidebarSessions(sessions.map(({ session }) => session)).map((group) => ({
      id: group.id,
      label: group.label,
      rows: group.sessions.map((session) => byId.get(session.id)!),
    }));
  }, [sessions]);
  const rows = useMemo(
    () => categories.flatMap((group) => group.rows.map(({ session, cluster }) => ({
      id: session.id,
      groupId: cluster.groupId,
      categoryId: group.id,
    } satisfies OrderRow & { categoryId: string | null }))),
    [categories],
  );
  const rowsRef = useRef(rows);
  const dropRef = useRef(dropIndex);
  useEffect(() => {
    rowsRef.current = rows;
    dropRef.current = dropIndex;
  }, [rows, dropIndex]);

  const clearDrag = useCallback(() => setDropIndex(undefined), []);
  const onDragOver = useCallback(
    (clientY: number, target: Element | null, active: ActiveDrag) => {
      if (active.kind !== "session" || active.sourceWorkspaceId !== workspaceId) {
        clearDrag();
        return;
      }
      const row = target?.closest(".session-item");
      const rowId = row?.getAttribute("data-session-id");
      const i = rowsRef.current.findIndex(({ id }) => id === rowId);
      const source = rowsRef.current.find(({ id }) => id === active.id);
      if (i >= 0 && rowsRef.current[i].categoryId !== source?.categoryId) {
        clearDrag();
        return;
      }
      setDropIndex(i < 0 || !row
        ? null
        : insertIndexAt(rowsRef.current, i, pointerHalf(clientY, row.getBoundingClientRect())),
      );
    },
    [clearDrag, workspaceId],
  );

  const onDrop = useCallback(
    (active: ActiveDrag) => {
      const index = dropRef.current;
      if (active.kind !== "session" || active.sourceWorkspaceId !== workspaceId || index === undefined) return;
      reorderSession(active.id, workspaceId, index === null ? null : rowsRef.current[index]?.id ?? null);
    },
    [reorderSession, workspaceId],
  );

  useEffect(
    () => registerGroup(workspaceId, {
      element: () => groupRef.current,
      over: onDragOver,
      drop: onDrop,
      clear: clearDrag,
    }),
    [registerGroup, workspaceId, onDragOver, onDrop, clearDrag],
  );

  const dropBeforeId = typeof dropIndex === "number" ? rows[dropIndex]?.id : undefined;
  const tabStopId = rows.some(({ id }) => id === activeId) ? activeId : rows[0]?.id;

  return (
    <div className={`workspace-group${dropIndex === null ? " drag-over" : ""}`} ref={groupRef}>
      <div className="workspace-sessions">
        {categories.flatMap((category) => [
          <h3 className="session-category" key={`category:${category.id ?? ""}`}>
            {category.label ?? category.id ?? t("sidebar.shellCategory")}
          </h3>,
          ...category.rows.map(({ session, cluster }) => (
            <Fragment key={session.id}>
              {dropBeforeId === session.id && <div className="sidebar-drop-line" />}
              <SessionItem
                session={session}
                clusterPos={cluster.position}
                clusterGroupId={cluster.groupId}
                isActive={session.id === activeId}
                tabStop={session.id === tabStopId}
                listRef={listRef}
              />
            </Fragment>
          )),
        ])}
        {dropIndex === rows.length && <div className="sidebar-drop-line" />}
      </div>
    </div>
  );
});
