// 應用層 UI 狀態（面板開關）。
import { create } from "zustand";
import type { ChangedFile } from "../agents/extract";
import type { GitChangedFile } from "../ipc/git";

/** Which changed file the diff viewer is showing. */
export type DiffTarget =
  | (ChangedFile & { sessionId: string; repoRoot?: never; repoFiles?: never; focusOrigin?: HTMLElement })
  | (GitChangedFile & {
      repoRoot: string;
      repoFiles: GitChangedFile[];
      sessionId?: never;
      focusOrigin?: never;
      source?: never;
      scope?: "staged" | "unstaged";
      /** Scope of the panel section `repoFiles` came from; differs from
       *  `scope` once the file is staged/unstaged from the diff itself, and
       *  [ / ] must keep opening siblings against their own section's base. */
      listScope?: "staged" | "unstaged";
    });

export type SidebarPendingAction =
  | { kind: "close-session"; id: string }
  | { kind: "delete-workspace"; id: string };

/** 多檔審閱檢視的對象；開啟當下快照，之後不跟著 active session 變動。 */
export interface ReviewTarget {
  id: string;
  /** 開啟時的 active session（ACP session 才有「上一輪」範圍）。 */
  sessionId?: string;
  /** 用來找 repo 的目錄（session cwd 或 Git 面板選取的 worktree）。 */
  baseDir?: string;
  focusOrigin?: HTMLElement;
}

export interface LazyGitTarget {
  id: string;
  workspaceId: string;
  path?: string;
  focusOrigin?: HTMLElement;
}

interface UiState {
  filesOpen: boolean;
  /** Diff overlay target; null when closed. Deliberately independent of
   *  filesOpen — closing the list must not throw away the diff. */
  diffTarget: DiffTarget | null;
  lazyGitTarget: LazyGitTarget | null;
  reviewTarget: ReviewTarget | null;
  notificationsOpen: boolean;
  paletteOpen: boolean;
  settingsOpen: boolean;
  /** 開設定時要直接切到的分頁（例如 Companion 的航海日誌）；開啟後即清空。 */
  settingsInitialTab: string | null;
  shortcutsOpen: boolean;
  // 隱藏左側 session 側欄（釋放終端寬度）；預設顯示（false）。
  sidebarHidden: boolean;
  // 收合審批面板為窄 bar（避免蓋住終端機底部輸入）；預設展開（false）。
  // in-memory 且刻意持續：面板因 pending 清空而 unmount 後旗標仍保留，
  // 下次 pending 回來沿用上次選擇，才不會每次新問題又彈開擋住文字。
  approvalCollapsed: boolean;
  // 剛用工具列「新增 Workspace」建立、待側欄立即進入命名的 workspace id。
  renamingWorkspaceId: string | null;
  // 側欄正在改名的 session id。與上者互斥：同時開兩個編輯框沒有意義。
  renamingSessionId: string | null;
  /** Destructive sidebar action awaiting inline Enter/Escape confirmation. */
  sidebarPendingAction: SidebarPendingAction | null;
  /** 正在等待確認關閉的 pane（Ctrl+A x）；null = 沒有。 */
  closeConfirmId: string | null;
  /** 正在以鍵盤選取文字（複製模式）的 session；null = 沒有。 */
  copyModeSessionId: string | null;
  /** Workspace whose startup-recipe dialog is open; null when closed.
   *  Modal, so at most one — same shape as the rename ids above. */
  recipeWorkspaceId: string | null;
  /** 手機權限對話框的目標 session；null = 關閉。 */
  phoneAccessSessionId: string | null;
  /** 「在新的 git worktree 中開啟」對話框的目標 workspace；null = 關閉。 */
  worktreeWorkspaceId: string | null;
  /** 開啟者指定的 repo 目錄（Git 面板選中的 worktree）；沒有時由對話框自己找。 */
  worktreeDialogBaseDir?: string;
  /** Session whose pane is showing the find bar; null when no pane is searching.
   *  Per-pane rather than global: the bar searches only its own terminal. */
  searchSessionId: string | null;
  /** 時間軸（跳到送過的訊息）要列出的 ACP session；null = 關閉。 */
  timelineSessionId: string | null;
  /** 歷史對話清單的來源 ACP session（用它的連線列出對話）；null = 關閉。 */
  historySessionId: string | null;
  /** 時間軸選中的訊息：AcpView 看到新的 seq 就捲過去並短暫高亮。 */
  acpJump: { sessionId: string; index: number; seq: number } | null;
  toggleFiles: () => void;
  setFilesOpen: (v: boolean) => void;
  toggleSidebar: () => void;
  setSidebarHidden: (v: boolean) => void;
  toggleApprovalCollapsed: () => void;
  toggleNotifications: () => void;
  setNotificationsOpen: (v: boolean) => void;
  setPaletteOpen: (v: boolean) => void;
  setSettingsOpen: (v: boolean) => void;
  openSettingsTab: (tab: string) => void;
  setShortcutsOpen: (v: boolean) => void;
  setRenamingWorkspaceId: (id: string | null) => void;
  setRenamingSessionId: (id: string | null) => void;
  setSidebarPendingAction: (action: SidebarPendingAction | null) => void;
  setCloseConfirmId: (id: string | null) => void;
  setCopyModeSessionId: (id: string | null) => void;
  setRecipeWorkspaceId: (id: string | null) => void;
  setSearchSessionId: (id: string | null) => void;
  setPhoneAccessSessionId: (id: string | null) => void;
  setWorktreeWorkspaceId: (id: string | null, baseDir?: string) => void;
  setTimelineSessionId: (id: string | null) => void;
  setHistorySessionId: (id: string | null) => void;
  requestAcpJump: (sessionId: string, index: number) => void;
  openDiff: (target: DiffTarget) => void;
  closeDiff: () => void;
  setLazyGitTarget: (target: LazyGitTarget | null) => void;
  setReviewTarget: (target: ReviewTarget | null) => void;
}

export const useUiStore = create<UiState>((set, get) => ({
  filesOpen: false,
  diffTarget: null,
  lazyGitTarget: null,
  reviewTarget: null,
  notificationsOpen: false,
  paletteOpen: false,
  settingsOpen: false,
  settingsInitialTab: null,
  shortcutsOpen: false,
  sidebarHidden: false,
  approvalCollapsed: false,
  renamingWorkspaceId: null,
  renamingSessionId: null,
  sidebarPendingAction: null,
  closeConfirmId: null,
  copyModeSessionId: null,
  recipeWorkspaceId: null,
  phoneAccessSessionId: null,
  searchSessionId: null,
  worktreeWorkspaceId: null,
  timelineSessionId: null,
  historySessionId: null,
  acpJump: null,
  toggleFiles: () => set({ filesOpen: !get().filesOpen }),
  setFilesOpen: (v) => set({ filesOpen: v }),
  toggleSidebar: () => set({ sidebarHidden: !get().sidebarHidden }),
  setSidebarHidden: (v) => set({ sidebarHidden: v }),
  toggleApprovalCollapsed: () => set({ approvalCollapsed: !get().approvalCollapsed }),
  toggleNotifications: () => set({ notificationsOpen: !get().notificationsOpen }),
  setNotificationsOpen: (v) => set({ notificationsOpen: v }),
  setPaletteOpen: (v) => set({ paletteOpen: v }),
  setSettingsOpen: (v) => set({ settingsOpen: v }),
  openSettingsTab: (tab) => set({ settingsOpen: true, settingsInitialTab: tab }),
  setShortcutsOpen: (v) => set({ shortcutsOpen: v }),
  // 兩個改名旗標互斥：開一個就關掉另一個。
  setRenamingWorkspaceId: (id) => set({ renamingWorkspaceId: id, renamingSessionId: null }),
  setRenamingSessionId: (id) => set({ renamingSessionId: id, renamingWorkspaceId: null }),
  setSidebarPendingAction: (action) => set({ sidebarPendingAction: action }),
  setRecipeWorkspaceId: (id) => set({ recipeWorkspaceId: id }),
  setCloseConfirmId: (id) => set({ closeConfirmId: id }),
  setCopyModeSessionId: (id) => set({ copyModeSessionId: id }),
  setSearchSessionId: (id) => set({ searchSessionId: id }),
  setPhoneAccessSessionId: (id) => set({ phoneAccessSessionId: id }),
  setWorktreeWorkspaceId: (id, baseDir) => set({ worktreeWorkspaceId: id, worktreeDialogBaseDir: baseDir }),
  setTimelineSessionId: (id) => set({ timelineSessionId: id }),
  setHistorySessionId: (id) => set({ historySessionId: id }),
  requestAcpJump: (sessionId, index) => set({ acpJump: { sessionId, index, seq: (get().acpJump?.seq ?? 0) + 1 } }),
  openDiff: (target) => set({ diffTarget: target }),
  closeDiff: () => set({ diffTarget: null }),
  setLazyGitTarget: (target) => set({ lazyGitTarget: target }),
  setReviewTarget: (target) => set({ reviewTarget: target }),
}));
