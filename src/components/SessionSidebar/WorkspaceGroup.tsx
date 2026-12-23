import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSessionStore } from "../../store/sessions";
import type { SidebarSession } from "../../store/sidebarProjection";
import type { SessionListSection } from "../../store/sessionListSections";
import { insertIndexAt, type OrderRow } from "../../store/sidebarOrder";
import type { Workspace } from "../../store/workspaceGroups";
import { useT } from "../../i18n";
import { SessionItem } from "./SessionItem";
import { pointerHalf } from "./dropPosition";
import { useSidebarDragContext, type ActiveDrag } from "./dragContext";

interface WorkspaceGroupProps {
  workspace: Workspace;
  /** 已依畫面順序排好（釘選區在前）且已套用篩選的區段（sessionListSections）。 */
  sections: SessionListSection<SidebarSession>[];
  activeId: string | null;
  listRef: React.RefObject<HTMLDivElement | null>;
  /**
   * 能不能拖曳／鍵盤排序。篩選掉部分列時必須關掉：插入索引是對「畫面上的列」
   * 算的，隱藏的列會讓它落在使用者沒指到的位置。
   */
  reorderable: boolean;
  /** Space 導覽被篩選隱藏時，由這裡的 tab stop 列擔任側欄的 region entry。 */
  regionEntry: boolean;
}

type FlatRow = OrderRow & { section: string };

/** 插入位置：index 是 rows 的索引，section 是拖曳來源所在的區段。 */
interface DropAt {
  index: number;
  section: string;
}

export const WorkspaceGroup = memo(function WorkspaceGroup({
  workspace: { id: workspaceId },
  sections,
  activeId,
  listRef,
  reorderable,
  regionEntry,
}: WorkspaceGroupProps) {
  const t = useT();
  const reorderSession = useSessionStore((s) => s.reorderSession);
  const groupRef = useRef<HTMLDivElement>(null);
  const { registerGroup } = useSidebarDragContext();
  // A DropAt draws an insertion line. Null highlights a drop on
  // the group itself, and undefined means the pointer is outside the target.
  const [drop, setDrop] = useState<DropAt | null>();
  const rows = useMemo(
    () => sections.flatMap((section) => section.rows.map(({ session, cluster }) => ({
      id: session.id,
      groupId: cluster.groupId,
      section: section.key,
    } satisfies FlatRow))),
    [sections],
  );
  const rowsRef = useRef(rows);
  const dropRef = useRef(drop);
  useEffect(() => {
    rowsRef.current = rows;
    dropRef.current = drop;
  }, [rows, drop]);

  const clearDrag = useCallback(() => setDrop(undefined), []);
  const onDragOver = useCallback(
    (clientY: number, target: Element | null, active: ActiveDrag) => {
      if (!reorderable || active.kind !== "session" || active.sourceWorkspaceId !== workspaceId) {
        clearDrag();
        return;
      }
      const row = target?.closest(".session-item");
      const rowId = row?.getAttribute("data-session-id");
      const i = rowsRef.current.findIndex(({ id }) => id === rowId);
      const source = rowsRef.current.find(({ id }) => id === active.id);
      // 區段（釘選區／各 agent 分類）之間不能互拖：釘選只由明確的切換改變。
      if (i >= 0 && rowsRef.current[i].section !== source?.section) {
        clearDrag();
        return;
      }
      setDrop(i < 0 || !row || !source
        ? null
        : {
            index: insertIndexAt(rowsRef.current, i, pointerHalf(clientY, row.getBoundingClientRect())),
            section: source.section,
          },
      );
    },
    [clearDrag, reorderable, workspaceId],
  );

  const onDrop = useCallback(
    (active: ActiveDrag) => {
      const at = dropRef.current;
      if (!reorderable || active.kind !== "session" || active.sourceWorkspaceId !== workspaceId || at === undefined) {
        return;
      }
      // 區段尾端的插入索引指向下一個區段的第一列；那一列在全域陣列裡可能排在
      // 本區段某些列之前，插在它前面會讓這一列跑錯位置。區段尾端一律改成
      // 「workspace 最後面」（null），對這個區段來說就是最後一個。
      const next = at === null ? undefined : rowsRef.current[at.index];
      reorderSession(active.id, workspaceId, next && next.section === at?.section ? next.id : null);
    },
    [reorderSession, reorderable, workspaceId],
  );

  useEffect(
    () => registerGroup(workspaceId, {
      accepts: "session",
      element: () => groupRef.current,
      over: onDragOver,
      drop: onDrop,
      clear: clearDrag,
    }),
    [registerGroup, workspaceId, onDragOver, onDrop, clearDrag],
  );

  const tabStopId = rows.some(({ id }) => id === activeId) ? activeId : rows[0]?.id;
  // 每個區段第一列在 rows（扁平）裡的索引。
  const starts: number[] = [];
  sections.reduce((n, section) => {
    starts.push(n);
    return n + section.rows.length;
  }, 0);

  return (
    <div className={`workspace-group${drop === null ? " drag-over" : ""}`} ref={groupRef}>
      <div className="workspace-sessions">
        {sections.map((section, sectionIndex) => {
          const start = starts[sectionIndex];
          const end = start + section.rows.length;
          const lineAt = (index: number) => drop?.section === section.key && drop.index === index;
          return (
            <Fragment key={section.key}>
              <h3 className="session-category" data-section={section.kind}>
                {section.kind === "pinned"
                  ? t("sidebar.pinnedSection")
                  : section.label ?? section.categoryId ?? t("sidebar.shellCategory")}
              </h3>
              {section.rows.map(({ session, cluster }, i) => (
                <Fragment key={session.id}>
                  {lineAt(start + i) && <div className="sidebar-drop-line" />}
                  <SessionItem
                    session={session}
                    clusterPos={cluster.position}
                    clusterGroupId={cluster.groupId}
                    isActive={session.id === activeId}
                    tabStop={session.id === tabStopId}
                    regionEntry={regionEntry && session.id === tabStopId}
                    pinned={section.kind === "pinned"}
                    reorderable={reorderable}
                    listRef={listRef}
                  />
                </Fragment>
              ))}
              {lineAt(end) && <div className="sidebar-drop-line" />}
            </Fragment>
          );
        })}
      </div>
    </div>
  );
});
