import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { KeyboardEvent } from "react";
import {
  addAcpShellEntry, authenticateAcp, cancelAcpTurn, clearAcpConversation, clearAcpQueue, cycleAcpMode, cycleAcpModel,
  finishAcpShellEntry, getAcpHandoff, getAcpView, queueAcpPrompt, selectAcpPermission, sendAcpPrompt, sendAcpQueued,
  setAcpSessionConfig, setAcpSessionMode, startAcp, switchAcpAgent, takeAcpRestore, type AcpCycleResult, type AcpPromptPayload,
} from "../../acp/runtime";
import {
  activeMention, addShellContext, completeMention, fuzzyMatchFiles, joinCwd, MAX_SHELL_CONTEXTS, mentionLabel, normalizeEditedText,
  parseMentions, rangedResource, rangedText, shellContextBlock, shellOutputText, shellRunLabel,
  type MentionToken, type ShellRun,
} from "../../acp/composer";
import { listComposerFiles } from "../../acp/fileIndex";
import { composerEditText, composerReadLines, composerRunShell, type ComposerFileList } from "../../ipc/composer";
import { acpLauncherKey, matchesAcpLauncher, restoreAcpHistory } from "../../acp/conversation";
import { cleanAcpText } from "../../acp/decode";
import { promptHistory, type RecalledPrompt } from "../../acp/promptHistory";
import {
  acpFileLink, isAcpClearCommand, isAcpCommandPrefix, isAcpSlashCommand, matchAcpCommands, MAX_ACP_FILES,
  opensAcpModelPicker, type AcpFileLink,
} from "../../acp/promptInput";
import { distanceToEnd, NEAR_END_PX, shouldFollow, type ScrollInput, type ScrollMark } from "../../acp/scroll";
import { onAcpDrop } from "../../acp/dropBus";
import { attachmentNames, imageBlock, imageLimitError, MAX_IMAGES, promptTooLarge } from "../../acp/images";
import { AcpImageView } from "./AcpImageView";
import { AcpSearch, focusAcpSearch } from "./AcpSearch";
import "./AcpTranscriptOps.css";
import { exportAcpConversation, onAcpExport } from "../../commands/acpExport";
import { useImageAttachments } from "./useImageAttachments";
import { contextLeftPercent, TRANSCRIPT_ENTRY_CAP } from "../../acp/transcript";
import type { AvailableCommand, ConfigOption, ContentBlock } from "../../acp/types";
import { getProfile, listLaunchers } from "../../agents/registry";
import { focusActiveTerminal, handleDismissKey, recoverLostFocus } from "../../focus/focusUtils";
import { hasNonShiftModifier } from "../../focus/listNav";
import { useT } from "../../i18n";
import { pickFiles } from "../../ipc/dialog";
import { openExternalUrl } from "../../ipc/opener";
import { useSessionStore, type Session } from "../../store/sessions";
import { AcpElicitations, focusElicitation } from "./AcpElicitation";
import { useSettingsStore } from "../../store/settings";
import { useUiStore } from "../../store/ui";
import { useAcpAutoApprove } from "../../store/acpAutoApprove";
import { autoApproveBlock } from "../../phone/access";
import { truncatePermissionDetails } from "../../acp/permissionText";
import { formatTokensPerSecond, tokensPerSecond } from "../../acp/turnStats";
import type { AcpInstallGuide } from "../../agents/types";
import { SidebarMenu } from "../SessionSidebar/SidebarMenu";
import { AgentMark } from "../AgentMark/AgentMark";
import { TranscriptEntries } from "./AcpTranscript";
import { SessionNotices } from "./AcpSessionEntries";
import { SubagentBar } from "./AcpSubagents";
import { subscribeOnFrame } from "./subscribeOnFrame";
import { AcpTrafficControls, AcpTrafficDialog } from "./AcpTraffic";
import { AcpWorkers } from "./AcpWorkers";
import { formatElapsed, useVisibleNow } from "./elapsed";
import "./AcpView.css";

const statusSymbols = {
  idle: "−",
  starting: "…",
  ready: "✓",
  running: "…",
  approval: "!",
  question: "?",
  exited: "×",
} as const;

function AdapterSetup({ command, guide }: { command: string; guide?: AcpInstallGuide }) {
  const t = useT();
  const [copyLabel, setCopyLabel] = useState("acp.copyInstall");
  const install = guide?.command;
  const docs = guide?.docs;

  async function copyInstall() {
    if (!install) return;
    try {
      await navigator.clipboard.writeText(install);
      setCopyLabel("acp.copied");
    } catch {
      setCopyLabel("acp.copyFailed");
    }
  }

  return <div className="acp-setup">
    <div>{t(guide ? "acp.installInTerminal" : "acp.hintInstall", { command })}</div>
    {guide && <>
      {install && <pre><code>{install}</code></pre>}
      <div className="acp-setup-actions">
        {install && <button type="button" aria-live="polite" onClick={() => void copyInstall()}>{t(copyLabel)}</button>}
        {docs && <button type="button" onClick={() => void openExternalUrl(docs)}>{t("acp.installDocs")}</button>}
      </div>
    </>}
    <div>{t("acp.installRetry")}</div>
  </div>;
}

function queuedPreview(queued: AcpPromptPayload): string {
  const text = cleanAcpText(queued.text).replace(/\s+/g, " ").trim();
  return text || [...queued.labels, ...attachmentNames([...queued.files, ...(queued.images ?? []).map(imageBlock)])].join(", ");
}

function getAgentName(session: Session | undefined): string {
  if (!session?.acp) return "";
  const profile = getProfile(session.agentId);
  const label = cleanAcpText(session.agentLabel ?? "").trim();
  if (profile.id !== "generic") return label || cleanAcpText(profile.label).trim();
  return session.agentId === null || label !== profile.label ? label : "";
}

type SelectConfig = Extract<ConfigOption, { type: "select" }>;

/** 以 URI 去重，保留先出現的（檔案選擇器加的在前，`@` 提及在後）。 */
function uniqueLinks(links: readonly AcpFileLink[]): AcpFileLink[] {
  return [...new Map(links.map((file) => [file.uri, file])).values()];
}

function configChoices(option: SelectConfig) {
  return option.options.flatMap((item) => "options" in item ? item.options : [item]);
}

function selectedConfigLabel(option: SelectConfig | undefined) {
  if (!option) return "";
  const label = configChoices(option).find((choice) => choice.value === option.currentValue)?.name;
  return cleanAcpText(label ?? option.currentValue).trim();
}

function ModelPicker({ id, model, effort, active, disabled, pending, error, onClose }: {
  id: string;
  model?: SelectConfig;
  effort?: SelectConfig;
  active: boolean;
  disabled: boolean;
  pending?: boolean;
  error?: string;
  onClose: (restoreFocus: boolean) => void;
}) {
  const t = useT();
  const [choosingEffort, setChoosingEffort] = useState(false);
  const isModelStep = !choosingEffort && !!model;
  const option = isModelStep ? model : effort;
  const choices = option ? configChoices(option) : [];
  const panel = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!active || pending || list.current?.contains(document.activeElement)) return;
    const current = list.current?.querySelector<HTMLButtonElement>('[aria-current="true"]');
    (current ?? list.current?.querySelector("button") ?? close.current)?.focus();
  }, [active, option?.id, option?.currentValue, pending]);

  async function confirm(value: string) {
    if (!option || disabled || !await setAcpSessionConfig(id, option.id, value) || !panel.current) return;
    if (isModelStep) {
      // The adapter can change the supported effort levels after a model switch.
      const options = getAcpView(id).transcript.configOptions;
      if (options?.some((item) => item.category === "thought_level" && item.type === "select" && configChoices(item).length)) {
        setChoosingEffort(true);
        return;
      }
    }
    onClose(panel.current.contains(document.activeElement));
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (handleDismissKey(event, () => onClose(true))) return;
    if (event.repeat && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    if (!list.current?.contains(document.activeElement)) return;
    const buttons = Array.from(list.current.querySelectorAll("button"));
    const index = buttons.findIndex((button) => button === document.activeElement);
    const step = event.key === "ArrowDown" ? 1 : -1;
    event.preventDefault();
    buttons[(index + step + buttons.length) % buttons.length]?.focus();
  }

  const stepLabel = t(isModelStep ? "acp.model" : "acp.reasoningEffort");
  return <div className="acp-model-picker" ref={panel} role="group" aria-label={t("acp.modelPicker")} onKeyDown={onKeyDown}>
    {choices.length ? <>
      <strong>{stepLabel}</strong>
      <ul className="acp-command-list acp-model-options" ref={list} aria-label={stepLabel}>
        {choices.map(({ value, name, description }) => <li key={value}>
          <button type="button" aria-current={value === option?.currentValue ? "true" : undefined} aria-disabled={disabled}
            title={description} onClick={() => void confirm(value)}>
            <code><span aria-hidden="true">{value === option?.currentValue ? "✓" : " "}</span> {name}</code>
            {description && <span className="acp-command-description">{description}</span>}
          </button>
        </li>)}
      </ul>
      <div className="acp-command-keys">{t("acp.modelKeys")}</div>
    </> : <>
      <div role="status">{t("acp.modelUnavailable")}</div>
      <button type="button" ref={close} onClick={() => onClose(true)}>{t("acp.modelDone")}</button>
    </>}
    {!pending && error && <div role="alert">{t("acp.modelError")} <span>{error}</span></div>}
    {pending && <div role="status">{t("acp.modelUpdating")}</div>}
  </div>;
}

function WorkingLine({ startedAt }: { startedAt: number }) {
  const t = useT();
  const [now, visibleRef] = useVisibleNow();
  return <div className="acp-working" ref={visibleRef}>
    <span aria-hidden="true">•</span> {t("acp.working", { duration: formatElapsed(t, startedAt, now) })}
  </div>;
}

export function AcpView({ id, restored, active }: { id: string; restored: boolean; active: boolean }) {
  const t = useT();
  const fontSize = useSettingsStore((state) => state.fontSize);
  const session = useSessionStore((state) => state.sessions.find((item) => item.id === id));
  const view = useSyncExternalStore(
    (listener) => subscribeOnFrame(id, listener),
    () => getAcpView(id),
  );
  const [draft, setDraft] = useState("");
  const [showModelPicker, setShowModelPicker] = useState(false);
  const [showLatest, setShowLatest] = useState(false);
  const [skipHandoff, setSkipHandoff] = useState<string>();
  const [handoffChanged, setHandoffChanged] = useState(false);
  const [files, setFiles] = useState<AcpFileLink[]>([]);
  const [fileError, setFileError] = useState(false);
  const pasted = useImageAttachments();
  const [commandIndex, setCommandIndex] = useState(0);
  const [commandsOpen, setCommandsOpen] = useState(false);
  const [caretRequest, setCaretRequest] = useState(0);
  // 開始瀏覽時取快照，之後新增的對話紀錄不會讓位置跑掉。
  const browsing = useRef<{ prompts: RecalledPrompt[]; index: number; stash: RecalledPrompt }>(null);
  // `!` shell 模式、shell 結果附件（下一則訊息的參考內容）、執行中的 shell 指令數。
  const [shellMode, setShellMode] = useState(false);
  const [shellContexts, setShellContexts] = useState<ShellRun[]>([]);
  const [shellRunning, setShellRunning] = useState(0);
  // Ctrl+E 外部編輯器：編輯期間輸入框唯讀；editToken 讓「停止等待」之後回來的結果被忽略。
  const [editing, setEditing] = useState(false);
  const editToken = useRef(0);
  // 送出前解析 `@` 提及（讀行範圍）期間輸入框唯讀。
  const [preparing, setPreparing] = useState(false);
  const [composeError, setComposeError] = useState<string>();
  const [flash, setFlash] = useState<{ text: string; at: number }>();
  const flashSeq = useRef(0);
  // `@` 檔案提及選單。
  const [mention, setMention] = useState<MentionToken>();
  const [mentionIndex, setMentionIndex] = useState(0);
  const [fileIndex, setFileIndex] = useState<{ cwd: string; list?: ComposerFileList; failed?: boolean }>();
  const selectedMention = useRef<HTMLButtonElement>(null);
  const acpEditor = useSettingsStore((state) => state.acpEditor);
  const showThoughts = useSettingsStore((state) => state.acpShowThoughts);
  const setShowThoughts = useSettingsStore((state) => state.setAcpShowThoughts);
  const autoApprove = useAcpAutoApprove((state) => !!state.ids[id]);
  const toggleAutoApprove = useAcpAutoApprove((state) => state.toggle);
  const autoApproveLock = useSessionStore((state) => autoApproveBlock(state.sessions.find((s) => s.id === id)));
  // 已開啟時不鎖，關閉一律允許。
  const autoLocked = autoApproveLock && !autoApprove ? t(`phone.block.${autoApproveLock}`) : undefined;
  // 審批內容太長時先截斷；展開狀態綁在那一筆請求上，換下一筆就回到截斷。
  const [expandedPermission, setExpandedPermission] = useState<object>();
  const jump = useUiStore((state) => state.acpJump);
  const handledJump = useRef(useUiStore.getState().acpJump?.seq ?? 0);
  const defaultShell = useSettingsStore((state) => state.defaultShell);
  const selectedOption = useRef<HTMLButtonElement>(null);
  const picking = useRef(false);
  const pane = useRef<HTMLElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const statusControl = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLFormElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const history = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const scrollMark = useRef<ScrollMark>({ top: 0, height: 0, client: 0 });
  /** until 之前的捲動可能來自這個輸入；按住指標（拖曳捲軸）期間是 Infinity。 */
  const scrollInput = useRef<ScrollInput & { until: number }>({ direction: "unknown", until: 0 });
  const controlsOwnFocus = useRef(false);
  const searching = useUiStore((state) => state.searchSessionId === id);
  const canSend = view.phase === "ready" && !view.busy;
  // 執行中輸入框仍可使用：Enter 排隊、Ctrl+Enter 插話、`!` 執行本機指令。
  const canCompose = view.phase === "ready";
  const sendsNow = canSend && !view.permission && !view.configPending;
  const showStart = view.phase === "idle" && restored;
  const showLaunch = showStart || view.canRetry;
  const command = cleanAcpText(session?.acp?.command ?? "").trim();
  const directory = view.cwd ?? session?.cwd;
  const cwd = cleanAcpText(directory ?? "~");
  const adapter = command.split(/[\\/]/).pop() || command;
  const agentName = getAgentName(session) || adapter || t("acp.role.agent");
  const asking = view.elicitations?.some(({ request }) => request.blocking);
  const status = view.permission ? "approval" : asking ? "question" : view.busy || view.working ? "running" : view.phase;
  const statusKey = status === "approval" || status === "question" || status === "running" ? "acp." + status : "acp.phase." + status;
  const statusLabel = t(statusKey);
  const storedHistory = session?.acpConversation?.history;
  const restoredEntries = useMemo(() => restoreAcpHistory(storedHistory ?? []), [storedHistory]);
  const entries = view.phase === "idle" ? restoredEntries : view.transcript.entries;
  const hasHistory = entries.length > 0 || view.notices.length > 0;
  const acpLaunch = session?.acp;
  const acpLaunchers = listLaunchers().filter(({ acp }) => acp);
  const currentLauncher = acpLaunch && acpLaunchers.find((launcher) =>
    matchesAcpLauncher(launcher, session?.acpConversation?.activeKey, acpLaunch, session?.agentId ?? null));
  const alternatives = acpLaunchers.filter((launcher) => launcher !== currentLauncher);
  const permission = view.permission;
  const usage = view.transcript.usage;
  const tps = tokensPerSecond(view.lastTurnStats);
  const contextRemaining = usage && contextLeftPercent(usage.used, usage.size);
  const config = view.transcript.configOptions?.filter((item): item is SelectConfig => item.type === "select");
  const modelConfig = config?.find((item) => item.category === "model" && configChoices(item).length);
  const effortConfig = config?.find((item) => item.category === "thought_level" && configChoices(item).length);
  const modeConfig = config?.find((item) => item.category === "mode");
  const toggles = view.transcript.configOptions?.filter((item) => item.type === "boolean") ?? [];
  const modes = !modeConfig && view.transcript.modes
    ? { ...view.transcript.modes, currentModeId: view.transcript.currentModeId ?? view.transcript.modes.currentModeId }
    : undefined;
  const mode = selectedConfigLabel(modeConfig) || modes?.availableModes.find(({ id }) => id === modes.currentModeId)?.name;
  const model = selectedConfigLabel(modelConfig);
  const effort = selectedConfigLabel(effortConfig);
  const hasModelConfig = !!(modelConfig || effortConfig);
  const settingsLabel = [model, effort].filter(Boolean).join(" ");
  const handoff = canSend ? getAcpHandoff(id) : undefined;
  const handoffKey = handoff && session?.acp?.sessionId
    ? JSON.stringify([session.acp.sessionId, session.acpConversation?.activeKey, handoff])
    : undefined;
  const authFailure = view.startupFailure?.kind === "authRequired" ? view.startupFailure : undefined;
  const { availableCommands } = view.transcript;
  const clearCommand = isAcpClearCommand(draft);
  const slashCommand = !clearCommand && isAcpSlashCommand(draft, availableCommands);
  const showCommands = canCompose && !shellMode && commandsOpen && !showModelPicker;
  const commands = showCommands
    ? matchAcpCommands(isAcpCommandPrefix(draft) ? draft : "/", availableCommands,
      hasModelConfig ? t("acp.modelShortcut") : undefined, t("acp.clearShortcut"))
    : [];
  const selectedIndex = commandIndex < commands.length ? commandIndex : 0;
  const selected = commands[selectedIndex];
  const commandListId = id + "-acp-commands";
  const workingDir = view.cwd;
  const showMentions = canCompose && !shellMode && !showCommands && !showModelPicker && mention !== undefined && !!workingDir;
  const mentionList = showMentions && fileIndex?.cwd === workingDir ? fileIndex.list : undefined;
  const mentionMatches = useMemo(
    () => mentionList && mention ? fuzzyMatchFiles(mention.query, mentionList.files) : [],
    [mentionList, mention],
  );
  const mentionSelectedIndex = mentionIndex < mentionMatches.length ? mentionIndex : 0;
  const mentionSelected = mentionMatches[mentionSelectedIndex];
  const mentionListId = id + "-acp-mentions";
  const modeCount = modeConfig ? configChoices(modeConfig).length : modes?.availableModes.length ?? 0;
  const hasContent = !!draft.trim() || files.length > 0 || shellContexts.length > 0 || pasted.images.length > 0;
  const listboxId = selected ? commandListId : mentionSelected ? mentionListId : undefined;
  const activeOption = selected ? commandListId + "-" + selectedIndex
    : mentionSelected ? mentionListId + "-" + mentionSelectedIndex : undefined;
  const suggestion = canSend && !shellMode && !draft && !files.length && !shellContexts.length && !pasted.images.length
    ? view.suggestions?.[0] : undefined;

  // 程式填入的內容不展開斜線清單，否則方向鍵會被清單接走。
  const fillComposer = useCallback(({ text, files }: RecalledPrompt) => {
    setDraft(text);
    setFiles(files.slice(0, MAX_ACP_FILES));
    setFileError(files.length > MAX_ACP_FILES);
    setCommandIndex(0);
    setCommandsOpen(false);
    setCaretRequest((request) => request + 1);
  }, []);

  useLayoutEffect(() => {
    const element = input.current;
    // WebKit 對沒有焦點的欄位設定選取範圍，可能把焦點搶過去。
    if (!caretRequest || !element || document.activeElement !== element) return;
    element.setSelectionRange(element.value.length, element.value.length);
    element.scrollTop = element.scrollHeight;
  }, [caretRequest]);

  useEffect(() => {
    if (!view.restore) return;
    // 在回呼裡才取用：被取消的 frame 會把提示留給下一次執行。
    const frame = requestAnimationFrame(() => {
      const restored = takeAcpRestore(id);
      if (!restored || draft || files.length || shellContexts.length || pasted.images.length) return;
      browsing.current = null;
      fillComposer(restored);
    });
    return () => cancelAnimationFrame(frame);
  }, [id, view.restore, draft, files.length, shellContexts.length, pasted.images.length, fillComposer]);

  useEffect(() => {
    if (!showMentions || !workingDir) return;
    let live = true;
    listComposerFiles(workingDir).then(
      (list) => { if (live) setFileIndex({ cwd: workingDir, list }); },
      () => { if (live) setFileIndex({ cwd: workingDir, list: { files: [], truncated: false, git: false }, failed: true }); },
    );
    return () => { live = false; };
  }, [showMentions, workingDir]);

  useLayoutEffect(() => {
    if (active) selectedMention.current?.scrollIntoView({ block: "nearest" });
  }, [active, mentionSelectedIndex, mentionSelected]);

  useEffect(() => {
    if (!flash) return;
    const timer = window.setTimeout(() => setFlash(undefined), 2_500);
    return () => window.clearTimeout(timer);
  }, [flash]);

  useLayoutEffect(() => {
    if (active) selectedOption.current?.scrollIntoView({ block: "nearest" });
  }, [active, selectedIndex, selected?.name, draft]);

  useEffect(() => {
    if (!restored) startAcp(id);
  }, [id, restored]);

  // OS 拖放的檔案（由 App 依落點分派）：不論目前是否就緒都先收成附件，避免遺失。
  useEffect(() => onAcpDrop(id, (paths) => {
    addPaths(paths);
    requestAnimationFrame(() => input.current?.focus());
  }), [id]);

  useEffect(() => onAcpExport(id, (result) => setFlash({
    text: result.ok ? t("acp.export.saved", { path: result.path })
      : result.error ? t("acp.export.failed", { error: result.error }) : t("acp.export.empty"),
    at: ++flashSeq.current,
  })), [id, t]);

  function openSearch() {
    if (searching) focusAcpSearch(pane.current);
    else useUiStore.getState().setSearchSessionId(id);
  }

  function closeSearch() {
    useUiStore.getState().setSearchSessionId(null);
    focusActiveTerminal();
  }

  const updateScroll = useCallback(() => {
    const element = scroll.current;
    if (!element) return;
    if (!element.clientHeight) {
      // 隱藏的 pane 保留跟隨狀態；尺寸歸零讓重新顯示時的位置變化不會被當成使用者捲動。
      scrollMark.current = { top: 0, height: 0, client: 0 };
      return;
    }
    const measure = (): ScrollMark =>
      ({ top: element.scrollTop, height: element.scrollHeight, client: element.clientHeight });
    stickToBottom.current = shouldFollow(
      stickToBottom.current, scrollMark.current, measure(),
      performance.now() < scrollInput.current.until ? scrollInput.current : undefined,
    );
    if (stickToBottom.current) element.scrollTop = element.scrollHeight;
    scrollMark.current = measure();
    setShowLatest(!stickToBottom.current && distanceToEnd(scrollMark.current) >= NEAR_END_PX);
  }, []);

  const jumpToLatest = useCallback(() => {
    stickToBottom.current = true;
    // 先前往上捲的平滑動畫可能還沒停，不能讓它取消這次跳轉。
    scrollInput.current = { direction: "down", until: performance.now() + 500 };
    const element = scroll.current;
    // 先移到結尾，updateScroll 才不會把目前位置當成使用者往上捲。
    if (element) element.scrollTop = element.scrollHeight;
    updateScroll();
  }, [updateScroll]);

  // 時間軸選了一則訊息：捲過去並短暫高亮（只處理一次，重新掛載不會重播舊的跳轉）。
  useEffect(() => {
    if (!jump || jump.sessionId !== id || jump.seq === handledJump.current) return;
    handledJump.current = jump.seq;
    const target = history.current?.querySelector(`:scope > [data-entry-index="${jump.index}"]`);
    if (!(target instanceof HTMLElement)) return;
    stickToBottom.current = false;
    target.scrollIntoView({ block: "start" });
    updateScroll();
    target.classList.add("acp-jump-flash");
    const timer = window.setTimeout(() => target.classList.remove("acp-jump-flash"), 1_800);
    return () => {
      window.clearTimeout(timer);
      target.classList.remove("acp-jump-flash");
    };
  }, [jump, id, updateScroll]);

  useLayoutEffect(() => {
    const element = scroll.current;
    const content = history.current;
    if (!element || !content) return;
    // Follow both streamed text and late layout changes (Markdown, split resize).
    const observer = new ResizeObserver(updateScroll);
    observer.observe(element);
    observer.observe(content);
    return () => observer.disconnect();
  }, [updateScroll]);

  useLayoutEffect(() => {
    if (!active) return;
    const container = pane.current?.closest(".pane");
    const origin = document.activeElement;
    const keepsFocus = ".space-navigation, [aria-modal='true'], dialog[open]";
    if (origin?.closest(keepsFocus)) return;

    // Let the click or keyboard action finish before claiming pane focus.
    const frame = requestAnimationFrame(() => {
      const focused = document.activeElement;
      if (container?.contains(focused) || focused?.closest(keepsFocus)) return;
      if (focused === origin || focused === document.body) focusActiveTerminal();
    });
    return () => cancelAnimationFrame(frame);
  }, [active]);

  useLayoutEffect(() => {
    if (!active) {
      controlsOwnFocus.current = false;
      return;
    }
    const focused = document.activeElement;
    const ownsFocus = focused === statusControl.current || (controlsOwnFocus.current &&
      (focused === document.body || composer.current?.contains(focused)));
    if (!ownsFocus) return;
    if (canCompose) input.current?.focus();
    else if (view.busy) cancel.current?.focus();
  }, [active, canCompose, view.busy]);

  function markScrollInput(direction: ScrollInput["direction"]) {
    const element = scroll.current;
    const end = direction === "down" && element ? element.scrollHeight - element.clientHeight : undefined;
    // 涵蓋按鍵與滾輪的平滑捲動。
    scrollInput.current = { direction, end, until: performance.now() + 500 };
  }

  function fillSuggestion() {
    if (!suggestion) return;
    browsing.current = null;
    fillComposer({ text: suggestion.text, files: [] });
    input.current?.focus();
  }

  /** 像 shell 一樣叫回歷史。回傳 false 代表把按鍵交給 textarea。 */
  function browseHistory(element: HTMLTextAreaElement, older: boolean): boolean {
    if (element.selectionStart !== element.selectionEnd) return false;
    const caret = element.selectionStart;
    const edge = older ? element.value.slice(0, caret) : element.value.slice(caret);
    if (edge.includes("\n")) return false;
    let state = browsing.current;
    if (!state) {
      if (!older) return false;
      const prompts = promptHistory(entries);
      if (!prompts.length) return false;
      state = { prompts, index: prompts.length, stash: { text: draft, files } };
    }
    const index = state.index + (older ? -1 : 1);
    if (index < 0) return true;
    const prompt = state.prompts[index];
    browsing.current = prompt ? { ...state, index } : null;
    fillComposer(prompt ?? state.stash);
    return true;
  }

  function toggleCommands() {
    if (!draft.trim()) setDraft("/");
    setCommandIndex(0);
    setShowModelPicker(false);
    setCommandsOpen(!showCommands);
    input.current?.focus();
  }

  function completeCommand(command: AvailableCommand) {
    browsing.current = null;
    const args = isAcpCommandPrefix(draft) ? "" : draft;
    setDraft("/" + command.name + " " + args);
    setCommandsOpen(false);
    input.current?.focus();
  }

  function openModelPicker() {
    if (isAcpCommandPrefix(draft) || draft.trim() === "/model") setDraft("");
    setCommandsOpen(false);
    setShowModelPicker(true);
  }

  /** 檔案選擇器與拖放共用：轉成 resource_link、去重並套用數量上限。只用 setter，可在舊的 closure 呼叫。 */
  function addPaths(paths: readonly string[]) {
    const links = paths.map((path) => acpFileLink(path)).filter((file) => file !== undefined);
    setFiles((previous) => {
      const combined = uniqueLinks([...previous, ...links]);
      if (paths.length !== links.length || combined.length > MAX_ACP_FILES) setFileError(true);
      return combined.slice(0, MAX_ACP_FILES);
    });
  }

  async function addFiles() {
    if (!canCompose || picking.current) return;
    picking.current = true;
    setFileError(false);
    try {
      addPaths(await pickFiles(directory));
      if (draft.trim() === "@") setDraft("");
    } catch {
      setFileError(true);
    } finally {
      picking.current = false;
      input.current?.focus();
    }
  }

  /** 把排隊的訊息放回輸入框：文字接在目前草稿前面，選擇器的檔案與 shell 結果還原成 chip。 */
  function restoreQueued() {
    const queued = clearAcpQueue(id);
    if (!queued) return;
    const restore = queued.restore ?? { files: queued.files, shellRuns: [] };
    browsing.current = null;
    setDraft((current) => current.trim() ? queued.text + "\n" + current : queued.text);
    setFiles((previous) => uniqueLinks([...restore.files, ...previous]).slice(0, MAX_ACP_FILES));
    setShellContexts((previous) => [...restore.shellRuns, ...previous].slice(-MAX_SHELL_CONTEXTS));
    pasted.restore(queued.images ?? []);
    setCommandsOpen(false);
    setMention(undefined);
    setShellMode(false);
    input.current?.focus();
  }

  function resetComposer() {
    browsing.current = null;
    setDraft("");
    setCommandsOpen(false);
    setMention(undefined);
    setFiles([]);
    setFileError(false);
    pasted.reset();
    setShellContexts([]);
    setComposeError(undefined);
    setSkipHandoff(undefined);
    setHandoffChanged(false);
  }

  /**
   * 把草稿整理成要送出的內容：`@path` 轉成 resource_link、`@path#行範圍` 讀出內容
   * （支援 embeddedContext 時送 embedded resource，否則送文字），shell 結果轉成 text block。
   */
  async function preparePayload(text: string): Promise<AcpPromptPayload | undefined> {
    const context: ContentBlock[] = shellContexts.map((run) => shellContextBlock(run));
    const labels = shellContexts.map(shellRunLabel);
    const links: AcpFileLink[] = [];
    const cwd = view.cwd;
    if (cwd && /(^|\s)@/.test(text)) {
      let known = new Set<string>();
      try {
        known = new Set((await listComposerFiles(cwd)).files);
      } catch {
        // 拿不到清單時 `@` 詞維持一般文字。
      }
      for (const item of parseMentions(text, known)) {
        if (item.start === undefined || item.end === undefined) {
          const link = acpFileLink(joinCwd(cwd, item.path));
          if (link) links.push({ ...link, name: item.path });
          continue;
        }
        try {
          const range = await composerReadLines(cwd, item.path, item.start, item.end);
          const link = acpFileLink(range.path);
          context.push(view.embeddedContext && link
            ? rangedResource(link.uri, range.start, range.end, range.text)
            : rangedText(item.path, range.start, range.end, range.text, range.truncated));
          labels.push(mentionLabel({ path: item.path, start: range.start, end: range.end }));
        } catch (error) {
          setComposeError(t("acp.mentionError", { path: mentionLabel(item), error: String(error) }));
          return;
        }
      }
    }
    const combined = uniqueLinks([...files, ...links]);
    const ranged = labels.length - shellContexts.length;
    if (combined.length + ranged > MAX_ACP_FILES) {
      setFileError(true);
      return;
    }
    return { text, files: combined, context, labels, restore: { files, shellRuns: shellContexts }, images: pasted.images };
  }

  async function submit(interject = false) {
    if (shellMode) {
      void runShell();
      return;
    }
    if (editing || preparing || pasted.reading || !hasContent) return;
    browsing.current = null;
    if (draft.trim() === "@" && !files.length && !shellContexts.length && !pasted.images.length) {
      void addFiles();
      return;
    }
    if (opensAcpModelPicker(draft, hasModelConfig, availableCommands)) {
      if (canSend) openModelPicker();
      return;
    }
    if (sendsNow && clearCommand) {
      resetComposer();
      void clearAcpConversation(id).then((cleared) => {
        if (cleared) jumpToLatest();
      });
      return;
    }
    // 切換到不支援圖片的 agent 後，附件仍在：擋下並提示，不默默丟掉。
    if (pasted.images.length) {
      const reason = view.imagePrompt ? imageLimitError(pasted.images) : "unsupported";
      if (reason) {
        pasted.setError(reason);
        return;
      }
    }
    const text = draft;
    setPreparing(true);
    setComposeError(undefined);
    let payload: AcpPromptPayload | undefined;
    try {
      payload = await preparePayload(text);
    } finally {
      setPreparing(false);
    }
    if (!payload) return;
    const current = getAcpView(id);
    if (current.phase !== "ready") return;
    if (payload.images?.length && promptTooLarge([
      { type: "text", text: payload.text }, ...payload.context, ...payload.files, ...payload.images.map(imageBlock),
    ])) {
      pasted.setError("promptTooLarge");
      return;
    }
    if (!current.busy && !current.permission && !current.configPending) {
      const result = sendAcpPrompt(id, payload.text, {
        handoff: handoff && skipHandoff !== handoffKey ? handoff : null,
        files: payload.files, context: payload.context, labels: payload.labels, images: payload.images,
      });
      if (result.ok) {
        resetComposer();
        jumpToLatest();
      } else if (result.reason === "handoff_changed") {
        setHandoffChanged(true);
      } else if (result.reason === "too_large") {
        // 加上交接內容後才超過上限。
        pasted.setError("promptTooLarge");
      } else if (result.reason === "image_unsupported") {
        pasted.setError("unsupported");
      }
      return;
    }
    // 執行中：Enter 排隊（取代原本那則），Ctrl+Enter 插話（先取消本輪）。
    if (queueAcpPrompt(id, payload, interject && current.busy)) resetComposer();
  }

  async function runShell() {
    const command = draft.trim();
    const cwd = view.cwd;
    if (!command || !cwd || editing) return;
    const shellId = addAcpShellEntry(id, command, cwd);
    if (!shellId) return;
    setDraft("");
    setShellMode(false);
    jumpToLatest();
    setShellRunning((count) => count + 1);
    try {
      const result = await composerRunShell(cwd, command, defaultShell);
      finishAcpShellEntry(id, shellId, {
        exitCode: result.exitCode, output: shellOutputText(result), truncated: result.truncated, timedOut: result.timedOut,
      });
      setShellContexts((list) => addShellContext(list, { id: shellId, command, cwd, ...result }));
    } catch (error) {
      finishAcpShellEntry(id, shellId, { failed: true, output: String(error) });
    } finally {
      setShellRunning((count) => count - 1);
    }
  }

  async function openEditor() {
    if (editing || !canCompose) return;
    const token = ++editToken.current;
    setEditing(true);
    setComposeError(undefined);
    try {
      const result = await composerEditText(draft, acpEditor, view.cwd);
      if (editToken.current !== token) return;
      if (result.returnedEarly) setComposeError(t("acp.editorReturnedEarly"));
      else {
        const text = normalizeEditedText(result.text);
        setDraft(text);
        setCommandsOpen(isAcpCommandPrefix(text));
        setMention(undefined);
      }
    } catch (error) {
      if (editToken.current !== token) return;
      setComposeError(String(error) === "no_editor" ? t("acp.editorMissing") : t("acp.editorError", { error: String(error) }));
    } finally {
      if (editToken.current === token) {
        setEditing(false);
        requestAnimationFrame(() => input.current?.focus());
      }
    }
  }

  function stopEditor() {
    editToken.current++;
    setEditing(false);
    input.current?.focus();
  }

  function showCycleResult(result: AcpCycleResult, switchedKey: string) {
    const text = result.ok ? t(switchedKey, { name: result.name })
      : result.reason === "busy" ? t("acp.switchBusy")
        : result.reason === "unavailable" ? t("acp.switchUnavailable") : undefined;
    // 序號讓同一段文字連續出現時也會重新計時。
    if (text) setFlash({ text, at: ++flashSeq.current });
  }

  function updateMention(value: string, caret: number | null) {
    const token = caret === null ? undefined : activeMention(value, caret);
    setMention((previous) => previous?.start === token?.start && previous?.query === token?.query && previous?.end === token?.end
      ? previous : token);
    if (token?.query !== mention?.query) setMentionIndex(0);
  }

  function completeMentionWith(path: string) {
    if (!mention) return;
    const next = completeMention(draft, mention, path);
    setDraft(next.draft);
    setMention(undefined);
    requestAnimationFrame(() => {
      const element = input.current;
      if (!element) return;
      element.focus();
      // 這一格之間已經又打了字時不要把游標拉回去。
      if (element.value === next.draft) element.setSelectionRange(next.caret, next.caret);
    });
  }

  function answerPermission(answered: NonNullable<typeof permission>, optionId: string) {
    selectAcpPermission(id, answered, optionId);
    // 審批卡隨即消失，焦點回到輸入框（或下一張審批卡）。
    recoverLostFocus();
  }

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    // WebKit 只能從 keyCode 229 看出這個按鍵用來結束輸入法組字。
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.defaultPrevented) return;
    const inInput = event.target === input.current;
    const plain = !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey;
    // Ctrl+F（macOS 為 ⌘F，Ctrl+F 在文字框是游標右移）：對話內搜尋，同時擋掉 WebView 內建的尋找列。
    const mod = navigator.platform.startsWith("Mac") ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    if (mod && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "f") {
      event.preventDefault();
      openSearch();
      return;
    }
    if (event.key === "F2" && plain && canCompose) {
      event.preventDefault();
      void cycleAcpModel(id).then((result) => showCycleResult(result, "acp.modelSwitched"));
      return;
    }
    if (inInput && event.key === "Tab" && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey && modeCount >= 2) {
      event.preventDefault();
      void cycleAcpMode(id).then((result) => showCycleResult(result, "acp.modeSwitched"));
      return;
    }
    // 焦點留在輸入框，直接翻閱對話。
    if (inInput && plain && (event.key === "PageUp" || event.key === "PageDown") && scroll.current) {
      event.preventDefault();
      const up = event.key === "PageUp";
      markScrollInput(up ? "up" : "down");
      scroll.current.scrollBy({ top: (up ? -0.9 : 0.9) * scroll.current.clientHeight });
      return;
    }
    if (inInput && event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "e") {
      event.preventDefault();
      void openEditor();
      return;
    }
    if (showCommands && handleDismissKey(event, () => setCommandsOpen(false))) return;
    if (showMentions && handleDismissKey(event, () => setMention(undefined))) return;
    if (inInput && shellMode && (event.key === "Escape" || (event.key === "Backspace" && !draft))) {
      event.preventDefault();
      event.stopPropagation();
      setShellMode(false);
      return;
    }
    if (inInput && !shellMode && !draft && event.key === "!" && !event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault();
      setShellMode(true);
      setCommandsOpen(false);
      setMention(undefined);
      return;
    }
    if (inInput && mentionSelected && plain) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setMentionIndex((mentionSelectedIndex + step + mentionMatches.length) % mentionMatches.length);
        return;
      }
      if (event.key === "Tab" || event.key === "Enter") {
        event.preventDefault();
        completeMentionWith(mentionSelected);
        return;
      }
    }
    if (inInput && selected && plain) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setCommandIndex((selectedIndex + step + commands.length) % commands.length);
        return;
      }
      if (event.key === "Enter" && selected.name === "model" && hasModelConfig) {
        event.preventDefault();
        openModelPicker();
        return;
      }
      if (event.key === "Tab" || (event.key === "Enter" && "/" + selected.name !== draft)) {
        event.preventDefault();
        completeCommand(selected);
        return;
      }
    }
    if (inInput && input.current && plain) {
      if (suggestion && (event.key === "Tab" || event.key === "ArrowRight")) {
        event.preventDefault();
        fillSuggestion();
        return;
      }
      // 有提問待回答時，空白輸入框的 ↑ 優先回到表單，不叫回提示歷史。
      if (event.key === "ArrowUp" && !draft && focusElicitation(pane.current)) {
        event.preventDefault();
        return;
      }
      if ((event.key === "ArrowUp" || event.key === "ArrowDown") &&
          browseHistory(input.current, event.key === "ArrowUp")) {
        event.preventDefault();
        return;
      }
    }
    if (inInput && event.key === "Enter" && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      void submit(event.ctrlKey || event.metaKey);
    } else if (view.busy && (
      (event.key === "Escape" && !draft) ||
      (event.ctrlKey && event.key.toLowerCase() === "c" && !window.getSelection()?.toString())
    )) {
      event.preventDefault();
      cancelAcpTurn(id);
    }
  }

  return (
    <section ref={pane} className="acp-pane" data-agent={session?.agentId ?? undefined} style={{ fontSize }}
      aria-label={t("acp.conversation", { agent: agentName })} onKeyDown={onKeyDown}>
      <header className="acp-header">
        <AgentMark agentId={session?.agentId} />
        <div className="acp-agent-identity">
          <strong className="acp-agent-name" title={agentName}>{agentName}</strong>
          {alternatives.length > 0 && <SidebarMenu
            label={t("acp.switchAgent")}
            triggerText="⇄"
            triggerClass="acp-switch-agent"
            menuClass="acp-switch-agent-menu"
            disabled={view.phase === "starting" || view.busy || !!view.permission || view.configPending}
            items={alternatives.map((launcher) => ({
              id: acpLauncherKey(launcher), label: launcher.label, mode: "ACP", agentId: launcher.profileId,
              onSelect: () => void switchAcpAgent(id, launcher),
            }))}
          />}
        </div>
        <code className="acp-cwd" title={cwd}><bdi>{cwd}</bdi></code>
        <div role="status" className="acp-status" data-state={status} ref={statusControl} title={statusLabel}
          tabIndex={-1} data-acp-focus={!canSend && !view.busy && !showLaunch && !view.permission && !asking ? "" : undefined}>
          <span className="acp-status-dot" aria-hidden="true" />
          <span className="acp-status-symbol" data-symbol={statusSymbols[status]} aria-hidden="true" />
          <span className="acp-status-label">{statusLabel}</span>
        </div>
        {contextRemaining !== undefined && <span className="acp-context">
          {t("toolbar.contextLeftValue", { percent: Math.floor(contextRemaining) })}
        </span>}
        {tps !== undefined && view.lastTurnStats && <span className="acp-tps"
          title={t("acp.tokensPerSecondTitle", {
            tokens: view.lastTurnStats.outputTokens, seconds: (view.lastTurnStats.durationMs / 1000).toFixed(1),
          })}>
          {t("acp.tokensPerSecond", { value: formatTokensPerSecond(tps) })}
        </span>}
        <button type="button" className="acp-header-toggle acp-history-open" aria-haspopup="dialog" aria-label={t("acp.historyLabel")}
          aria-disabled={!(view.phase === "ready" && view.sessionHistory) || undefined}
          title={t(view.phase !== "ready" ? "acp.historyNotReady" : view.sessionHistory ? "acp.historyOpen" : "acp.historyUnsupported")}
          onClick={() => {
            if (view.phase === "ready" && view.sessionHistory) useUiStore.getState().setHistorySessionId(id);
          }}>
          <span aria-hidden="true">↺</span><span className="acp-history-label">{t("acp.historyLabel")}</span>
        </button>
        <button type="button" className="acp-header-toggle" aria-pressed={showThoughts}
          title={t(showThoughts ? "acp.thoughtsHide" : "acp.thoughtsShow")}
          onClick={() => setShowThoughts(!showThoughts)}>
          {t("acp.thoughtsToggleLabel")}
        </button>
        <button type="button" className="acp-header-toggle acp-auto-toggle" role="switch" aria-checked={autoApprove}
          data-on={autoApprove || undefined}
          title={autoLocked ?? t(autoApprove ? "acp.autoApproveOn" : "acp.autoApproveOff")}
          aria-disabled={autoLocked ? true : undefined} aria-description={autoLocked}
          onClick={() => toggleAutoApprove(id)}>
          {autoApprove ? "⚠ " + t("acp.autoApproveBadge") : t("acp.autoApprove")}
        </button>
        <details className="acp-connection" onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
        }} onKeyDown={(event) => {
          if (event.key === "Escape" && event.currentTarget.open) {
            event.preventDefault();
            event.currentTarget.open = false;
            event.currentTarget.querySelector("summary")?.focus();
          }
        }}>
          <summary title={t("acp.connection")} aria-label={"ACP · " + t("acp.connection")}>ACP</summary>
          <div className="acp-connection-details" tabIndex={-1}>
            <strong>{t("acp.connection")}</strong>
            {command && <code className="acp-adapter">{command}</code>}
            <code>{cwd}</code>
            <button type="button" className="acp-history-menu" onClick={(event) => {
              const details = event.currentTarget.closest("details");
              if (details) details.open = false;
              // 對話框關閉後焦點要回到看得見的地方。
              details?.querySelector("summary")?.focus();
              useUiStore.getState().setHistorySessionId(id);
            }}>{t("acp.historyLabel")}</button>
            {[{ label: "acp.search.open", run: openSearch }, { label: "acp.export.action", run: () => void exportAcpConversation(id) }]
              .map(({ label, run }) => <button type="button" key={label} onClick={(event) => {
                const details = event.currentTarget.closest("details");
                if (details) details.open = false;
                run();
              }}>{t(label)}</button>)}
            <AcpTrafficControls paneId={id} />
          </div>
        </details>
      </header>
      <AcpTrafficDialog paneId={id} />
      <div className="acp-body">
        <div className="acp-history">
          {searching && <AcpSearch scroll={scroll} content={history} onClose={closeSearch}
            onReveal={() => { stickToBottom.current = false; }} />}
          <div className="acp-transcript" ref={scroll} tabIndex={hasHistory ? 0 : undefined}
            role={hasHistory ? "region" : undefined} aria-label={hasHistory ? t("acp.history") : undefined}
            // 跟隨時由這裡控制位置；瀏覽器的捲動錨定會往上修正，看起來像使用者捲動。
            style={{ overflowAnchor: showLatest ? undefined : "none" }}
            onScroll={updateScroll}
            onWheel={(event) => { if (event.deltaY) markScrollInput(event.deltaY < 0 ? "up" : "down"); }}
            onTouchMove={() => markScrollInput("unknown")}
            onKeyDown={(event) => {
              // 焦點在對話紀錄本身（Ctrl+A [ 或 Tab）：與 Diff 相同的捲動鍵，Esc 回輸入框。
              if (event.target === event.currentTarget && !hasNonShiftModifier(event)) {
                const element = event.currentTarget;
                const by = { j: 48, k: -48, g: -element.scrollHeight, G: element.scrollHeight }[event.key];
                if (by !== undefined) {
                  event.preventDefault();
                  markScrollInput(by < 0 ? "up" : "down");
                  element.scrollBy({ top: by });
                  return;
                }
              }
              if (event.key === "Escape" && !event.defaultPrevented) {
                event.preventDefault();
                event.stopPropagation();
                focusActiveTerminal();
                return;
              }
              if (["ArrowUp", "PageUp", "Home"].includes(event.key) || (event.key === " " && event.shiftKey)) markScrollInput("up");
              else if (["ArrowDown", "PageDown", "End", " "].includes(event.key)) markScrollInput("down");
            }}
            // 用 Tab 移到上方的按鈕時，瀏覽器會把它捲進畫面。
            onFocus={(event) => { if (event.target !== event.currentTarget) markScrollInput("unknown"); }}
            onPointerDown={() => { scrollInput.current = { direction: "unknown", until: Infinity }; }}
            onPointerMove={(event) => {
              // 拖曳捲軸時不一定收得到 pointerup，改由放開後的移動解除。
              if (!event.buttons && scrollInput.current.until === Infinity) markScrollInput("unknown");
            }}
            onPointerUp={() => markScrollInput("unknown")}
            onClickCapture={(event) => {
              // Keep a disclosure in place when the user expands a large output.
              if (event.target instanceof Element && event.target.closest("summary, .acp-subagent-toggle, .acp-subagent-link")) stickToBottom.current = false;
            }}>
            <div className="acp-entries" ref={history}>
              {view.replayGap && <div className="acp-entry acp-replay-gap" role="note">
                {t("acp.replayGap." + view.replayGap, { limit: TRANSCRIPT_ENTRY_CAP })}
              </div>}
              <TranscriptEntries entries={entries} agentName={agentName} sessionId={id}
                showThoughts={showThoughts} permissionToolCallId={permission?.childId ? undefined : permission?.toolCallId} busy={view.busy}
                searching={searching} />
              {view.notices.map((entry, index) => <div className="acp-entry acp-notice" key={index}>
                <strong role={entry.key === "acp.startError" ? "alert" : undefined}>
                  {entry.hint === "acp.hintInstall" ? t("acp.adapterMissing", { command }) :
                    entry.hint === "acp.hintAuth" ? t("acp.authRequired") :
                      entry.key === "acp.startError" && view.startupFailure?.kind === "timeout" ? t("acp.startTimeout") :
                        entry.key === "acp.startError" && view.startupFailure?.kind === "historyMissing" ? t("acp.historyMissing") : t(entry.key)}
                </strong>
                {entry.hint === "acp.hintInstall" && <AdapterSetup command={command} guide={currentLauncher?.acp?.install} />}
                {entry.hint === "acp.hintAuth" && <div className="acp-setup">
                  {!authFailure?.authMethods?.length && <div>{t(entry.hint)}</div>}
                  {authFailure?.authMethods?.map((method) => <button type="button" key={method.id}
                    disabled={!view.canRetry} title={method.description}
                    onClick={() => {
                      statusControl.current?.focus({ preventScroll: true });
                      authenticateAcp(id, method.id);
                    }}>{method.name}</button>)}
                  {authFailure?.loginCommand && <code>{authFailure.loginCommand}</code>}
                </div>}
                {entry.detail && (entry.key === "acp.startError" ? <details className="acp-error-details">
                  <summary>{t("acp.errorDetails")}</summary>
                  <pre>{cleanAcpText(entry.detail)}</pre>
                </details> : <pre>{cleanAcpText(entry.detail)}</pre>)}
              </div>)}
            </div>
          </div>
          {showLatest && <button className="acp-latest" type="button" onClick={() => {
            jumpToLatest();
            scroll.current?.focus({ preventScroll: true });
          }}>
            <span aria-hidden="true">↓</span> {t("acp.latest")}
          </button>}
        </div>
        <AcpWorkers id={id} busy={view.busy} transcript={view.transcript} waitingTools={view.waitingTools} />
        {status === "running" && view.turnStartedAt !== undefined && (
          <WorkingLine key={view.turnStartedAt} startedAt={view.turnStartedAt} />
        )}
        <SubagentBar paneId={id} tree={view.subagents} onReveal={() => { stickToBottom.current = false; }} />
        <SessionNotices paneId={id} notices={view.sessionNotices} active={active} />
        {permission && <div className="acp-permission" role="group" aria-label={t("acp.approval")}
          data-expanded={expandedPermission === permission || undefined}
          onKeyDown={(event) => {
            // 1–9 直接選對應的選項（焦點要在這張卡上，輸入框裡打數字不受影響）。
            if (event.repeat || event.defaultPrevented || hasNonShiftModifier(event)) return;
            const option = /^[1-9]$/.test(event.key) ? permission.options[Number(event.key) - 1] : undefined;
            if (!option) return;
            event.preventDefault();
            answerPermission(permission, option.optionId);
          }}>
          <div className="acp-permission-prompt" data-acp-focus tabIndex={-1}>
            {permission.from && <div className="acp-request-from">{t("acp.subagent.requestFrom", { name: permission.from })}</div>}
            <strong>{cleanAcpText(permission.title)}</strong>
            {permission.locations.map((path, index) => <code key={index}>{path}</code>)}
            {permission.details && (() => {
              const expanded = expandedPermission === permission;
              const preview = truncatePermissionDetails(permission.details);
              return <>
                <pre>{expanded ? permission.details : preview.text}</pre>
                {preview.truncated && <button type="button" className="acp-permission-expand" aria-expanded={expanded}
                  onClick={() => setExpandedPermission(expanded ? undefined : permission)}>
                  {t(expanded ? "acp.permissionCollapse" : "acp.permissionExpand")}
                </button>}
              </>;
            })()}
          </div>
          <div className="acp-permission-options">
            {permission.options.map((option, index) => <button
              type="button"
              key={option.optionId}
              data-kind={option.kind}
              onClick={() => answerPermission(permission, option.optionId)}
            >{index < 9 && <kbd aria-hidden="true">{index + 1}</kbd>}{cleanAcpText(option.name)}</button>)}
          </div>
        </div>}
        <AcpElicitations id={id} elicitations={view.elicitations} opened={view.openedUrls} agentName={agentName} active={active} />
        <form className="acp-composer" ref={composer} onSubmit={(event) => {
          event.preventDefault();
          submit();
        }} onFocus={() => { controlsOwnFocus.current = true; }} onBlur={(event) => {
          if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) controlsOwnFocus.current = false;
        }}>
          {showLaunch ? <div className="acp-reconnect"><button
            className="acp-primary" type="button" data-acp-focus onClick={() => {
              statusControl.current?.focus({ preventScroll: true });
              startAcp(id, view.canRetry);
            }}
          >{t(view.canRetry ? "acp.retry" : "acp.start")}</button>
            {files.length + pasted.images.length > 0 && <span className="acp-session-state" role="status">
              {t("acp.attachmentsHeld", { count: files.length + pasted.images.length })}
            </span>}
            {view.canSwitchBack && <button className="acp-primary" type="button" onClick={() => {
              statusControl.current?.focus({ preventScroll: true });
              void switchAcpAgent(id);
            }}>{t("acp.switchBack")}</button>}
          </div> : (
            <div className="acp-compose-content">
              {canSend && view.connection && <div className="acp-session-state" aria-live="polite">
                {t("acp.session." + view.connection, { agent: agentName })}
              </div>}
              {handoff && <div className="acp-handoff" key={handoffKey}>
                <details open={handoffChanged || undefined}>
                  <summary>{t("acp.handoffPreview", { agent: agentName })}</summary>
                  <pre>{handoff}</pre>
                </details>
                {clearCommand ? <div>{t("acp.handoffDiscardedByClear")}</div> :
                  slashCommand ? <div>{t("acp.handoffDeferredForCommand")}</div> : <label>
                  <input type="checkbox" checked={skipHandoff === handoffKey}
                    onChange={(event) => setSkipHandoff(event.target.checked ? handoffKey : undefined)} />
                  {t("acp.skipHandoff")}
                </label>}
                {handoffChanged && <div role="alert">{t("acp.handoffChanged")}</div>}
              </div>}
              {showModelPicker && view.phase === "ready" && <ModelPicker
                id={id}
                model={modelConfig}
                effort={effortConfig}
                active={active}
                disabled={!canSend || view.configPending === true}
                pending={view.configPending}
                error={view.configError}
                onClose={(restoreFocus) => {
                  setShowModelPicker(false);
                  if (restoreFocus) input.current?.focus();
                }}
              />}
              {view.queued && <div className="acp-queued" role="status" data-interject={view.queued.interject || undefined}
                data-held={view.queued.held || undefined}>
                <span className="acp-queued-label">{t(view.queued.held ? "acp.queueHeld." + (view.queued.heldReason ?? "failed")
                  : view.queued.interject ? "acp.interjectPending" : "acp.queued")}</span>
                <span className="acp-queued-text" title={queuedPreview(view.queued)}>{queuedPreview(view.queued)}</span>
                {view.queued.held && <button type="button" className="acp-queued-action" onClick={() => {
                  sendAcpQueued(id);
                  input.current?.focus();
                }}>{t("acp.sendQueued")}</button>}
                <button type="button" className="acp-queued-action" onClick={restoreQueued}>{t("acp.restoreQueued")}</button>
                <button type="button" onClick={() => {
                  clearAcpQueue(id);
                  input.current?.focus();
                }} aria-label={t("acp.cancelQueued")} title={t("acp.cancelQueued")}>×</button>
              </div>}
              {(files.length > 0 || shellContexts.length > 0 || pasted.images.length > 0) && <ul className="acp-attachments" aria-label={t("acp.attachments")}>
                {shellContexts.map((run) => <li key={run.id} className="acp-shell-chip"
                  data-failed={run.timedOut || run.exitCode !== 0 || undefined}>
                  <span title={cleanAcpText(run.command)}>{shellRunLabel(run)}</span>
                  {canCompose && <button type="button" onClick={() => setShellContexts((list) => list.filter(({ id }) => id !== run.id))}
                    aria-label={t("acp.removeAttachment", { file: shellRunLabel(run) })}>×</button>}
                </li>)}
                {files.map((file) => <li key={file.uri}>
                  <span title={file.uri}>{file.name}</span>
                  {canCompose && <button type="button" onClick={() => {
                    browsing.current = null;
                    setFiles((previous) => previous.filter(({ uri }) => uri !== file.uri));
                  }}
                    aria-label={t("acp.removeAttachment", { file: file.name })}>×</button>}
                </li>)}
                {pasted.images.map((image, index) => {
                  const name = t("acp.imageName", { index: index + 1 });
                  return <li key={image.id} className="acp-image-chip">
                    <AcpImageView block={image} />
                    <span>{name}</span>
                    {canCompose && <button type="button" onClick={() => pasted.remove(image.id)}
                      aria-label={t("acp.removeAttachment", { file: name })}>×</button>}
                  </li>;
                })}
              </ul>}
              {fileError && <div role="alert" className="acp-compose-error">{t("acp.fileError", { limit: MAX_ACP_FILES })}</div>}
              {pasted.error && <div role="alert" className="acp-compose-error">
                {t("acp.imageError." + pasted.error, { limit: pasted.error === "tooMany" ? MAX_IMAGES : pasted.maxMegabytes })}
              </div>}
              {composeError && <div role="alert" className="acp-compose-error">{composeError}</div>}
              {editing && <div className="acp-editing" role="status">
                <span>{t("acp.editorWaiting")}</span>
                <button type="button" onClick={stopEditor}>{t("acp.editorStop")}</button>
              </div>}
              {showCommands && (selected ? <>
                <ul className="acp-command-list" role="listbox" id={commandListId} aria-label={t("acp.commands")}>
                  {commands.map((command, index) => <li key={command.name} role="presentation">
                    <button type="button" role="option" id={commandListId + "-" + index} tabIndex={-1}
                      ref={index === selectedIndex ? selectedOption : undefined}
                      aria-selected={index === selectedIndex} data-current={index === selectedIndex ? "" : undefined}
                      title={command.description || undefined}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => command.name === "model" && hasModelConfig ? openModelPicker() : completeCommand(command)}>
                      <code>/{command.name}{command.input?.hint && <em> {command.input.hint}</em>}</code>
                      {command.description && <span className="acp-command-description">{command.description}</span>}
                    </button>
                  </li>)}
                </ul>
                <div className="acp-command-keys" id={commandListId + "-keys"}>{t("acp.commandHelp")}</div>
              </> : <div className="acp-command-empty" role="status">{t("acp.commandEmpty")}</div>)}
              {showMentions && (mentionSelected ? <>
                <ul className="acp-command-list acp-mention-list" role="listbox" id={mentionListId} aria-label={t("acp.mentionFiles")}>
                  {mentionMatches.map((path, index) => <li key={path} role="presentation">
                    <button type="button" role="option" id={mentionListId + "-" + index} tabIndex={-1}
                      ref={index === mentionSelectedIndex ? selectedMention : undefined}
                      aria-selected={index === mentionSelectedIndex} data-current={index === mentionSelectedIndex ? "" : undefined}
                      title={path}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => completeMentionWith(path)}>
                      <code>{path.slice(path.lastIndexOf("/") + 1)}</code>
                      <span className="acp-command-description">{path}</span>
                    </button>
                  </li>)}
                </ul>
                <div className="acp-command-keys" id={mentionListId + "-keys"}>
                  {t(mentionList?.truncated ? "acp.mentionHelpTruncated" : "acp.mentionHelp")}
                </div>
              </> : <div className="acp-command-empty" role="status">
                {t(!mentionList ? "acp.mentionLoading" : fileIndex?.failed ? "acp.mentionFailed" : "acp.mentionEmpty")}
              </div>)}
              <div className="acp-compose-field" data-mode={shellMode ? "shell" : undefined}>
                <span className="acp-compose-mark" aria-hidden="true">{shellMode ? "!" : "›"}</span>
                {shellMode && <span className="acp-shell-badge">{t("acp.shellMode")}</span>}
                <textarea
                  data-agent-input
                  ref={input}
                  aria-label={shellMode ? t("acp.shellPrompt", { cwd }) : t("acp.prompt", { agent: agentName })}
                  aria-autocomplete="list"
                  aria-controls={listboxId}
                  aria-activedescendant={activeOption}
                  aria-describedby={listboxId ? listboxId + "-keys" : undefined}
                  aria-busy={editing || preparing || undefined}
                  placeholder={shellMode ? t("acp.shellPrompt", { cwd }) : suggestion?.text ?? (view.busy ? t("acp.promptQueue", { agent: agentName })
                    : t("acp.prompt", { agent: agentName }))}
                  disabled={!canCompose}
                  readOnly={editing || preparing}
                  value={draft}
                  rows={1}
                  onPaste={(event) => pasted.paste(event, {
                    supported: view.imagePrompt === true, shellMode, locked: editing || preparing,
                  })}
                  onChange={(event) => {
                    pasted.setError(undefined);
                    browsing.current = null;
                    const value = event.target.value;
                    setDraft(value);
                    setCommandIndex(0);
                    setCommandsOpen(!shellMode && isAcpCommandPrefix(value));
                    setShowModelPicker(false);
                    setFileError(false);
                    if (shellMode) setMention(undefined);
                    else updateMention(value, event.target.selectionStart);
                  }}
                  onSelect={(event) => {
                    if (!shellMode) updateMention(event.currentTarget.value, event.currentTarget.selectionStart);
                  }}
                />
              </div>
              <div className="acp-compose-footer">
                <div className="acp-input-actions">
                  {canCompose && <>
                    <button type="button" onClick={toggleCommands} title={t("acp.commands")} aria-label={t("acp.commands")}
                      aria-expanded={showCommands} aria-controls={selected ? commandListId : undefined} aria-haspopup="listbox">/</button>
                    <button type="button" onClick={() => void addFiles()} title={t("acp.attachFile")} aria-label={t("acp.attachFile")}>@</button>
                  </>}
                  {suggestion && <button type="button" onClick={fillSuggestion}
                    title={t("acp.fillSuggestion")} aria-label={t("acp.fillSuggestion")}>
                    {t("acp.fillSuggestionShort")}
                  </button>}
                  {view.busy && <button
                    key="cancel"
                    ref={cancel}
                    className="acp-cancel"
                    data-acp-focus={view.permission ? undefined : ""}
                    type="button"
                    onClick={() => cancelAcpTurn(id)}
                  ><span aria-hidden="true">■</span> {t("acp.cancel")}</button>}
                  <button key="send" className="acp-primary acp-send" type="submit"
                    disabled={!canCompose || editing || preparing || pasted.reading || (shellMode ? !draft.trim() : !hasContent)}
                    onClick={(event) => { if (event.detail > 1) event.preventDefault(); }}
                    aria-label={shellMode ? t("acp.shellRun") : sendsNow ? t("acp.send") : t("acp.queue")}
                    title={shellMode ? t("acp.shellRun") : sendsNow ? t("acp.send") : t("acp.queue")}>
                    <span aria-hidden="true">{shellMode ? "$" : "↵"}</span>
                  </button>
                </div>
                {settingsLabel && (canSend
                  ? <button className="acp-model" type="button" title={settingsLabel}
                    onClick={() => { setCommandsOpen(false); setShowModelPicker(!showModelPicker); }}
                    disabled={view.configPending} aria-expanded={showModelPicker} aria-label={t("acp.modelPicker")}>
                    {settingsLabel}
                  </button>
                  : <span className="acp-model" title={settingsLabel}>{settingsLabel}</span>)}
                {(modeConfig || modes) && <select className="acp-mode" aria-label={t("acp.mode")} title={mode}
                  value={modeConfig?.currentValue ?? modes?.currentModeId} disabled={!canSend || view.configPending}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    if (modeConfig) void setAcpSessionConfig(id, modeConfig.id, value);
                    else void setAcpSessionMode(id, value);
                  }}>
                  {modeConfig
                    ? configChoices(modeConfig).map(({ value, name }) => <option key={value} value={value}>{name}</option>)
                    : modes?.availableModes.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                </select>}
                {toggles.length > 0 && <span className="acp-toggles">
                  {toggles.map((option) => <button key={option.id} type="button" className="acp-toggle" role="switch"
                    aria-checked={option.currentValue} title={option.description || option.name}
                    disabled={!canSend || view.configPending}
                    onClick={() => void setAcpSessionConfig(id, option.id, !option.currentValue)}>
                    <span aria-hidden="true">{option.currentValue ? "●" : "○"}</span>
                    <span className="acp-toggle-name">{option.name}</span>
                  </button>)}
                </span>}
                {shellRunning > 0 && <span className="acp-shell-running" role="status">{t("acp.shellRunningCount", { count: shellRunning })}</span>}
                {flash && <span className="acp-flash" role="status" key={flash.at}>{flash.text}</span>}
                {canCompose && !showCommands && !showMentions && !flash && <span className="acp-hint">
                  {t(shellMode ? "acp.shellHelp" : sendsNow ? "acp.promptHelp" : "acp.promptHelpBusy")}
                </span>}
              </div>
              {!showModelPicker && view.configError && <div className="acp-compose-error" role="alert">
                {t("acp.modelError")} {view.configError}
              </div>}
            </div>
          )}
        </form>
      </div>
    </section>
  );
}
