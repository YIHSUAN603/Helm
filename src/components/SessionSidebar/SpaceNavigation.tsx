import {
  Fragment,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Ref,
} from "react";
import { handleListKey, hasNonShiftModifier } from "../../focus/listNav";
import { useT } from "../../i18n";
import type { SidebarSession } from "../../store/sidebarProjection";
import type { WorkspaceGroup } from "../../store/workspaceGroups";
import { adjacentSpace, resolveSpaceFocus, spaceNavigationLayout, type SpaceRow } from "./spaceNavigationLayout";
import "./SpaceNavigation.css";

export interface SpaceNavigationHandle {
  adjacentSpace(id: string): string | undefined;
  focusSpace(id: string): void;
}

interface SpaceNavigationProps {
  ref?: Ref<SpaceNavigationHandle>;
  groups: readonly WorkspaceGroup<SidebarSession>[];
  selectedId: string;
  onSelect: (id: string) => void;
  onSelectSession: (id: string) => void;
}

export function SpaceNavigation({
  ref,
  groups,
  selectedId,
  onSelect,
  onSelectSession,
}: SpaceNavigationProps) {
  const t = useT();
  const root = useRef<HTMLElement>(null);
  const [idleOpen, setIdleOpen] = useState(false);
  const { rows, idle, waitingCount, orderedIds } = useMemo(
    () => spaceNavigationLayout(groups, idleOpen),
    [groups, idleOpen],
  );
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const entry = rows.find((row) => row.key === focusKey) ?? rows[0];
  const lastFocus = useRef<{ row: SpaceRow; index: number } | null>(null);
  const pendingSpace = useRef<string | null>(null);
  const previousWaiting = useRef(0);

  useImperativeHandle(ref, () => ({
    adjacentSpace: (id) => adjacentSpace(orderedIds, id),
    focusSpace(id) {
      const index = rows.findIndex((row) => row.kind === "space" && row.space.id === id);
      if (index >= 0) {
        root.current?.querySelectorAll("button")[index]?.focus();
      } else if (idle.some((space) => space.id === id)) {
        pendingSpace.current = id;
        setIdleOpen(true);
      }
    },
  }), [orderedIds, rows, idle]);

  useLayoutEffect(() => {
    const nav = root.current;
    if (!nav) return;
    const newWaiting = waitingCount > previousWaiting.current;
    previousWaiting.current = waitingCount;
    if (pendingSpace.current) {
      const id = pendingSpace.current;
      pendingSpace.current = null;
      const index = rows.findIndex((row) => row.kind === "space" && row.space.id === id);
      nav.querySelectorAll("button")[index]?.focus();
    } else if (lastFocus.current && (nav.contains(document.activeElement) || document.activeElement === document.body)) {
      // A row can move or disappear mid-navigation. Never take focus from a terminal.
      const row = resolveSpaceFocus(rows, lastFocus.current);
      if (!row) return;
      const index = rows.indexOf(row);
      const button = nav.querySelectorAll("button")[index];
      if (button !== document.activeElement) button?.focus();
      else if (index !== lastFocus.current.index) button.scrollIntoView({ block: "nearest" });
      lastFocus.current = { row, index };
    } else if (newWaiting) {
      nav.scrollTop = 0;
    }
  }, [rows, waitingCount]);

  const alerts = (error: boolean, done: boolean) => (error || done) && (
    <span className="space-navigation-alerts">
      {error && <span className="space-navigation-status error">{t("sidebar.state.error")}</span>}
      {done && <span className="space-navigation-status done">{t("sidebar.spaceDone")}</span>}
    </span>
  );

  if (!rows.length) return null;

  return (
    <nav
      ref={root}
      className="space-navigation"
      aria-label={t("sidebar.spaces")}
      onBlur={(event) => {
        if (event.currentTarget.contains(event.relatedTarget)) return;
        // Removing a focused button may fire blur before the replacement is mounted.
        queueMicrotask(() => {
          if (!root.current?.contains(document.activeElement)) {
            lastFocus.current = null;
            setFocusKey(null);
          }
        });
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || event.keyCode === 229 || hasNonShiftModifier(event)) return;
        if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) &&
            handleListKey(event.key, event.currentTarget, "button")) event.preventDefault();
      }}
    >
      {rows.map((row, index) => {
        const common = {
          tabIndex: row === entry ? 0 : -1,
          "data-region-entry": row === entry ? "true" : undefined,
          onFocus: () => {
            lastFocus.current = { row, index };
            setFocusKey(row.key);
          },
        };
        if (row.kind === "idle") {
          return (
            <button
              key={row.key}
              {...common}
              type="button"
              className="space-navigation-button space-navigation-idle"
              aria-expanded={idleOpen}
              onClick={(event) => {
                event.currentTarget.focus();
                setIdleOpen(!idleOpen);
              }}
            >
              <span aria-hidden="true">{idleOpen ? "▾" : "▸"}</span>
              {t("sidebar.state.idle")} · {idle.length}
              {!idleOpen && alerts(idle.some((s) => s.error), idle.some((s) => s.done))}
            </button>
          );
        }
        const { space } = row;
        if (row.kind === "session") {
          const { session } = row;
          const agent = session.agentLabel ?? session.activeAgentId ?? t("toolbar.defaultAgent");
          const kind = t(session.pendingApproval ? "sidebar.spaceApproval" : "sidebar.spaceReply");
          const prompt = session.pendingApproval || session.promptText || session.title;
          const label = [space.name, agent, kind, session.title, prompt !== session.title && prompt]
            .filter(Boolean).join(" · ");
          return (
            <button
              key={row.key}
              {...common}
              type="button"
              className="space-navigation-button space-navigation-session"
              aria-label={label}
              title={label}
              onClick={() => onSelectSession(session.id)}
            >
              <span className="space-navigation-name">{agent}</span>
              <span className="space-navigation-status waiting">{kind}</span>
              <span className="space-navigation-name space-navigation-prompt">{prompt}</span>
            </button>
          );
        }
        const running = space.busy ? t("toolbar.fleetBusy", { count: space.busy }) : "";
        return (
          <Fragment key={row.key}>
            {row.heading && (
              <h3 className={`space-navigation-heading ${row.heading}`}>
                {row.heading === "waiting"
                  ? `${t("sidebar.spaceWaiting")} · ${waitingCount}`
                  : t("sidebar.state.busy")}
              </h3>
            )}
            <button
              {...common}
              type="button"
              className="space-navigation-button"
              aria-current={space.id === selectedId ? "true" : undefined}
              title={space.name}
              onClick={(event) => {
                event.currentTarget.focus();
                onSelect(space.id);
              }}
            >
              <span className="space-navigation-name">{space.name}</span>
              {running && <span className="space-navigation-status busy">{running}</span>}
              {alerts(space.error, space.done)}
            </button>
          </Fragment>
        );
      })}
    </nav>
  );
}
