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
import { clusterBySplitGroup, type SplitClusterInfo } from "./workspaceGroups.ts";
import { groupSidebarSessions } from "./sidebarProjection.ts";
import { fleetStateOfSession, type FleetSessionLike } from "./fleet.ts";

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

/** 一個 workspace 的 session（全域陣列順序）→ 依畫面順序排好的區段。 */
export function sessionListSections<S extends SectionSession>(
  sessions: readonly S[],
  groupIdOf: (sessionId: string) => string | null,
): SessionListSection<S>[] {
  const clustered = clusterBySplitGroup([...sessions], groupIdOf);
  const pinnedGroups = new Set<string>();
  for (const { session, cluster } of clustered) {
    if (session.pinned && cluster.groupId !== null) pinnedGroups.add(cluster.groupId);
  }
  const isPinned = ({ session, cluster }: SectionRow<S>) =>
    Boolean(session.pinned) || (cluster.groupId !== null && pinnedGroups.has(cluster.groupId));

  const pinnedRows = clustered.filter(isPinned);
  const rest = clustered.filter((row) => !isPinned(row));
  const rowById = new Map(rest.map((row) => [row.session.id, row]));

  const sections: SessionListSection<S>[] = [];
  if (pinnedRows.length > 0) {
    sections.push({ key: PINNED_SECTION_KEY, kind: "pinned", categoryId: null, rows: pinnedRows });
  }
  for (const group of groupSidebarSessions(rest.map(({ session }) => session))) {
    sections.push({
      key: group.id === null ? "shell" : `agent:${group.id}`,
      kind: "category",
      categoryId: group.id,
      label: group.label,
      rows: group.sessions.map((session) => rowById.get(session.id)!),
    });
  }
  return sections;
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

/**
 * 「需要處理」：waiting、error，以及還沒看過的 done。直接沿用 fleetStateOfSession
 * —— 看過的 done 在那裡已經回 undefined，所以和狀態燈、fleet chip 的判定一致。
 */
export function needsAttention(s: FleetSessionLike): boolean {
  const state = fleetStateOfSession(s);
  return state === "waiting" || state === "error" || state === "done";
}

/** 篩掉不符合的列；變空的區段整個拿掉（不留孤零零的標題）。 */
export function filterSections<S>(
  sections: readonly SessionListSection<S>[],
  keep: (session: S) => boolean,
): SessionListSection<S>[] {
  return sections
    .map((section) => ({ ...section, rows: section.rows.filter(({ session }) => keep(session)) }))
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
