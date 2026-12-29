// 篩選「待處理」的清單：跨 Space 列出等待、錯誤與未讀完成的終端。
//
// 列沿用 SessionItem，所以點擊、改名、封存、關閉與摘要卡都和一般清單相同；
// 順序依狀態排，不是使用者排的順序，因此不能拖曳或用鍵盤排序。
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { attentionSections, type AttentionState } from "../../store/sessionListSections";
import { useSettingsStore } from "../../store/settings";
import { useUiStore } from "../../store/ui";
import type { WorkspaceGroup } from "../../store/workspaceGroups";
import type { SidebarSession } from "../../store/sidebarProjection";
import { useT } from "../../i18n";
import { SessionItem } from "./SessionItem";

const SECTION_LABEL = {
  waiting: "toolbar.fleetWaiting",
  error: "toolbar.fleetError",
  done: "toolbar.fleetDone",
} as const satisfies Record<AttentionState, string>;

interface AttentionListProps {
  groups: readonly WorkspaceGroup<SidebarSession>[];
  groupIdOf: (sessionId: string) => string | null;
  spawnedBy: ReadonlyMap<string, string>;
  activeId: string | null;
  listRef: React.RefObject<HTMLDivElement | null>;
}

export function AttentionList({ groups, groupIdOf, spawnedBy, activeId, listRef }: AttentionListProps) {
  const t = useT();
  const root = useRef<HTMLDivElement>(null);
  const setFilter = useSettingsStore((s) => s.setSessionFilter);
  const renamingSpace = useUiStore((s) => s.renamingWorkspaceId !== null);
  const renamingId = useUiStore((s) => s.renamingSessionId);
  const closingId = useUiStore((s) =>
    s.sidebarPendingAction?.kind === "close-session" ? s.sidebarPendingAction.id : null);
  const setPendingAction = useUiStore((s) => s.setSidebarPendingAction);

  const current = useMemo(
    () => attentionSections(groups, groupIdOf, undefined, spawnedBy),
    [groups, groupIdOf, spawnedBy],
  );
  const stateIn = (id: string) =>
    current.find((section) => section.rows.some(({ session }) => session.id === id))?.state;

  // 從清單點開的未讀完成：看過就不算待處理，但馬上移走會讓雙擊的第二下落在
  // 補位的另一列上，所以留到切到別的終端、或它又開始工作為止。標題的數量含這一列，
  // 篩選按鈕的不含。
  const [viewedId, setViewedId] = useState<string | null>(null);
  const viewed = viewedId !== null && groups.some(({ sessions }) =>
    sessions.some((s) => s.id === viewedId && s.agentState === "done"));
  if (viewedId !== null && (viewedId !== activeId || !viewed)) setViewedId(null);

  // 正在改名或確認關閉的列留在開始操作時的那一段：agent 狀態一變就換段會重新
  // 掛載，打到一半的名稱會不見。state 為 undefined 表示它本來就不在清單上。
  const engagedId = renamingId ?? closingId;
  const [engaged, setEngaged] = useState<{ id: string; state?: AttentionState } | null>(null);
  if ((engaged?.id ?? null) !== engagedId) {
    setEngaged(engagedId === null ? null : {
      id: engagedId,
      state: stateIn(engagedId) ?? (viewed && viewedId === engagedId ? "done" : undefined),
    });
  }

  const sections = useMemo(() => {
    const kept = new Map<string, AttentionState>();
    if (viewed && viewedId !== null) kept.set(viewedId, "done");
    if (engaged?.state) kept.set(engaged.id, engaged.state);
    return kept.size > 0 ? attentionSections(groups, groupIdOf, kept, spawnedBy) : current;
  }, [viewed, viewedId, engaged, groups, groupIdOf, spawnedBy, current]);

  // 命名輸入框不在這份清單上（Space 的在標題列，終端的在它自己的列）：切回
  // 「全部」，否則改名狀態會卡著，等那一列哪天出現才突然搶走焦點。
  const offListId = engaged && engaged.state === undefined ? engaged.id : null;
  const renameOffList = renamingSpace || (offListId !== null && offListId === renamingId);
  const closeOffList = offListId !== null && offListId === closingId;
  useEffect(() => {
    if (renameOffList) setFilter("all");
    else if (closeOffList) setPendingAction(null);
  }, [renameOffList, closeOffList, setFilter, setPendingAction]);

  // 最後一個有焦點的列；焦點主動離開清單時清掉。
  const lastFocus = useRef<{ id: string; index: number } | null>(null);
  const rows = sections.flatMap((section) => section.rows);
  const tabStopId = rows.some(({ session }) => session.id === activeId) ? activeId : rows[0]?.session.id;

  // 列會因為狀態改變而換區段（重新掛載）或消失，焦點隨之掉到 body。找回同一列，
  // 沒有就落在同位置的列；清單空了則退到空訊息。絕不從別處搶焦點。
  useLayoutEffect(() => {
    const last = lastFocus.current;
    if (!last) return;
    const items = [...(root.current?.querySelectorAll<HTMLElement>(".session-item") ?? [])];
    const index = items.findIndex((el) => el.dataset.sessionId === last.id);
    if (index >= 0) last.index = index;
    if (document.activeElement !== document.body) return;
    const next = items[Math.min(last.index, items.length - 1)];
    if (next) next.focus();
    else {
      lastFocus.current = null;
      root.current?.closest(".sidebar")?.querySelector<HTMLElement>(".sidebar-filter-empty")?.focus();
    }
  }, [sections]);

  const rowIdOf = (target: EventTarget) => target instanceof Element
    ? target.closest<HTMLElement>(".session-item")?.dataset.sessionId
    : undefined;
  // 連點的第一下可能讓上方的列離開，第二下就落在補位的列：那一下不算數，
  // 否則會切到或改名使用者沒指到的終端。
  const pressedId = useRef<string | undefined>(undefined);
  const dropStrayClick = (event: React.MouseEvent) => {
    if (event.detail > 1 && rowIdOf(event.target) !== pressedId.current) event.stopPropagation();
  };
  const markViewed = (target: EventTarget) => {
    const id = rowIdOf(target);
    if (id && stateIn(id) === "done") setViewedId(id);
  };

  return (
    <div
      ref={root}
      className="attention-list"
      onMouseDownCapture={(event) => {
        if (event.detail === 1) pressedId.current = rowIdOf(event.target);
        dropStrayClick(event);
      }}
      onClickCapture={dropStrayClick}
      // 在冒泡階段記：和列自己的處理（切過去並標成已看過）同一批更新，而 stateIn
      // 讀的仍是切換前的清單。用 capture 的話兩者之間會先重繪一次，標記就被清掉。
      onClick={(event) => markViewed(event.target)}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") markViewed(event.target);
      }}
      onFocus={(event) => {
        const id = event.target.closest<HTMLElement>(".session-item")?.dataset.sessionId;
        if (id) lastFocus.current = { id, index: rows.findIndex(({ session }) => session.id === id) };
      }}
      onBlur={(event) => {
        // 移除有焦點的列也可能觸發 blur；等 DOM 更新完再判斷是不是真的離開。
        if (event.currentTarget.contains(event.relatedTarget)) return;
        queueMicrotask(() => {
          if (!root.current?.contains(document.activeElement)) lastFocus.current = null;
        });
      }}
    >
      {rows.length === 0 && (
        // 沒有列可以進時，由空訊息擔任側欄的焦點入口。
        <p className="sidebar-filter-empty" tabIndex={-1} data-region-entry="true">{t("sidebar.filterEmpty")}</p>
      )}
      {sections.map((section) => (
        <Fragment key={section.state}>
          <h3 className="session-category" data-section={section.state}>
            {t(SECTION_LABEL[section.state], { count: section.rows.length })}
          </h3>
          {section.rows.map(({ session, spaceName, pinned }) => (
            <SessionItem
              key={session.id}
              session={session}
              spaceName={spaceName}
              clusterPos="solo"
              clusterGroupId={null}
              isActive={session.id === activeId}
              tabStop={session.id === tabStopId}
              regionEntry={session.id === tabStopId}
              pinned={pinned}
              reorderable={false}
              listRef={listRef}
            />
          ))}
        </Fragment>
      ))}
    </div>
  );
}
