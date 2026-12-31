// One session row: status dot, title, pin / archive / close buttons.
// Draggable to reorder within its own workspace -- via pointer events, not
// HTML5 DnD, because Tauri's native drop handler swallows in-page drags on
// Windows (the full reasoning is at the top of dragContext.tsx).
// Memoized: projected session refs (sidebarProjection) are stable for
// untouched sessions and cluster info arrives as primitives, so one session's
// state tick re-renders only its own row.
import { memo, useCallback, useId, useSyncExternalStore } from "react";
import { getAcpView, subscribeAcp } from "../../acp/runtime";
import { useSessionStore } from "../../store/sessions";
import { useUiStore } from "../../store/ui";
import type { SidebarSession } from "../../store/sidebarProjection";
import { statusDotClass } from "../../store/fleet";
import type { SplitClusterInfo } from "../../store/workspaceGroups";
import {
  activateSession,
  archiveSession,
  moveSessionInSidebar,
  newSession,
  newEmptyWorkspace,
  toggleSessionPinned,
} from "../../commands/actions";
import { focusActiveTerminal, focusRegion } from "../../focus/focusUtils";
import { chooseWorkspaceFolder } from "../../commands/workspaceFolder";
import { useT } from "../../i18n";
import { AgentMark } from "../AgentMark/AgentMark";
import { PhoneIcon } from "../PhoneAccess/PhoneIcon";
import "../PhoneAccess/PhoneAccess.css";
import { useSidebarDragContext } from "./dragContext";
import { SessionElapsed, StatusDot } from "./SessionElapsed";
import { stateLabelKey } from "../../store/stateElapsed";
import { resolveSidebarShortcut } from "./sidebarKeymap";

const SESSION_ROW_SELECTOR = ".session-item";

/** 縮排只畫到第三層：再深就不再縮，窄側欄才留得住標題。 */
export function indentStyle(depth: number): React.CSSProperties | undefined {
  return depth > 0 ? { marginInlineStart: Math.min(depth, 3) * 8 } : undefined;
}

function PinIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
      <path
        fill="currentColor"
        d="M9.8 1.5a.75.75 0 0 1 1.06 0l3.64 3.64a.75.75 0 0 1-.22 1.21l-2.2.98-2.1 2.1.4 2.83a.75.75 0 0 1-1.27.64L6.9 10.7 3.28 14.3a.75.75 0 1 1-1.06-1.06L5.84 9.6 3.65 7.4a.75.75 0 0 1 .64-1.27l2.83.4 2.1-2.1.98-2.2a.75.75 0 0 1 .17-.25Z"
      />
    </svg>
  );
}

interface SessionItemProps {
  session: SidebarSession;
  clusterPos: SplitClusterInfo["position"];
  clusterGroupId: string | null;
  isActive: boolean;
  tabStop: boolean;
  /** 側欄的 region entry（Space 導覽被篩選隱藏時才會是某一列）。 */
  regionEntry: boolean;
  /** 這一列在釘選區（分割群組整塊釘選時，未自行釘選的成員也算）。 */
  pinned: boolean;
  /** 只有跨 Space 的待處理清單會給：列多一行，顯示所屬 Space 與提示。 */
  spaceName?: string;
  /** 待處理清單為 false（順序依狀態排，不是使用者排的）：拖曳與 Shift+↑/↓ 排序都停用。 */
  reorderable: boolean;
  /** 巢狀深度，0 = 最上層。 */
  depth?: number;
  /** 巢狀列才有：開啟它的終端的標題。 */
  openerTitle?: string;
  /** 巢狀列的 agent 和開啟者不同：它不在自己的 agent 分類下，由圖示標明。 */
  showAgent?: boolean;
  listRef: React.RefObject<HTMLDivElement | null>;
}

export const SessionItem = memo(function SessionItem({
  session: s,
  clusterPos,
  clusterGroupId,
  isActive,
  tabStop,
  regionEntry,
  pinned,
  spaceName,
  reorderable,
  depth = 0,
  openerTitle,
  showAgent = false,
  listRef,
}: SessionItemProps) {
  const t = useT();
  const openerNoteId = useId();
  const isAcp = s.acpAgentId !== undefined;
  const subscribePhase = useCallback((listener: () => void) =>
    isAcp ? subscribeAcp(s.id, listener) : () => {}, [isAcp, s.id]);
  const acpPhase = useSyncExternalStore(subscribePhase, () => isAcp ? getAcpView(s.id).phase : undefined);
  const approvalRequired = isAcp && Boolean(s.pendingApproval);
  let acpStatus = "ACP";
  if (approvalRequired) acpStatus = t("acp.approval");
  else if (s.status === "exited") acpStatus = t("sidebar.agentDisconnected");
  else if (acpPhase === "starting") acpStatus = t("acp.phase.starting");
  // Drag transport comes from the provider rather than dataTransfer; see
  // dragContext.tsx for why HTML5 DnD cannot be used here.
  const { active, startDrag } = useSidebarDragContext();
  const dragging = active?.kind === "session" && active.id === s.id;
  const closeSession = useSessionStore((x) => x.closeSession);
  const renameSession = useSessionStore((x) => x.renameSession);
  // Rename state comes from the ui store (not props) so this memo still skips
  // rows whose own state didn't tick — same reasoning as WorkspaceGroup.
  const renaming = useUiStore((x) => x.renamingSessionId === s.id);
  const setRenamingId = useUiStore((x) => x.setRenamingSessionId);
  const setRenamingWorkspaceId = useUiStore((x) => x.setRenamingWorkspaceId);
  const pendingAction = useUiStore((x) => x.sidebarPendingAction);
  const setPendingAction = useUiStore((x) => x.setSidebarPendingAction);
  const onRenameStart = () => setRenamingId(s.id);
  const confirming = pendingAction?.kind === "close-session" && pendingAction.id === s.id;

  const finishRename = (value?: string) => {
    if (useUiStore.getState().renamingSessionId !== s.id) return;
    if (value !== undefined) renameSession(s.id, value);
    setRenamingId(null);
  };

  const onRenameKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    e.stopPropagation();
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key !== "Enter" && e.key !== "Escape") return;
    e.preventDefault();
    const row = e.currentTarget.closest<HTMLElement>(SESSION_ROW_SELECTOR);
    finishRename(e.key === "Enter" ? e.currentTarget.value : undefined);
    row?.focus();
  };

  const chooseFolder = () => chooseWorkspaceFolder(s.workspaceId);

  const focusAfterRemoval = (index: number) => {
    requestAnimationFrame(() => {
      const items = listRef.current?.querySelectorAll<HTMLElement>(SESSION_ROW_SELECTOR) ?? [];
      const next = items[Math.min(index, items.length - 1)];
      if (next) next.focus();
      else listRef.current?.closest(".sidebar")?.querySelector<HTMLElement>(
        ".sidebar-session-create, .sidebar-filter-empty",
      )?.focus();
    });
  };

  const requestClose = () => setPendingAction({ kind: "close-session", id: s.id });

  // 釘選會把列搬到另一個區段：React 在不同區段之間不會搬移 DOM 節點，而是
  // 重新掛載這一列，焦點因此掉到 body。重新掛載後依 session id 找回同一列。
  const togglePin = (row: HTMLElement | null) => {
    const hadFocus = row !== null && row === document.activeElement;
    toggleSessionPinned(s.id);
    requestAnimationFrame(() => {
      const next = listRef.current?.querySelector<HTMLElement>(
        `${SESSION_ROW_SELECTOR}[data-session-id="${CSS.escape(s.id)}"]`,
      );
      if (hadFocus) next?.focus();
      next?.scrollIntoView({ block: "nearest" });
    });
  };

  // 封存不需要確認：它可以從「已封存」區接續回來，和關閉不同。
  const archive = (row: HTMLElement | null) => {
    const items = [...(listRef.current?.querySelectorAll<HTMLElement>(SESSION_ROW_SELECTOR) ?? [])];
    const index = row ? items.indexOf(row) : -1;
    archiveSession(s.id);
    focusAfterRemoval(Math.max(index, 0));
  };

  // `row` is the focused/clicked session row — used to keep roving focus on the
  // same list position after the row disappears.
  const confirmClose = (row: HTMLElement | null) => {
    const items = [...(listRef.current?.querySelectorAll<HTMLElement>(SESSION_ROW_SELECTOR) ?? [])];
    const index = row ? items.indexOf(row) : -1;
    setPendingAction(null);
    closeSession(s.id);
    focusAfterRemoval(Math.max(index, 0));
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (renaming || e.target !== e.currentTarget || e.nativeEvent.isComposing || e.keyCode === 229) return;
    // A pending confirmation captures the next key: confirm, cancel, or
    // cancel-and-swallow. Same rule as the armed prefix — a key that cancels
    // must not also run its own action.
    if (confirming) {
      e.preventDefault();
      if (e.key === "Enter" || e.key === " ") {
        confirmClose(e.currentTarget);
        return;
      }
      setPendingAction(null);
      return;
    }
    const action = resolveSidebarShortcut(e);
    // 這兩個屬於整個側欄，由 SessionSidebar 處理。
    if (action && action !== "manage-space" && action !== "cycle-filter") {
      e.preventDefault();
      if (action === "activate-session") activateSession(s.id);
      else if (action === "focus-parent") focusRegion("sidebar");
      else if (action === "rename") onRenameStart();
      else if (action === "new-session") newSession(undefined, s.workspaceId);
      else if (action === "new-workspace") setRenamingWorkspaceId(newEmptyWorkspace());
      else if (action === "choose-folder") void chooseFolder();
      else if (action === "request-delete") requestClose();
      else if (action === "focus-terminal") focusActiveTerminal();
      else if (action === "toggle-pin") togglePin(e.currentTarget);
      else if (action === "archive") archive(e.currentTarget);
      else if (action === "move-up" && reorderable) moveRow(e.currentTarget, -1);
      else if (action === "move-down" && reorderable) moveRow(e.currentTarget, 1);
    }
  };

  // Focus stays on the row across a reorder (React moves the keyed DOM node
  // rather than recreating it), so the browser will not auto-scroll the list —
  // do it explicitly, after the re-render has placed the row.
  const moveRow = (row: HTMLElement, delta: 1 | -1) => {
    moveSessionInSidebar(s.id, delta);
    requestAnimationFrame(() => row.scrollIntoView({ block: "nearest" }));
  };

  const cls = statusDotClass(s);
  const stateLabel = t(stateLabelKey(s));
  const waitingKind = s.agentState === "waiting" ? stateLabel : undefined;
  const prompt = waitingKind && (s.pendingApproval || s.promptText);
  return (
    <div
      className={`session-item ${isActive ? "active" : ""}`}
      role="button"
      tabIndex={tabStop ? 0 : -1}
      data-region-entry={regionEntry ? "true" : undefined}
      data-pinned={pinned || undefined}
      data-depth={depth || undefined}
      style={indentStyle(depth)}
      aria-describedby={openerTitle === undefined ? undefined : openerNoteId}
      data-detail={spaceName !== undefined || undefined}
      data-session-id={s.id}
      data-cluster-pos={clusterPos}
      data-cluster-group={clusterGroupId ?? undefined}
      data-dragging={dragging ? "true" : undefined}
      onPointerDown={(e) => {
        // The source workspace rides along so a group can refuse a session
        // from elsewhere: dragging only reorders within one workspace.
        if (reorderable && !renaming && !confirming) startDrag("session", s.id, s.workspaceId, e);
      }}
      // Rename starts on the second mousedown, not on dblclick: WebKitGTK used
      // to hand the gesture to the HTML5 drag machinery, so dblclick never
      // arrived. The pointer-drag rewrite removes that cause, but the behavior
      // is kept -- it is indistinguishable to the user, and a press that turns
      // into a drag must not also open the rename box.
      onMouseDown={(e) => {
        if (e.detail === 2 && e.button === 0 && !renaming && !confirming) {
          e.preventDefault();
          onRenameStart();
        }
      }}
      onClick={() => {
        // While confirming, a click anywhere outside the ✓/✕ buttons cancels —
        // the mouse equivalent of the cancel-and-swallow key rule.
        if (confirming) setPendingAction(null);
        else if (!renaming) activateSession(s.id);
      }}
      onKeyDown={onKeyDown}
      // 右鍵（或 ContextMenu 鍵）開啟手機權限；列上不再多一顆按鈕，窄側欄放不下。
      onContextMenu={(e) => {
        if (renaming || confirming) return; // 改名框保留原生右鍵選單
        e.preventDefault();
        e.currentTarget.focus();
        useUiStore.getState().setPhoneAccessSessionId(s.id);
      }}
    >
      {/* 狀態文字與完整標題都在 hover 摘要卡裡（SessionPeek）；
          這裡再掛原生 title 會跟卡片疊在一起。 */}
      <StatusDot className={cls} state={stateLabel} since={s.since} />
      {confirming ? (
        <>
          <span className="sidebar-inline-confirm">{t("sidebar.confirmClose")}</span>
          <button
            className="icon-btn confirm-yes"
            title={t("sidebar.confirmYes")}
            tabIndex={-1}
            onClick={(e) => {
              e.stopPropagation();
              confirmClose(e.currentTarget.closest<HTMLElement>(".session-item"));
            }}
          >
            ✓
          </button>
          <button
            className="icon-btn confirm-no"
            title={t("sidebar.confirmNo")}
            tabIndex={-1}
            onClick={(e) => {
              e.stopPropagation();
              setPendingAction(null);
              e.currentTarget.closest<HTMLElement>(".session-item")?.focus();
            }}
          >
            ✕
          </button>
        </>
      ) : renaming ? (
        <input
          className="session-rename-input"
          defaultValue={s.title}
          autoFocus
          onFocus={(e) => e.currentTarget.select()}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={onRenameKeyDown}
          onBlur={(e) => finishRename(e.currentTarget.value)}
        />
      ) : (
        /* The full title (agent CLIs write 40-char titles that the row clips,
           and the clipped part is the informative half) lives in the hover
           card, SessionPeek. */
        <>
          {/* 放在標題左側：右側在 hover／focus 時會被遮罩淡出。 */}
          {s.phoneAccess && <PhoneIcon access={s.phoneAccess} />}
          {/* 操作按鈕疊在這一塊上面，樣式以遮罩讓右側淡出，標題寬度不變。 */}
          <span className="session-label">
            {(isAcp || showAgent) && <AgentMark agentId={isAcp ? s.acpAgentId : s.activeAgentId} />}
            <span className="session-name">{s.title}</span>
            {isAcp && (
              <span
                className="sidebar-mode"
                data-alert={approvalRequired || undefined}
                // 待審批已由狀態燈唸出。
                aria-hidden={approvalRequired || undefined}
              >
                {acpStatus}
              </span>
            )}
            {pinned && <span className="session-pin-mark"><PinIcon /></span>}
            {s.since !== undefined && <SessionElapsed since={s.since} />}
          </span>
        </>
      )}
      {!confirming && !renaming && (
        <span className="session-actions">
          <button
            className="icon-btn session-pin"
            title={t(pinned ? "sidebar.unpin" : "sidebar.pin")}
            aria-label={t(pinned ? "sidebar.unpin" : "sidebar.pin")}
            aria-pressed={pinned}
            tabIndex={-1}
            onClick={(e) => {
              e.stopPropagation();
              const row = e.currentTarget.closest<HTMLElement>(".session-item");
              row?.focus();
              togglePin(row);
            }}
          >
            <PinIcon />
          </button>
          <button
            className="icon-btn session-archive"
            title={t("sidebar.archive")}
            aria-label={t("sidebar.archive")}
            tabIndex={-1}
            onClick={(e) => {
              e.stopPropagation();
              archive(e.currentTarget.closest<HTMLElement>(".session-item"));
            }}
          >
            <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
              <path
                fill="currentColor"
                d="M1.75 2h12.5c.41 0 .75.34.75.75v2.5a.75.75 0 0 1-.75.75H14v7.25c0 .97-.78 1.75-1.75 1.75h-8.5C2.78 15 2 14.22 2 13.25V6h-.25A.75.75 0 0 1 1 5.25v-2.5C1 2.34 1.34 2 1.75 2Zm.75 1.5v1h11v-1h-11Zm1 2.5v7.25c0 .14.11.25.25.25h8.5c.14 0 .25-.11.25-.25V6h-9Zm2.75 2h3.5a.75.75 0 0 1 0 1.5h-3.5a.75.75 0 0 1 0-1.5Z"
              />
            </svg>
          </button>
          <button
            className="icon-btn close"
            title={t("sidebar.close")}
            tabIndex={-1}
            onClick={(e) => {
              e.stopPropagation();
              requestClose();
              e.currentTarget.closest<HTMLElement>(".session-item")?.focus();
            }}
          >
            ×
          </button>
        </span>
      )}
      {openerTitle !== undefined && (
        <span id={openerNoteId} hidden>{t("sidebar.openedBy", { title: openerTitle })}</span>
      )}
      {spaceName !== undefined && (
        <span className="session-detail">
          <span className="session-detail-space">{spaceName}</span>
          {waitingKind && <span className="session-detail-kind" aria-hidden="true">{waitingKind}</span>}
          {prompt && <span className="session-detail-prompt">{prompt}</span>}
        </span>
      )}
    </div>
  );
});
