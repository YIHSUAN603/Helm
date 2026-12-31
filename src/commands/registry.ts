// Central command registry: the single dispatch point for global hotkeys,
// the command palette, and the native menu (app://shortcut events).
// To add a keyboard-reachable action: add a Command here and, if it needs a
// hotkey, a PrefixBinding in prefix.ts (Ctrl+A sequences; plus a menu item
// in lib.rs when useful). Direct bindings in keymap.ts are reserved for the
// few shortcuts that must work without the prefix.
import { focusedWorkspaceId, useSessionStore } from "../store/sessions";
import { groupTreeOf, useLayoutStore } from "../store/layout";
import { useUiStore } from "../store/ui";
import { useBriefStore } from "../store/briefs";
import { useThemeStore } from "../store/theme";
import { useCompanionStore } from "../store/companion";
import { isUnlocked } from "../companion/progress";
import { collectSessionIds } from "../store/layoutTree";
import { pendingApprovalsInWorkspace } from "../store/workspaceGroups";
import { listLaunchers } from "../agents/registry";
import { cycleFocusRegion, focusActiveTerminal, focusRegion, recoverLostFocus } from "../focus/focusUtils";
import { dispatchGitPanelCommand, type GitPanelCommand } from "../components/ChangedFilesPanel/gitPanelBus";
import { useLanguageStore } from "../store/language";
import { t } from "../i18n";
import {
  ACP_DRAWER_COMMAND_ID,
  ACP_TIMELINE_COMMAND_ID,
  COPY_MODE_COMMAND_ID,
  LAZYGIT_COMMAND_ID,
  REVIEW_COMMAND_ID,
} from "./prefix";
import { activeIsAcp, toggleActiveAcpDrawer } from "./acpDrawer";
import { isAcpAutoApprove, useAcpAutoApprove } from "../store/acpAutoApprove";
import { autoApproveBlock } from "../phone/access";
import { exportAcpConversation } from "./acpExport";
import { focusAcpSearch } from "../components/AcpView/AcpSearch";
import { openTrafficViewer } from "../acp/traffic";
import { toggleWorktreeLazyGit } from "./workspaceFolder";
import { toggleReview } from "./review";
import {
  activateNextAttention,
  activateSession,
  canResumeActiveAgent,
  cycleSession,
  focusPane,
  focusSidebar,
  hasOtherAttention,
  newSession,
  newWorkspace,
  renameActiveSession,
  requestCloseActivePane,
  resizeActivePane,
  respondActiveApproval,
  respondAllApprovals,
  resumeActiveAgent,
  sendPrefixLiteral,
  splitActivePane,
  switchToSessionIndex,
  toggleZoomActive,
} from "./actions";
import type { Command } from "./types";

function hasActive(): boolean {
  return useSessionStore.getState().activeId !== null;
}

/** active session 是 ACP 窗格時回傳它的 id，否則 null。 */
function activeAcpId(): string | null {
  const { sessions, activeId } = useSessionStore.getState();
  return sessions.find((s) => s.id === activeId)?.kind === "acp" ? activeId : null;
}

function activeHasApproval(): boolean {
  const { sessions, activeId } = useSessionStore.getState();
  return Boolean(sessions.find((s) => s.id === activeId)?.pendingApproval);
}

// Scoped to the focused workspace, matching respondAllApprovals' semantics.
function anyApproval(): boolean {
  const state = useSessionStore.getState();
  return pendingApprovalsInWorkspace(state.sessions, focusedWorkspaceId(state)).length > 0;
}

/** Leaves in the active session's split group (0 when ungrouped). */
function activeGroupLeafCount(): number {
  const { activeId } = useSessionStore.getState();
  return collectSessionIds(groupTreeOf(useLayoutStore.getState().trees, activeId))
    .length;
}

function activeIsGrouped(): boolean {
  return activeGroupLeafCount() >= 2;
}

const PANE_DIRS = [
  ["left", "command.dirLeft"],
  ["right", "command.dirRight"],
  ["up", "command.dirUp"],
  ["down", "command.dirDown"],
] as const;

const RESIZE_TITLE_KEYS = {
  left: "command.resizeLeft",
  right: "command.resizeRight",
  up: "command.resizeUp",
  down: "command.resizeDown",
} as const;

/**
 * Ctrl+A f: closed → open and focus the panel; open but focus elsewhere →
 * focus it; focus already inside the panel → close it and return to the
 * terminal. The panel mounts after the store flips, so focus waits a frame.
 */
function toggleFilesPanel(): void {
  const ui = useUiStore.getState();
  if (!ui.filesOpen) {
    ui.setFilesOpen(true);
    requestAnimationFrame(() => focusRegion("files"));
    return;
  }
  const inPanel = Boolean(document.activeElement?.closest('[data-focus-region="files"]'));
  if (!inPanel) {
    focusRegion("files");
    return;
  }
  ui.setFilesOpen(false);
  focusActiveTerminal();
}

/** Ctrl+A h，與 Ctrl+A f 相同的三段：展開並聚焦 → 聚焦 → 收合並回終端機。 */
function toggleApprovalPanel(): void {
  const ui = useUiStore.getState();
  const inPanel = Boolean(document.activeElement?.closest('[data-focus-region="approvals"]'));
  if (ui.approvalCollapsed || !inPanel) {
    if (ui.approvalCollapsed) ui.toggleApprovalCollapsed();
    requestAnimationFrame(() => focusRegion("approvals"));
    return;
  }
  ui.toggleApprovalCollapsed();
  focusActiveTerminal();
}

/** Git panel commands: open the panel if needed, then hand the command over. */
function gitCommands(): Command[] {
  const git = (
    id: string,
    title: string,
    command: GitPanelCommand,
    keywords: string,
  ): Command => ({
    id,
    title,
    category: t("category.git"),
    keywords,
    run: () => {
      useUiStore.getState().setFilesOpen(true);
      dispatchGitPanelCommand(command);
    },
  });
  return [
    git("git:refresh", t("command.gitRefresh"), "refresh", "git status refresh reload 重新整理"),
    git("git:focus-commit", t("command.gitFocusCommit"), "focus-commit", "git commit message 提交 訊息"),
    git("git:commit", t("command.gitCommit"), "commit", "git commit submit 提交"),
    git("git:pull", t("command.gitPull"), "pull", "git pull fetch update 拉取 更新"),
    git("git:push", t("command.gitPush"), "push", "git push upload publish 推送 發佈"),
    git("git:focus-worktree", t("command.gitFocusWorktree"), "focus-worktree", "git worktree 選擇"),
    git("git:focus-branch", t("command.gitFocusBranch"), "focus-branch", "git branch 分支 選擇"),
    git("git:switch-branch", t("command.gitSwitchBranch"), "switch-branch", "git branch switch checkout 切換 分支"),
    git("git:open-worktree", t("command.gitOpenWorktree"), "open-worktree", "git worktree open 開啟"),
    {
      id: LAZYGIT_COMMAND_ID,
      title: t("command.gitOpenLazyGit"),
      category: t("category.git"),
      keywords: "lazygit git worktree popup open 開啟",
      run: toggleWorktreeLazyGit,
    },
  ];
}

function layoutCommands(): Command[] {
  const nav: Command[] = PANE_DIRS.map(([dir, dirKey]) => ({
    id: `layout:focus-${dir}`,
    title: t("command.focusPane", { dir: t(dirKey) }),
    category: t("category.layout"),
    keywords: "focus pane",
    // Left stays enabled when ungrouped: at the left edge it overflows
    // into the sidebar (see focusPane).
    enabled: dir === "left" ? hasActive : activeIsGrouped,
    run: () => focusPane(dir),
  }));
  const resize: Command[] = PANE_DIRS.map(([dir]) => ({
    id: `layout:resize-${dir}`,
    title: t(RESIZE_TITLE_KEYS[dir]),
    category: t("category.layout"),
    keywords: "resize pane",
    enabled: activeIsGrouped,
    run: () => resizeActivePane(dir),
  }));
  return [...nav, ...resize];
}

function numberedSwitchCommands(): Command[] {
  return Array.from({ length: 9 }, (_, i) => ({
    id: `session:switch-${i + 1}`,
    title: t("command.switchToIndex", { n: i + 1 }),
    category: t("category.session"),
    hidden: true,
    enabled: () => useSessionStore.getState().sessions.length > i,
    run: () => switchToSessionIndex(i),
  }));
}

function staticCommands(): Command[] {
  return [
    {
      id: "palette:open",
      title: t("command.paletteOpen"),
      category: t("category.view"),
      keywords: "command palette",
      run: () => {
        const ui = useUiStore.getState();
        ui.setPaletteOpen(!ui.paletteOpen);
      },
    },
    {
      id: "layout:split-right",
      title: t("command.splitRight"),
      category: t("category.layout"),
      keywords: "split right",
      enabled: hasActive,
      run: () => splitActivePane("row"),
    },
    {
      id: "layout:split-down",
      title: t("command.splitDown"),
      category: t("category.layout"),
      keywords: "split down",
      enabled: hasActive,
      run: () => splitActivePane("column"),
    },
    {
      id: "layout:close-pane",
      title: t("command.closePane"),
      category: t("category.layout"),
      keywords: "close pane",
      enabled: hasActive,
      run: requestCloseActivePane,
    },
    {
      id: "layout:focus-next-pane",
      title: t("command.focusNextPane"),
      category: t("category.layout"),
      keywords: "next pane",
      enabled: activeIsGrouped,
      run: () => focusPane("next"),
    },
    {
      id: "layout:toggle-zoom",
      title: t("command.toggleZoom"),
      category: t("category.layout"),
      keywords: "zoom maximize pane fullscreen",
      enabled: activeIsGrouped,
      run: toggleZoomActive,
    },
    ...layoutCommands(),
    {
      id: "session:new",
      title: t("command.newSession"),
      category: t("category.session"),
      keywords: "new session shell",
      run: () => newSession(),
    },
    {
      id: "session:new-worktree",
      title: t("command.newWorktreeSession"),
      category: t("category.session"),
      keywords: "new session git worktree branch parallel 平行 分支",
      run: () => useUiStore.getState().setWorktreeWorkspaceId(focusedWorkspaceId(useSessionStore.getState())),
    },
    {
      id: "session:phone-access",
      title: t("command.phoneAccess"),
      category: t("category.session"),
      keywords: "phone telegram mobile remote 手機 權限",
      enabled: hasActive,
      run: () => useUiStore.getState().setPhoneAccessSessionId(useSessionStore.getState().activeId),
    },
    {
      id: "session:next",
      title: t("command.nextSession"),
      category: t("category.session"),
      keywords: "next session",
      enabled: () => useSessionStore.getState().sessions.length >= 2,
      run: () => cycleSession(1),
    },
    {
      id: "session:prev",
      title: t("command.prevSession"),
      category: t("category.session"),
      keywords: "previous session",
      enabled: () => useSessionStore.getState().sessions.length >= 2,
      run: () => cycleSession(-1),
    },
    {
      id: "session:next-attention",
      title: t("command.nextAttention"),
      category: t("category.session"),
      keywords: "attention waiting approval question error done jump 待處理 等待 審批 跳轉",
      enabled: hasOtherAttention,
      run: activateNextAttention,
    },
    {
      id: ACP_TIMELINE_COMMAND_ID,
      title: t("command.acpTimeline"),
      category: t("category.session"),
      keywords: "acp timeline jump message history prompt 時間軸 跳轉 訊息",
      enabled: () => activeAcpId() !== null,
      run: () => {
        const id = activeAcpId();
        if (id) useUiStore.getState().setTimelineSessionId(id);
      },
    },
    {
      // agent 不支援或尚未啟動時照樣開啟：由對話框說明原因（面板會直接隱藏停用的命令）。
      id: "acp:history",
      title: t("command.acpHistory"),
      category: t("category.session"),
      keywords: "acp history conversations resume load continue previous 歷史 對話 接續 繼續",
      enabled: () => activeAcpId() !== null,
      run: () => {
        const id = activeAcpId();
        if (id) useUiStore.getState().setHistorySessionId(id);
      },
    },
    {
      // 只有命令面板入口，沒有快捷鍵，也不開放給 helm-ctl：agent 不能透過 Helm 讓自己免審批。
      id: "acp:toggle-auto-approve",
      title: t("command.toggleAcpAutoApprove"),
      category: t("category.approval"),
      keywords: "acp auto approve allow once yolo 自動核准 免審批",
      enabled: () => {
        const id = activeAcpId();
        // 已開啟時一律可關閉；「對話」中不可開啟。
        return id !== null && (isAcpAutoApprove(id)
          || !autoApproveBlock(useSessionStore.getState().sessions.find((s) => s.id === id)));
      },
      run: () => {
        const id = activeAcpId();
        if (id) useAcpAutoApprove.getState().toggle(id);
      },
    },
    {
      id: "acp:export-markdown",
      title: t("command.acpExport"),
      category: t("category.session"),
      keywords: "acp export markdown save conversation 匯出 對話 存檔",
      enabled: () => activeAcpId() !== null,
      run: () => {
        const id = activeAcpId();
        if (id) void exportAcpConversation(id);
      },
    },
    {
      id: "acp:traffic-log",
      title: t("command.acpTrafficLog"),
      category: t("category.session"),
      keywords: "acp traffic json-rpc debug log 流量 記錄 除錯",
      enabled: () => activeAcpId() !== null,
      run: () => {
        const id = activeAcpId();
        if (id) openTrafficViewer(id);
      },
    },
    {
      id: "session:rename-active",
      title: t("command.renameSession"),
      category: t("category.session"),
      keywords: "rename session title name",
      enabled: hasActive,
      run: renameActiveSession,
    },
    {
      id: "agent:resume",
      title: t("command.resumeAgent"),
      category: t("category.session"),
      keywords: "resume continue agent conversation claude",
      enabled: canResumeActiveAgent,
      run: resumeActiveAgent,
    },
    ...numberedSwitchCommands(),
    {
      id: "workspace:new",
      title: t("command.newWorkspace"),
      category: t("category.session"),
      keywords: "new workspace group",
      run: () => {
        newWorkspace();
      },
    },
    {
      id: "view:toggle-files",
      title: t("command.toggleFiles"),
      category: t("category.view"),
      keywords: "changed files panel git",
      run: toggleFilesPanel,
    },
    {
      id: REVIEW_COMMAND_ID,
      title: t("command.reviewChanges"),
      category: t("category.view"),
      keywords: "review diff changes files tree commit main 審閱 變更 差異",
      run: toggleReview,
    },
    {
      id: ACP_DRAWER_COMMAND_ID,
      title: t("command.toggleAcpDrawer"),
      category: t("category.view"),
      keywords: "acp terminal drawer shell panel 終端機 抽屜",
      enabled: activeIsAcp,
      run: toggleActiveAcpDrawer,
    },
    ...gitCommands(),
    {
      id: "view:toggle-notifications",
      title: t("command.toggleNotifications"),
      category: t("category.view"),
      keywords: "notifications alerts bell center",
      run: () => useUiStore.getState().toggleNotifications(),
    },
    {
      id: "view:toggle-brief",
      title: t("command.toggleBrief"),
      category: t("category.view"),
      keywords: "brief reminder card goal summary what doing memo",
      run: () => {
        const brief = useBriefStore.getState();
        const activeId = useSessionStore.getState().activeId;
        if (brief.open || !activeId) brief.close();
        else brief.show({ sessionId: activeId });
      },
    },
    {
      id: "view:toggle-approval",
      title: t("command.toggleApproval"),
      category: t("category.view"),
      keywords: "approval pending panel focus collapse hide",
      enabled: anyApproval,
      run: toggleApprovalPanel,
    },
    {
      id: "view:toggle-sidebar",
      title: t("command.toggleSidebar"),
      category: t("category.view"),
      keywords: "sidebar sessions hide show",
      run: () => useUiStore.getState().toggleSidebar(),
    },
    {
      id: "theme:toggle",
      title: t("command.toggleTheme"),
      category: t("category.view"),
      keywords: "toggle theme dark light",
      run: () => useThemeStore.getState().toggle(),
    },
    {
      id: "settings:open",
      title: t("command.openSettings"),
      category: t("category.view"),
      keywords: "settings preferences font theme cursor shell",
      run: () => {
        const ui = useUiStore.getState();
        ui.setSettingsOpen(!ui.settingsOpen);
      },
    },
    {
      // 彩蛋：解鎖前 enabled 為 false，命令面板裡完全看不到。
      id: "companion:toggle",
      title: t("command.companionToggle"),
      category: t("category.view"),
      keywords: "companion pet seagull easter egg",
      enabled: () => {
        const data = useCompanionStore.getState().data;
        return !!data && isUnlocked(data);
      },
      run: () => {
        const { data, setEnabled } = useCompanionStore.getState();
        if (data) setEnabled(!data.enabled);
      },
    },
    {
      id: "terminal:search",
      title: t("command.terminalSearch"),
      category: t("category.view"),
      keywords: "search find buffer scrollback text acp conversation 搜尋 尋找 對話",
      enabled: hasActive,
      run: () => {
        const activeId = useSessionStore.getState().activeId;
        if (!activeId) return;
        useUiStore.getState().setSearchSessionId(activeId);
        // ACP 搜尋列已開啟時把焦點帶回去（終端機的搜尋列沒有這個元素）。
        focusAcpSearch(document.querySelector('.pane[data-active="true"]'));
      },
    },
    {
      id: COPY_MODE_COMMAND_ID,
      title: t("command.copyMode"),
      category: t("category.view"),
      keywords: "copy mode select text scrollback keyboard link transcript 複製 選取 捲動 連結",
      enabled: hasActive,
      run: () => {
        const { activeId } = useSessionStore.getState();
        if (activeAcpId()) {
          // ACP 沒有終端機格線：改為聚焦對話紀錄（j/k 捲動、Tab 走到複製等按鈕）。
          document.querySelector<HTMLElement>('.pane[data-active="true"] .acp-transcript')?.focus();
        } else useUiStore.getState().setCopyModeSessionId(activeId);
      },
    },
    {
      id: "approval:approve-active",
      title: t("command.approveActive"),
      category: t("category.approval"),
      keywords: "approve",
      enabled: activeHasApproval,
      run: () => respondActiveApproval(true),
    },
    {
      id: "approval:reject-active",
      title: t("command.rejectActive"),
      category: t("category.approval"),
      keywords: "reject",
      enabled: activeHasApproval,
      run: () => respondActiveApproval(false),
    },
    {
      id: "approval:approve-all",
      title: t("command.approveAll"),
      category: t("category.approval"),
      keywords: "approve all",
      enabled: anyApproval,
      run: () => respondAllApprovals(true),
    },
    {
      id: "approval:reject-all",
      title: t("command.rejectAll"),
      category: t("category.approval"),
      keywords: "reject all",
      enabled: anyApproval,
      run: () => respondAllApprovals(false),
    },
    {
      id: "focus:cycle-region",
      title: t("command.cycleFocusRegion"),
      category: t("category.view"),
      keywords: "cycle focus region",
      run: () => cycleFocusRegion(1),
    },
    {
      id: "focus:cycle-region-back",
      title: t("command.cycleFocusRegionBack"),
      category: t("category.view"),
      keywords: "cycle focus region back",
      hidden: true,
      run: () => cycleFocusRegion(-1),
    },
    {
      id: "focus:terminal",
      title: t("command.focusTerminal"),
      category: t("category.view"),
      keywords: "focus terminal",
      run: focusActiveTerminal,
    },
    {
      id: "focus:sidebar",
      title: t("command.focusSidebar"),
      category: t("category.view"),
      keywords: "focus sidebar sessions list",
      run: focusSidebar,
    },
    {
      id: "help:shortcuts",
      title: t("command.shortcutsHelp"),
      category: t("category.view"),
      keywords: "keyboard shortcuts help keys reference cheatsheet",
      run: () => {
        const ui = useUiStore.getState();
        ui.setShortcutsOpen(!ui.shortcutsOpen);
      },
    },
    {
      // Keyboard-only escape hatch (C-a a): meaningless as a mouse action.
      id: "terminal:send-prefix",
      title: t("command.sendCtrlA"),
      category: t("category.view"),
      hidden: true,
      enabled: hasActive,
      run: sendPrefixLiteral,
    },
  ];
}

const AGENT_LAUNCH_COMMANDS = [
  { profileId: "codex", label: "Codex", id: "agent:launch-codex", titleKey: "command.launchCodex" },
  { profileId: "claude-code", label: "Claude Code", id: "agent:launch-claude", titleKey: "command.launchClaude" },
] as const;

/** Commands rebuilt from live sessions / launchers. */
function dynamicCommands(): Command[] {
  const cmds: Command[] = [];
  for (const s of useSessionStore.getState().sessions) {
    cmds.push({
      id: `session:switch:${s.id}`,
      title: t("command.switchToSession", { title: s.title }),
      category: t("category.session"),
      keywords: s.agentLabel ?? "switch",
      run: () => activateSession(s.id),
    });
  }
  const launchCommands = new Map<number, (typeof AGENT_LAUNCH_COMMANDS)[number]>();
  const launchers = listLaunchers();
  for (const command of AGENT_LAUNCH_COMMANDS) {
    const index = launchers.findIndex((l) => l.profileId === command.profileId && l.label === command.label);
    if (index >= 0) launchCommands.set(index, command);
  }
  launchers.forEach((l, i) => {
    const command = launchCommands.get(i);
    cmds.push({
      id: command?.id ?? `session:new:${i}`,
      title: command ? t(command.titleKey) : t("command.newSessionWith", { label: l.label }),
      category: t("category.session"),
      keywords: "new session",
      run: () => newSession(l),
    });
    cmds.push({
      id: `layout:split-right-with:${i}`,
      title: t("command.splitRightWith", { label: l.label }),
      category: t("category.layout"),
      keywords: "split right",
      enabled: hasActive,
      run: () => splitActivePane("row", l),
    });
    cmds.push({
      id: `layout:split-down-with:${i}`,
      title: t("command.splitDownWith", { label: l.label }),
      category: t("category.layout"),
      keywords: "split down",
      enabled: hasActive,
      run: () => splitActivePane("column", l),
    });
  });
  return cmds;
}

// Static commands are pure closures over module functions; only their titles
// vary (with the language), so cache per language. runCommand sits on every
// hotkey/menu dispatch and must not rebuild the whole list each time.
let staticCache: { language: string; commands: Command[] } | null = null;

function cachedStaticCommands(): Command[] {
  const language = useLanguageStore.getState().name;
  if (staticCache?.language !== language) {
    staticCache = { language, commands: staticCommands() };
  }
  return staticCache.commands;
}

export function listCommands(): Command[] {
  return [...cachedStaticCommands(), ...dynamicCommands()];
}

/** Run a command by id; silently ignores unknown or disabled commands. */
export function runCommand(id: string): void {
  // 靜態表命中就不建動態清單。
  const cmd =
    cachedStaticCommands().find((c) => c.id === id) ??
    dynamicCommands().find((c) => c.id === id);
  if (!cmd || cmd.enabled?.() === false) return;
  cmd.run();
  // 指令可能讓焦點所在的元素消失（收合側欄、以同一個快捷鍵關閉對話框）。
  recoverLostFocus();
}
