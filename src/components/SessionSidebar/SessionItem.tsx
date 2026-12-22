// One session row: status dot, title, close button.
// Draggable to reorder within its own workspace -- via pointer events, not
// HTML5 DnD, because Tauri's native drop handler swallows in-page drags on
// Windows (the full reasoning is at the top of dragContext.tsx).
// Memoized: projected session refs (sidebarProjection) are stable for
// untouched sessions and cluster info arrives as primitives, so one session's
// state tick re-renders only its own row.
import { memo, useCallback, useSyncExternalStore } from "react";
import { getAcpView, subscribeAcp } from "../../acp/runtime";
import { useSessionStore } from "../../store/sessions";
import { useUiStore } from "../../store/ui";
import type { SidebarSession } from "../../store/sidebarProjection";
import { statusDotClass } from "../../store/fleet";
import type { SplitClusterInfo } from "../../store/workspaceGroups";
import {
  activateSession,
  moveSessionInSidebar,
  newSession,
  newEmptyWorkspace,
} from "../../commands/actions";
import { focusActiveTerminal, focusRegion } from "../../focus/focusUtils";
import { chooseWorkspaceFolder } from "../../commands/workspaceFolder";
import { useT } from "../../i18n";
import { AgentMark } from "../AgentMark/AgentMark";
import { useSidebarDragContext } from "./dragContext";
import { resolveSidebarShortcut } from "./sidebarKeymap";

const SESSION_ROW_SELECTOR = ".session-item";

interface SessionItemProps {
  session: SidebarSession;
  clusterPos: SplitClusterInfo["position"];
  clusterGroupId: string | null;
  isActive: boolean;
  tabStop: boolean;
  listRef: React.RefObject<HTMLDivElement | null>;
}

export const SessionItem = memo(function SessionItem({
  session: s,
  clusterPos,
  clusterGroupId,
  isActive,
  tabStop,
  listRef,
}: SessionItemProps) {
  const t = useT();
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
      else listRef.current?.closest(".sidebar")?.querySelector<HTMLElement>(".sidebar-session-create")?.focus();
    });
  };

  const requestClose = () => setPendingAction({ kind: "close-session", id: s.id });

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
    if (action) {
      e.preventDefault();
      if (action === "activate-session") activateSession(s.id);
      else if (action === "focus-parent") focusRegion("sidebar");
      else if (action === "rename") onRenameStart();
      else if (action === "new-session") newSession(undefined, s.workspaceId);
      else if (action === "new-workspace") setRenamingWorkspaceId(newEmptyWorkspace());
      else if (action === "choose-folder") void chooseFolder();
      else if (action === "request-delete") requestClose();
      else if (action === "focus-terminal") focusActiveTerminal();
      else if (action === "move-up") moveRow(e.currentTarget, -1);
      else if (action === "move-down") moveRow(e.currentTarget, 1);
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
  return (
    <div
      className={`session-item ${isActive ? "active" : ""}`}
      role="button"
      tabIndex={tabStop ? 0 : -1}
      data-session-id={s.id}
      data-cluster-pos={clusterPos}
      data-cluster-group={clusterGroupId ?? undefined}
      data-dragging={dragging ? "true" : undefined}
      onPointerDown={(e) => {
        // The source workspace rides along so a group can refuse a session
        // from elsewhere: dragging only reorders within one workspace.
        if (!renaming && !confirming) startDrag("session", s.id, s.workspaceId, e);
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
    >
      {/* 狀態文字、完整標題與改名提示都在 hover 摘要卡裡（SessionPeek）；
          這裡再掛原生 title 會跟卡片疊在一起。 */}
      <span className={`status-dot ${cls}`} />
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
           and the clipped part is the informative half) and the rename hint
           live in the hover card, SessionPeek. */
        <>
          {isAcp && <AgentMark agentId={s.acpAgentId} />}
          <span className="session-name">{s.title}</span>
          {isAcp && (
            <span className="sidebar-mode" data-alert={approvalRequired || undefined}>
              {acpStatus}
            </span>
          )}
        </>
      )}
      {!confirming && (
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
      )}
    </div>
  );
});
