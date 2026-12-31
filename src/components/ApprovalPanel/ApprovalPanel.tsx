// 集中審批面板：匯總「聚焦 workspace 內」所有等待審批的 agent，一鍵批准/拒絕。
// 批准/拒絕 = 把該 profile 定義的按鍵序列寫回對應 PTY（不攔截 stdin）。
// 其他 workspace 的待審批由側欄徽章與桌面通知提示。
// Buttons share respondApproval with the approval:* commands; Esc returns
// focus to the terminal.
import { useEffect, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  activateSession,
  respondApproval,
  respondToSession,
} from "../../commands/actions";
import { focusActiveTerminal, handleDismissKey } from "../../focus/focusUtils";
import { handleListKey, hasNonShiftModifier } from "../../focus/listNav";
import { focusedWorkspaceId, useSessionStore } from "../../store/sessions";
import { useUiStore } from "../../store/ui";
import {
  pendingApprovalsInWorkspace,
} from "../../store/workspaceGroups";
import { useT } from "../../i18n";
import { resolveApprovalKey } from "./approvalKeymap";
import "./ApprovalPanel.css";

const ITEM_SELECTOR = ".approval-meta";

export function ApprovalPanel() {
  const t = useT();
  // 窄訂閱：未動到的 session 物件引用穩定，shallow 比對讓其他 session 的
  // usage/state tick（PTY 輸出頻率）不會重繪整個面板。
  const pending = useSessionStore(
    useShallow((s) =>
      pendingApprovalsInWorkspace(s.sessions, focusedWorkspaceId(s)),
    ),
  );
  const collapsed = useUiStore((s) => s.approvalCollapsed);
  const toggleCollapsed = useUiStore((s) => s.toggleApprovalCollapsed);
  const panelRef = useRef<HTMLDivElement>(null);
  // 焦點所在項目的位置；null = 焦點不在面板。項目被回應後會消失，焦點要接到補位的
  // 項目（沒有了就回終端機），否則會掉到 body，之後的按鍵都沒有作用。
  const focusIndex = useRef<number | null>(null);
  useEffect(() => {
    if (focusIndex.current === null || document.activeElement !== document.body) return;
    const items = panelRef.current?.querySelectorAll<HTMLElement>(ITEM_SELECTOR) ?? [];
    const next = items[Math.min(focusIndex.current, items.length - 1)];
    if (next) next.focus();
    else {
      focusIndex.current = null;
      focusActiveTerminal();
    }
  }, [pending]);
  if (pending.length === 0) return null;

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    // Escape only leaves the panel: it stays visible while approvals are pending.
    if (handleDismissKey(e, focusActiveTerminal) || hasNonShiftModifier(e)) return;
    if (handleListKey(e.key, panelRef.current, ITEM_SELECTOR)) {
      e.preventDefault();
      return;
    }
    const action = resolveApprovalKey(e);
    const id = (e.target as HTMLElement).closest<HTMLElement>("[data-approval-id]")?.dataset.approvalId;
    if (!action || !id) return;
    e.preventDefault();
    // 按住不放不可一路核准到後面補位的項目。
    if (!e.repeat) respondToSession(id, action === "approve");
  };

  const respondToVisible = (approve: boolean) => {
    for (const s of pending) {
      if (s.approvalDetails) respondApproval(s.id, s.agentId, approve, s.approvalDetails);
    }
  };

  return (
    <div
      className={collapsed ? "approval-panel collapsed" : "approval-panel"}
      ref={panelRef}
      data-focus-region="approvals"
      onKeyDown={onKeyDown}
      onFocus={(e) => {
        const items = [...e.currentTarget.querySelectorAll(".approval-item")];
        focusIndex.current = Math.max(items.findIndex((el) => el.contains(e.target)), 0);
      }}
      onBlur={(e) => {
        const target = e.target;
        // 元素被移除也會觸發 blur；只有元素還在時才算使用者真的離開。
        queueMicrotask(() => {
          if (target.isConnected && !panelRef.current?.contains(document.activeElement)) focusIndex.current = null;
        });
      }}
    >
      <div className="approval-header">
        {t("approval.pending")} <span className="approval-count">{pending.length}</span>
        {!collapsed && pending.length > 1 && pending.every((s) => s.approvalDetails) && (
          <span className="approval-batch">
            <button className="batch approve" onClick={() => respondToVisible(true)}>
              {t("approval.approveAll")}
            </button>
            <button className="batch reject" onClick={() => respondToVisible(false)}>
              {t("approval.rejectAll")}
            </button>
          </span>
        )}
        <button
          className="approval-collapse"
          data-region-entry={collapsed ? "" : undefined}
          title={collapsed ? t("approval.expand") : t("approval.collapse")}
          aria-label={collapsed ? t("approval.expand") : t("approval.collapse")}
          onClick={toggleCollapsed}
        >
          {collapsed ? "+" : "–"}
        </button>
      </div>
      {!collapsed && (
      <div className="approval-content">
        {pending.map((s, i) => (
          <div className="approval-item" key={s.id} data-approval-id={s.id}>
            {/* 進入面板時落在第一個項目，不可落在「全部批准」：多按一下 Enter 就全數核准。 */}
            <button
              className="approval-meta"
              data-region-entry={i === 0 ? "" : undefined}
              onClick={() => activateSession(s.id)}
            >
              <span className="approval-agent">{s.agentLabel ?? t("toolbar.defaultAgent")}</span>
              <span className="approval-session" title={s.title}>{s.title}</span>
            </button>
            {s.approvalDetails ? (
              <>
                {s.approvalDetails.length > 96 || s.approvalDetails.includes("\n") ? (
                  <details className="approval-details">
                    <summary>
                      <span className="approval-preview">{s.approvalDetails}</span>
                      <span className="approval-more">{t("approval.details")}</span>
                    </summary>
                    <pre className="approval-prompt">{s.approvalDetails}</pre>
                  </details>
                ) : (
                  <pre className="approval-prompt">{s.approvalDetails}</pre>
                )}
                <div className="approval-actions">
                  <button
                    className="approve"
                    onClick={() => respondApproval(s.id, s.agentId, true, s.approvalDetails)}
                  >
                    {t("approval.approve")}
                  </button>
                  <button
                    className="reject"
                    onClick={() => respondApproval(s.id, s.agentId, false, s.approvalDetails)}
                  >
                    {t("approval.reject")}
                  </button>
                </div>
              </>
            ) : (
              <>
                <p className="approval-prompt">{s.pendingApproval}</p>
                <div className="approval-actions">
                  <button className="approval-open" onClick={() => activateSession(s.id)}>
                    {t("approval.openTerminal")}
                  </button>
                </div>
              </>
            )}
          </div>
        ))}
      </div>
      )}
    </div>
  );
}
