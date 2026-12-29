// 多 session 狀態管理 + agent 感知。
import { create } from "zustand";
import { initialSessionTracker } from "./initialSession";
import { groupTreeOf, useLayoutStore, visibleSessionIdsNow } from "./layout";
import { markDoneSeen, nextDoneSeen } from "./doneSeen";
import { findTreeBySession, siblingFirstSession } from "./layoutTree";
import { resolveFocusedWorkspace, splitRunIds } from "./workspaceGroups";
import { useWorkspaceStore } from "./workspaces";
import { moveSessionOrder } from "./sidebarOrder";
import {
  addArchived as addArchivedEntry,
  type PhoneAccess,
  type SnapshotArchivedSession,
} from "./sessionSnapshotSchema";
import {
  clearNotifyDedupe,
  detectAgentEvent,
  isBusyState,
  shouldDesktopNotify,
} from "./notificationRouter";
import { desktopNotifyContext, maybePlayAlertSound, routeAlert, type AlertScope } from "./alertRoute";
import { useNotificationsStore } from "./notifications";
import { invalidatePromptButtons, promptButtons } from "./promptNotifications";
import { isWaitingKind, type NotifyKind } from "./notificationCenter";
import { appendAgentSessionId } from "./agentIdentity";
import { clearApprovalSuppress } from "./approvalSuppress";
import { mergeChangedFile } from "./changedFiles";
import { clearAgentSignals, clearScanState } from "./scanState";
import { clearStaleBusy } from "./staleBusy";
import { clearResumeState } from "./resumeState";
import { clearBrief } from "./briefs";
import { applyTaskUpdate } from "./sessionBrief";
import { nextSessionTitle, resolveRename, shouldAcceptAutoTitle } from "./sessionTitle";
import { notify } from "../ipc/notify";
import { getProfile } from "../agents/registry";
import { t } from "../i18n";
import { acpPermissionButtons, stopAcp } from "../acp/runtime";
import { acpLauncherKey, EMPTY_CONVERSATION, type AcpConversation } from "../acp/conversation";
import { createAcpLaunch } from "../acp/launch";
import { sameDrawerState, type AcpDrawerState } from "../acp/drawer";
import type { ChangedFile } from "../agents/extract";
import type { AcpLaunchSpec, AgentLauncher, AgentState, PromptKind } from "../agents/types";
import type { BriefTask, PlanUsage, TaskListUpdate } from "../agents/hookEvents";

export type SessionStatus = "idle" | "busy" | "exited";

export interface Session {
  id: string;
  kind?: "pty" | "acp";
  acp?: AcpLaunchSpec;
  acpConversation?: AcpConversation;
  title: string;
  status: SessionStatus; // 活動燈（無 agent 時使用）
  createdAt: number;
  workspaceId: string; // 側欄分組（純視覺，不影響 PTY）
  cwd?: string; // PTY 啟動目錄（建立時由 workspace 資料夾快照，之後不變）
  // PTY 額外環境變數（建立時由 workspace recipe 快照，之後不變 —— 同 cwd）。
  // 改 recipe 不影響已在跑的 session：環境變數只在 spawn 當下有意義。
  env?: Record<string, string>;
  // 使用者明確改過名：此後 OSC 0/2 標題不再覆寫 title（見 sessionTitle.ts）。
  titleLocked?: boolean;
  // ---- agent 相關 ----
  agentId: string | null; // profile id（launcher 指定或被動偵測到）
  agentLabel?: string;
  agentRunning?: boolean; // Runtime only. The agent identity survives a return to the shell.
  agentState?: AgentState;
  // agentState 最後一次改變的時間（提醒卡的「完成 · 4 分鐘前」）。本次執行的
  // 觀測值，不持久化。
  stateSince?: number;
  // agentState 為 done 時：使用者是否已經看過這次完成（見 doneSeen.ts）。看過的
  // done 在狀態燈與 fleet 上等同閒置。本次執行的觀測值，不持久化。
  doneSeen?: boolean;
  pendingApproval?: string; // waiting（kind = approval）時的提示行，進 ApprovalPanel
  approvalDetails?: string; // 從完整的終端選單擷取。僅供本次待核准操作使用。
  // waiting 且 kind 為 question/plan 時的提示：question 進 ApprovalPanel 供導覽，
  // plan 只發桌面通知（兩者都不顯示 Approve，避免隨便選中第一個選項）。
  pendingPrompt?: { kind: "question" | "plan"; text: string };
  launchCommand?: string; // 啟動時送進 PTY 的指令
  // agent CLI 自己的 session id（hook payload 的 session_id），append-only：
  // 尾端最新，只增不減（見 agentIdentity.ts 的理由）。用來組出 resume 指令。
  agentSessionIds?: string[];
  transcriptPath?: string; // hook payload 的 transcript_path；純診斷用，不 gate 任何行為
  // 使用者最後一次送給 agent 的指令（UserPromptSubmit hook）→ 提醒卡的「目標」。
  // 屬於 durable 狀態（會寫進快照）：重啟後仍想知道這個 pane 上次在做什麼。
  goal?: { text: string; at: number };
  // agent 的任務清單（TaskCreate / TaskUpdate / TodoWrite / update_plan）→ 提醒卡
  // 的「進度」。和 goal 同一側：重啟後仍想知道上次做到哪。
  tasks?: readonly BriefTask[];
  // cwd 是「在新的 git worktree 中開啟」建立的工作樹時，建立當下的分支名。
  // durable：寫進快照，pane 標題列據此標示。
  worktreeBranch?: string;
  // 使用者自己寫給這個 session 的備註（提醒卡上編輯）。durable，會寫進快照。
  note?: string;
  // 提醒卡釘選：卡片收起時仍在 pane 右上角留一行摘要。durable。
  briefPinned?: boolean;
  // 側欄釘選：固定排在所屬 workspace 的最上面。分割群組任一成員釘選即整塊
  // 視為釘選（見 sessionListSections.ts）。durable，會寫進快照。
  pinned?: boolean;
  // 手機（Telegram）對這個 session 的權限；undefined = 關閉。只有介面上的使用者
  // 操作可以設定，helm-ctl 與 Telegram 訊息都不行。新建與分割的 session 不繼承。
  phoneAccess?: PhoneAccess;
  // ACP 窗格底部終端機抽屜的開關與高度（只有 kind = "acp" 才有）。durable，會寫進
  // 快照；抽屜的 PTY 本身不是 session，不在這裡（見 acp/drawer.ts）。
  acpDrawer?: AcpDrawerState;
  // agent 這一回合最後的回覆（Stop hook）。本次執行的觀測值，不持久化。
  lastReply?: { text: string; at: number };
  // 這個 pane 是重啟後從快照重建的：畫面是上次的記錄，PTY 是新開的。
  // 執行期衍生旗標，刻意不寫進快照（否則資料格式等於宣告「還原＝行程已死」，
  // 未來由 daemon 接回活著的 PTY 時就得改格式）。
  restored?: boolean;
  // 停在忙碌但長時間沒有輸出。刻意不做成 AgentState —— 那會連帶波及 fleet
  // chips、狀態燈 CSS 與 sidebar.state.* 等一整排對映。
  stalled?: boolean;
  // ---- 本次執行的用量/變更（不持久化，重跑歸零）----
  cost?: number;
  tokensIn?: number;
  tokensOut?: number;
  contextLeftPercent?: number;
  changedFiles?: ChangedFile[];
}

interface SessionState {
  sessions: Session[];
  activeId: string | null;
  emptyWorkspaceId: string | null;
  /**
   * 已封存的 session（新到舊，上限 ARCHIVE_CAP）。它們沒有 PTY、不在 sessions
   * 裡，所以通知、狀態推導、停滯偵測都碰不到它們；只會寫進快照。
   */
  archived: SnapshotArchivedSession[];
  selectWorkspace: (id: string) => void;
  // 方案速率限制剩餘（Claude Code Pro/Max，來自 statusline rate_limits）。
  // 帳號級、跨 session 同一份，故存全 app 最新值而非掛在個別 session 上。
  accountPlanUsage?: PlanUsage;
  /** Codex 帳號的方案額度：Toolbar 輪詢的本機 rollout，或 Codex ACP 窗格的額度回報。 */
  codexPlanUsage?: PlanUsage;
  /** 比現值舊的資料不寫入（依 observedAt，沒有就視為最舊）。 */
  setCodexPlanUsage: (usage: PlanUsage) => void;
  /** `startup` carries what the workspace recipe contributes (env, and the
   *  fallback command used only when no launcher was chosen). Grouped rather
   *  than appended as more positional params — callers already pass three. */
  createSession: (
    launcher?: AgentLauncher,
    workspaceId?: string,
    cwd?: string,
    startup?: { env?: Record<string, string>; command?: string },
    // activate: false = 不搶 active（helm-ctl 預設不切走使用者正在看的畫面）。
    options?: { activate?: boolean; worktreeBranch?: string },
  ) => string;
  closeSession: (id: string) => void;
  /**
   * Reposition a session in the sidebar: move it into `targetWorkspaceId`,
   * immediately before `beforeId` (null = end of that workspace). Sidebar order
   * IS array order, so this is the single write path for drag and keyboard
   * reordering alike, and moving between workspaces is just the case where
   * `targetWorkspaceId` differs.
   *
   * The cross-workspace case is kept deliberately, but no sidebar gesture
   * reaches it today: dragging refuses a session from another workspace (see
   * WorkspaceGroup) and the keyboard clamps at the workspace edge. Keeping it
   * here means the eviction-from-split-group invariant stays with the write
   * path rather than being re-derived by whatever calls this next.
   */
  reorderSession: (
    sessionId: string,
    targetWorkspaceId: string,
    beforeId: string | null,
  ) => void;
  setActive: (id: string) => void;
  /**
   * 切換側欄釘選。分割群組整塊切換：群組任一成員已釘選就整塊取消，否則整塊
   * 釘選 —— 和 sessionListSections 的「任一成員釘選即整塊釘選」互為表裡。
   */
  togglePinned: (id: string) => void;
  /** 設定手機權限；undefined = 關閉。只給介面上的使用者操作呼叫。 */
  setPhoneAccess: (id: string, access: PhoneAccess | undefined) => void;
  /** 加入一筆封存（取代同 id 的舊紀錄並套用上限）。 */
  addArchived: (entry: SnapshotArchivedSession) => void;
  /** 移除一筆封存（接續或永久刪除）。 */
  removeArchived: (id: string) => void;
  /** 啟動時從快照放回封存清單。 */
  setArchived: (archived: SnapshotArchivedSession[]) => void;
  /** 把已組好的 session 接到全域陣列最後面（＝所屬 workspace 的最後面）並設為 active。 */
  appendSession: (session: Session) => void;
  setTitle: (id: string, title: string) => void;
  /** Explicit user rename; an empty name unlocks the automatic title again. */
  renameSession: (id: string, title: string) => void;
  setStatus: (id: string, status: SessionStatus) => void;
  /**
   * 設定 session 的 agent。已經是另一個 agent 時視為換 agent：上一個 agent 的
   * 狀態、提示與用量一併清掉。要不要換由呼叫端決定（agents/agentSwitch.ts）。
   */
  setDetectedAgent: (id: string, profileId: string, label: string) => void;
  setAgentRunning: (id: string, running: boolean) => void;
  setAgentState: (
    id: string,
    state: AgentState,
    prompt?: string,
    kind?: PromptKind,
    details?: string,
  ) => void;
  reportCodexTurnComplete: (id: string) => void;
  clearApproval: (id: string) => void;
  /** UserPromptSubmit hook → 這個 session 目前的目標。 */
  setGoal: (id: string, text: string, at: number) => void;
  /** 任務清單工具的 PostToolUse → 套用進度變化。 */
  applyTasks: (id: string, update: TaskListUpdate) => void;
  /** Stop hook 的 last_assistant_message。 */
  setLastReply: (id: string, text: string, at: number) => void;
  /** 使用者備註；空字串 = 清除。 */
  setNote: (id: string, note: string) => void;
  setBriefPinned: (id: string, pinned: boolean) => void;
  /** ACP 終端機抽屜的開關與高度；不是 ACP session 時不動。 */
  setAcpDrawer: (id: string, drawer: AcpDrawerState) => void;
  /** hook payload 帶回來的 agent 身分（session_id / transcript_path）。 */
  setAgentIdentity: (
    id: string,
    identity: { agentSessionId?: string; transcriptPath?: string },
  ) => void;
  setAcpSessionId: (id: string, sessionId: string) => void;
  setAcpConversation: (id: string, conversation: AcpConversation) => void;
  /** ACP /clear：換上新的對話，並清掉屬於舊對話的目標、任務、最後回覆與用量。changedFiles 屬於 pane，保留。 */
  resetAcpConversation: (id: string, conversation: AcpConversation) => void;
  setAcpLauncher: (id: string, launcher: AgentLauncher, launch: AcpLaunchSpec, conversation: AcpConversation, env?: Record<string, string>) => void;
  /** PTY 在 agent 工作中死掉 → interrupted 提醒（不是工作中則什麼都不做）。 */
  markInterrupted: (id: string) => void;
  /** 停滯偵測命中 → stalled 提醒（一次停滯只發一次）。 */
  markStalled: (id: string) => void;
  /** 又有輸出了 → 清掉停滯標記。 */
  clearStalled: (id: string) => void;
  /** 從快照批次還原（一次 set，不搶 activeId —— 呼叫端已算好）。 */
  restoreSessions: (input: { sessions: Session[]; activeId: string | null; emptyWorkspaceId?: string | null }) => void;
  setUsage: (
    id: string,
    usage: {
      cost?: number;
      tokensIn?: number;
      tokensOut?: number;
      contextLeftPercent?: number;
      planUsage?: PlanUsage;
    },
  ) => void;
  addChangedFile: (id: string, file: ChangedFile) => void;
}

// 比較兩個 PlanUsage 是否等值（四個子欄位皆相同），用於 setUsage 的短路檢查。
function samePlanUsage(a?: PlanUsage, b?: PlanUsage): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.fiveHourLeftPercent === b.fiveHourLeftPercent &&
    a.sevenDayLeftPercent === b.sevenDayLeftPercent &&
    a.fiveHourResetsAt === b.fiveHourResetsAt &&
    a.sevenDayResetsAt === b.sevenDayResetsAt
  );
}

/** 使用者此刻是否正看著這個 session：視窗有焦點且它的 pane 在畫面上。 */
function isLookingAt(id: string, activeId: string | null): boolean {
  if (typeof document === "undefined" || !document.hasFocus()) return false;
  return visibleSessionIdsNow(activeId).includes(id);
}

/**
 * 把畫面上的 done 標為已看。呼叫時機：切換 active、關閉 session（sibling 補位）、
 * 解除 zoom、視窗重新取得焦點 —— 也就是「畫面上出現的 pane 可能變了」的時候。
 * 視窗沒焦點時不算看過（使用者可能根本不在電腦前）。
 */
export function markVisibleDoneSeen(): void {
  if (typeof document === "undefined" || !document.hasFocus()) return;
  const { sessions, activeId } = useSessionStore.getState();
  const next = markDoneSeen(sessions, visibleSessionIdsNow(activeId));
  if (next !== sessions) useSessionStore.setState({ sessions: next });
}

/** gating 環境的 scope（sessions + activeId）；見 alertRoute.desktopNotifyContext。 */
function alertScope(): AlertScope {
  const { sessions, activeId, emptyWorkspaceId } = useSessionStore.getState();
  return { sessions, activeId, emptyWorkspaceId };
}

/**
 * Send the desktop notification for a session's pending prompt (approval /
 * question / plan, title differs by kind), unless the router's gate suppresses
 * it (per-kind toggle, focus/workspace suppression, dedupe cooldown — see
 * shouldDesktopNotify). Called on the entered-waiting edge and again from the
 * blur listener in App.tsx for prompts still pending. Known trade-off:
 * answering inside the terminal (not via the panel) leaves the dedupe record,
 * so an identical prompt within the cooldown shows only in the panel, without
 * a toast.
 */
export function notifyPendingPrompt(sess: Session): void {
  const id = sess.id;
  if (!(sess.pendingPrompt?.text ?? sess.pendingApproval) || pendingPromptToasts.has(id)) return;
  // OSC and hook events can precede the menu repaint. Let xterm render it before
  // deciding whether this alert can include buttons.
  pendingPromptToasts.add(id);
  setTimeout(() => {
    pendingPromptToasts.delete(id);
    const current = useSessionStore.getState().sessions.find((s) => s.id === id);
    if (current?.agentState !== "waiting" || current.status === "exited") return;
    const kind = current.pendingPrompt?.kind ?? "approval";
    const text = current.pendingPrompt?.text ?? current.pendingApproval;
    if (!text) return;
    maybePlayAlertSound(current, kind, text, alertScope());
    const ctx = desktopNotifyContext(current, kind, alertScope());
    if (!shouldDesktopNotify(id, kind, text, ctx, Date.now())) return;
    const menu = current.kind === "acp"
      ? acpPermissionButtons(id)
      : promptButtons(id, getProfile(current.agentId));
    notify(
      id,
      t(`notify.${kind}`, { label: current.agentLabel ?? "Agent" }),
      menu?.body ?? text,
      menu?.buttons,
    );
  }, 500);
}

const pendingPromptToasts = new Set<string>();

/**
 * 狀態轉移邊緣判定出的提醒事件 → 兩個出口：通知中心（永遠記錄，重複入列
 * 由 pushNotification 去重）＋ 桌面通知（經統一 gating）。waiting 類沿用
 * notifyPendingPrompt（與 blur 補發共用同一條路徑）。
 */
function emitAgentEvent(sess: Session, kind: NotifyKind): void {
  const text = sess.pendingPrompt?.text ?? sess.pendingApproval;
  // 瞬時事件（done / error / interrupted / stalled）：去重內容用空字串，所以同
  // 一類事件在冷卻期內只響一次；本文用 session 標題（哪個 pane 出事最重要）。
  if (!isWaitingKind(kind)) {
    routeAlert(sess, kind, { center: text, dedupe: "", body: sess.title }, alertScope());
    return;
  }
  // waiting 類：中心照樣記錄，桌面通知交給 notifyPendingPrompt —— 與 App.tsx 的
  // blur 補發共用同一條路徑（去重紀錄因此只有一份）。
  useNotificationsStore.getState().push({
    kind,
    sessionId: sess.id,
    sessionTitle: sess.title,
    agentLabel: sess.agentLabel,
    text,
  });
  notifyPendingPrompt(sess);
}

// 換 agent 時清掉的用量：這些是上一個 agent 這次執行的數字，
// 留著會讓工具列把它當成新 agent 的值顯示。changedFiles 屬於這個 pane（不分
// agent），保留。
const AGENT_USAGE_RESET = {
  cost: undefined,
  tokensIn: undefined,
  tokensOut: undefined,
  contextLeftPercent: undefined,
} satisfies Partial<Session>;

// 上一個 agent 的執行期訊號（標題 spinner、OSC 7501 回報、hook waiting、tool
// 保留期）與待處理的提示。不清掉的話，新 agent 的第一次掃描會沿用舊 agent 的
// 訊號推導狀態。
function forgetAgentRuntime(id: string, clearApproval: (id: string) => void) {
  clearAgentSignals(id);
  clearApprovalSuppress(id);
  clearApproval(id);
}

const lastActiveByWorkspace = new Map<string, string>();

export const useSessionStore = create<SessionState>((set, get) => ({
  sessions: [],
  activeId: null,
  emptyWorkspaceId: null,
  archived: [],

  selectWorkspace: (id) => {
    const { sessions, activeId, emptyWorkspaceId, setActive } = get();
    if (activeId && focusedWorkspaceId({ sessions, activeId, emptyWorkspaceId }) === id) return;
    const lastId = lastActiveByWorkspace.get(id);
    const target = sessions.find((s) => s.workspaceId === id && s.id === lastId)
      ?? sessions.find((s) => s.workspaceId === id);
    if (target) {
      setActive(target.id);
    } else if (emptyWorkspaceId !== id || activeId !== null) {
      useLayoutStore.getState().clearZoom();
      set({ activeId: null, emptyWorkspaceId: id });
    }
  },

  createSession: (launcher, workspaceId, cwd, startup, options) => {
    const id = crypto.randomUUID();
    const profileId = launcher?.profileId ?? null;
    const profile = getProfile(profileId);
    const acp = launcher && createAcpLaunch(launcher, startup?.env);
    const { sessions, activeId, emptyWorkspaceId } = get();
    // 呼叫端拿著的 id 可能已被刪除（非同步流程、開著的對話框）：改用聚焦的
    // Space，聚焦的也不存在時用第一個。
    let targetWorkspaceId = workspaceId;
    if (!targetWorkspaceId || !workspaceExists(targetWorkspaceId)) {
      const focused = focusedWorkspaceId({ sessions, activeId, emptyWorkspaceId });
      targetWorkspaceId = workspaceExists(focused)
        ? focused
        : useWorkspaceStore.getState().workspaces[0].id;
    }
    const session: Session = {
      id,
      ...(acp && launcher && {
        kind: "acp", acp,
        acpConversation: { ...EMPTY_CONVERSATION, activeKey: acpLauncherKey(launcher) },
      }),
      // 標題編號從既有清單推導（同 nextWorkspaceName）：module counter 撐不過
      // 重啟，還原 3 個 session 之後新建的又會叫 "Session 1"。
      title: launcher?.label ?? nextSessionTitle(sessions),
      status: "idle",
      createdAt: Date.now(),
      workspaceId: targetWorkspaceId,
      cwd,
      worktreeBranch: options?.worktreeBranch,
      env: startup?.env,
      agentId: profileId,
      agentRunning: acp !== undefined || profileId !== null,
      agentLabel: acp && profile.id === "generic" ? launcher?.label : profileId ? profile.label : undefined,
      // Launcher 優先，recipe command 讓位：使用者從選單挑了具體 agent，那是比
      // workspace 預設更明確的意圖。recipe command 只在「純新建、未選 launcher」
      // 時生效。env 不受此影響，兩種情況都套用。
      launchCommand: acp ? undefined : (launcher?.command || startup?.command || undefined),
    };
    initialSessionTracker.invalidateWorkspace(session.workspaceId);
    set((s) => ({
      sessions: [...s.sessions, session],
      ...(options?.activate === false && (s.activeId || s.emptyWorkspaceId)
        ? {}
        : { activeId: id, emptyWorkspaceId: null }),
    }));
    return id;
  },

  closeSession: (id) => {
    stopAcp(id);
    initialSessionTracker.remove(id);
    const { sessions, activeId } = get();
    // 分割群組：先記下 sibling（focus 移交對象），再收合 leaf。
    const layout = useLayoutStore.getState();
    const sibling = siblingFirstSession(groupTreeOf(layout.trees, id), id);
    layout.removeSession(id);
    const remaining = sessions.filter((s) => s.id !== id);
    if (activeId === id) {
      const idx = sessions.findIndex((s) => s.id === id);
      const workspaceId = sessions[idx]?.workspaceId;
      const next = sessions.slice(idx + 1).find((s) => s.workspaceId === workspaceId)
        ?? sessions.slice(0, idx).reverse().find((s) => s.workspaceId === workspaceId);
      set({
        sessions: remaining,
        activeId: sibling ?? next?.id ?? null,
        emptyWorkspaceId: !sibling && !next && workspaceId && workspaceExists(workspaceId)
          ? workspaceId
          : null,
      });
    } else {
      set({ sessions: remaining });
    }
    markVisibleDoneSeen();
    clearNotifyDedupe(id);
    invalidatePromptButtons(id);
    clearApprovalSuppress(id);
    clearScanState(id);
    clearStaleBusy(id);
    clearResumeState(id);
    clearBrief(id);
    useNotificationsStore.getState().resolveSession(id);
  },

  reorderSession: (sessionId, targetWorkspaceId, beforeId) => {
    const { sessions } = get();
    const target = sessions.find((s) => s.id === sessionId);
    if (!target) return;
    initialSessionTracker.markUsed(sessionId);
    if (target.workspaceId !== targetWorkspaceId) {
      initialSessionTracker.invalidateWorkspace(targetWorkspaceId);
    }

    // 跨 workspace 會先把 session 移出群組，所以 trees 要在呼叫當下才讀。
    const runOf = (id: string) => {
      const { trees } = useLayoutStore.getState();
      return splitRunIds(sessions, id, (sid) => findTreeBySession(trees, sid));
    };
    let ids: string[];
    if (target.workspaceId === targetWorkspaceId) {
      // Within one workspace a split cluster moves as a unit: moving a single
      // member would just get pulled back beside its siblings on the next
      // render, landing the row somewhere the user never pointed at.
      ids = runOf(sessionId);
    } else {
      // 維持「群組只含同 workspace 的 session」不變量：跨 workspace 即踢出群組。
      useLayoutStore.getState().removeSession(sessionId);
      ids = [sessionId];
    }

    // 群組成員分屬不同 agent 分類時，某分類看到的第一列可能不是群組的第一個成員；
    // 群組的位置由第一個成員決定，插在其他成員之前不會有任何效果。
    const anchorId = beforeId === null ? null : runOf(beforeId)[0];
    set((s) => ({
      sessions: moveSessionOrder(s.sessions, ids, targetWorkspaceId, anchorId),
    }));
  },

  setPhoneAccess: (id, phoneAccess) => {
    const cur = get().sessions.find((x) => x.id === id);
    if (!cur || cur.phoneAccess === phoneAccess) return;
    set((s) => ({
      sessions: s.sessions.map((x) => (x.id === id ? { ...x, phoneAccess } : x)),
    }));
  },

  togglePinned: (id) => {
    const { sessions } = get();
    const target = sessions.find((s) => s.id === id);
    if (!target) return;
    const { trees } = useLayoutStore.getState();
    const ids = new Set(splitRunIds(
      sessions.filter((s) => s.workspaceId === target.workspaceId),
      id,
      (sessionId) => findTreeBySession(trees, sessionId),
    ));
    const pinned = !sessions.some((s) => ids.has(s.id) && s.pinned);
    initialSessionTracker.markUsed(id);
    set((s) => ({
      sessions: s.sessions.map((x) => (ids.has(x.id) ? { ...x, pinned: pinned || undefined } : x)),
    }));
  },

  addArchived: (entry) => set((s) => ({ archived: addArchivedEntry(s.archived, entry) })),

  removeArchived: (id) => {
    if (!get().archived.some((a) => a.id === id)) return;
    set((s) => ({ archived: s.archived.filter((a) => a.id !== id) }));
  },

  setArchived: (archived) => set({ archived }),

  appendSession: (session) => {
    initialSessionTracker.invalidateWorkspace(session.workspaceId);
    set((s) => ({ sessions: [...s.sessions, session] }));
    // 走 setActive：zoom 清除與 done 已讀的規則和點選側欄一致。
    get().setActive(session.id);
  },

  setActive: (id) => {
    // zoom 只屬於被放大的那個 pane：焦點移走就還原（tmux 行為）。
    const layout = useLayoutStore.getState();
    if (layout.zoomedId !== null && layout.zoomedId !== id) layout.clearZoom();
    if (get().activeId !== id) set({ activeId: id, emptyWorkspaceId: null });
    markVisibleDoneSeen();
  },

  // Setters below early-return when nothing would change: they run at PTY
  // output frequency (per chunk / per 150ms scan), and a no-op set() would
  // still rebuild the sessions array and re-render every subscriber.
  setTitle: (id, title) => {
    const cur = get().sessions.find((x) => x.id === id);
    if (!cur || !shouldAcceptAutoTitle(cur, title)) return;
    set((s) => ({
      sessions: s.sessions.map((x) => (x.id === id ? { ...x, title } : x)),
    }));
  },

  // Deliberately no identical-title short-circuit: pressing Enter on the
  // unchanged name is still a confirmation that has to flip the lock.
  renameSession: (id, title) => {
    initialSessionTracker.markUsed(id);
    const cur = get().sessions.find((x) => x.id === id);
    if (!cur) return;
    const next = resolveRename(title);
    const patch =
      next.kind === "set"
        ? { title: next.title, titleLocked: true }
        : { titleLocked: false };
    set((s) => ({
      sessions: s.sessions.map((x) => (x.id === id ? { ...x, ...patch } : x)),
    }));
  },

  setStatus: (id, status) => {
    if (status === "exited") {
      initialSessionTracker.markUsed(id);
    }
    const cur = get().sessions.find((x) => x.id === id);
    if (!cur || cur.status === status || cur.status === "exited") return;
    set((s) => ({
      sessions: s.sessions.map((x) => (x.id === id ? { ...x, status } : x)),
    }));
  },

  setDetectedAgent: (id, profileId, label) => {
    initialSessionTracker.markUsed(id);
    const cur = get().sessions.find((x) => x.id === id);
    if (!cur || cur.agentId === profileId) return;
    if (cur.agentId) forgetAgentRuntime(id, get().clearApproval);
    set((s) => ({
      sessions: s.sessions.map((x) =>
        x.id === id
          ? { ...x, ...(cur.agentId ? AGENT_USAGE_RESET : {}), agentId: profileId, agentLabel: label, agentRunning: true }
          : x,
      ),
    }));
  },

  setAgentRunning: (id, running) => {
    const current = get().sessions.find((session) => session.id === id);
    if (!current || (!current.agentId && current.kind !== "acp") || current.agentRunning === running) return;
    set((state) => ({
      sessions: state.sessions.map((session) =>
        session.id === id ? { ...session, agentRunning: running } : session,
      ),
    }));
  },

  setAgentState: (id, state, prompt, kind = "approval", details) => {
    initialSessionTracker.markUsed(id);
    const prev = get().sessions.find((x) => x.id === id);
    if (!prev) return;
    const pendingApproval =
      state === "waiting" && kind === "approval" ? prompt : undefined;
    const approvalDetails = pendingApproval ? details : undefined;
    const pendingPrompt =
      state === "waiting" && kind !== "approval" && prompt
        ? { kind, text: prompt }
        : undefined;
    const doneSeen = nextDoneSeen(
      prev.agentState,
      state,
      prev.doneSeen,
      state === "done" && isLookingAt(id, get().activeId),
    );
    const samePrompt =
      prev.agentState === state &&
      prev.pendingApproval === pendingApproval &&
      prev.pendingPrompt?.kind === pendingPrompt?.kind &&
      prev.pendingPrompt?.text === pendingPrompt?.text;
    if (samePrompt && prev.approvalDetails === approvalDetails) return;
    if (!samePrompt) invalidatePromptButtons(id);
    set((s) => ({
      sessions: s.sessions.map((x) =>
        x.id === id
          ? {
              ...x,
              agentState: state,
              // 只有狀態真的換了才重設：同狀態換提示（另一個審批）不算重新開始。
              stateSince: prev.agentState === state ? x.stateSince : Date.now(),
              doneSeen,
              pendingApproval,
              approvalDetails,
              pendingPrompt,
            }
          : x,
      ),
    }));
    // 標題可能先回報 waiting，實際問題晚一點才從通知或畫面傳來。
    const filledPrompt = prev.agentState === "waiting" && state === "waiting" &&
      !prev.pendingApproval && !prev.pendingPrompt && !!prompt;
    if (prev.agentState === "waiting" && (state !== "waiting" || filledPrompt)) {
      useNotificationsStore.getState().resolveSession(id);
    }
    // 狀態轉移或提示補齊 → 提醒事件，焦點規則與去重交給 emitAgentEvent。
    const eventKind = filledPrompt ? kind : detectAgentEvent(prev.agentState, state, kind);
    if (eventKind) {
      const sess = get().sessions.find((x) => x.id === id);
      if (sess) emitAgentEvent(sess, eventKind);
    }
  },

  reportCodexTurnComplete: (id) => {
    const sess = get().sessions.find((x) => x.id === id);
    if (sess?.agentId !== "codex") return;
    get().setAgentState(id, "done");
    // 快速回合可能在畫面掃到忙碌前完成。官方完成訊號仍要走通知與去重。
    if (!isBusyState(sess.agentState)) emitAgentEvent(sess, "done");
  },

  clearApproval: (id) => {
    invalidatePromptButtons(id);
    set((s) => ({
      sessions: s.sessions.map((x) =>
        x.id === id
          ? {
              ...x,
              pendingApproval: undefined,
              approvalDetails: undefined,
              pendingPrompt: undefined,
              agentState: undefined,
              stateSince: undefined,
              doneSeen: undefined,
            }
          : x,
      ),
    }));
    useNotificationsStore.getState().resolveSession(id);
  },

  setGoal: (id, text, at) => {
    const cur = get().sessions.find((x) => x.id === id);
    if (!cur || cur.goal?.text === text) return;
    set((s) => ({
      sessions: s.sessions.map((x) => (x.id === id ? { ...x, goal: { text, at } } : x)),
    }));
  },

  applyTasks: (id, update) => {
    const cur = get().sessions.find((x) => x.id === id);
    if (!cur) return;
    const tasks = applyTaskUpdate(cur.tasks, update);
    if (tasks === cur.tasks) return;
    set((s) => ({
      sessions: s.sessions.map((x) => (x.id === id ? { ...x, tasks } : x)),
    }));
  },

  setLastReply: (id, text, at) => {
    const cur = get().sessions.find((x) => x.id === id);
    if (!cur || cur.lastReply?.text === text) return;
    set((s) => ({
      sessions: s.sessions.map((x) => (x.id === id ? { ...x, lastReply: { text, at } } : x)),
    }));
  },

  setNote: (id, note) => {
    const cur = get().sessions.find((x) => x.id === id);
    const next = note.trim() ? note : undefined;
    if (!cur || cur.note === next) return;
    set((s) => ({
      sessions: s.sessions.map((x) => (x.id === id ? { ...x, note: next } : x)),
    }));
  },

  setBriefPinned: (id, pinned) => {
    const cur = get().sessions.find((x) => x.id === id);
    if (!cur || Boolean(cur.briefPinned) === pinned) return;
    set((s) => ({
      sessions: s.sessions.map((x) =>
        x.id === id ? { ...x, briefPinned: pinned || undefined } : x,
      ),
    }));
  },

  setAcpDrawer: (id, drawer) => {
    const cur = get().sessions.find((x) => x.id === id);
    if (!cur || cur.kind !== "acp" || sameDrawerState(cur.acpDrawer, drawer)) return;
    set((s) => ({
      sessions: s.sessions.map((x) => (x.id === id ? { ...x, acpDrawer: { ...drawer } } : x)),
    }));
  },

  // 跑在 hook 事件頻率上：id 已是最新一筆且 transcript 沒變就不動 store。
  setAgentIdentity: (id, identity) => {
    initialSessionTracker.markUsed(id);
    const cur = get().sessions.find((x) => x.id === id);
    if (!cur) return;
    const ids = appendAgentSessionId(cur.agentSessionIds, identity.agentSessionId);
    const transcriptPath = identity.transcriptPath ?? cur.transcriptPath;
    if (ids === cur.agentSessionIds && transcriptPath === cur.transcriptPath) return;
    set((s) => ({
      sessions: s.sessions.map((x) =>
        x.id === id
          ? { ...x, agentSessionIds: ids ? [...ids] : undefined, transcriptPath }
          : x,
      ),
    }));
  },

  setAcpConversation: (id, acpConversation) => {
    set(({ sessions }) => ({
      sessions: sessions.map((session) => session.id === id ? { ...session, acpConversation } : session),
    }));
  },

  resetAcpConversation: (id, acpConversation) => {
    set(({ sessions }) => ({
      sessions: sessions.map((session) => session.id === id ? {
        ...session,
        ...AGENT_USAGE_RESET,
        acpConversation,
        goal: undefined,
        tasks: undefined,
        lastReply: undefined,
      } : session),
    }));
  },

  setAcpLauncher: (id, launcher, acp, acpConversation, env) => {
    forgetAgentRuntime(id, get().clearApproval);
    const profile = getProfile(launcher.profileId);
    set(({ sessions }) => ({
      sessions: sessions.map((session) => session.id === id ? {
        ...session,
        ...AGENT_USAGE_RESET,
        acp,
        acpConversation,
        env,
        agentId: launcher.profileId,
        agentLabel: profile.id === "generic" ? launcher.label : profile.label,
        agentState: undefined,
        agentRunning: false,
        status: "idle",
      } : session),
    }));
  },

  setAcpSessionId: (id, sessionId) => {
    set((state) => ({
      sessions: state.sessions.map((session) => {
        if (session.id !== id || !session.acp) return session;
        const ids = appendAgentSessionId(session.agentSessionIds, sessionId);
        return { ...session, acp: { ...session.acp, sessionId }, agentSessionIds: ids ? [...ids] : undefined };
      }),
    }));
  },

  // PTY 死掉時只有「agent 還在工作」才算被中斷 —— 使用者自己打 exit 離開
  // shell、或 agent 早就 done 了，都不該吵。刻意不改 agentState：狀態燈由
  // onExit 的 setStatus("exited") 接手，這裡只負責發事件。
  markInterrupted: (id) => {
    const sess = get().sessions.find((x) => x.id === id);
    if (!sess || !isBusyState(sess.agentState)) return;
    emitAgentEvent(sess, "interrupted");
  },

  markStalled: (id) => {
    const cur = get().sessions.find((x) => x.id === id);
    if (!cur || cur.stalled) return;
    set((s) => ({
      sessions: s.sessions.map((x) => (x.id === id ? { ...x, stalled: true } : x)),
    }));
    const sess = get().sessions.find((x) => x.id === id);
    if (sess) emitAgentEvent(sess, "stalled");
  },

  clearStalled: (id) => {
    const cur = get().sessions.find((x) => x.id === id);
    if (!cur || !cur.stalled) return;
    set((s) => ({
      sessions: s.sessions.map((x) => (x.id === id ? { ...x, stalled: false } : x)),
    }));
  },

  // 一次置換：Terminal 的主 effect 依賴 [id, cwd, shell, launchCommand]，先建
  // session 再補 cwd 會讓它 teardown + ptyKill + 重開一次 PTY。
  restoreSessions: ({ sessions, activeId, emptyWorkspaceId = null }) => {
    initialSessionTracker.reset();
    const validEmptyWorkspace = activeId === null && emptyWorkspaceId !== null &&
      !sessions.some((session) => session.workspaceId === emptyWorkspaceId);
    set({
      sessions,
      activeId: validEmptyWorkspace ? null : (activeId ?? sessions[0]?.id ?? null),
      emptyWorkspaceId: validEmptyWorkspace ? emptyWorkspaceId : null,
    });
  },

  setCodexPlanUsage: (usage) => {
    if ((usage.observedAt ?? 0) >= (get().codexPlanUsage?.observedAt ?? 0)) set({ codexPlanUsage: usage });
  },

  setUsage: (id, usage) => {
    // statusline 每次整包送來 rate_limits，以整個物件替換即可（無須逐欄合併）。
    if (usage.planUsage && !samePlanUsage(usage.planUsage, get().accountPlanUsage)) {
      set({ accountPlanUsage: usage.planUsage });
    }
    const cur = get().sessions.find((x) => x.id === id);
    if (!cur) return;
    const cost = usage.cost ?? cur.cost;
    const tokensIn = usage.tokensIn ?? cur.tokensIn;
    const tokensOut = usage.tokensOut ?? cur.tokensOut;
    const contextLeftPercent = usage.contextLeftPercent ?? cur.contextLeftPercent;
    if (
      cost === cur.cost &&
      tokensIn === cur.tokensIn &&
      tokensOut === cur.tokensOut &&
      contextLeftPercent === cur.contextLeftPercent
    ) {
      return;
    }
    set((s) => ({
      sessions: s.sessions.map((x) =>
        x.id === id ? { ...x, cost, tokensIn, tokensOut, contextLeftPercent } : x,
      ),
    }));
  },

  addChangedFile: (id, file) => {
    const cur = get().sessions.find((x) => x.id === id);
    if (!cur) return;
    const files = cur.changedFiles ?? [];
    const next = mergeChangedFile(files, file);
    // Reference-equal means nothing changed: viewport re-scans re-report the
    // same lines constantly and must not tick the store.
    if (next === files) return;
    set((s) => ({
      sessions: s.sessions.map((x) =>
        x.id === id ? { ...x, changedFiles: next } : x,
      ),
    }));
  },
}));

function workspaceExists(id: string): boolean {
  return useWorkspaceStore.getState().workspaces.some((w) => w.id === id);
}

/** Shared scope for workspace panels, including spaces without terminals. */
export function focusedWorkspaceId(state: Pick<SessionState, "sessions" | "activeId" | "emptyWorkspaceId">): string {
  // workspaces store 保證清單不為空。
  return resolveFocusedWorkspace(
    state.sessions,
    state.activeId,
    state.emptyWorkspaceId,
    useWorkspaceStore.getState().workspaces[0].id,
  );
}

useSessionStore.subscribe((state, previous) => {
  if (state.activeId === previous.activeId || !state.activeId) return;
  const session = state.sessions.find((s) => s.id === state.activeId);
  if (session) lastActiveByWorkspace.set(session.workspaceId, session.id);
});
