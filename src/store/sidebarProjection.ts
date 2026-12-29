// 側欄專用的 session 投影：只挑出側欄實際顯示的欄位，並做元素級
// memoization —— 投影欄位全都沒變時回傳「同一個陣列參照」、單一 session
// 沒變時沿用同一個元素參照。zustand selector 以 Object.is 比對結果，
// 因此 cost/token 等高頻 usage tick（不在投影欄位內）完全不會觸發側欄
// 重繪；真的變了也只換掉該 session 的元素參照，讓下游 memo 精準命中。
// 純函式 + module-level cache（側欄只有一個實例；若未來多實例需改成
// factory），無 React/Zustand 依賴，node 測試可直接載入。
// 注意：側欄新增顯示欄位時，必須同步加進 SidebarSession 與 sameProjected。
import type { Session } from "./sessions";
import { elapsedSince } from "./stateElapsed.ts";

export type SidebarSession = Pick<
  Session,
  "id" | "title" | "status" | "workspaceId" | "agentState" | "doneSeen" | "pendingApproval" | "pinned" | "phoneAccess"
> & {
  activeAgentId: string | null;
  acpAgentId?: string | null;
  agentLabel?: string;
  promptText?: string;
  promptKind?: NonNullable<Session["pendingPrompt"]>["kind"];
  /** 忙碌或等待的起點（見 stateElapsed.ts）。 */
  since?: number;
};

/** 分類所需的最小形狀（SidebarSession 與 sessionListSections 的列都符合）。 */
interface CategorizedSession {
  activeAgentId: string | null;
  agentLabel?: string;
}

interface SidebarSessionGroup<S extends CategorizedSession> {
  id: string | null;
  label: string | undefined;
  sessions: S[];
}

export function activeAgentIdFor(session: Pick<Session, "agentId" | "agentRunning" | "status">): string | null {
  return session.agentRunning && session.status !== "exited" ? session.agentId : null;
}

export function groupSidebarSessions<S extends CategorizedSession>(
  sessions: readonly S[],
): SidebarSessionGroup<S>[] {
  const groups = new Map<string | null, SidebarSessionGroup<S>>();
  for (const session of sessions) {
    const id = session.activeAgentId;
    const existing = groups.get(id);
    if (existing) {
      existing.sessions.push(session);
      existing.label ??= session.agentLabel;
    } else {
      groups.set(id, { id, label: session.agentLabel, sessions: [session] });
    }
  }
  const shell = groups.get(null);
  groups.delete(null);
  return shell ? [shell, ...groups.values()] : [...groups.values()];
}

let prevInput: Session[] | null = null;
let prevOutput: SidebarSession[] = [];
let cache = new Map<string, SidebarSession>();

function sameProjected(
  s: Session, p: SidebarSession, activeAgentId: string | null, acpAgentId: string | null | undefined,
  since: number | undefined,
): boolean {
  return (
    s.id === p.id &&
    s.title === p.title &&
    s.status === p.status &&
    s.workspaceId === p.workspaceId &&
    activeAgentId === p.activeAgentId &&
    acpAgentId === p.acpAgentId &&
    (activeAgentId ? s.agentLabel : undefined) === p.agentLabel &&
    s.agentState === p.agentState &&
    since === p.since &&
    s.doneSeen === p.doneSeen &&
    s.phoneAccess === p.phoneAccess &&
    s.pendingApproval === p.pendingApproval &&
    Boolean(s.pinned) === Boolean(p.pinned) &&
    s.pendingPrompt?.text === p.promptText &&
    s.pendingPrompt?.kind === p.promptKind
  );
}

/** Project sessions to their sidebar-visible fields with stable references. */
export function projectSidebarSessions(sessions: Session[]): SidebarSession[] {
  if (sessions === prevInput) return prevOutput;

  // 每次以新 Map 重建 cache，只留仍存在的 id：關閉的 session 自然被清掉，
  // 不需要在 closeSession 加清理 hook。
  const nextCache = new Map<string, SidebarSession>();
  let changed = sessions.length !== prevOutput.length;
  const output = sessions.map((s, i) => {
    const prev = cache.get(s.id);
    const activeAgentId = activeAgentIdFor(s);
    const acpAgentId = s.kind === "acp" ? s.agentId : undefined;
    const since = elapsedSince(s, prev);
    const proj =
      prev && sameProjected(s, prev, activeAgentId, acpAgentId, since)
        ? prev
        : {
            id: s.id,
            title: s.title,
            status: s.status,
            workspaceId: s.workspaceId,
            activeAgentId,
            acpAgentId,
            agentLabel: activeAgentId ? s.agentLabel : undefined,
            agentState: s.agentState,
            doneSeen: s.doneSeen,
            pendingApproval: s.pendingApproval,
            pinned: s.pinned || undefined,
            phoneAccess: s.phoneAccess,
            promptText: s.pendingPrompt?.text,
            promptKind: s.pendingPrompt?.kind,
            since,
          };
    nextCache.set(s.id, proj);
    if (proj !== prevOutput[i]) changed = true;
    return proj;
  });

  cache = nextCache;
  prevInput = sessions;
  if (changed) prevOutput = output;
  return prevOutput;
}
