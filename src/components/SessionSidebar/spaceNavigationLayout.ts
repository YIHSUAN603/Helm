import { fleetStateOfSession } from "../../store/fleet.ts";
import type { SidebarSession } from "../../store/sidebarProjection";
import type { WorkspaceGroup } from "../../store/workspaceGroups";

export interface SpaceActivity {
  id: string;
  name: string;
  waiting: SidebarSession[];
  busy: number;
  error: number;
  /** 還沒看過的完成。 */
  done: number;
}

export type SpaceRow =
  | { kind: "space"; key: string; space: SpaceActivity }
  | { kind: "session"; key: string; space: SpaceActivity; session: SidebarSession };

/**
 * Space 依 `workspaces[]` 的順序排成一份清單，agent 狀態只影響提示、不影響位置。
 * 等待中的 session 緊接在所屬 Space 之下。`rows` 的順序即畫面上按鈕的順序。
 * `attentionOnly`（側欄篩選「只看需要處理的」）：只留有 waiting／error／未讀 done 的 Space。
 */
export function spaceNavigationLayout(
  groups: readonly WorkspaceGroup<SidebarSession>[],
  attentionOnly = false,
) {
  const allSpaces: SpaceActivity[] = groups.map(({ workspace, sessions }) => {
    const space: SpaceActivity = {
      id: workspace.id,
      name: workspace.name,
      waiting: [],
      busy: 0,
      error: 0,
      done: 0,
    };
    for (const session of sessions) {
      if (session.status === "exited") continue;
      switch (fleetStateOfSession(session)) {
        case "waiting": space.waiting.push(session); break;
        case "busy": space.busy++; break;
        case "error": space.error++; break;
        case "done": space.done++; break;
      }
    }
    return space;
  });

  const spaces = attentionOnly
    ? allSpaces.filter((space) => space.waiting.length > 0 || space.error > 0 || space.done > 0)
    : allSpaces;

  const rows: SpaceRow[] = spaces.flatMap((space): SpaceRow[] => [
    { kind: "space", key: `space:${space.id}`, space },
    ...space.waiting.map((session): SpaceRow => (
      { kind: "session", key: `session:${session.id}`, space, session }
    )),
  ]);

  return { spaces, rows, orderedIds: spaces.map((s) => s.id) };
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
