// 側欄「已封存」區：目前 Space 的封存項目，預設收合。
//
// 依 Space 分區而非全域一區：側欄的終端清單本來就只列目前 Space，混進其他
// Space 的封存項目會打破這個範圍，而且「接續」會把使用者帶到另一個 Space。
// 所屬 Space 已刪除的項目歸到預設 Space（archivedInWorkspace），接續也落在那裡。
//
// 列刻意不用 .session-item：它們不是 session（沒有 PTY、不能拖曳與排序）。j/k 會走到
// 各項的「接續」按鈕，x 刪除（見 SessionSidebar 的 onKeyDown）。
import { useMemo, useState } from "react";
import { useSessionStore } from "../../store/sessions";
import { useWorkspaceStore } from "../../store/workspaces";
import { archivedInWorkspace } from "../../store/sessionListSections";
import { DEFAULT_WORKSPACE_ID } from "../../store/workspaceGroups";
import { deleteArchivedSession, unarchiveSession } from "../../commands/actions";
import { focusRegion } from "../../focus/focusUtils";
import { useT } from "../../i18n";

export function ArchivedSection({ workspaceId }: { workspaceId: string }) {
  const t = useT();
  const archived = useSessionStore((s) => s.archived);
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const [open, setOpen] = useState(false);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const items = useMemo(
    () => archivedInWorkspace(archived, workspaceId, workspaces.map((w) => w.id), DEFAULT_WORKSPACE_ID),
    [archived, workspaceId, workspaces],
  );
  if (items.length === 0) return null;

  // 確認列消失後把焦點接到同一項（已刪除時接到區段標題，區段也沒了就回側欄入口）。
  const refocus = (row: HTMLElement | null) => {
    const section = row?.closest<HTMLElement>(".archived-section");
    requestAnimationFrame(() => {
      if (document.activeElement !== document.body) return;
      const target = row?.isConnected ? row.querySelector<HTMLElement>(".archived-resume")
        : section?.isConnected ? section.querySelector<HTMLElement>(".archived-toggle") : null;
      if (target) target.focus();
      else focusRegion("sidebar");
    });
  };

  return (
    <section className="archived-section" aria-label={t("sidebar.archived")}>
      <button
        type="button"
        className="archived-toggle"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span aria-hidden="true">{open ? "▾" : "▸"}</span>
        {t("sidebar.archived")} · {items.length}
      </button>
      {open && (
        <ul className="archived-list">
          {items.map((item) => {
            const detail = [
              item.agentLabel,
              item.cwd,
              t("sidebar.archivedAt", { time: new Date(item.archivedAt).toLocaleString() }),
            ].filter(Boolean).join("\n");
            return (
              <li key={item.id} className="archived-item" data-archived-id={item.id}>
                <span className="archived-name" title={`${item.title}\n${detail}`}>{item.title}</span>
                {confirmingId === item.id ? (
                  <>
                    <span className="sidebar-inline-confirm">{t("sidebar.confirmDeleteArchived")}</span>
                    <button
                      // 沒有 key 時 React 會重用「刪除」按鈕，autoFocus 就不會作用。
                      key="confirm"
                      type="button"
                      className="icon-btn confirm-yes"
                      title={t("sidebar.confirmYes")}
                      aria-label={t("sidebar.confirmYes")}
                      autoFocus
                      onClick={(e) => {
                        refocus(e.currentTarget.closest("li"));
                        setConfirmingId(null);
                        deleteArchivedSession(item.id);
                      }}
                      onKeyDown={(e) => {
                        if (e.key !== "Escape") return;
                        e.preventDefault();
                        e.stopPropagation();
                        refocus(e.currentTarget.closest("li"));
                        setConfirmingId(null);
                      }}
                    >
                      ✓
                    </button>
                    <button
                      type="button"
                      className="icon-btn confirm-no"
                      title={t("sidebar.confirmNo")}
                      aria-label={t("sidebar.confirmNo")}
                      onClick={(e) => {
                        refocus(e.currentTarget.closest("li"));
                        setConfirmingId(null);
                      }}
                    >
                      ✕
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      className="archived-resume"
                      title={t("sidebar.resumeArchivedHint")}
                      onClick={() => unarchiveSession(item.id)}
                    >
                      {t("sidebar.resumeArchived")}
                    </button>
                    <button
                      type="button"
                      className="icon-btn archived-delete"
                      title={t("sidebar.deleteArchived")}
                      aria-label={t("sidebar.deleteArchived")}
                      onClick={() => setConfirmingId(item.id)}
                    >
                      ×
                    </button>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
