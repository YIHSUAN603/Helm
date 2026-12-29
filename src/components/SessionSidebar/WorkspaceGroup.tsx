import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSessionStore } from "../../store/sessions";
import type { SidebarSession } from "../../store/sidebarProjection";
import {
  sectionOf,
  siblingAncestor,
  siblingRows,
  type SessionListSection,
} from "../../store/sessionListSections";
import { beforeIdAt, insertIndexAt, runRange } from "../../store/sidebarOrder";
import type { Workspace } from "../../store/workspaceGroups";
import { useT } from "../../i18n";
import { indentStyle, SessionItem } from "./SessionItem";
import { pointerHalf } from "./dropPosition";
import { useSidebarDragContext, type ActiveDrag } from "./dragContext";

interface WorkspaceGroupProps {
  workspace: Workspace;
  /** 已依畫面順序排好（釘選區在前）的區段（sessionListSections）。 */
  sections: SessionListSection<SidebarSession>[];
  activeId: string | null;
  listRef: React.RefObject<HTMLDivElement | null>;
  /** Space 導覽被篩選隱藏時，由這裡的 tab stop 列擔任側欄的 region entry。 */
  regionEntry: boolean;
}

/** 落點：同層的 beforeId 之前；null = 同層的最後面，這時插入線畫在 lineAfter 之後。 */
interface DropAt {
  beforeId: string | null;
  lineAfter: string | null;
  depth: number;
}

/** ACP 窗格的 agent 身分不隨行程結束而消失。 */
const agentOf = (session: SidebarSession) => session.acpAgentId ?? session.activeAgentId;

/** 指標在 rowId 列的 half 半邊時的落點；不能放、或指著來源自己的區塊時回 undefined。 */
function dropAt(
  sections: readonly SessionListSection<SidebarSession>[],
  sourceId: string,
  rowId: string,
  half: "before" | "after",
): DropAt | undefined {
  // 區段（釘選區／各 agent 分類）之間不能互拖：釘選只由明確的切換改變。
  const section = sectionOf(sections, sourceId);
  const source = section?.rows.find(({ session }) => session.id === sourceId);
  if (!section || !source) return undefined;
  const anchorId = siblingAncestor(section, rowId, source.scope);
  if (anchorId === null) return undefined;

  const siblings = siblingRows(section, sourceId);
  const anchor = siblings.findIndex(({ id }) => id === anchorId);
  const [start, end] = runRange(siblings, anchor);
  if (siblings.slice(start, end).some(({ id }) => id === sourceId)) return undefined;

  // 指在同層某列的子孫上，等於指在那一列之後。
  const beforeId = beforeIdAt(siblings, insertIndexAt(siblings, anchor, rowId === anchorId ? half : "after"));
  if (beforeId !== null) return { beforeId, lineAfter: null, depth: source.depth };

  // 同層的最後面在整棵子樹之後：從最後一個同層列往下，跳過所有更深的列。
  const { rows } = section;
  let last = rows.findIndex(({ session }) => session.id === siblings[siblings.length - 1].id);
  while (last + 1 < rows.length && rows[last + 1].depth > source.depth) last += 1;
  return { beforeId, lineAfter: rows[last].session.id, depth: source.depth };
}

export const WorkspaceGroup = memo(function WorkspaceGroup({
  workspace: { id: workspaceId },
  sections,
  activeId,
  listRef,
  regionEntry,
}: WorkspaceGroupProps) {
  const t = useT();
  const reorderSession = useSessionStore((s) => s.reorderSession);
  const groupRef = useRef<HTMLDivElement>(null);
  const { registerGroup } = useSidebarDragContext();
  // A DropAt draws an insertion line. Null highlights a drop on
  // the group itself, and undefined means the pointer is outside the target.
  const [drop, setDrop] = useState<DropAt | null>();
  const sectionsRef = useRef(sections);
  const dropRef = useRef(drop);
  useEffect(() => {
    sectionsRef.current = sections;
    dropRef.current = drop;
  }, [sections, drop]);

  const clearDrag = useCallback(() => setDrop(undefined), []);
  const onDragOver = useCallback(
    (clientY: number, target: Element | null, active: ActiveDrag) => {
      if (active.kind !== "session" || active.sourceWorkspaceId !== workspaceId) {
        clearDrag();
        return;
      }
      // 縮排留下的左側空隙不屬於任何列：改以高度找同一行的列，免得當成清單空白處。
      const row = target?.closest(".session-item")
        ?? [...(groupRef.current?.querySelectorAll(".session-item") ?? [])].find((el) => {
          const { top, bottom } = el.getBoundingClientRect();
          return clientY >= top && clientY < bottom;
        });
      const rowId = row?.getAttribute("data-session-id");
      setDrop(row && rowId
        ? dropAt(sectionsRef.current, active.id, rowId, pointerHalf(clientY, row.getBoundingClientRect()))
        : null);
    },
    [clearDrag, workspaceId],
  );

  const onDrop = useCallback(
    (active: ActiveDrag) => {
      const at = dropRef.current;
      if (active.kind !== "session" || active.sourceWorkspaceId !== workspaceId || at === undefined) {
        return;
      }
      // 同層的最後面一律是「workspace 最後面」（null）：畫面上的下一列屬於別的區段或
      // 別的層，在全域陣列裡可能排在同層某些列之前，插在它前面會跑錯位置。
      reorderSession(active.id, workspaceId, at?.beforeId ?? null);
    },
    [reorderSession, workspaceId],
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

  const byId = useMemo(
    () => new Map(sections.flatMap(({ rows }) => rows.map(({ session }) => [session.id, session] as const))),
    [sections],
  );
  const tabStopId = activeId !== null && byId.has(activeId) ? activeId : sections[0]?.rows[0].session.id;
  const dropLine = drop && <div className="sidebar-drop-line" style={indentStyle(drop.depth)} />;

  return (
    <div className={`workspace-group${drop === null ? " drag-over" : ""}`} ref={groupRef}>
      <div className="workspace-sessions">
        {sections.map((section) => (
          <Fragment key={section.key}>
            <h3 className="session-category" data-section={section.kind}>
              {section.kind === "pinned"
                ? t("sidebar.pinnedSection")
                : section.label ?? section.categoryId ?? t("sidebar.shellCategory")}
            </h3>
            {section.rows.map(({ session, cluster, depth, openerId }) => {
              const opener = openerId === null ? undefined : byId.get(openerId);
              const agent = agentOf(session);
              return (
                <Fragment key={session.id}>
                  {drop?.beforeId === session.id && dropLine}
                  <SessionItem
                    session={session}
                    clusterPos={cluster.position}
                    clusterGroupId={cluster.groupId}
                    isActive={session.id === activeId}
                    tabStop={session.id === tabStopId}
                    regionEntry={regionEntry && session.id === tabStopId}
                    pinned={section.kind === "pinned" && depth === 0}
                    reorderable
                    depth={depth}
                    openerTitle={opener?.title}
                    showAgent={opener !== undefined && agent !== null && agent !== agentOf(opener)}
                    listRef={listRef}
                  />
                  {drop?.lineAfter === session.id && dropLine}
                </Fragment>
              );
            })}
          </Fragment>
        ))}
      </div>
    </div>
  );
});
