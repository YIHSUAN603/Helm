// Impure command helpers bridging the stores, PTY, and DOM focus.
// Shared by the command registry and components so buttons and hotkeys
// go through the exact same code path.
import { focusedWorkspaceId, markVisibleDoneSeen, useSessionStore, type Session } from "../store/sessions";
import { initialSessionTracker } from "../store/initialSession";
import { clearNotifyDedupe, isBusyState } from "../store/notificationRouter";
import { respondAcpPermission } from "../acp/runtime";
import { markApprovalAnswered } from "../store/approvalSuppress";
import { readApprovalDetails, readScannedPrompt } from "../store/promptNotifications";
import { clearHookWaiting, hasHookWaiting } from "../store/scanState";
import { useFolderStatusStore } from "../store/folderStatus";
import { useSettingsStore } from "../store/settings";
import {
  isResumeFailed,
  markResumeAttempt,
  reportResumeFailure,
} from "../store/resumeState";
import { resolveResumePlan, type ResumePlan } from "../agents/resume";
import { groupTreeOf, useLayoutStore } from "../store/layout";
import { useWorkspaceStore } from "../store/workspaces";
import { findWorkspaceByFolder, workspaceNameForFolder } from "../store/launchFolder";
import { projectSidebarSessions } from "../store/sidebarProjection";
import { sectionOf, sectionOrderIds, sessionListSections, siblingRows } from "../store/sessionListSections";
import { archiveRecordFor, sessionFromArchived } from "../store/sessionSnapshot";
import {
  DEFAULT_WORKSPACE_ID,
  groupSessions,
  pendingApprovalsInWorkspace,
  recipeStartup,
  type RecipeStartup,
} from "../store/workspaceGroups";
import {
  beforeIdAt,
  stepInsertIndex,
} from "../store/sidebarOrder";
import { computeLayout, findTreeBySession, type LayoutNode, type SplitDir } from "../store/layoutTree";
import { fleetStateOfSession, nextIdInState, type FleetState } from "../store/fleet";
import { currentSpawnedBy } from "../ctl/runtime";
import { readsApprovalDialog } from "../agents/engine";
import { getProfile } from "../agents/registry";
import { ptyWrite } from "../ipc/pty";
import { sendPrefixLiteralToDrawer } from "./acpDrawer";
import { focusActiveSessionRow, focusActiveTerminal } from "../focus/focusUtils";
import { useUiStore } from "../store/ui";
import {
  nextPaneCyclic,
  nextPaneDirectional,
  resizeTarget,
  type NavDir,
} from "./paneNav";
import { t } from "../i18n";
import type { AgentLauncher } from "../agents/types";

/**
 * Make a session active (same semantics as clicking it in the sidebar)
 * and hand keyboard focus to its terminal. The view follows the session:
 * its split group's layout when grouped, fullscreen otherwise.
 */
export function activateSession(id: string): void {
  useSessionStore.getState().setActive(id);
  // Terminal's focused-effect does not rerun when activeId is unchanged,
  // and the DOM updates after the next render — focus explicitly, post-paint.
  requestAnimationFrame(() => {
    // Double-clicking a sidebar row activates it *and* opens the rename box, so
    // this rAF (queued by the first click) would land after React mounts the
    // input and blur-commit it. Same reasoning as renameActiveSession below:
    // the input's own autoFocus wins.
    if (useUiStore.getState().renamingSessionId) return;
    focusActiveTerminal();
  });
}

/** A workspace's default folder (new sessions start here), or undefined when unset. */
function folderForWorkspace(id: string): string | undefined {
  return useWorkspaceStore.getState().workspaces.find((w) => w.id === id)?.folder || undefined;
}

/**
 * A workspace's startup recipe, snapshotted for a new session.
 *
 * `withCommand` splits the two halves deliberately. Env is environment: it is
 * inert until something in the session uses it, so every path that starts a
 * PTY gets it. The command is an *action* — it executes on the user's machine —
 * so it is limited to paths where the user explicitly asked for a new session.
 * Opening a folder (`helm .`, Explorer) and restoring a snapshot both start
 * sessions the user did not individually request, and silently running a
 * command there is the failure mode `lastLaunchCommand` already exists to
 * prevent (see sessionSnapshotSchema.ts).
 */
function startupForWorkspace(id: string, withCommand: boolean): RecipeStartup | undefined {
  const recipe = useWorkspaceStore.getState().workspaces.find((w) => w.id === id)?.recipe;
  return recipeStartup(recipe, withCommand);
}

/**
 * helm-ctl 開 session 時的額外選項。全部省略 = 原本 UI 的行為（搶焦點、用
 * workspace 資料夾、跑 recipe command），所以既有呼叫端完全不受影響。
 */
export interface NewSessionOptions {
  /** false：不切換 active、不搶鍵盤焦點 —— 腳本不該把使用者正在看的畫面切走。 */
  focus?: boolean;
  /** 取代 workspace 資料夾的啟動目錄（呼叫端負責先確認目錄存在）。 */
  cwd?: string;
  /** 明確的標題，等同使用者改名（會鎖定，否則 agent 的 OSC 標題馬上蓋掉它）。 */
  title?: string;
  /** false：不跑 recipe 的 command（env 照樣套用，理由見 startupForWorkspace）。 */
  recipe?: boolean;
  /** cwd 是 Helm 剛建立的 git worktree 時，它的分支名（pane 標題列顯示）。 */
  worktreeBranch?: string;
}

/** Create an ungrouped session (optionally from a launcher) and focus its terminal. */
export function newSession(
  launcher?: AgentLauncher,
  workspaceId?: string,
  options: NewSessionOptions = {},
): string {
  const store = useSessionStore.getState();
  const targetWs = workspaceId ?? focusedWorkspaceId(store);
  const focus = options.focus !== false;
  const id = store.createSession(
    launcher,
    targetWs,
    options.cwd ?? folderForWorkspace(targetWs),
    startupForWorkspace(targetWs, options.recipe !== false),
    { activate: focus, worktreeBranch: options.worktreeBranch },
  );
  if (options.title !== undefined) store.renameSession(id, options.title);
  if (focus) requestAnimationFrame(() => focusActiveTerminal());
  return id;
}

/**
 * 「在新的 git worktree 中開啟」要從哪個目錄找 repo：該 workspace 裡 active
 * session 的目錄 → workspace 資料夾 → 預設目錄。
 */
export function worktreeBaseDir(workspaceId: string): string | undefined {
  const { sessions, activeId } = useSessionStore.getState();
  const active = sessions.find((s) => s.id === activeId && s.workspaceId === workspaceId);
  return active?.cwd || folderForWorkspace(workspaceId) || useSettingsStore.getState().defaultCwd || undefined;
}

/** 在建立好的 worktree 裡開 session；workspace 已被刪除時 throw。 */
export function openWorktreeSession(
  launcher: AgentLauncher | undefined,
  workspaceId: string,
  options: { cwd: string; title: string; worktreeBranch: string },
): string {
  if (!useWorkspaceStore.getState().workspaces.some((w) => w.id === workspaceId)) {
    throw new Error("The workspace no longer exists");
  }
  return newSession(launcher, workspaceId, options);
}

/**
 * Open a session for a folder Helm was launched from (`helm .`, Explorer
 * context menu, or a second launch forwarded by single-instance).
 *
 * Reuses the workspace already bound to that folder so relaunching the same
 * project keeps landing in one place; otherwise creates a workspace named
 * after the folder. Either way the session's cwd is the folder, so the shell
 * starts there — no `cd` command is written into the PTY, which would race
 * with the shell's own startup and be visible in the scrollback.
 *
 * Returns the workspace id used.
 */
export function openFolderSession(folder: string): string {
  const workspaceStore = useWorkspaceStore.getState();
  const existing = findWorkspaceByFolder(
    workspaceStore.workspaces,
    folder,
    navigator.platform.startsWith("Win"),
  );
  let targetWs = existing?.id;
  if (!targetWs) {
    targetWs = workspaceStore.createWorkspace();
    workspaceStore.renameWorkspace(targetWs, workspaceNameForFolder(folder));
    workspaceStore.setWorkspaceFolder(targetWs, folder);
  }
  // Deliberately not newSession(): that reads the folder back through
  // folderForWorkspace, which would miss a workspace created microseconds ago
  // if the store write had not settled. Pass the folder we already have.
  // Env only, no recipe command — double-clicking a folder in Explorer must not
  // execute anything (see startupForWorkspace).
  useSessionStore
    .getState()
    .createSession(undefined, targetWs, folder, startupForWorkspace(targetWs, false));
  requestAnimationFrame(() => focusActiveTerminal());
  return targetWs;
}

/** Put the active session's sidebar row into rename mode (palette / Ctrl+A r). */
export function renameActiveSession(): void {
  const { sessions, activeId } = useSessionStore.getState();
  const active = sessions.find((s) => s.id === activeId);
  if (!active) return;
  const ui = useUiStore.getState();
  if (ui.sidebarHidden) ui.setSidebarHidden(false);
  // Deliberately NOT focusSidebar(): its requestAnimationFrame(focusActiveSessionRow)
  // fires after React mounts the rename input, moves focus to the row, and the
  // input's onBlur commits and closes the rename in the same frame. The
  // input's own autoFocus is what should win here.
  ui.setRenamingSessionId(active.id);
}

/**
 * Split a pane, creating a new session in the pane's workspace and group.
 * Returns the new session's id, or null when the pane is gone or too small
 * (helm-ctl reports that as invalid_state; UI callers ignore the result).
 * `focus: false` keeps the current active session (helm-ctl's default).
 */
export function splitPane(
  sessionId: string,
  dir: SplitDir,
  launcher?: AgentLauncher,
  options: { focus?: boolean } = {},
): string | null {
  const store = useSessionStore.getState();
  const session = store.sessions.find((s) => s.id === sessionId);
  if (!session) return null;
  const layout = useLayoutStore.getState();
  if (!layout.canSplitPane(session.id, dir)) return null;
  const newId = store.createSession(
    launcher,
    session.workspaceId,
    // Helm 建立的 worktree 要沿用：回到 Space 資料夾的話，使用者會以為還在 worktree、
    // 實際改到主工作樹。
    (session.worktreeBranch && session.cwd) || folderForWorkspace(session.workspaceId),
    // 只套 env、不跑 recipe command：分割是「在旁邊多開一個 shell」，使用者沒有
    // 要求重跑 workspace 的啟動指令（理由見 startupForWorkspace）。helm-ctl split
    // 也走這裡。
    startupForWorkspace(session.workspaceId, false),
    { activate: options.focus !== false, worktreeBranch: session.worktreeBranch },
  );
  layout.splitPane(session.id, dir, newId);
  return newId;
}

/** Split the active pane. */
export function splitActivePane(dir: SplitDir, launcher?: AgentLauncher): void {
  const { activeId } = useSessionStore.getState();
  if (activeId) splitPane(activeId, dir, launcher);
}

/**
 * Session ids in sidebar visual order: workspace order, then the same sections
 * the list renders (pinned first, then agent categories, split clusters kept
 * together, workers beneath their opener) — sessionListSections is the single definition both sides use.
 * The sidebar filter deliberately does not apply here: session cycling and
 * fleet jumps stay global.
 */
function sessionIdsInSidebarOrder(): string[] {
  const { workspaces } = useWorkspaceStore.getState();
  // 與側欄同一個投影（同一個 store 陣列參照 → 直接命中側欄的快取）。
  const sessions = projectSidebarSessions(useSessionStore.getState().sessions);
  const { trees } = useLayoutStore.getState();
  const groupIdOf = (id: string) => findTreeBySession(trees, id);
  return groupSessions(workspaces, sessions).flatMap((g) =>
    sectionOrderIds(sessionListSections(g.sessions, groupIdOf, currentSpawnedBy())));
}

/**
 * 在同一區段的同層列之間移動，到頭尾夾住。只和同層比較，所以移動上層時底下的
 * worker 會在畫面上跟著走，也不會落進別人的子樹裡。
 */
export function moveSessionInSidebar(sessionId: string, delta: 1 | -1): void {
  const { sessions, reorderSession } = useSessionStore.getState();
  const session = sessions.find((s) => s.id === sessionId);
  if (!session) return;
  const { trees } = useLayoutStore.getState();
  const groupIdOf = (id: string) => findTreeBySession(trees, id);
  const section = sectionOf(sessionListSections(
    projectSidebarSessions(sessions).filter((s) => s.workspaceId === session.workspaceId),
    groupIdOf,
    currentSpawnedBy(),
  ), sessionId);
  if (!section) return;
  // 同層的列不一定是全域陣列的子序列：群組成員分屬不同分類時，這裡的第一列可能
  // 不是群組的第一個成員，由 reorderSession 換算成群組的第一個成員。尾端回 null
  // （workspace 最後面）。
  const rows = siblingRows(section, sessionId);
  const i = rows.findIndex((r) => r.id === sessionId);
  if (i < 0) return;
  const at = stepInsertIndex(rows, i, delta);
  if (at === null) return;
  reorderSession(sessionId, session.workspaceId, beforeIdAt(rows, at));
}

/** Activate the next (+1) or previous (-1) session in sidebar order. */
export function cycleSession(step: 1 | -1): void {
  const ids = sessionIdsInSidebarOrder();
  if (ids.length < 2) return;
  const { activeId } = useSessionStore.getState();
  const idx = ids.indexOf(activeId ?? "");
  activateSession(ids[(idx + step + ids.length) % ids.length]);
}

/** Activate the Nth session in sidebar order (0-based); no-op when missing. */
export function switchToSessionIndex(index: number): void {
  const id = sessionIdsInSidebarOrder()[index];
  if (id) activateSession(id);
}

/** 切換側欄釘選（分割群組整塊切換，見 sessions.ts 的 togglePinned）。 */
export function toggleSessionPinned(sessionId: string): void {
  useSessionStore.getState().togglePinned(sessionId);
}

/**
 * 封存：記下接續所需的 durable 欄位，然後走一般的關閉流程 —— 分割群組的移出、
 * active 交棒、執行期狀態清理都和關閉 pane 完全相同。PTY 隨 Terminal unmount
 * 被 kill（unmount 不經過 onExit，所以不會觸發 markInterrupted），ACP 由
 * closeSession 的 stopAcp 結束；之後它不在 sessions 裡，通知、狀態推導與停滯
 * 偵測都碰不到它。
 */
export function archiveSession(sessionId: string): void {
  const store = useSessionStore.getState();
  const session = store.sessions.find((s) => s.id === sessionId);
  if (!session) return;
  store.addArchived(archiveRecordFor(session, Date.now()));
  store.closeSession(sessionId);
}

/**
 * 接續已封存的 session：以新的 session id 與全新 PTY 重建，放回原 workspace
 * 的最後面（workspace 已刪除時落到預設 workspace）。接續指令的規則見
 * sessionFromArchived。回傳新 session id；找不到該筆封存時回 null。
 */
export function unarchiveSession(archivedId: string): string | null {
  const store = useSessionStore.getState();
  const entry = store.archived.find((a) => a.id === archivedId);
  if (!entry) return null;
  const workspaces = useWorkspaceStore.getState().workspaces;
  const workspaceId = workspaces.some((w) => w.id === entry.workspaceId)
    ? entry.workspaceId
    : (workspaces[0]?.id ?? DEFAULT_WORKSPACE_ID);
  // 新 id 而非沿用舊 id：helm-ctl 的 influence／lineage 等執行期記帳是以
  // session id 為 key、關閉後刻意保留的，沿用舊 id 會讓新 pane 繼承上一輪的紀錄。
  const session = sessionFromArchived(entry, crypto.randomUUID(), workspaceId);
  store.removeArchived(archivedId);
  store.appendSession(session);
  // 同還原：資料夾不在時側欄劃掉路徑，Terminal 自己會退回家目錄並跳過指令。
  if (session.cwd) useFolderStatusStore.getState().probe(session.cwd);
  requestAnimationFrame(() => focusActiveTerminal());
  return session.id;
}

/** 永久刪除一筆封存。 */
export function deleteArchivedSession(archivedId: string): void {
  useSessionStore.getState().removeArchived(archivedId);
}

/** Create a workspace, open a fresh session in it, and return the workspace id. */
export function newWorkspace(): string {
  const id = useWorkspaceStore.getState().createWorkspace();
  const sessionId = newSession(undefined, id);
  initialSessionTracker.register(id, sessionId);
  return id;
}

/** Add an unbound space without opening a terminal. */
export function newEmptyWorkspace(): string {
  const id = useWorkspaceStore.getState().createWorkspace();
  useSessionStore.getState().selectWorkspace(id);
  return id;
}

/** Delete a workspace together with every session in it (PTYs die on unmount). */
export function removeWorkspace(id: string, fallbackId?: string): void {
  const { workspaces } = useWorkspaceStore.getState();
  if (workspaces.length <= 1 || !workspaces.some((w) => w.id === id)) return;
  // 焦點退路必須是刪除後仍存在的 Space。
  const fallback = workspaces.find((w) => w.id === fallbackId && w.id !== id)
    ?? workspaces.find((w) => w.id !== id)!;
  const sessionStore = useSessionStore.getState();
  for (const s of sessionStore.sessions) {
    if (s.workspaceId === id) {
      sessionStore.closeSession(s.id);
    }
  }
  useWorkspaceStore.getState().deleteWorkspace(id);
  const current = useSessionStore.getState();
  if (focusedWorkspaceId(current) === id) current.selectWorkspace(fallback.id);
}

/** 手機的回應：內容由呼叫端驗證，檢查失敗時不切換電腦上的畫面。 */
export interface RemoteApproval {
  /** ACP 必填：只回答這一個請求。 */
  promptId?: string;
  /** ACP 必填：提供按鈕當時的那個選項。 */
  optionId?: string;
  /** 送出前最後一次確認仍是同一個審批；必須是同步的。 */
  stillValid: () => boolean;
  /** 回傳 true 之後才會呼叫一次：回應是否已排進 PTY 的寫入佇列。 */
  onWritten: (ok: boolean) => void;
}

/** Write the profile's approve/reject key sequence to the PTY and clear the prompt. */
export function respondApproval(
  id: string,
  agentId: string | null,
  approve: boolean,
  shownDetails?: string,
  remote?: RemoteApproval,
): boolean {
  const store = useSessionStore.getState();
  const session = store.sessions.find((s) => s.id === id);
  const prompt = session?.pendingApproval;
  if (!prompt || session.agentState !== "waiting" || session.agentId !== agentId || session.status === "exited") return false;
  if (remote && !remote.stillValid()) return false;
  if (session.kind === "acp") {
    if (remote) {
      const sent = remote.promptId !== undefined && remote.optionId !== undefined &&
        respondAcpPermission(id, approve ? "approve" : "reject", remote.promptId, remote.optionId);
      if (sent) remote.onWritten(true);
      return sent;
    }
    if ((!shownDetails || session.approvalDetails === shownDetails) &&
        respondAcpPermission(id, approve ? "approve" : "reject")) return true;
    activateSession(id);
    return false;
  }
  const profile = getProfile(agentId);
  // Same fallback as handleScan, so a card showing the hook prompt still answers.
  const fallback = hasHookWaiting(id) ? prompt : undefined;
  if (shownDetails && readApprovalDetails(id, profile, fallback) !== shownDetails) {
    activateSession(id);
    return false;
  }
  // The TUI repaints past the menu asynchronously; scans in that window still
  // see the old prompt and would resurrect the approval just answered.
  // 手機可以核准畫面上被摺疊的長指令，這時沒有 approvalDetails，要記掃描會得到的文字。
  const scanned = remote && readScannedPrompt(id, profile);
  markApprovalAnswered(id, scanned ?? session.approvalDetails ?? prompt, Date.now());
  clearHookWaiting(id);
  store.clearApproval(id);
  const written = ptyWrite(id, approve ? profile.approve : profile.reject);
  if (remote) void written.then(remote.onWritten);
  // Explicit response resets notification dedupe: a NEW approval with the
  // exact same prompt text must notify immediately.
  clearNotifyDedupe(id);
  return true;
}

/**
 * 快捷鍵與命令面板的回應，規則同 ApprovalPanel：看不到完整內容就不核准。
 * 回傳 false 代表沒有送出，需要使用者到終端機處理。
 */
function respondFromCommand(s: Session, approve: boolean): boolean {
  if (approve && !s.approvalDetails && readsApprovalDialog(s.agentId)) return false;
  return respondApproval(s.id, s.agentId, approve, approve ? s.approvalDetails : undefined);
}

/** Respond to every pending approval in the focused workspace only. */
export function respondAllApprovals(approve: boolean): void {
  const state = useSessionStore.getState();
  const skipped = pendingApprovalsInWorkspace(state.sessions, focusedWorkspaceId(state))
    .filter((s) => !respondFromCommand(s, approve));
  if (skipped.length > 0) activateSession(skipped[0].id);
}

/** Jump to the next session in the given state (sidebar order, wraps around).
 * Returns false when no other session is in that state. */
export function activateNextInFleetState(state: FleetState): boolean {
  const { sessions, activeId } = useSessionStore.getState();
  const stateOf = (id: string) => {
    const s = sessions.find((x) => x.id === id);
    return s ? fleetStateOfSession(s) : undefined;
  };
  const next = nextIdInState(sessionIdsInSidebarOrder(), stateOf, activeId, state);
  if (!next || next === activeId) return false;
  activateSession(next);
  return true;
}

/** 需要使用者處理的狀態，依急迫程度排列（與側欄「待處理」篩選的分段一致）。 */
const ATTENTION_STATES = ["waiting", "error", "done"] as const satisfies FleetState[];

/** 是否有「目前終端以外」的待處理終端可跳。 */
export function hasOtherAttention(): boolean {
  const { sessions, activeId } = useSessionStore.getState();
  return sessions.some((s) => {
    const state = s.id === activeId ? undefined : fleetStateOfSession(s);
    return state !== undefined && state !== "busy";
  });
}

/** 跳到下一個待處理的終端（可跨 Space）：等待中 → 錯誤 → 完成但還沒看。 */
export function activateNextAttention(): void {
  ATTENTION_STATES.some(activateNextInFleetState);
}

/** 以鍵盤回應某個終端的審批；內容不完整時改為帶使用者到該終端。 */
export function respondToSession(id: string, approve: boolean): void {
  const session = useSessionStore.getState().sessions.find((s) => s.id === id);
  if (session?.pendingApproval && !respondFromCommand(session, approve)) activateSession(id);
}

export function respondActiveApproval(approve: boolean): void {
  const { activeId } = useSessionStore.getState();
  if (activeId) respondToSession(activeId, approve);
}

/** 關閉目前的 pane：行程還在時先確認（按鍵由 App.tsx 處理），已結束的直接關。 */
export function requestCloseActivePane(): void {
  const { sessions, activeId, closeSession } = useSessionStore.getState();
  const active = sessions.find((s) => s.id === activeId);
  if (!active) return;
  if (active.status === "exited") closeSession(active.id);
  else useUiStore.getState().setCloseConfirmId(active.id);
}

/** The active session's group tree (the one the view renders); null when ungrouped. */
function activeGroupTree(): LayoutNode | null {
  const { activeId } = useSessionStore.getState();
  return groupTreeOf(useLayoutStore.getState().trees, activeId);
}

/** Jump keyboard focus to the active session's sidebar row, unhiding the sidebar first when collapsed. */
export function focusSidebar(): void {
  const ui = useUiStore.getState();
  if (ui.sidebarHidden) {
    ui.setSidebarHidden(false);
    requestAnimationFrame(focusActiveSessionRow);
  } else {
    focusActiveSessionRow();
  }
}

/**
 * Move pane focus directionally or cyclically. Moving left past the leftmost
 * pane (or when ungrouped) overflows into the sidebar, vim-tmux-navigator
 * style; other directions stay no-ops at the edge.
 */
export function focusPane(dir: NavDir | "next"): void {
  const root = activeGroupTree();
  const active = useSessionStore.getState().activeId;
  if (!root || !active) {
    if (dir === "left") focusSidebar();
    return;
  }
  const { leaves } = computeLayout(root);
  const next =
    dir === "next"
      ? nextPaneCyclic(leaves, active)
      : nextPaneDirectional(leaves, active, dir);
  if (next) activateSession(next);
  else if (dir === "left") focusSidebar();
}

/**
 * Zoom ↔ restore a split pane (tmux `prefix z`). Ungrouped sessions are already
 * fullscreen, so this is a no-op for them. Restoring brings the siblings back
 * on screen, which is exactly when a finished-but-unseen sibling becomes seen.
 */
export function toggleZoomPane(sessionId: string): void {
  const store = useSessionStore.getState();
  if (store.activeId !== sessionId) store.setActive(sessionId);
  useLayoutStore.getState().toggleZoom(sessionId);
  markVisibleDoneSeen();
  requestAnimationFrame(() => focusActiveTerminal());
}

export function toggleZoomActive(): void {
  const { activeId } = useSessionStore.getState();
  if (activeId) toggleZoomPane(activeId);
}

/** Nudge the active pane's nearest matching split by one keyboard step. */
export function resizeActivePane(dir: NavDir): void {
  const root = activeGroupTree();
  const active = useSessionStore.getState().activeId;
  if (!root || !active) return;
  const target = resizeTarget(root, active, dir);
  if (target) {
    useLayoutStore.getState().setRatio(target.splitId, target.ratio);
  }
}

/**
 * 這個 session 現在按下「接續」會送出什麼指令；null = 沒有可接續的對話。
 * 衍生而非儲存，條件三個都要成立：
 * - 有 agent（純 shell 沒有對話可接）。
 * - agent 目前沒在跑，PTY 也還活著 —— 對忙碌中的 agent 送指令只是把文字塞進
 *   它的輸入框，對死掉的 PTY 送則什麼都不會發生。
 * - profile 加上記下來的 agent session id 能組出一條指令（resolveResumePlan）。
 */
export function resumePlanForSession(sess: Session | undefined): ResumePlan | null {
  if (!sess?.agentId || sess.kind === "acp" || sess.status === "exited" || isBusyState(sess.agentState)) {
    return null;
  }
  return resolveResumePlan(
    getProfile(sess.agentId),
    sess.agentSessionIds,
    sess.launchCommand,
    (agentSessionId) => isResumeFailed(sess.id, agentSessionId),
  );
}

/**
 * 把 resume 指令寫進**現有** PTY（沿用 respondActiveApproval 的 ptyWrite 慣例）。
 * 刻意不改活著的 session 的 launchCommand —— 它在 Terminal 主 effect 的 deps 裡，
 * 改它等於 teardown + ptyKill + 重開一條 PTY。
 */
export function resumeSessionAgent(sessionId: string): void {
  const { sessions, activeId } = useSessionStore.getState();
  const sess = sessions.find((s) => s.id === sessionId);
  const plan = resumePlanForSession(sess);
  if (!sess || !plan) return;
  // 工作目錄不在了 → 一個字都不寫進 PTY。接續是**以目錄為 scope** 的：在錯的
  // 目錄執行等於指向錯的 repo，而 Terminal 在 cwd 消失時會退回家目錄 —— 那裡
  // 要嘛找不到對話，要嘛（更糟）接到家目錄下另一段無關的對話。
  // dirExists 是 fail-open：只有「探測過且確認不在」才阻擋，未知不擋。
  if (sess.cwd && useFolderStatusStore.getState().missing[sess.cwd] === true) {
    reportResumeFailure(sess, t("terminal.launchSkipped", { command: plan.command }), {
      sessions,
      activeId,
    });
    return;
  }
  markResumeAttempt(sess.id, plan.agentSessionId, Date.now());
  void ptyWrite(sess.id, `${plan.command}\r`);
}

/** 作用中 session 有沒有可接續的對話（命令面板 / Ctrl+A R 的 enabled）。 */
export function canResumeActiveAgent(): boolean {
  const { sessions, activeId } = useSessionStore.getState();
  return resumePlanForSession(sessions.find((s) => s.id === activeId)) !== null;
}

export function resumeActiveAgent(): void {
  const { activeId } = useSessionStore.getState();
  if (activeId) resumeSessionAgent(activeId);
}

/** screen-style C-a a / C-a C-a: write a literal Ctrl+A (0x01) to the active PTY. */
export function sendPrefixLiteral(): void {
  const { activeId, sessions } = useSessionStore.getState();
  // 焦點在 ACP 終端機抽屜裡：抽屜是一般終端機，字面 Ctrl+A 送進它的 shell。
  if (activeId && sendPrefixLiteralToDrawer(activeId)) return;
  if (activeId && sessions.find((session) => session.id === activeId)?.kind !== "acp") {
    void ptyWrite(activeId, "\x01");
  }
}
