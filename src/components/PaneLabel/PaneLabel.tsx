// pane 標題列：狀態燈、標題、agent 標籤 + 分割/關閉操作（所有窗格一律顯示）。
// 分割按鈕單擊 → 新 plain shell；launcher 選單由右鍵（contextmenu）開啟，
// 鍵盤等效為 ContextMenu 鍵或 Shift+F10。
import { memo, useEffect, useRef, useState } from "react";
import { useSessionStore, type Session } from "../../store/sessions";
import { statusDotClass } from "../../store/fleet";
import type { SplitDir } from "../../store/layoutTree";
import { splitPane, toggleZoomPane } from "../../commands/actions";
import { toggleAcpDrawer } from "../../commands/acpDrawer";
import { useLayoutStore } from "../../store/layout";
import { useAcpAutoApprove } from "../../store/acpAutoApprove";
import { findTreeBySession } from "../../store/layoutTree";
import { listLaunchers } from "../../agents/registry";
import { ResumeButton } from "./ResumeButton";
import { handleListKey, hasNonShiftModifier } from "../../focus/listNav";
import { handleDismissKey } from "../../focus/focusUtils";
import type { AgentLauncher } from "../../agents/types";
import { useT } from "../../i18n";
import { AgentMark } from "../AgentMark/AgentMark";
import "./PaneLabel.css";

function isContextMenuKey(e: React.KeyboardEvent): boolean {
  return e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey);
}

// Memoized: `session` refs are stable for untouched sessions, so other
// sessions' state ticks skip this label entirely.
export const PaneLabel = memo(function PaneLabel({ session }: { session: Session }) {
  const t = useT();
  const closeSession = useSessionStore((s) => s.closeSession);
  // zoom 只對分割群組成員有意義（未分組的 pane 本來就全幅）。
  const grouped = useLayoutStore((s) => findTreeBySession(s.trees, session.id) !== null);
  const zoomed = useLayoutStore((s) => s.zoomedId === session.id);
  // 自動核准開著時標題列要一直看得到警示（只讀記憶體旗標，不影響其他 pane）。
  const autoApprove = useAcpAutoApprove((s) => !!s.ids[session.id]);
  // 記住要用哪個方向開 launcher 選單；null = 選單關閉。
  const [menuDir, setMenuDir] = useState<SplitDir | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  // 開啟選單的按鈕（Esc 關閉時把焦點還回去）。
  const triggerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (menuDir) menuRef.current?.querySelector("button")?.focus();
  }, [menuDir]);

  const splitTo = (dir: SplitDir, launcher?: AgentLauncher) => {
    splitPane(session.id, dir, launcher);
  };

  const openMenu = (e: React.SyntheticEvent, dir: SplitDir) => {
    e.preventDefault();
    e.stopPropagation();
    triggerRef.current = e.currentTarget as HTMLElement;
    setMenuDir(dir);
  };

  const closeMenu = (refocus: boolean) => {
    setMenuDir(null);
    if (refocus) triggerRef.current?.focus();
  };

  const onMenuKeyDown = (e: React.KeyboardEvent) => {
    if (handleDismissKey(e, () => closeMenu(true))) return;
    if (hasNonShiftModifier(e)) return; // region layer: bare keys only
    if (handleListKey(e.key, menuRef.current, "button")) e.preventDefault();
  };

  const splitButton = (dir: SplitDir, icon: string, title: string) => (
    <button
      title={title}
      aria-haspopup="menu"
      aria-expanded={menuDir === dir}
      onClick={(e) => {
        e.stopPropagation();
        splitTo(dir);
      }}
      onContextMenu={(e) => openMenu(e, dir)}
      onKeyDown={(e) => {
        if (isContextMenuKey(e)) openMenu(e, dir);
      }}
    >
      {icon}
    </button>
  );

  return (
    <div className="pane-label">
      <span className={`status-dot ${statusDotClass(session)}`} />
      <span className="pane-title">{session.title}</span>
      {/* 誠實標示：這個 pane 的畫面是上次的記錄，shell 是新開的。放在
          .pane-actions 之外，才不會跟著 hover 才顯示。 */}
      {session.restored && (
        <span className="pane-badge" title={t("pane.restoredHint")}>
          {t("pane.restored")}
        </span>
      )}
      {session.worktreeBranch && (
        <span className="pane-badge pane-badge-worktree"
          title={t("pane.worktreeHint", { branch: session.worktreeBranch, path: session.cwd ?? "" })}>
          {"⑂ " + session.worktreeBranch}
        </span>
      )}
      {/* 放大中要一直看得到（否則會以為其他 pane 被關掉了），點一下還原。 */}
      {zoomed && (
        <button
          className="pane-badge pane-badge-zoom"
          title={t("pane.unzoom")}
          onClick={(e) => {
            e.stopPropagation();
            toggleZoomPane(session.id);
          }}
        >
          {t("pane.zoomed")}
        </button>
      )}
      {autoApprove && (
        <span className="pane-badge pane-badge-warn pane-badge-auto" title={t("pane.autoApproveHint")} role="status">
          {"⚠ " + t("pane.autoApprove")}
        </span>
      )}
      {session.stalled && (
        <span className="pane-badge pane-badge-warn" title={t("pane.stalled")}>
          ⏳
        </span>
      )}
      <span className="pane-actions">
        <ResumeButton session={session} />
        {grouped && !zoomed && (
          <button
            title={t("pane.zoom")}
            onClick={(e) => {
              e.stopPropagation();
              toggleZoomPane(session.id);
            }}
          >
            ⤢
          </button>
        )}
        {session.kind === "acp" && (
          <button
            className="pane-drawer-toggle"
            title={t("pane.drawer")}
            aria-pressed={session.acpDrawer?.open === true}
            onClick={(e) => {
              e.stopPropagation();
              toggleAcpDrawer(session.id);
            }}
          >
            &gt;_
          </button>
        )}
        {splitButton("row", "◫", t("pane.splitRight"))}
        {splitButton("column", "⊟", t("pane.splitDown"))}
        <button
          className="pane-close"
          title={t("pane.close")}
          onClick={(e) => {
            e.stopPropagation();
            closeSession(session.id);
          }}
        >
          ×
        </button>
      </span>
      {menuDir && (
        <>
          <div className="menu-backdrop" onClick={() => closeMenu(false)} />
          <div
            ref={menuRef}
            className="launcher-menu pane-launcher-menu"
            role="menu"
            onKeyDown={onMenuKeyDown}
          >
            {listLaunchers().map((l) => (
              <button
                key={l.label}
                role="menuitem"
                onClick={() => {
                  splitTo(menuDir, l);
                  closeMenu(false);
                }}
              >
                {l.acp ? (
                  <span className="agent-mark-label"><AgentMark agentId={l.profileId} /><span>{l.label}</span></span>
                ) : l.label}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
});
