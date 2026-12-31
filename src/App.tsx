import {
  lazy,
  memo,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { Terminal } from "./components/Terminal/Terminal";
import { completeFolderSession, openWorktreeLazyGit, openWorktreeSpace } from "./commands/workspaceFolder";
import { SessionSidebar } from "./components/SessionSidebar/SessionSidebar";
import { ApprovalPanel } from "./components/ApprovalPanel/ApprovalPanel";
import { Toolbar } from "./components/Toolbar/Toolbar";
import { ChangedFilesPanel } from "./components/ChangedFilesPanel/ChangedFilesPanel";
import { WorkspaceChanges } from "./components/ChangedFilesPanel/WorkspaceChanges";
import { NotificationCenter } from "./components/NotificationCenter/NotificationCenter";
import { PaneLabel } from "./components/PaneLabel/PaneLabel";
import { SessionBrief } from "./components/SessionBrief/SessionBrief";
import { SplitResizers } from "./components/SplitLayout/SplitResizers";
import {
  markVisibleDoneSeen,
  notifyPendingPrompt,
  useSessionStore,
  type Session,
} from "./store/sessions";
import {
  clearApprovalSuppress,
  isApprovalSuppressed,
  markApprovalAnswered,
} from "./store/approvalSuppress";
import {
  STREAM_MAX_LINES_PER_CHUNK,
  bumpEmptyScanStreak,
  bumpNonWaitingStreak,
  clearEndedAgent,
  clearHookWaiting,
  clearProgramStatus,
  clearScanState,
  consumeLines,
  getEndedAgent,
  getProgramStatus,
  getTitleSignal,
  hasHookWaiting,
  isHookWaitingFresh,
  isToolHeld,
  markAgentEnded,
  markHookWaiting,
  markToolSeen,
  resetEmptyScanStreak,
  resetNonWaitingStreak,
  setProgramStatus,
  setTitleSignal,
} from "./store/scanState";
import { clearStaleBusy, markPtyOutput } from "./store/staleBusy";
import { startStaleBusyWatchdog } from "./store/staleBusyWatch";
import { flushCompanion, startCompanionPersistence } from "./store/companion";
import { startCompanionWatch } from "./store/companionWatch";
import { startBriefWatch } from "./store/briefWatch";
import { useBriefStore } from "./store/briefs";
import { clearResumeState, consumeResumeFailure } from "./store/resumeState";
import {
  flushSnapshot,
  restoreFromSnapshot,
  startSessionPersistence,
} from "./store/sessionSnapshot";
import { flushScrollback, startScrollbackPersistence } from "./components/Terminal/scrollback";
import { focusActiveTerminal, modalAllows, openModal, recoverLostFocus } from "./focus/focusUtils";
import { loadJournalEntries } from "./store/eventJournal";
import { useNotificationsStore } from "./store/notifications";
import { consumePromptSelection } from "./store/promptNotifications";
import { clearNotifyDedupe } from "./store/notificationRouter";
import { routeAlert } from "./store/alertRoute";
import { customCssVars, useThemeStore } from "./store/theme";
import { useSettingsStore } from "./store/settings";
import { groupTreeOf, useLayoutStore } from "./store/layout";
import { computeLayout, type RectPct } from "./store/layoutTree";
import { useUiStore } from "./store/ui";
import { useFolderStatusStore } from "./store/folderStatus";
import { matchBinding } from "./commands/keymap";
import { isTextEntryElement } from "./commands/keyTarget";
import { AcpView } from "./components/AcpView/AcpView";
import { AcpDrawer } from "./components/AcpDrawer/AcpDrawer";
import { chooseAcpPermission } from "./acp/runtime";
import { isModifierKey, isPrefixKey, LAZYGIT_COMMAND_ID, resolvePrefixInput } from "./commands/prefix";
import { usePrefixStore } from "./store/prefix";
import { WhichKey } from "./components/WhichKey/WhichKey";
import { runCommand } from "./commands/registry";
import { isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { onFileDrop } from "./ipc/fileDrop";
import { dispatchAcpDrop } from "./acp/dropBus";
import { buildDropInput } from "./components/Terminal/fileDrop";
import { resolveDropTarget, toAreaPoint, type DropCandidate } from "./components/Terminal/dropTarget";
import { ptyWrite } from "./ipc/pty";
import { listenNotificationSelection } from "./ipc/notify";
import { readImageDataUrl } from "./ipc/background";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { activateSession, newSession, openFolderSession } from "./commands/actions";
import { getLaunchFolder, onOpenFolder } from "./ipc/launch";
import { setMenuLanguage } from "./ipc/menu";
import { checkForUpdate } from "./ipc/update";
import { useUpdateStore } from "./store/update";
import { useLanguageStore } from "./store/language";
import {
  initRegistry,
  detectNotifyProfile,
  detectProfile,
  detectProgramStatusProfile,
  getProfile,
} from "./agents/registry";
import {
  deriveProgramSignal,
  matchesProgram,
  programScanSignal,
  idleStatus,
  programScanVerdict,
} from "./agents/programStatus";
import type { ProgramStatus } from "./components/Terminal/osc7501";
import { shouldAdoptAgent, type AgentSignalSource } from "./agents/agentSwitch";
import type { AgentProfile } from "./agents/types";
import { approvalDetailsFor, deriveNotifySignal, deriveState, deriveTitleSignal, stripAnsi } from "./agents/engine";
import {
  extractAgentIdentity,
  hookOperation,
  normalizeHookPayload,
  profileIdForSource,
} from "./agents/hookEvents";
import { listenAgentHook } from "./ipc/hooks";
import { completePhoneOperation, refreshPhonePrompt, startPhoneBridge } from "./phone/bridge";
import { rememberOperation } from "./phone/operations";
import { startPhoneStatus } from "./phone/status";
import { startCtlBridge } from "./ctl/handler";
import { closesOnExit } from "./ctl/lineage";
import { recordExitCode, spawnedByOf } from "./ctl/runtime";
import { extractFilesFromText, extractFromLine, extractUsageFromText } from "./agents/extract";
import { useT } from "./i18n";
import "./App.css";

// 只在整個 app 生命週期做一次啟動流程。
let bootstrapped = false;

let closingWindow: Promise<void> | undefined;

/** flush 的上限。寫檔卡住不該讓使用者關不掉 app。 */
const CLOSE_FLUSH_TIMEOUT_MS = 2_000;

/**
 * 關窗前把快照寫出去。用 destroy() 而非 close()，否則這個 handler 會再觸發一次。
 * 原生 Quit 選單也會要求關閉視窗。強制結束或崩潰時則使用最近一次成功寫入的快照。
 *
 * **這個 handler 的每一條路徑都必須走到 destroy()**：Rust 端只要看到視窗有
 * `tauri://close-requested` 的 JS listener 就無條件攔下關窗（tauri
 * `manager/window.rs` 的 `has_js_listener` → `prevent_close`，跟我們有沒有
 * preventDefault 無關），所以任何提早 return 或未接的 rejection 都不是「這次沒
 * flush」而是「視窗從此關不掉」。flush 因此包在 catch + timeout 裡，重複的關窗
 * 請求共用同一輪 flush 和 destroy。
 *
 * destroy() 另外需要 capability `core:window:allow-destroy`（不在
 * `core:window:default` 裡）—— 少了它就是上述死結，見 capabilities/default.json。
 *
 * getCurrentWindow() 在沒有 Tauri runtime 時是**同步 throw**（讀不到
 * __TAURI_INTERNALS__），不是回一個會 reject 的 promise —— 所以必須 try/catch。
 * 少了它，瀏覽器 `npm run dev` 的 bootstrap 會在這裡中斷，連 session 都開不出來。
 * 同理它排在 bootstrap 的最後：這條路徑再出什麼意外都不該擋到建立 session。
 */
function installCloseFlush(): void {
  try {
    const win = getCurrentWindow();
    void win
      .onCloseRequested(async (e) => {
        e.preventDefault();
        closingWindow ??= (async () => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              Promise.allSettled([flushSnapshot(), flushScrollback(), flushCompanion()]),
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, CLOSE_FLUSH_TIMEOUT_MS);
              }),
            ]);
            await win.destroy();
          } catch (err) {
            console.error("[helm] window.destroy() failed; window cannot close:", err);
          } finally {
            clearTimeout(timer);
            closingWindow = undefined;
          }
        })();
        await closingWindow;
      })
      .catch(() => {});
  } catch {
    /* 沒有 Tauri runtime（瀏覽器 dev / Playwright）：沒有視窗可以掛 handler。 */
  }
}

// 啟動時檢查更新；找到新版本只記錄下來提示使用者決定，不自動下載安裝。
async function checkForUpdateOnStartup(): Promise<void> {
  const { setPhase, setAvailable } = useUpdateStore.getState();
  setPhase("checking");
  const update = await checkForUpdate();
  if (!update) {
    setPhase("up-to-date");
    return;
  }
  setAvailable(update);
}

// Palette and settings live behind lazy() so their code stays out of the
// startup chunk; first open pays a one-time local chunk load. Both also
// self-gate on their ui-store flag, so mount-gating here is behavior-neutral.
const CommandPalette = lazy(() =>
  import("./components/CommandPalette/CommandPalette").then((m) => ({
    default: m.CommandPalette,
  })),
);
const SettingsDialog = lazy(() =>
  import("./components/SettingsDialog/SettingsDialog").then((m) => ({
    default: m.SettingsDialog,
  })),
);

const DiffViewer = lazy(() =>
  import("./components/DiffViewer/DiffViewer").then((m) => ({
    default: m.DiffViewer,
  })),
);

const ReviewViewer = lazy(() =>
  import("./components/ReviewViewer/ReviewViewer").then((m) => ({
    default: m.ReviewViewer,
  })),
);

const WorkspaceLazyGit = lazy(() =>
  import("./components/LazyGitDialog/WorkspaceLazyGit").then((m) => ({
    default: m.WorkspaceLazyGit,
  })),
);

const ShortcutsHelp = lazy(() =>
  import("./components/ShortcutsHelp/ShortcutsHelp").then((m) => ({
    default: m.ShortcutsHelp,
  })),
);

const AcpTimeline = lazy(() =>
  import("./components/AcpTimeline/AcpTimeline").then((m) => ({
    default: m.AcpTimeline,
  })),
);

const AcpHistory = lazy(() =>
  import("./components/AcpHistory/AcpHistory").then((m) => ({
    default: m.AcpHistory,
  })),
);

const WorkspaceRecipeDialog = lazy(() =>
  import("./components/WorkspaceRecipeDialog/WorkspaceRecipeDialog").then((m) => ({
    default: m.WorkspaceRecipeDialog,
  })),
);

const NewWorktreeDialog = lazy(() =>
  import("./components/NewWorktreeDialog/NewWorktreeDialog").then((m) => ({
    default: m.NewWorktreeDialog,
  })),
);

function LazyOverlays() {
  const worktreeWorkspaceId = useUiStore((s) => s.worktreeWorkspaceId);
  const paletteOpen = useUiStore((s) => s.paletteOpen);
  const settingsOpen = useUiStore((s) => s.settingsOpen);
  const diffOpen = useUiStore((s) => s.diffTarget !== null);
  const lazyGitOpen = useUiStore((s) => s.lazyGitTarget !== null);
  const reviewOpen = useUiStore((s) => s.reviewTarget !== null);
  const shortcutsOpen = useUiStore((s) => s.shortcutsOpen);
  const timelineSessionId = useUiStore((s) => s.timelineSessionId);
  const historySessionId = useUiStore((s) => s.historySessionId);
  const recipeWorkspaceId = useUiStore((s) => s.recipeWorkspaceId);
  const setRecipeWorkspaceId = useUiStore((s) => s.setRecipeWorkspaceId);
  return (
    <Suspense fallback={null}>
      {paletteOpen && <CommandPalette />}
      {settingsOpen && <SettingsDialog />}
      {diffOpen && <DiffViewer />}
      {reviewOpen && <ReviewViewer />}
      {lazyGitOpen && <WorkspaceLazyGit />}
      {shortcutsOpen && <ShortcutsHelp />}
      {timelineSessionId && <AcpTimeline sessionId={timelineSessionId} />}
      {historySessionId && <AcpHistory sessionId={historySessionId} />}
      {worktreeWorkspaceId && <NewWorktreeDialog workspaceId={worktreeWorkspaceId} />}
      {recipeWorkspaceId && (
        <WorkspaceRecipeDialog
          workspaceId={recipeWorkspaceId}
          onClose={() => {
            setRecipeWorkspaceId(null);
            const trigger = document.querySelector<HTMLElement>(".workspace-manage-trigger");
            if (trigger) trigger.focus();
            else focusActiveTerminal();
          }}
        />
      )}
    </Suspense>
  );
}

// 未分組 session 的全幅 rect（與群組 leaf rect 走同一條 inline style 路徑）。
const FULL_RECT: RectPct = { top: 0, left: 0, width: 100, height: 100 };

// 拖放路徑要用哪一套 shell 引號規則。判斷的是 shell 而非 OS 外觀，但兩者在這裡
// 一致：Windows 上 PTY 跑的是 pwsh/powershell（見 pty.rs），其餘平台是 POSIX shell。
const IS_WINDOWS = navigator.platform.startsWith("Win");

// leaf rect（百分比）→ pane 的 inline style。
function rectStyle(rect: RectPct): CSSProperties {
  return {
    top: `${rect.top}%`,
    left: `${rect.left}%`,
    width: `${rect.width}%`,
    height: `${rect.height}%`,
  };
}

// 終端標題（OSC 0/2）→ 側欄標題 + 忙/靜止訊號。CLI 忙碌時以 spinner 字元
// 開頭更新標題、靜止時換成固定字元（見 builtins 的 title patterns），比 TUI
// 文字掃描可靠。訊號只記下來：標題變更本身就是 PTY 輸出，scan debounce 必然
// 跟著觸發，於下一次 handleScan（≤150ms）併入 deriveState。
function handleTitle(id: string, title: string) {
  const store = useSessionStore.getState();
  store.setTitle(id, title);
  const sess = store.sessions.find((x) => x.id === id);
  if (!sess?.agentId) return;
  const signal = deriveTitleSignal(getProfile(sess.agentId), title);
  setTitleSignal(id, signal, Date.now());
}

// 某個訊號指出 session 正在跑 `profile`：依來源決定要不要採用（尚未偵測 →
// 補上；已是另一個 agent → 換掉，見 agents/agentSwitch.ts），回傳最新的 session。
function adoptAgent(id: string, profile: AgentProfile, source: AgentSignalSource): Session | undefined {
  const store = useSessionStore.getState();
  const sess = store.sessions.find((x) => x.id === id);
  if (!sess) return undefined;
  const adopt = shouldAdoptAgent({
    current: sess.agentId,
    incoming: profile.id,
    source,
    programActive: getProgramStatus(id) !== undefined,
    agentState: sess.agentState,
    currentEnded: sess.agentId !== null && getEndedAgent(id) === sess.agentId,
  });
  if (!adopt) {
    if (sess.agentId === profile.id && (source === "hook" || source === "notify")) {
      clearEndedAgent(id);
      store.setAgentRunning(id, true);
    }
    return sess;
  }
  store.setDetectedAgent(id, profile.id, profile.label);
  return useSessionStore.getState().sessions.find((x) => x.id === id);
}

// OSC 9 桌面通知（Codex [tui] 的 notification_method = "osc9"）→ 狀態訊號。
// 問題與審批使用固定前綴；其餘訊息是回合完成的回覆預覽。終端進度子命令
// 由 decodeOsc9 先濾掉。尚未偵測到 agent 時，只用特異的 waiting 前綴辨識。
function handleNotify(id: string, message: string) {
  const store = useSessionStore.getState();
  let sess = store.sessions.find((x) => x.id === id);
  if (!sess) return;
  const detected = detectNotifyProfile(message);
  if (detected) sess = adoptAgent(id, detected, "notify");
  const profileId = sess?.agentId;
  if (!sess || !profileId) return;
  const sig = deriveNotifySignal(getProfile(profileId), message);
  if (!sig) return;
  if (sig.state === "waiting") {
    markHookWaiting(id, Date.now());
    store.setAgentState(id, "waiting", sig.prompt, sig.kind);
  } else if (sig.state === "attention") {
    routeAlert(sess, "question", {
      center: sig.prompt,
      dedupe: sig.prompt,
      body: sig.prompt,
      resolved: true,
    }, store);
  } else {
    clearHookWaiting(id);
    if (profileId === "codex") store.reportCodexTurnComplete(id);
    else store.setAgentState(id, "done");
  }
}

// OSC 7501 狀態回報（Claude Code 回覆探測後才會送）→ store。規則見
// agents/programStatus.ts：回報是主導來源，blocked / done / error 直接套用，
// working 解除 waiting，之後的畫面掃描由 handleScan 依 programScanVerdict 決定
// 還能改什麼。帶 profile 的 app 的回報兼作尚未偵測 session 的辨識。
function handleProgramStatus(id: string, status: ProgramStatus) {
  const store = useSessionStore.getState();
  let sess = store.sessions.find((x) => x.id === id);
  if (!sess) return;
  // 只採用 profile 本身會接受的回報（子任務 id 等不算前景程式換了）。
  const detected = detectProgramStatusProfile(status.app);
  if (detected && matchesProgram(detected, status)) sess = adoptAgent(id, detected, "program");
  const profileId = sess?.agentId;
  if (!sess || !profileId) return;
  const profile = getProfile(profileId);
  if (!matchesProgram(profile, status)) return;
  const sig = deriveProgramSignal(profile, status);
  if (!sig) return;
  // 又送了回報 = 程式還在（或重新啟動了），不再算已結束。
  if (sig.action !== "clear") {
    clearEndedAgent(id);
    store.setAgentRunning(id, true);
  }
  const now = Date.now();
  // 回報代表上一個提示已經結束（被回答、取消或回合結束）：記下來，避免畫面上
  // 殘留的同一個選單在重繪時把它復活（與 handleScan 的清除路徑同一套規則）。
  const settlePending = () => {
    const pendingText = sess.approvalDetails ?? sess.pendingApproval ?? sess.pendingPrompt?.text;
    if (pendingText) markApprovalAnswered(id, pendingText, now);
    clearHookWaiting(id);
    resetNonWaitingStreak(id);
  };
  switch (sig.action) {
    case "clear":
      // 程式結束：狀態交還畫面掃描（agent 退回 shell 的清除路徑照常運作）。
      // 身分保留（退回 shell 後「接續」要用），但記下它已結束，同一個 session
      // 接著跑別的 agent 時畫面偵測才能換掉它。clear 不帶 app：只有先前確實
      // 收過這個程式的回報，才代表結束的是它。
      if (getProgramStatus(id)) {
        markAgentEnded(id, profileId);
        store.setAgentRunning(id, false);
      }
      clearProgramStatus(id);
      return;
    case "waiting":
      setProgramStatus(id, { state: "blocked", kind: sig.kind });
      resetNonWaitingStreak(id);
      // hook 已經給了同一個提示（tool_name + tool_input 更精確）就不覆蓋。
      if (hasHookWaiting(id) && sess.agentState === "waiting") return;
      // 有 msg 才算權威提示：沒有時讓畫面掃描補上選單上方的問題行。
      if (sig.prompt) markHookWaiting(id, now);
      store.setAgentState(id, "waiting", sig.prompt, sig.kind);
      return;
    case "busy":
      setProgramStatus(id, { state: "working" });
      // thinking / tool 的細分交給畫面掃描；這裡只負責把 waiting / done 等
      // 靜止狀態立刻換掉，不必等下一次掃描。
      if (sess.agentState !== "thinking" && sess.agentState !== "tool") {
        settlePending();
        store.setAgentState(id, "thinking");
      }
      return;
    case "done":
    case "error":
      setProgramStatus(id, { state: sig.action });
      settlePending();
      store.setAgentState(id, sig.action);
      return;
    case "idle":
      setProgramStatus(id, idleStatus(getProgramStatus(id)));
      return;
  }
}

// Hook 事件（agent://hook，見 src-tauri/src/hookserver.rs）→ 正規化 → store。
// 官方結構化訊號：permission/stop 直接設 waiting/done（比 viewport 掃描精確且
// 即時），usage/toolDone 更新統計。未安裝 hooks 時本函式不會被觸發，一切照舊。
function handleHookEvent(id: string, source: string, payload: unknown) {
  const store = useSessionStore.getState();
  let sess = store.sessions.find((x) => x.id === id);
  if (!sess) return;
  // source 直接確定 profile（比 detectOutput 被動偵測可靠），但子行程也會
  // 送 hook，所以只補上尚未偵測的身分（見 agents/agentSwitch.ts）。
  const profileId = profileIdForSource(source);
  if (profileId) sess = adoptAgent(id, getProfile(profileId), "hook");
  if (!sess) return;
  // Agent 身分（session_id / transcript_path）在每個 hook payload 裡都有，包括
  // 本函式其他分支會丟棄的事件（SessionStart 等），所以在 normalize 的早退之前
  // 就收下來。這是「重啟後 claude --resume」唯一的原料來源。
  const identity = extractAgentIdentity(source, payload);
  if (identity) store.setAgentIdentity(id, identity);
  const ev = normalizeHookPayload(source, payload);
  if (!ev) return;
  const operation = hookOperation(payload);
  switch (ev.kind) {
    case "permission":
      markHookWaiting(id, Date.now());
      // 先記下完整內容再改狀態：手機橋接在 store 更新時就會讀它。提示文字沒變時
      // store 不會更新，所以另外通知一次。
      if (operation) rememberOperation(id, profileId, operation);
      store.setAgentState(id, "waiting", ev.prompt, "approval");
      refreshPhonePrompt(id);
      break;
    case "stop":
      clearHookWaiting(id);
      if (profileId === "codex" && (sess.agentId === null || sess.agentId === "codex")) {
        store.reportCodexTurnComplete(id);
      } else {
        store.setAgentState(id, "done");
      }
      if (ev.lastMessage) store.setLastReply(id, ev.lastMessage, Date.now());
      break;
    case "prompt":
      // 使用者送出的指令 = 提醒卡的目標。狀態燈照舊交給 scan / title 推導。
      store.setGoal(id, ev.text, Date.now());
      break;
    case "toolDone":
      // 工具已執行 = 這次審批已被回答（核准）；狀態燈交回 scan 驅動。
      clearHookWaiting(id);
      if (operation) completePhoneOperation(id, operation);
      for (const f of ev.files) store.addChangedFile(id, f);
      // 任務清單工具是記帳不是工作：更新進度，但不算進「離開期間做了什麼」。
      if (ev.tasks) store.applyTasks(id, ev.tasks);
      else if (ev.tool) {
        useBriefStore.getState().recordActivity(id, {
          at: Date.now(),
          tool: ev.tool,
          files: ev.files.map((f) => f.path),
        });
      }
      break;
    case "usage":
      store.setUsage(id, ev.usage);
      break;
  }
}

// 近期渲染文字 → 偵測 agent 並推導狀態，更新 store。
function handleScan(id: string, text: string, alternateBuffer: boolean) {
  const store = useSessionStore.getState();
  // 停滯偵測的心跳：有掃描就代表有輸出（極廉價，一次 Map.set + 一次早退檢查）。
  markPtyOutput(id, Date.now());
  store.clearStalled(id);
  const scanned = store.sessions.find((x) => x.id === id);
  if (!scanned) {
    clearScanState(id);
    clearApprovalSuppress(id);
    clearStaleBusy(id);
    clearResumeState(id);
    return;
  }
  // 剛送出的 resume 失敗了（"No conversation found"）→ 記錄並早退：失敗訊息
  // 不是一個待回應的提示，不該被推導成 waiting。
  if (consumeResumeFailure(scanned, text, store)) {
    return;
  }
  // 尚未偵測，或目前的 agent 已經沒有活動跡象（可能退回 shell 後換了另一個
  // agent）才比對畫面；agent 執行中不必每次掃描都跑偵測 regex。
  let sess = scanned;
  const quiet = !sess.agentRunning || sess.agentState === undefined;
  if (!sess.agentId || (quiet && !getProgramStatus(id))) {
    const p = detectProfile(text);
    if (!p && sess.agentState === undefined) clearEndedAgent(id);
    if (p) {
      sess = adoptAgent(id, p, "screen") ?? sess;
      if (p.id === sess.agentId && getEndedAgent(id) !== p.id) {
        store.setAgentRunning(id, true);
      }
    }
  }
  const profileId = sess.agentId;
  if (!profileId) return;
  const profile = getProfile(profileId);
  // 用量統計（cost/tokens）與檔案變更從已渲染的 viewport 擷取：Claude Code 的
  // TUI（2.1+ 為 alt-screen）以游標移動原地重繪、幾乎沒有換行，stream 的逐行
  // 路徑看不到 footer 也看不到 ⏺ Update(...) 工具行。
  // 必須在下方 waiting/suppress 的早期 return 之前執行，否則審批期間統計會凍結。
  if (profile.extract) {
    const usage = extractUsageFromText(profile, text);
    if (
      usage.cost !== undefined ||
      usage.tokensIn !== undefined ||
      usage.tokensOut !== undefined ||
      usage.contextLeftPercent !== undefined
    ) {
      store.setUsage(id, usage);
    }
    for (const f of extractFilesFromText(profile, text)) store.addChangedFile(id, f);
  }
  // 程式自己回報的狀態（OSC 7501）優先於標題訊號：回覆探測後 Claude Code 不再
  // 放標題 spinner，working / idle 就由它代替。
  const program = getProgramStatus(id);
  const derived = deriveState(
    profile,
    text,
    programScanSignal(program) ?? getTitleSignal(id, Date.now()),
  );
  // 解析不出對話框時（MCP 工具、標題被捲走、footer 不在畫面上）改用 hook／OSC 7501
  // 送來的精確提示，前提是畫面上仍看得到審批選單。
  const details = derived.kind === "approval"
    ? approvalDetailsFor(profile, text, hasHookWaiting(id) ? sess.pendingApproval : undefined)
    : undefined;
  const now = Date.now();
  const canShowDetails = !isApprovalSuppressed(id, details ?? derived.prompt ?? "", now);
  // Hook/OSC 的提示文字留給通知；完整選單出現時補上卡片內容。
  const refreshApprovalDetails = () => {
    if (sess.pendingApproval) {
      store.setAgentState(id, "waiting", sess.pendingApproval, "approval", canShowDetails ? details : undefined);
    }
  };
  if (derived.state) resetEmptyScanStreak(id);
  if (program) {
    const verdict = programScanVerdict(program, derived.state);
    if (verdict === "skip") return;
    if (verdict === "prompt") {
      // blocked 回報沒帶 msg：用畫面上的提示行補上，類型照回報的。
      if (derived.prompt && !hasHookWaiting(id)) {
        store.setAgentState(id, "waiting", derived.prompt, program.kind ?? "question", canShowDetails ? details : undefined);
      } else refreshApprovalDetails();
      return;
    }
  }
  if (derived.state === "waiting") {
    // Just-answered prompt still on screen (TUI mid-repaint): don't resurrect
    // the prompt the user already responded to. A different prompt passes.
    if (!canShowDetails) return;
    resetNonWaitingStreak(id);
    // 目前的 waiting 來自 hook：prompt（tool_name + tool_input）比 viewport
    // 選單行精確，scan 只確認 waiting 持續，不覆蓋提示內容。
    if (hasHookWaiting(id) && sess.agentState === "waiting") {
      refreshApprovalDetails();
      return;
    }
    store.setAgentState(id, derived.state, derived.prompt, derived.kind, details);
    return;
  }
  // Pending prompt (approval or question/plan) + non-waiting result: drop the
  // first divergent scan as a possibly-stale redraw frame; apply only on the
  // second consecutive one. This delays clearing, never setting, so real
  // prompts are unaffected.
  const pendingText = sess.approvalDetails ?? sess.pendingApproval ?? sess.pendingPrompt?.text;
  if (pendingText) {
    // Hook 剛宣告 waiting：對話框可能還沒重繪到 viewport，寬限期內不清除。
    if (isHookWaitingFresh(id, Date.now())) return true;
    if (bumpNonWaitingStreak(id) < 2) return true;
    // The dialog left the screen without a panel response — the user answered
    // inside the terminal. Record it so a stale copy of the same prompt
    // resurfacing (e.g. a resize reflow) cannot resurrect the prompt,
    // matching the explicit-response path in respondApproval.
    markApprovalAnswered(id, pendingText, Date.now());
    clearHookWaiting(id); // 審批結束，waiting 的 hook 來源標記一併失效
  }
  resetNonWaitingStreak(id);
  // tool 列的 bullet 會閃爍，閃滅那一幀會被判成 thinking（見 TOOL_HOLD_MS）。
  // 保留期間不換燈；回 true 讓排程在 PTY 安靜時也補掃，保留期一過就能換回。
  if (derived.state === "tool") {
    markToolSeen(id, Date.now());
  } else if (
    derived.state === "thinking" &&
    sess.agentState === "tool" &&
    isToolHeld(id, Date.now())
  ) {
    return true;
  }
  if (derived.state) {
    store.setAgentState(id, derived.state, derived.prompt);
  } else if (pendingText) {
    store.clearApproval(id);
  } else if (sess.agentState !== undefined && bumpEmptyScanStreak(id) >= 2) {
    // Clear stale activity separately from process classification. An
    // alternate-screen redraw or a live structured signal can outlast the
    // patterns used to decide the current activity dot.
    resetEmptyScanStreak(id);
    if (!alternateBuffer && !program && detectProfile(text)?.id !== profileId) {
      markAgentEnded(id, profileId);
      store.setAgentRunning(id, false);
    }
    store.clearApproval(id);
  }
}

// 原始輸出串流 → 逐行擷取成本/用量/檔案變更。
function handleStream(id: string, text: string) {
  const store = useSessionStore.getState();
  const sess = store.sessions.find((x) => x.id === id);
  if (!sess) {
    clearScanState(id);
    return;
  }
  if (!sess.agentId) return;
  const profile = getProfile(sess.agentId);
  if (!profile.extract) return;

  // onStream 在 PTY data callback 內同步執行：行數上限擋住洪水輸出把逐行
  // 擷取的固定成本放大到卡住繪製（見 STREAM_MAX_LINES_PER_CHUNK 的取捨說明）。
  for (const raw of consumeLines(id, text, STREAM_MAX_LINES_PER_CHUNK)) {
    const line = stripAnsi(raw);
    if (!line.trim()) continue;
    const ex = extractFromLine(profile, line);
    if (
      ex.cost !== undefined ||
      ex.tokensIn !== undefined ||
      ex.tokensOut !== undefined ||
      ex.contextLeftPercent !== undefined
    ) {
      store.setUsage(id, {
        cost: ex.cost,
        tokensIn: ex.tokensIn,
        tokensOut: ex.tokensOut,
        contextLeftPercent: ex.contextLeftPercent,
      });
    }
    if (ex.file) store.addChangedFile(id, ex.file);
  }
}

// One tiled pane (label + terminal). Memoized so a store tick touching one
// session re-renders only that session's pane: `session` refs are stable for
// untouched sessions (store setters spread only the target) and `rect` refs
// are stable while the layout tree is unchanged. Every callback lives here
// and captures only the stable session id, module handlers, or store actions
// resolved at call time — keeping Terminal's memo comparator safe.
interface PaneProps {
  session: Session;
  rect: RectPct | undefined;
  active: boolean;
  solo: boolean;
}

const Pane = memo(function Pane({ session: s, rect, active, solo }: PaneProps) {
  // 沒有 agent（或 profile 無 extract）的 session 不需要 stream 文字：
  // Terminal 據此跳過每個 chunk 的 TextDecoder 解碼（handleStream 反正會丟棄）。
  const streamEnabled = s.agentId !== null && !!getProfile(s.agentId).extract;
  return (
    <div
      className={`pane ${active ? "focused" : ""}`}
      data-active={active}
      data-in-layout={rect ? "true" : "false"}
      data-solo={solo}
      style={rect ? rectStyle(rect) : undefined}
      onMouseDown={() => useSessionStore.getState().setActive(s.id)}
    >
      <PaneLabel session={s} />
      <SessionBrief session={s} />
      {s.kind === "acp" && <AcpView id={s.id} restored={s.restored === true} active={active} />}
      {s.kind === "acp" && (
        <AcpDrawer sessionId={s.id} drawer={s.acpDrawer} visible={rect !== undefined} cwd={s.cwd} env={s.env} />
      )}
      {s.kind !== "acp" && <Terminal
        id={s.id}
        focused={active}
        visible={rect !== undefined}
        cwd={s.cwd}
        env={s.env}
        launchCommand={s.launchCommand}
        streamEnabled={streamEnabled}
        onSpawned={(started) => {
          if (!started) useSessionStore.getState().setAgentRunning(s.id, false);
          completeFolderSession(s.id, started);
        }}
        onTitle={(title) => handleTitle(s.id, title)}
        onNotify={(message) => handleNotify(s.id, message)}
        onProgramStatus={(status) => handleProgramStatus(s.id, status)}
        onBusy={() => useSessionStore.getState().setStatus(s.id, "busy")}
        onIdle={() => useSessionStore.getState().setStatus(s.id, "idle")}
        onExit={(code) => {
          completeFolderSession(s.id, false);
          // 在 markInterrupted 之前返回：正常跑完的 worker 不該噴中斷通知。
          if (closesOnExit(spawnedByOf(s.id), s.launchCommand, code, s.restored)) {
            useSessionStore.getState().closeSession(s.id);
            return;
          }
          recordExitCode(s.id, code);
          // PTY 真的死了。若 agent 當時還在工作，這是使用者唯一會收到的訊號 ——
          // 沒有「完成」邊緣可偵測，所以以前這條路徑完全靜默（等一個永遠不會來
          // 的通知）。必須在 clearApproval 之前，它需要讀死前的 agentState。
          // 刻意掛在 onExit 而非 unmount：使用者主動關 pane 不該噴中斷通知。
          useSessionStore.getState().markInterrupted(s.id);
          // 程式被強制結束時來不及送 OSC 7501 的 clear；殘留的 working 會讓
          // 掃描永遠以 busy 推導，所以 PTY 一死就丟掉。
          clearProgramStatus(s.id);
          // Clear any leftover agent state so dotClass falls through to the
          // "exited" status dot (agentState takes precedence over status).
          useSessionStore.getState().clearApproval(s.id);
          useSessionStore.getState().setStatus(s.id, "exited");
        }}
        onSpawnError={() => {
          // No PTY at all (not even the home-directory retry): "exited" is the
          // honest state, and its stickiness is correct here because nothing
          // will revive this PTY without a remount. The cwd-fallback path
          // deliberately does not call this — a real shell is running there.
          useSessionStore.getState().clearApproval(s.id);
          useSessionStore.getState().setStatus(s.id, "exited");
        }}
        onScan={(text, alternateBuffer) => {
          const rescan = handleScan(s.id, text, alternateBuffer);
          // 對話框常比通知晚畫出來，store 不一定會變，所以每次掃描都重新比對。
          refreshPhonePrompt(s.id);
          return rescan;
        }}
        onStream={(text) => handleStream(s.id, text)}
      />}
    </div>
  );
});

function App() {
  const t = useT();
  const sessions = useSessionStore((s) => s.sessions);
  const activeId = useSessionStore((s) => s.activeId);
  const sidebarHidden = useUiStore((s) => s.sidebarHidden);
  const theme = useThemeStore((s) => s.name);
  // 自訂主題：data-theme 落到 "custom"（App.css 無此區塊），9 個 UI 變數以 inline style 提供。
  const customTheme = useThemeStore((s) => s.customThemes.find((c) => c.id === s.name));
  const backgroundImage = useSettingsStore((s) => s.backgroundImage);
  const backgroundDim = useSettingsStore((s) => s.backgroundDim);
  const statusSymbols = useSettingsStore((s) => s.statusSymbols);
  const trees = useLayoutStore((s) => s.trees);
  const zoomedId = useLayoutStore((s) => s.zoomedId);
  // 只渲染 active session 所在群組的樹；其他 session 的 pane 拿不到
  // rect → data-in-layout="false" 隱藏（Terminal 保持掛載）。
  // active session 未分組時 layoutRoot 為 null → 該 pane 拿全幅 rect。
  const layoutRoot = groupTreeOf(trees, activeId);

  // 被 zoom 的 active pane 暫時佔滿整個區域：群組樹不動，只是這一輪的幾何
  // 換成「只有它、全幅、沒有分隔線」。其他成員拿不到 rect → 隱藏但保持掛載。
  const zoomed = layoutRoot !== null && zoomedId !== null && zoomedId === activeId;

  // 群組樹 → 每個 leaf 的百分比 rect + 分隔線幾何。
  const layout = useMemo(
    () =>
      zoomed && activeId
        ? { leaves: new Map<string, RectPct>([[activeId, FULL_RECT]]), resizers: [] }
        : layoutRoot
          ? computeLayout(layoutRoot)
          : { leaves: new Map<string, RectPct>(), resizers: [] },
    [layoutRoot, zoomed, activeId],
  );

  // 拖放命中判定需要 terminal-area 的實際幾何（Tauri 給的是視窗座標）。
  const terminalAreaRef = useRef<HTMLDivElement>(null);
  // 目前畫面上「看得見」的 pane 矩形；只有這些能當拖放目標，隱藏的 pane
  // （不在 active 群組中）沒有 rect，拖到它們身上在視覺上根本不可能。
  const visibleRects = useMemo<DropCandidate[]>(() => {
    if (layoutRoot === null) {
      return activeId ? [{ sessionId: activeId, rect: FULL_RECT }] : [];
    }
    return [...layout.leaves].map(([sessionId, rect]) => ({ sessionId, rect }));
  }, [layoutRoot, layout, activeId]);
  // 事件處理器透過 ref 讀最新值：訂閱只在掛載時建立一次，否則每次分割/切換
  // session 都要重訂閱一次 OS 拖放事件。寫入放在 effect 而非 render 中 ——
  // render 期間改 ref 會在 StrictMode 的雙次 render 下寫入兩次。
  const dropStateRef = useRef({ candidates: visibleRects, activeId });
  useEffect(() => {
    dropStateRef.current = { candidates: visibleRects, activeId };
  }, [visibleRects, activeId]);

  // 目前 Space 的最後一個終端關閉後，沒有 pane 會接手焦點：交給「開啟第一個終端」。
  useEffect(() => {
    if (activeId === null) recoverLostFocus();
  }, [activeId]);

  // OS 檔案拖放 → 把加好引號的絕對路徑當成鍵盤輸入寫進落點 pane 的 PTY。
  // 這正是 Windows Terminal 的行為，也是 CLI agent（Claude Code 等）讀圖片的
  // 途徑：它們收到的只是一串路徑，自己去開檔。
  //
  // 刻意**不送 Enter**：路徑通常是句子的一部分（「看看這張圖 <path>」），替使用
  // 者送出會打斷正在輸入的內容，而且變成無法收回的動作。
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let disposed = false;
    void onFileDrop(({ paths, x, y }) => {
      if (useUiStore.getState().lazyGitTarget) return;
      const area = terminalAreaRef.current?.getBoundingClientRect();
      if (!area) return;
      const { candidates, activeId: fallbackId } = dropStateRef.current;
      const target = resolveDropTarget(toAreaPoint(x, y, area), candidates, fallbackId);
      if (!target) return;
      // ACP pane 沒有自己的 PTY：路徑交給它的輸入框當附件。落在抽屜終端機上也一樣
      //（整個 pane 一致處理，不寫進任何 PTY）。
      if (useSessionStore.getState().sessions.find((item) => item.id === target)?.kind === "acp") {
        useSessionStore.getState().setActive(target);
        dispatchAcpDrop(target, paths);
        return;
      }
      const input = buildDropInput(paths, IS_WINDOWS ? "windows" : "posix");
      if (!input) return; // 全是空路徑：不要送出空輸入
      // 拖放同時把該 pane 帶到前景，跟點擊 pane 的行為一致 —— 否則使用者拖完
      // 還得再點一下才能接著打字。
      useSessionStore.getState().setActive(target);
      void ptyWrite(target, input);
      focusActiveTerminal();
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  // 全域快捷鍵：tmux 風格 prefix（Ctrl+A）狀態機優先，pass 才落回 KEYMAP
  // 直接綁定。capture phase：搶在 xterm 的按鍵處理之前，
  // 武裝後的第二鍵無論比中與否都吞掉（tmux 行為），絕不進入終端。
  // 注意：macOS WKWebView 會在原生層吞掉部分 Cmd 組合鍵（實測 ⌘D 到不了 DOM，
  // 選單 accelerator 在 webview 有焦點時也不會觸發）——prefix 用 Ctrl 開頭
  // 沒有這個問題；選單項（見 lib.rs）提供可發現性與滑鼠入口。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return; // IME 組字中不介入
      const { armed, arm, disarm } = usePrefixStore.getState();
      // 等待確認關閉 pane：Enter／Space 確認，其他鍵取消並吞掉（與側欄的確認同一規則）。
      const { closeConfirmId, setCloseConfirmId } = useUiStore.getState();
      // 等待期間換了終端（例如 helm-ctl focus）就作廢：不可關掉使用者看不到的 pane。
      if (closeConfirmId !== null && useSessionStore.getState().activeId !== closeConfirmId) {
        setCloseConfirmId(null);
      } else if (closeConfirmId !== null) {
        e.preventDefault();
        e.stopPropagation();
        // 按住不放的 x／Enter 不算回答。
        if (e.repeat || isModifierKey(e.key)) return;
        setCloseConfirmId(null);
        if (e.key === "Enter" || e.key === " ") useSessionStore.getState().closeSession(closeConfirmId);
        return;
      }
      // 文字輸入框裡 Ctrl+A 是全選：不武裝前綴，放行給瀏覽器（capture phase
      // 先跑，輸入框自己的 stopPropagation 救不了）。只擋 arm——武裝後的第二鍵
      // 與 KEYMAP 的直接綁定都不是文字編輯鍵，照舊生效。
      if (!armed && isPrefixKey(e) && isTextEntryElement(e.target)) {
        return;
      }
      const lazyGitOpen = useUiStore.getState().lazyGitTarget !== null;
      const action = resolvePrefixInput(armed, e, lazyGitOpen ? LAZYGIT_COMMAND_ID : undefined);
      // While the popup is open, all keys other than its toggle belong to LazyGit.
      if (lazyGitOpen && (action.type === "pass" || action.type === "ignore")) {
        if (armed && action.type === "pass") disarm();
        return;
      }
      if (action.type !== "pass") {
        e.preventDefault();
        e.stopPropagation();
        if (action.type === "arm") {
          arm();
        } else if (action.type === "run") {
          disarm();
          if (modalAllows(action.commandId) && (action.commandId !== LAZYGIT_COMMAND_ID || !e.repeat)) {
            runCommand(action.commandId);
          }
        } else if (action.type === "cancel") {
          disarm();
        }
        // "ignore"（單獨修飾鍵）：吞掉、保持武裝。
        return;
      }
      const id = matchBinding(e);
      if (!id) return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat && modalAllows(id)) runCommand(id);
    };
    // 任何區域（終端機與文字框以外）按 ? 都開快捷鍵說明；元件自己處理過的不算。
    const onHelp = (e: KeyboardEvent) => {
      if (e.key !== "?" || e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
      if (!(e.target instanceof Element) || e.target.closest(".xterm, select, [data-agent-input]")) return;
      if (isTextEntryElement(e.target) || openModal()) return;
      e.preventDefault();
      runCommand("help:shortcuts");
    };
    // 切走視窗（Cmd+Tab、點選單列）時解除武裝，避免回來時吃掉第一個按鍵。
    const onBlur = () => usePrefixStore.getState().disarm();
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keydown", onHelp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("keydown", onHelp);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  useEffect(() => {
    if (bootstrapped) return;
    bootstrapped = true;
    (async () => {
      await initRegistry();
      // 啟動時把已持久化的語言同步給原生選單（Rust 端預設建置為 zh-TW）。
      void setMenuLanguage(useLanguageStore.getState().name);
      // 原生選單 accelerator → 命令派發（純瀏覽器環境會 reject，忽略）。
      listen<string>("app://shortcut", (e) => runCommand(e.payload)).catch(() => {});
      // CLI agent 的 hook 程序回報的結構化事件（審批/回合結束/用量）。
      listenAgentHook((e) => handleHookEvent(e.sessionId, e.source, e.payload)).catch(
        () => {},
      );
      // helm-ctl：執行期記帳 + 監聽 ctl://request（內部已 try/catch，不會擋 bootstrap）。
      startCtlBridge();
      // 手機操作：先訂閱再讀連線狀態，還原快照期間的帳號變更才不會漏掉。
      startPhoneBridge();
      void startPhoneStatus();
      // 點擊桌面通知（Rust 端送出）→ 聚焦視窗並切到觸發的 session。
      const openNotificationSession = (id: string) => {
        if (isTauri()) {
          const win = getCurrentWindow();
          void win.unminimize().catch(() => {});
          void win.setFocus().catch(() => {});
        }
        activateSession(id);
      };
      listen<string>("notify://activate", (e) => openNotificationSession(e.payload)).catch(() => {});
      listenNotificationSelection((selection) => {
        const { sessionId } = selection;
        const session = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
        if (!session || session.status === "exited") return;
        if (session.kind === "acp") {
          if (!chooseAcpPermission(selection)) openNotificationSession(sessionId);
          return;
        }
        const input = session.agentState === "waiting" ? consumePromptSelection(selection) : undefined;
        if (input === undefined) {
          openNotificationSession(sessionId);
          return;
        }
        clearNotifyDedupe(sessionId);
        void ptyWrite(sessionId, input);
      }).catch(() => {});
      // Notifications are suppressed while the window is focused (the
      // ApprovalPanel is visible then); on blur, send them for prompts
      // still pending. Dedupe in notifyPendingPrompt stops alt-tab spam.
      window.addEventListener("blur", () => {
        for (const s of useSessionStore.getState().sessions) {
          notifyPendingPrompt(s);
        }
        // 失焦是「使用者可能就要關掉 app 了」最早的訊號，順手寫出快照。
        void flushSnapshot();
        void flushScrollback();
      });
      // A workspace folder that was unreachable may have come back (volume
      // remounted) while the app was in the background. Only already-missing
      // paths are re-probed, so this stays nearly free.
      window.addEventListener("focus", () => {
        useFolderStatusStore.getState().recheckMissing();
        // 離開期間在畫面上完成的 agent，回來看到了才算看過。
        markVisibleDoneSeen();
      });
      // 通知歷史（事件日記）：通知中心本身只在記憶體、上限 50 筆，重開歸零。
      void loadJournalEntries().then((history) => {
        useNotificationsStore.getState().hydrate(history);
      });
      // 還原上次的 session 與分割佈局。保存畫面時，使用者可在 pane 內開啟新的 shell。
      // 沒有快照 / 讀取失敗 / 關掉設定時走原本的「開一個新 session」。
      // 必須在 initRegistry 之後：還原的 pane 需要 agent profile 才能顯示相關操作。
      const restored = await restoreFromSnapshot();
      // 從資料夾啟動（`helm .`、檔案總管右鍵）：在該資料夾開一個 session。
      // 必須在「沒有快照就開新 session」之前判斷，否則冷啟動會多開一個空的。
      const launchedFolder = await getLaunchFolder();
      if (launchedFolder) {
        openFolderSession(launchedFolder);
      } else if (!restored) {
        // Via newSession (not createSession) so it picks up the focused
        // workspace's persisted folder. 使用者沒有要求新增終端，所以不執行啟動
        // 指令（資料夾與 env 照常套用）。
        newSession(undefined, undefined, { recipe: false });
      }
      // App 已在執行時又從資料夾啟動一次：single-instance 已把視窗帶到前景，
      // 這裡只負責補上 session。
      void onOpenFolder((folder) => {
        openFolderSession(folder);
      });
      startSessionPersistence();
      startScrollbackPersistence();
      startStaleBusyWatchdog();
      startCompanionPersistence();
      startCompanionWatch();
      startBriefWatch();
      installCloseFlush();
      void checkForUpdateOnStartup();
    })();
  }, []);

  // 自訂背景圖：由 Rust 讀檔轉成 data: URL（不走 asset protocol，避開其 scope 限制、
  // 外接磁碟也能讀）；只把路徑存進 localStorage，data URL 僅存在記憶體、每次啟動重載。
  const [bgUrl, setBgUrl] = useState("");
  useEffect(() => {
    let cancelled = false;
    const load = backgroundImage
      ? readImageDataUrl(backgroundImage)
      : Promise.resolve("");
    load
      .then((url) => {
        if (!cancelled) setBgUrl(url);
      })
      .catch((e) => {
        console.error("load background image failed", e);
        if (!cancelled) setBgUrl("");
      });
    return () => {
      cancelled = true;
    };
  }, [backgroundImage]);

  // 遮罩 0-100 → 0-1 alpha。
  const appStyle: CSSProperties = {
    ...(customTheme ? customCssVars(customTheme) : {}),
    ...(bgUrl
      ? ({
          "--app-bg-image": `url("${bgUrl}")`,
          "--app-bg-dim": String(backgroundDim / 100),
        } as CSSProperties)
      : {}),
  };

  return (
    <div
      className="app"
      data-theme={customTheme ? "custom" : theme}
      data-bg-image={bgUrl ? "true" : undefined}
      data-status-symbols={statusSymbols ? "true" : undefined}
      style={appStyle}
    >
      {!sidebarHidden && <SessionSidebar />}
      <WorkspaceChanges>
        <main className="app-body">
          <Toolbar />
          <div className="app-content">
            {/* 同一組 pane 始終掛載；可見性只靠 data 屬性 + inline style 切換，避免重建終端。
                群組樹只算幾何，rect 以 inline style 套在平鋪 pane 上（不在群組中的隱藏）；
                未分組的 active session 拿全幅 rect（data-solo 只去除邊框，標題列一律顯示）。 */}
            <div className="terminal-area" data-focus-region="terminal" ref={terminalAreaRef}>
              {sessions.map((s) => {
                const rect =
                  layout.leaves.get(s.id) ??
                  (layoutRoot === null && s.id === activeId ? FULL_RECT : undefined);
                return (
                  <Pane
                    key={s.id}
                    session={s}
                    rect={rect}
                    active={s.id === activeId}
                    solo={(layoutRoot === null || zoomed) && s.id === activeId}
                  />
                );
              })}
              {layoutRoot !== null && <SplitResizers resizers={layout.resizers} />}
              {activeId === null && (
                <div className="empty-space">
                  <button
                    type="button"
                    className="empty-space-create"
                    data-region-entry
                    onClick={() => newSession()}
                  >
                    {t("app.openFirstTerminal")}
                  </button>
                </div>
              )}
              <ApprovalPanel />
              <NotificationCenter />
            </div>
            <ChangedFilesPanel onOpenWorktree={openWorktreeSpace} onOpenLazyGit={openWorktreeLazyGit} />
          </div>
        </main>
        <LazyOverlays />
      </WorkspaceChanges>
      <WhichKey />
    </div>
  );
}

export default App;
