import { useMemo } from "react";
import { activateSession } from "../../commands/actions";
import { useT } from "../../i18n";
import { fleetStateOfSession, type FleetState } from "../../store/fleet";
import { useSessionStore } from "../../store/sessions";
import { projectSidebarSessions, type SidebarSession } from "../../store/sidebarProjection";
import { groupSessions } from "../../store/workspaceGroups";
import { useWorkspaceStore } from "../../store/workspaces";
import { ToolbarDisclosure } from "./ToolbarDisclosure";

const STATUS_ORDER = [
  { state: "waiting", label: "toolbar.fleetWaiting" },
  { state: "error", label: "toolbar.fleetError" },
  { state: "busy", label: "toolbar.fleetBusy" },
  { state: "done", label: "toolbar.fleetDone" },
] as const satisfies { state: FleetState; label: string }[];

export function FleetStatus() {
  const t = useT();
  const sessions = useSessionStore((s) => projectSidebarSessions(s.sessions));
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const groups = useMemo(() => {
    const byState: Record<FleetState, { session: SidebarSession; space: string }[]> = {
      waiting: [], error: [], busy: [], done: [],
    };
    for (const group of groupSessions(workspaces, sessions)) {
      for (const session of group.sessions) {
        const state = fleetStateOfSession(session);
        if (state) byState[state].push({ session, space: group.workspace.name });
      }
    }
    return STATUS_ORDER
      .map(({ state, label }) => ({ state, label, entries: byState[state] }))
      .filter(({ entries }) => entries.length > 0);
  }, [sessions, workspaces]);

  if (groups.length === 0) return null;
  const attention = groups.filter(({ state }) => state === "waiting" || state === "error");
  const label = [
    t("toolbar.fleetOverview"),
    ...attention.map(({ label, entries }) => t(label, { count: entries.length })),
  ].join(" · ");

  return (
    <ToolbarDisclosure
      className="tb-fleet"
      label={label}
      summary={(
        <>
          {attention.length === 0 && <span>{t("toolbar.fleetStatus")}</span>}
          {attention.map(({ state, label, entries }) => (
            <span key={state} className="tb-status-count" data-state={state}>
              <span className="tb-status-dot" />
              <span className="tb-status-label">{t(label, { count: entries.length })}</span>
              <span className="tb-status-number">
                <span>{state === "waiting" ? "…" : "!"}</span> {entries.length}
              </span>
            </span>
          ))}
          <span aria-hidden="true">▾</span>
        </>
      )}
    >
      {(close) => groups.map(({ state, label, entries }) => (
        <section key={state} className="tb-status-group" data-state={state}>
          <h3><span className="tb-status-dot" />{t(label, { count: entries.length })}</h3>
          <ul>
            {entries.map(({ session, space }) => (
              <li key={session.id}>
                <button
                  type="button"
                  className="tb-session-link"
                  title={`${session.title} · ${space}`}
                  onClick={() => {
                    close();
                    activateSession(session.id);
                  }}
                >
                  <span>{session.title}</span>
                  <small>{space}</small>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </ToolbarDisclosure>
  );
}
