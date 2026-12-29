// 側欄 session 清單的「區段」：釘選區在最上面，其餘依 agent 分類（shell 在前）。
// 純函式（無 React／Zustand／DOM），tests/session-list-sections.test.ts 直接測。
//
// 畫面、拖曳、鍵盤排序、session 切換順序（sessionIdsInSidebarOrder）與 fleet
// 跳轉都必須走這一個定義，否則「看到的順序」和「跳的順序」會各說各話。
//
// 釘選以分割群組為單位：群組任一成員釘選，整塊視為釘選。理由同 splitRunIds ——
// clusterBySplitGroup 會把同群組的成員排在一起，只把其中一列放進釘選區，等於把
// 一個群組拆成兩半顯示，連接線與拖曳的「整塊移動」都會壞掉。切換釘選時則一次寫
// 整個群組的成員（見 sessions.ts 的 togglePinned），讓取消釘選也是整塊生效。
//
// 由 agent 透過 helm-ctl 開出的 session（spawnedBy）接在開它的 session 下方，離開
// 自己的 agent 分類。巢狀同樣以整個分割群組為單位，而且只影響顯示：全域 sessions[]
// 的順序不變，同一層的先後仍由它決定。
import { clusterBySplitGroup, type SplitClusterInfo } from "./workspaceGroups.ts";
import { groupSidebarSessions } from "./sidebarProjection.ts";
import type { OrderRow } from "./sidebarOrder.ts";
import { fleetStateOfSession, type FleetSessionLike, type FleetState } from "./fleet.ts";

/** 釘選區的區段 key（agent 分類的 key 是 `agent:<id>`／`shell`，不會撞名）。 */
export const PINNED_SECTION_KEY = "pinned";

export interface SectionSession {
  id: string;
  pinned?: boolean;
  activeAgentId: string | null;
  agentLabel?: string;
}

export interface SectionRow<S> {
  session: S;
  cluster: SplitClusterInfo;
  /** 巢狀深度，0 = 最上層。 */
  depth: number;
  /** 掛在哪個還活著的 session 底下；最上層為 null。 */
  openerId: string | null;
  /** 排序範圍：上層區塊第一列的 id；最上層為 null。scope 相同的列互為同層。 */
  scope: string | null;
}

type ClusterRow<S> = Pick<SectionRow<S>, "session" | "cluster">;

/** 一個分割群組，或單獨一個 session。 */
interface Run<S> {
  rows: ClusterRow<S>[];
  pinned: boolean;
  openerId: string | null;
}

export interface SessionListSection<S> {
  /** 穩定 key：拖曳／鍵盤排序只在同一個區段內進行。 */
  key: string;
  kind: "pinned" | "category";
  /** agent 分類的 profile id；shell 與釘選區為 null。 */
  categoryId: string | null;
  label?: string;
  rows: SectionRow<S>[];
}

/** 切成 run（清單順序），並決定每個 run 掛在誰底下；結果保證無環。 */
function nestedRuns<S extends SectionSession>(
  sessions: readonly S[],
  groupIdOf: (sessionId: string) => string | null,
  spawnedBy: ReadonlyMap<string, string>,
): { runs: Run<S>[]; runOf: Map<string, Run<S>> } {
  const runs: Run<S>[] = [];
  const runOf = new Map<string, Run<S>>();
  for (const row of clusterBySplitGroup([...sessions], groupIdOf)) {
    const { position } = row.cluster;
    if (position === "solo" || position === "first") runs.push({ rows: [], pinned: false, openerId: null });
    const run = runs[runs.length - 1];
    run.rows.push(row);
    run.pinned ||= Boolean(row.session.pinned);
    runOf.set(row.session.id, run);
  }

  for (const run of runs) {
    if (run.pinned) continue;
    // 穿過已關閉、在其他 Space、或同一個 run 內的 id，找最近的另一個 session。
    const seen = new Set<string>();
    let id = spawnedBy.get(run.rows[0].session.id);
    while (id !== undefined && !seen.has(id)) {
      const owner = runOf.get(id);
      if (owner && owner !== run) {
        run.openerId = id;
        break;
      }
      seen.add(id);
      id = spawnedBy.get(id);
    }
  }

  // 以 run 為單位可能成環（worker 分割了主控的 pane）。依清單順序檢查，所以每個環都
  // 由最前面的 run 變成最上層；不斷開的話整個環會從畫面消失。
  const parentOf = (run: Run<S>) => (run.openerId === null ? undefined : runOf.get(run.openerId));
  for (const run of runs) {
    const seen = new Set<Run<S>>();
    let up = parentOf(run);
    while (up && up !== run && !seen.has(up)) {
      seen.add(up);
      up = parentOf(up);
    }
    if (up === run) run.openerId = null;
  }
  return { runs, runOf };
}

/**
 * 一個 workspace 的 session（全域陣列順序）→ 依畫面順序排好的區段。
 * `spawnedBy`：子 id → 開它的 session id，可含已關閉的 session。
 */
export function sessionListSections<S extends SectionSession>(
  sessions: readonly S[],
  groupIdOf: (sessionId: string) => string | null,
  spawnedBy: ReadonlyMap<string, string> = new Map(),
): SessionListSection<S>[] {
  const { runs, runOf } = nestedRuns(sessions, groupIdOf, spawnedBy);

  const withDescendants = (
    block: ClusterRow<S>[], depth: number, openerId: string | null, scope: string | null,
  ): SectionRow<S>[] => {
    const ids = new Set(block.map(({ session }) => session.id));
    return [
      ...block.map((row) => ({ ...row, depth, openerId, scope })),
      ...runs
        .filter((run) => run.openerId !== null && ids.has(run.openerId))
        .flatMap((run) => withDescendants(run.rows, depth + 1, run.openerId, block[0].session.id)),
    ];
  };
  // 最上層的群組成員可能因 agent 不同而分屬不同分類，所以區塊是「這個區段裡屬於
  // 同一個 run 的列」，不一定是整個 run。
  const sectionRows = (roots: ClusterRow<S>[]): SectionRow<S>[] => {
    const blocks = new Map<Run<S>, ClusterRow<S>[]>();
    for (const row of roots) {
      const run = runOf.get(row.session.id)!;
      const block = blocks.get(run);
      if (block) block.push(row);
      else blocks.set(run, [row]);
    }
    return [...blocks.values()].flatMap((block) => withDescendants(block, 0, null, null));
  };

  const pinnedRows = runs.filter((run) => run.pinned).flatMap((run) => run.rows);
  const rest = runs.filter((run) => !run.pinned && run.openerId === null).flatMap((run) => run.rows);
  const rowById = new Map(rest.map((row) => [row.session.id, row]));

  const sections: SessionListSection<S>[] = [];
  if (pinnedRows.length > 0) {
    sections.push({ key: PINNED_SECTION_KEY, kind: "pinned", categoryId: null, rows: sectionRows(pinnedRows) });
  }
  for (const group of groupSidebarSessions(rest.map(({ session }) => session))) {
    sections.push({
      key: group.id === null ? "shell" : `agent:${group.id}`,
      kind: "category",
      categoryId: group.id,
      label: group.label,
      rows: sectionRows(group.sessions.map((session) => rowById.get(session.id)!)),
    });
  }
  return sections;
}

/** 區段內和 sessionId 同層的列（含自己），依畫面順序；排序只在這些列之間進行。 */
export function siblingRows<S extends { id: string }>(
  section: SessionListSection<S>,
  sessionId: string,
): OrderRow[] {
  const self = section.rows.find(({ session }) => session.id === sessionId);
  if (!self) return [];
  return section.rows
    .filter(({ scope }) => scope === self.scope)
    .map(({ session, cluster }) => ({ id: session.id, groupId: cluster.groupId }));
}

/** rowId 本身或它的上層區塊中，排序範圍為 `scope` 的那一列；沒有則回 null。 */
export function siblingAncestor<S extends { id: string }>(
  section: SessionListSection<S>,
  rowId: string,
  scope: string | null,
): string | null {
  const byId = new Map(section.rows.map((row) => [row.session.id, row]));
  let row = byId.get(rowId);
  while (row && row.scope !== scope) row = row.scope === null ? undefined : byId.get(row.scope);
  return row?.session.id ?? null;
}

/** 區段 → 畫面上由上到下的 session id。 */
export function sectionOrderIds<S extends { id: string }>(
  sections: readonly SessionListSection<S>[],
): string[] {
  return sections.flatMap((section) => section.rows.map(({ session }) => session.id));
}

/** 含 sessionId 的區段；找不到回 undefined。 */
export function sectionOf<S extends { id: string }>(
  sections: readonly SessionListSection<S>[],
  sessionId: string,
): SessionListSection<S> | undefined {
  return sections.find((section) => section.rows.some(({ session }) => session.id === sessionId));
}

/** 側欄篩選。 */
export type SessionFilter = "all" | "workspace" | "attention";

export const SESSION_FILTERS: readonly SessionFilter[] = ["all", "workspace", "attention"];

export function normalizeSessionFilter(raw: unknown): SessionFilter {
  return SESSION_FILTERS.includes(raw as SessionFilter) ? (raw as SessionFilter) : "all";
}

/** 待處理清單的狀態，順序即畫面順序：卡住 agent 的排前面。 */
export const ATTENTION_STATES = ["waiting", "error", "done"] as const satisfies readonly FleetState[];
export type AttentionState = (typeof ATTENTION_STATES)[number];

export interface AttentionSection<S> {
  state: AttentionState;
  /** pinned 以分割群組為單位，和一般清單的釘選區相同。 */
  rows: { session: S; spaceName: string; pinned: boolean }[];
}

/**
 * 篩選「待處理」：跨 Space 的 waiting、error 與還沒看過的 done，依狀態分段，段內
 * 維持側欄順序（Space 順序 → sessionListSections 的列順序）。狀態直接沿用
 * fleetStateOfSession，所以和狀態燈、工具列 fleet 的數量一致。空的狀態不出現。
 * `kept`：使用者正在操作的列，不論現在的狀態都留在指定的那一段。
 */
export function attentionSections<S extends SectionSession & FleetSessionLike>(
  groups: readonly { workspace: { name: string }; sessions: readonly S[] }[],
  groupIdOf: (sessionId: string) => string | null,
  kept?: ReadonlyMap<string, AttentionState>,
  spawnedBy?: ReadonlyMap<string, string>,
): AttentionSection<S>[] {
  const ordered = groups.flatMap(({ workspace, sessions }) =>
    sessionListSections(sessions, groupIdOf, spawnedBy).flatMap((section) =>
      section.rows.map(({ session, depth }) => ({
        // 釘選區也有跟著上層過來、本身沒釘選的列。
        session, spaceName: workspace.name, pinned: section.kind === "pinned" && depth === 0,
      }))));
  const stateOf = (session: S) => kept?.get(session.id) ?? fleetStateOfSession(session);
  return ATTENTION_STATES
    .map((state) => ({ state, rows: ordered.filter(({ session }) => stateOf(session) === state) }))
    .filter((section) => section.rows.length > 0);
}

/**
 * 某個 workspace 底下的封存項目（保持新到舊）。所屬 workspace 已不存在的項目
 * 歸到預設 workspace —— 和 groupSessions 對 session 的退路一致，接續時也落在那裡。
 */
export function archivedInWorkspace<A extends { workspaceId: string }>(
  archived: readonly A[],
  workspaceId: string,
  knownWorkspaceIds: readonly string[],
  defaultWorkspaceId: string,
): A[] {
  const known = new Set(knownWorkspaceIds);
  return archived.filter((a) =>
    (known.has(a.workspaceId) ? a.workspaceId : defaultWorkspaceId) === workspaceId);
}
