import { useEffect } from "react";
import { codexPlanUsage } from "../../ipc/codexUsage";
import { useShallow } from "zustand/react/shallow";
import { runCommand } from "../../commands/registry";
import { focusActiveTerminal, handleDismissKey } from "../../focus/focusUtils";
import { handleListKey, hasNonShiftModifier } from "../../focus/listNav";
import { focusedWorkspaceId, useSessionStore } from "../../store/sessions";
import { useNotificationsStore } from "../../store/notifications";
import { unreadCount } from "../../store/notificationCenter";
import { useUiStore } from "../../store/ui";
import { useUpdateStore } from "../../store/update";
import { workspaceChangedFileCount } from "../../store/workspaceGroups";
import type { PlanUsage } from "../../agents/hookEvents";
import { useT } from "../../i18n";
import { CompanionDeck } from "../Companion/CompanionDeck";
import { useWorkspaceChanges } from "../ChangedFilesPanel/WorkspaceChanges";
import { fmtResetTime } from "./resetTime";
import { FleetStatus } from "./FleetStatus";
import { ToolbarDisclosure } from "./ToolbarDisclosure";
import "./Toolbar.css";

type Translate = (key: string, vars?: Record<string, string | number>) => string;
const USAGE_WARNING_PERCENT = 25;

function fmtNum(n?: number): string {
  return n === undefined ? "—" : n.toLocaleString();
}

// meter 顏色門檻：剩餘 ≤10% 紅、≤25% 黃、其餘綠（CSS 依 data-level 上色）。
function meterLevel(percent: number): "ok" | "warn" | "low" {
  if (percent <= 10) return "low";
  if (percent <= USAGE_WARNING_PERCENT) return "warn";
  return "ok";
}

/** 單一額度視窗的迷你進度條 + 剩餘 % 文字，tooltip 帶重置時間。 */
function UsageMeter({
  text,
  percent,
  resetsAt,
  t,
}: {
  text: string;
  percent: number;
  resetsAt?: number;
  t: Translate;
}) {
  const pct = Math.max(0, Math.min(100, percent));
  const reset = fmtResetTime(resetsAt);
  const title = reset
    ? `${t("toolbar.planUsage")} · ${t("toolbar.planUsageReset", { time: reset })}`
    : t("toolbar.planUsage");
  return (
    <span className="tb-usage-row">
      <span className="tb-meter tb-mono" data-level={meterLevel(pct)} title={title}>
        <span className="tb-meter-track">
          <span className="tb-meter-fill" style={{ width: `${pct}%` }} />
        </span>
        {text}
      </span>
      {reset && <span className="tb-usage-reset">{t("toolbar.planUsageReset", { time: reset })}</span>}
    </span>
  );
}

// 工具列上的控制項；展開清單裡的按鈕由 ToolbarDisclosure 自己導覽。
const CONTROL_SELECTOR = "button:not(.tb-disclosure-content *), .companion-pet";

/** 區域層裸鍵：左右移動控制項，Esc 回終端機。 */
function onToolbarKeyDown(e: React.KeyboardEvent<HTMLElement>): void {
  if (e.defaultPrevented || hasNonShiftModifier(e)) return;
  if (handleDismissKey(e, focusActiveTerminal)) return;
  const step = e.key === "ArrowRight" || e.key === "l" ? "ArrowDown"
    : e.key === "ArrowLeft" || e.key === "h" ? "ArrowUp" : null;
  if (step && e.target instanceof Element && e.target.matches(CONTROL_SELECTOR) &&
      handleListKey(step, e.currentTarget, CONTROL_SELECTOR)) e.preventDefault();
}

export function Toolbar() {
  const t = useT();
  const filesOpen = useUiStore((s) => s.filesOpen);
  const { result: gitChanges } = useWorkspaceChanges();
  const toggleFiles = useUiStore((s) => s.toggleFiles);
  const sidebarHidden = useUiStore((s) => s.sidebarHidden);
  const openSettingsTab = useUiStore((s) => s.openSettingsTab);
  const notifOpen = useUiStore((s) => s.notificationsOpen);
  const toggleNotifications = useUiStore((s) => s.toggleNotifications);
  const unread = useNotificationsStore((s) => unreadCount(s.items));
  const updatePhase = useUpdateStore((s) => s.phase);
  const updateVersion = useUpdateStore((s) => s.version);
  const updateDismissed = useUpdateStore((s) => s.dismissed);
  const claudeUsage = useSessionStore((s) => s.accountPlanUsage);
  const agentChangedCount = useSessionStore((s) =>
    workspaceChangedFileCount(s.sessions, focusedWorkspaceId(s)),
  );
  const changedCount = gitChanges?.status === "ok"
    ? new Set(gitChanges.files.map(({ path }) => path)).size
    : agentChangedCount;
  const active = useSessionStore(
    useShallow((s) => {
      const a = s.sessions.find((x) => x.id === s.activeId);
      return (
        a && {
          id: a.id,
          agentId: a.agentId,
          agentLabel: a.agentLabel,
          tokensIn: a.tokensIn,
          tokensOut: a.tokensOut,
          contextLeftPercent: a.contextLeftPercent,
        }
      );
    }),
  );

  const hasCodex = useSessionStore((s) => s.sessions.some((x) => x.agentId === "codex"));
  const codexUsage = useSessionStore((s) => s.codexPlanUsage);
  useEffect(() => {
    if (!hasCodex) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const usage = await codexPlanUsage();
        // 額度用盡後 rollout 不再更新，所以由 store 比時間，舊紀錄不會蓋掉 ACP 回報的現況。
        if (!disposed && usage) useSessionStore.getState().setCodexPlanUsage(usage);
      } catch { /* Browser preview or unavailable native backend. */ }
      if (!disposed) timer = setTimeout(() => void poll(), 30_000);
    };
    void poll();
    return () => { disposed = true; clearTimeout(timer); };
  }, [hasCodex]);
  let planUsage: PlanUsage | undefined;
  if (active?.agentId === "claude-code") planUsage = claudeUsage;
  else if (active?.agentId === "codex") planUsage = codexUsage;
  const agentLabel = active?.agentLabel ?? t("toolbar.defaultAgent");
  const usageWarning = [
    { key: "toolbar.contextCompact", percent: active?.contextLeftPercent },
    { key: "toolbar.planUsage5h", percent: planUsage?.fiveHourLeftPercent },
    { key: "toolbar.planUsageWeek", percent: planUsage?.sevenDayLeftPercent },
  ]
    .filter((metric): metric is { key: string; percent: number } =>
      metric.percent !== undefined && metric.percent <= USAGE_WARNING_PERCENT,
    )
    .sort((a, b) => a.percent - b.percent)[0];
  const warningLabel = usageWarning
    ? t(usageWarning.key, { percent: Math.round(usageWarning.percent) })
    : undefined;
  const usageLabel = t("toolbar.agentUsage", { agent: agentLabel });
  const hasTokens = active?.tokensIn !== undefined || active?.tokensOut !== undefined;
  const hasUsage = hasTokens || active?.contextLeftPercent !== undefined ||
    planUsage?.fiveHourLeftPercent !== undefined || planUsage?.sevenDayLeftPercent !== undefined;
  const updateAvailable = updatePhase === "available" && !updateDismissed;
  const updateInProgress = updatePhase === "downloading" || updatePhase === "relaunching";
  const updateLabel = t(`update.${updatePhase}`, { version: updateVersion ?? "" });
  const notificationLabel = unread > 0
    ? t("toolbar.notificationsUnread", { count: unread })
    : t("toolbar.notifications");

  return (
    <div className="toolbar" data-focus-region="toolbar" onKeyDown={onToolbarKeyDown}>
      {/* 側欄的「隱藏」入口在側欄自身右緣（«）；帶回的入口放工具列最左端
          （側欄原本的位置），只在隱藏時顯示。 */}
      {sidebarHidden && (
        <button
          type="button"
          className="tb-files"
          onClick={() => runCommand("view:toggle-sidebar")}
          title={t("toolbar.showSidebar")}
          aria-label={t("toolbar.showSidebar")}
        >
          ☰
        </button>
      )}

      <FleetStatus />

      {/* 解鎖前就是一般的 spacer；解鎖後寵物在這片空白裡活動。 */}
      <CompanionDeck />

      {updateAvailable && (
        <button
          type="button"
          className="tb-files tb-update"
          title={updateLabel}
          aria-label={updateLabel}
          onClick={() => openSettingsTab("about")}
        >
          <span aria-hidden="true">↑</span>
          <span className="tb-update-label">{t("toolbar.updateAvailable")}</span>
        </button>
      )}

      {updateInProgress && (
        <span className="tb-update tb-update-progress" title={updateLabel} role="status" aria-label={updateLabel}>
          <span aria-hidden="true">↑</span>
          <span className="tb-update-label" aria-hidden="true">{updateLabel}</span>
        </span>
      )}

      {active?.agentId && (
        <ToolbarDisclosure
          key={active.id}
          className="tb-usage"
          label={warningLabel ? `${usageLabel} · ${warningLabel}` : usageLabel}
          summary={(
            <>
              <span className="tb-usage-short">{agentLabel}</span>
              {usageWarning && (
                <span className="tb-usage-percent" data-level={meterLevel(usageWarning.percent)}>
                  <span className="tb-usage-warning">{warningLabel}</span>
                  <span className="tb-usage-warning-short">{Math.round(usageWarning.percent)}%</span>
                </span>
              )}
              <span aria-hidden="true">▾</span>
            </>
          )}
        >
          {planUsage?.fiveHourLeftPercent !== undefined && (
            <UsageMeter
              text={t("toolbar.planUsage5h", { percent: Math.round(planUsage.fiveHourLeftPercent) })}
              percent={planUsage.fiveHourLeftPercent}
              resetsAt={planUsage.fiveHourResetsAt}
              t={t}
            />
          )}
          {planUsage?.sevenDayLeftPercent !== undefined && (
            <UsageMeter
              text={t("toolbar.planUsageWeek", { percent: Math.round(planUsage.sevenDayLeftPercent) })}
              percent={planUsage.sevenDayLeftPercent}
              resetsAt={planUsage.sevenDayResetsAt}
              t={t}
            />
          )}
          {active.contextLeftPercent !== undefined && (
            <span className="tb-mono" title={t("toolbar.contextLeft")}>
              {t("toolbar.contextLeftValue", { percent: active.contextLeftPercent })}
            </span>
          )}
          {hasTokens && (
            <span className="tb-usage-row">
              <span className="tb-usage-detail">{t("toolbar.tokens")}</span>
              <span className="tb-mono">↑{fmtNum(active.tokensIn)} ↓{fmtNum(active.tokensOut)}</span>
            </span>
          )}
          {!hasUsage && <span className="tb-usage-detail">{t("toolbar.usageUnavailable")}</span>}
        </ToolbarDisclosure>
      )}
      <button
        type="button"
        className={`tb-files tb-git ${filesOpen ? "on" : ""}`}
        aria-expanded={filesOpen}
        aria-controls={filesOpen ? "workspace-changes" : undefined}
        aria-label={changedCount > 0 ? t("toolbar.changedFilesLabel", { count: changedCount }) : t("files.gitTitle")}
        onClick={toggleFiles}
        title={t("toolbar.changedFiles")}
      >
        <svg className="tb-files-symbol" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3">
          <path d="M5 6v4m0-2h3a4 4 0 0 0 4-3" />
          <circle cx="5" cy="4" r="2" />
          <circle cx="5" cy="12" r="2" />
          <circle cx="12" cy="3" r="2" />
        </svg>
        <span className="tb-files-label">{t("toolbar.changedFilesAction")}</span>
        {changedCount > 0 && (
          <span className="tb-files-count" aria-hidden="true">{changedCount}</span>
        )}
      </button>
      <button
        type="button"
        className={`tb-files tb-bell ${notifOpen ? "on" : ""}`}
        data-popover-toggle="notifications"
        aria-pressed={notifOpen}
        aria-label={notificationLabel}
        onClick={toggleNotifications}
        title={notificationLabel}
      >
        <svg className="tb-icon" aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
          <path d="M6.5 13.5a1.6 1.6 0 0 0 3 0M8 2a3.6 3.6 0 0 1 3.6 3.6c0 3.2.8 4.2 1.4 5.4H3c.6-1.2 1.4-2.2 1.4-5.4A3.6 3.6 0 0 1 8 2Z" />
        </svg>
        {unread > 0 && <span className="tb-bell-dot" aria-hidden="true" />}
      </button>
    </div>
  );
}
