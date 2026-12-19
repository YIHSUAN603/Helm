import { fleetStateOfSession } from "../../store/fleet.ts";
import type { SidebarSession } from "../../store/sidebarProjection";
import type { WorkspaceGroup } from "../../store/workspaceGroups";

interface SpaceActivity {
  id: string;
  name: string;
  waiting: SidebarSession[];
  busy: number;
  error: boolean;
  done: boolean;
}

export type SpaceRow =
  | { kind: "space"; key: string; space: SpaceActivity; heading?: "waiting" | "busy" }
  | { kind: "session"; key: string; space: SpaceActivity; session: SidebarSession }
  | { kind: "idle"; key: "idle" };

/** Bucket once, in workspace order. Error and unseen completions are independent of placement. */
export function spaceNavigationLayout(
  groups: readonly WorkspaceGroup<SidebarSession>[],
  idleOpen: boolean,
) {
  const waiting: SpaceActivity[] = [];
  const busy: SpaceActivity[] = [];
  const idle: SpaceActivity[] = [];
  let waitingCount = 0;
  for (const { workspace, sessions } of groups) {
    const space: SpaceActivity = {
      id: workspace.id,
      name: workspace.name,
      waiting: [],
      busy: 0,
      error: false,
      done: false,
    };
    for (const session of sessions) {
      if (session.status === "exited") continue;
      switch (fleetStateOfSession(session)) {
        case "waiting":
          space.waiting.push(session);
          waitingCount++;
          break;
        case "busy": space.busy++; break;
        case "error": space.error = true; break;
        case "done": space.done = true; break;
      }
    }
    if (space.waiting.length) waiting.push(space);
    else if (space.busy) busy.push(space);
    else idle.push(space);
  }

  const rows: SpaceRow[] = [];
  function append(space: SpaceActivity, heading?: "waiting" | "busy") {
    rows.push({ kind: "space", key: `space:${space.id}`, space, heading });
    for (const session of space.waiting) {
      rows.push({ kind: "session", key: `session:${session.id}`, space, session });
    }
  }
  waiting.forEach((space, i) => append(space, i === 0 ? "waiting" : undefined));
  busy.forEach((space, i) => append(space, i === 0 ? "busy" : undefined));
  if (idle.length) {
    rows.push({ kind: "idle", key: "idle" });
    if (idleOpen) idle.forEach((space) => append(space));
  }

  return { rows, idle, waitingCount, orderedIds: [...waiting, ...busy, ...idle].map((s) => s.id) };
}

export function adjacentSpace(ids: readonly string[], id: string): string | undefined {
  const index = ids.indexOf(id);
  return index < 0 ? undefined : ids[index + 1] ?? ids[index - 1];
}

/** Keep the same control across moves, then its owning Space, then the nearest visible row. */
export function resolveSpaceFocus(
  rows: readonly SpaceRow[],
  previous: { row: SpaceRow; index: number } | null,
): SpaceRow | undefined {
  if (!previous) return rows[0];
  const { row, index } = previous;
  const same = rows.find((next) => next.key === row.key);
  if (same) return same;
  if (row.kind === "session") {
    const parent = rows.find((next) => next.kind === "space" && next.space.id === row.space.id);
    if (parent) return parent;
  }
  return rows[Math.min(index, rows.length - 1)];
}
