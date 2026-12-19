import { useEffect, useState } from "react";
import { codexPlanUsage } from "../../ipc/codexUsage";
// 頂部工具列：左側是全局艦隊狀態 chips（誰在跑/誰在等你，點擊輪替跳轉），
// 右側顯示聚焦 session 的 Agent 方案額度與用量，變更計數限縮在聚焦 workspace。
import { useShallow } from "zustand/react/shallow";
import { focusedWorkspaceId, useSessionStore } from "../../store/sessions";
import { FLEET_STATES, fleetCounts, type FleetState } from "../../store/fleet";
import { activateNextInFleetState } from "../../commands/actions";
import { useNotificationsStore } from "../../store/notifications";
import { unreadCount } from "../../store/notificationCenter";
import { useUiStore } from "../../store/ui";
import { installPendingUpdate, useUpdateStore } from "../../store/update";
import {
  workspaceChangedFileCount,
} from "../../store/workspaceGroups";
import type { PlanUsage } from "../../agents/hookEvents";
import { useT } from "../../i18n";
import { CompanionDeck } from "../Companion/CompanionDeck";
import { useWorkspaceChanges } from "../ChangedFilesPanel/WorkspaceChanges";
import { fmtResetTime } from "./resetTime";
import { ToolbarDisclosure } from "./ToolbarDisclosure";
import "./Toolbar.css";

type Translate = (key: string, vars?: Record<string, string | number>) => string;

function fmtNum(n?: number): string {
  return n === undefined ? "—" : n.toLocaleString();
}

// meter 顏色門檻：剩餘 ≤10% 紅、≤25% 黃、其餘綠（CSS 依 data-level 上色）。
function meterLevel(percent: number): "ok" | "warn" | "low" {
  if (percent <= 10) return "low";
  if (percent <= 25) return "warn";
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

const FLEET_LABEL_KEY: Record<FleetState, string> = {
  busy: "toolbar.fleetBusy",
  waiting: "toolbar.fleetWaiting",
  error: "toolbar.fleetError",
  done: "toolbar.fleetDone",
};

export function Toolbar() {
  const t = useT();
  const filesOpen = useUiStore((s) => s.filesOpen);
  const { result: gitChanges } = useWorkspaceChanges();
  const toggleFiles = useUiStore((s) => s.toggleFiles);
  const sidebarHidden = useUiStore((s) => s.sidebarHidden);
  const toggleSidebar = useUiStore((s) => s.toggleSidebar);
  const openSettingsTab = useUiStore((s) => s.openSettingsTab);
  const notifOpen = useUiStore((s) => s.notificationsOpen);
  const toggleNotifications = useUiStore((s) => s.toggleNotifications);
  const unread = useNotificationsStore((s) => unreadCount(s.items));
  const updatePhase = useUpdateStore((s) => s.phase);
  const updateVersion = useUpdateStore((s) => s.version);
  const updateDismissed = useUpdateStore((s) => s.dismissed);
  const dismissUpdate = useUpdateStore((s) => s.dismiss);

  // 窄訂閱（值/引用沒變就不重繪）：fleet/變更數是 primitive；active 只投影
  // 工具列實際顯示的欄位（shallow 比對擋掉無關 tick）。
  const fleet = useSessionStore(useShallow((s) => fleetCounts(s.sessions)));
  const sessionCount = useSessionStore((s) => s.sessions.length);
  const claudeUsage = useSessionStore((s) => s.accountPlanUsage);
  const agentChangedCount = useSessionStore((s) =>
    workspaceChangedFileCount(s.sessions, focusedWorkspaceId(s)),
  );
  const changedCount = gitChanges?.status === "ok"
    ? gitChanges.files.length
    : agentChangedCount || undefined;
  const active = useSessionStore(
    useShallow((s) => {
      const a = s.sessions.find((x) => x.id === s.activeId);
      return (
        a && {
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
  const [codexUsage, setCodexUsage] = useState<PlanUsage>();
  useEffect(() => {
    if (!hasCodex) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const usage = await codexPlanUsage();
        if (!disposed) setCodexUsage(usage);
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
  const overviewStates = FLEET_STATES.filter((state) => state !== "waiting" && fleet[state] > 0);
  const compactUsage = active?.contextLeftPercent !== undefined
    ? t("toolbar.contextCompact", { percent: Math.round(active.contextLeftPercent) })
    : planUsage?.fiveHourLeftPercent !== undefined
      ? t("toolbar.planUsage5h", { percent: Math.round(planUsage.fiveHourLeftPercent) })
      : planUsage?.sevenDayLeftPercent !== undefined
        ? t("toolbar.planUsageWeek", { percent: Math.round(planUsage.sevenDayLeftPercent) })
        : undefined;

  return (
    <div className="toolbar" data-focus-region="toolbar">
      {/* 側欄的「隱藏」入口在側欄自身右緣（«）；帶回的入口放工具列最左端
          （側欄原本的位置），只在隱藏時顯示。 */}
      {sidebarHidden && (
        <button className="tb-files" onClick={toggleSidebar} title={t("toolbar.showSidebar")}>
          ☰
        </button>
      )}

      <div className="tb-fleet">
        <span className="tb-fleet-count">
          {t("toolbar.fleetSessions", { count: sessionCount })}
        </span>
        {overviewStates.length + fleet.waiting > 0 && <span className="tb-divider" />}
        {fleet.waiting > 0 && (
          <button
            className="tb-chip"
            data-state="waiting"
            title={t("toolbar.fleetJump")}
            aria-label={t("toolbar.fleetWaiting", { count: fleet.waiting })}
            onClick={() => activateNextInFleetState("waiting")}
          >
            <span className="tb-chip-dot" />
            <span className="tb-waiting-label">{t("toolbar.fleetWaiting", { count: fleet.waiting })}</span>
            <span className="tb-waiting-count" aria-hidden="true">{fleet.waiting}</span>
          </button>
        )}
        {overviewStates.length > 0 && (
          <ToolbarDisclosure
            className="tb-fleet-overview"
            label={t("toolbar.fleetOverview")}
            summary="⋯"
          >
            {overviewStates.map((st) => (
              <button
                key={st}
                className="tb-chip"
                data-state={st}
                title={t("toolbar.fleetJump")}
                onClick={() => activateNextInFleetState(st)}
              >
                <span className="tb-chip-dot" />
                {t(FLEET_LABEL_KEY[st], { count: fleet[st] })}
              </button>
            ))}
          </ToolbarDisclosure>
        )}
      </div>

      {/* 解鎖前就是一般的 spacer；解鎖後寵物在這片空白裡活動。 */}
      <CompanionDeck />

      {updatePhase === "available" && !updateDismissed && (
        <div className="tb-update-banner">
          <span>{t("update.available", { version: updateVersion ?? "" })}</span>
          <button className="tb-update-install" onClick={() => void installPendingUpdate()}>
            {t("update.installNow")}
          </button>
          <button className="tb-update-later" onClick={dismissUpdate}>
            {t("update.later")}
          </button>
          <button
            className="tb-update-compact tb-files"
            title={t("update.available", { version: updateVersion ?? "" })}
            aria-label={t("update.available", { version: updateVersion ?? "" })}
            onClick={() => openSettingsTab("about")}
          >
            ↑
          </button>
        </div>
      )}

      {(updatePhase === "downloading" || updatePhase === "relaunching") && (
        <span className="tb-update" title={t(`update.${updatePhase}`, { version: updateVersion ?? "" })}>
          {t(`update.${updatePhase}`, { version: updateVersion ?? "" })}
        </span>
      )}

      {active?.agentId && (
        <ToolbarDisclosure
          key={active.agentId}
          className="tb-usage"
          title={agentLabel}
          label={t("toolbar.agentUsage", { agent: agentLabel })}
          summary={(
            <>
              <span className="tb-usage-short">{agentLabel}</span>
              {compactUsage && <span className="tb-usage-percent">{compactUsage}</span>}
              <span aria-hidden="true">▾</span>
            </>
          )}
        >
          <span className="tb-agent">{agentLabel}</span>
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
          {active.contextLeftPercent !== undefined ? (
            <span className="tb-mono" title={t("toolbar.contextLeft")}>
              {t("toolbar.contextLeftValue", { percent: active.contextLeftPercent })}
            </span>
          ) : (
            <span className="tb-mono" title={t("toolbar.tokens")}>
              ↑{fmtNum(active.tokensIn)} ↓{fmtNum(active.tokensOut)}
            </span>
          )}
        </ToolbarDisclosure>
      )}
      <button
        className={`tb-files ${filesOpen ? "on" : ""}`}
        data-popover-toggle="files"
        aria-expanded={filesOpen}
        aria-controls={filesOpen ? "workspace-changes" : undefined}
        aria-label={changedCount === undefined ? t("files.title") : t("toolbar.changedFilesLabel", { count: changedCount })}
        onClick={toggleFiles}
        title={t("toolbar.changedFiles")}
      >
        <span className="tb-files-symbol" aria-hidden="true">±</span>
        <span className="tb-files-label">{t("toolbar.changedFilesAction")}</span>
        {changedCount !== undefined && (
          <span className="tb-files-count" data-changed={changedCount > 0} aria-hidden="true">{changedCount}</span>
        )}
      </button>
      <button
        className={`tb-files tb-bell ${notifOpen ? "on" : ""}`}
        data-popover-toggle="notifications"
        aria-pressed={notifOpen}
        aria-label={t("toolbar.notifications")}
        onClick={toggleNotifications}
        title={t("toolbar.notifications")}
      >
        🔔
        {unread > 0 && <span className="tb-bell-badge">{unread}</span>}
      </button>
    </div>
  );
}
