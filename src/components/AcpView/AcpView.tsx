import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { KeyboardEvent } from "react";
import {
  authenticateAcp, cancelAcpTurn, getAcpHandoff, getAcpView, selectAcpPermission, sendAcpPrompt,
  setAcpSessionConfig, setAcpSessionMode, startAcp, subscribeAcp, switchAcpAgent, takeAcpRestore,
} from "../../acp/runtime";
import { promptHistory, type RecalledPrompt } from "../../acp/promptHistory";
import { acpLauncherKey, matchesAcpLauncher, restoreAcpHistory } from "../../acp/conversation";
import { cleanAcpText } from "../../acp/decode";
import {
  acpFileLink, isAcpSlashCommand, matchAcpCommands, MAX_ACP_FILES, type AcpFileLink,
} from "../../acp/promptInput";
import { distanceToEnd, NEAR_END_PX, shouldFollow, type ScrollInput, type ScrollMark } from "../../acp/scroll";
import { contextLeftPercent } from "../../acp/transcript";
import type { AvailableCommand, ConfigOption, SessionModeState } from "../../acp/types";
import { getProfile, listLaunchers } from "../../agents/registry";
import { handleDismissKey } from "../../focus/focusUtils";
import { useT } from "../../i18n";
import { pickFiles } from "../../ipc/dialog";
import { openExternalUrl } from "../../ipc/opener";
import { useSessionStore, type Session } from "../../store/sessions";
import { useSettingsStore } from "../../store/settings";
import type { AcpInstallGuide } from "../../agents/types";
import { SidebarMenu } from "../SessionSidebar/SidebarMenu";
import { AgentMark } from "../AgentMark/AgentMark";
import { TranscriptEntries } from "./AcpTranscript";
import { AcpWorkers } from "./AcpWorkers";
import { formatElapsed, useVisibleNow } from "./elapsed";
import "./AcpView.css";

const statusSymbols = {
  idle: "−",
  starting: "…",
  ready: "✓",
  running: "…",
  approval: "!",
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

function getAgentName(session: Session | undefined): string {
  if (!session?.acp) return "";
  const profile = getProfile(session.agentId);
  const label = cleanAcpText(session.agentLabel ?? "").trim();
  if (profile.id !== "generic") return label || cleanAcpText(profile.label).trim();
  return session.agentId === null || label !== profile.label ? label : "";
}

function subscribeOnFrame(id: string, cb: () => void) {
  let frame: number | undefined;
  const unsubscribe = subscribeAcp(id, () => {
    if (frame !== undefined) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      cb();
    });
  });
  return () => {
    unsubscribe();
    if (frame !== undefined) cancelAnimationFrame(frame);
  };
}

type SelectConfig = Extract<ConfigOption, { type: "select" }>;

function selectedConfigLabel(option: SelectConfig | undefined) {
  if (!option) return "";
  const choices = option.options.flatMap((item) => "options" in item ? item.options : [item]);
  const label = choices.find((choice) => choice.value === option.currentValue)?.name;
  return cleanAcpText(label ?? option.currentValue).trim();
}

function ModelPicker({ id, options, modes, disabled, pending, error, onClose }: {
  id: string;
  options: SelectConfig[];
  modes?: SessionModeState;
  disabled: boolean;
  pending?: boolean;
  error?: string;
  onClose: () => void;
}) {
  const t = useT();
  const panel = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    (panel.current?.querySelector<HTMLSelectElement>("select:enabled") ?? close.current)?.focus();
  }, []);

  return <div className="acp-model-picker" ref={panel} role="group" aria-label={t("acp.modelPicker")}
    onKeyDown={(event) => handleDismissKey(event, onClose)}>
    {options.map((option) => <label key={option.id}>
      <span>{t(option.category === "model" ? "acp.model" : option.category === "mode" ? "acp.mode" : "acp.reasoningEffort")}</span>
      <select value={option.currentValue} disabled={disabled} onChange={(event) => {
        close.current?.focus();
        void setAcpSessionConfig(id, option.id, event.target.value);
      }}>
        {option.options.map((item) => "options" in item
          ? <optgroup key={item.group} label={item.name}>
            {item.options.map((choice) => <option key={choice.value} value={choice.value}>{choice.name}</option>)}
          </optgroup>
          : <option key={item.value} value={item.value}>{item.name}</option>)}
      </select>
    </label>)}
    {modes && <label>
      <span>{t("acp.mode")}</span>
      <select value={modes.currentModeId} disabled={disabled} onChange={(event) => {
        close.current?.focus();
        void setAcpSessionMode(id, event.target.value);
      }}>
        {modes.availableModes.map((mode) => <option key={mode.id} value={mode.id}>{mode.name}</option>)}
      </select>
    </label>}
    {options.length === 0 && !modes && <div role="status">{t("acp.modelUnavailable")}</div>}
    {pending && <div role="status">{t("acp.modelUpdating")}</div>}
    {error && <div role="alert">{t("acp.modelError")} <span>{error}</span></div>}
    <button type="button" ref={close} onClick={onClose}>{t("acp.modelDone")}</button>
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
  const [commandIndex, setCommandIndex] = useState(0);
  const [dismissedCommands, setDismissedCommands] = useState<string>();
  const [caretRequest, setCaretRequest] = useState(0);
  // 開始瀏覽時取快照，之後新增的對話紀錄不會讓位置跑掉。
  const browsing = useRef<{ prompts: RecalledPrompt[]; index: number; stash: RecalledPrompt }>(null);
  const picking = useRef(false);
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
  const canSend = view.phase === "ready" && !view.busy;
  const showStart = view.phase === "idle" && restored;
  const showLaunch = showStart || view.canRetry;
  const command = cleanAcpText(session?.acp?.command ?? "").trim();
  const directory = view.cwd ?? session?.cwd;
  const cwd = cleanAcpText(directory ?? "~");
  const adapter = command.split(/[\\/]/).pop() || command;
  const agentName = getAgentName(session) || adapter || t("acp.role.agent");
  const status = view.permission ? "approval" : view.busy ? "running" : view.phase;
  const statusKey = status === "approval" || status === "running" ? "acp." + status : "acp.phase." + status;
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
  const contextRemaining = usage && contextLeftPercent(usage.used, usage.size);
  const config = view.transcript.configOptions?.filter((item): item is SelectConfig => item.type === "select");
  const modelConfig = config?.find((item) => item.category === "model");
  const effortConfig = config?.find((item) => item.category === "thought_level");
  const modeConfig = config?.find((item) => item.category === "mode");
  const modes = !modeConfig && view.transcript.modes
    ? { ...view.transcript.modes, currentModeId: view.transcript.currentModeId ?? view.transcript.modes.currentModeId }
    : undefined;
  const mode = selectedConfigLabel(modeConfig) || modes?.availableModes.find(({ id }) => id === modes.currentModeId)?.name;
  const model = selectedConfigLabel(modelConfig);
  const effort = selectedConfigLabel(effortConfig);
  const handoff = canSend ? getAcpHandoff(id) : undefined;
  const handoffKey = handoff && session?.acp?.sessionId
    ? JSON.stringify([session.acp.sessionId, session.acpConversation?.activeKey, handoff])
    : undefined;
  const authFailure = view.startupFailure?.kind === "authRequired" ? view.startupFailure : undefined;
  const slashCommand = isAcpSlashCommand(draft, view.transcript.availableCommands);
  const commands = canSend && draft !== dismissedCommands && draft !== "/model"
    ? matchAcpCommands(draft, view.transcript.availableCommands)
    : [];
  const suggestion = canSend && !draft && !files.length ? view.suggestions?.[0] : undefined;

  // 程式填入的內容不展開斜線清單，否則方向鍵會被清單接走。
  const fillComposer = useCallback(({ text, files }: RecalledPrompt) => {
    setDraft(text);
    setFiles(files.slice(0, MAX_ACP_FILES));
    setFileError(files.length > MAX_ACP_FILES);
    setCommandIndex(0);
    setDismissedCommands(text);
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
      if (!restored || draft || files.length) return;
      browsing.current = null;
      fillComposer(restored);
    });
    return () => cancelAnimationFrame(frame);
  }, [id, view.restore, draft, files.length, fillComposer]);

  useEffect(() => {
    if (!restored) startAcp(id);
  }, [id, restored]);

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
    const focused = document.activeElement;
    const ownsFocus = focused === statusControl.current || (controlsOwnFocus.current &&
      (focused === document.body || composer.current?.contains(focused)));
    if (!ownsFocus) return;
    if (canSend) input.current?.focus();
    else if (view.busy) cancel.current?.focus();
  }, [active, canSend, view.busy]);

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

  function completeCommand(command: AvailableCommand) {
    browsing.current = null;
    setDraft("/" + command.name + " ");
    setCommandIndex(0);
    input.current?.focus();
  }

  async function addFiles() {
    if (!canSend || picking.current) return;
    picking.current = true;
    setFileError(false);
    try {
      const paths = await pickFiles(directory);
      const links = paths.map(acpFileLink).filter((file) => file !== undefined);
      const combined = [...new Map([...files, ...links].map((file) => [file.uri, file])).values()];
      if (paths.length !== links.length || combined.length > MAX_ACP_FILES) setFileError(true);
      const next = combined.slice(0, MAX_ACP_FILES);
      // 取消選檔或重選同樣的檔案，不應結束歷史瀏覽而丟掉暫存的草稿。
      if (next.length !== files.length || next.some((file, index) => file.uri !== files[index].uri)) {
        browsing.current = null;
        setFiles(next);
      }
      if (draft.trim() === "@") setDraft("");
    } catch {
      setFileError(true);
    } finally {
      picking.current = false;
      input.current?.focus();
    }
  }

  function submit() {
    if (!draft.trim() && !files.length) return;
    browsing.current = null;
    if (draft.trim() === "@") {
      void addFiles();
      return;
    }
    if (canSend && draft.trim() === "/model") {
      setDraft("");
      setShowModelPicker(true);
      return;
    }
    const result = sendAcpPrompt(id, draft, {
      handoff: handoff && skipHandoff !== handoffKey ? handoff : null,
      files,
    });
    if (result.ok) {
      setDraft("");
      setFiles([]);
      setFileError(false);
      setSkipHandoff(undefined);
      setHandoffChanged(false);
      jumpToLatest();
    } else if (result.reason === "handoff_changed") {
      setHandoffChanged(true);
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    // WebKit 只能從 keyCode 229 看出這個按鍵用來結束輸入法組字。
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.defaultPrevented) return;
    if (event.target === input.current && commands.length) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setCommandIndex((index) => (index + step + commands.length) % commands.length);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setDismissedCommands(draft);
        return;
      }
      const selected = commands[commandIndex] ?? commands[0];
      if (event.key === "Enter" && !event.shiftKey && ("/" + selected.name !== draft || selected.input)) {
        event.preventDefault();
        completeCommand(selected);
        return;
      }
    }
    if (input.current && event.target === input.current &&
        !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
      if (suggestion && (event.key === "Tab" || event.key === "ArrowRight")) {
        event.preventDefault();
        fillSuggestion();
        return;
      }
      if ((event.key === "ArrowUp" || event.key === "ArrowDown") &&
          browseHistory(input.current, event.key === "ArrowUp")) {
        event.preventDefault();
        return;
      }
    }
    if (event.target === input.current && event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      submit();
    } else if (view.busy && (
      (event.key === "Escape" && !draft) ||
      (event.ctrlKey && event.key.toLowerCase() === "c" && !window.getSelection()?.toString())
    )) {
      event.preventDefault();
      cancelAcpTurn(id);
    }
  }

  return (
    <section className="acp-pane" data-agent={session?.agentId ?? undefined} style={{ fontSize }}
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
          </div>
        </details>
        <div role="status" className="acp-status" data-state={status} ref={statusControl} title={statusLabel}
          tabIndex={-1} data-acp-focus={!canSend && !view.busy && !showLaunch && !view.permission ? "" : undefined}>
          <span className="acp-status-dot" aria-hidden="true" />
          <span className="acp-status-symbol" data-symbol={statusSymbols[status]} aria-hidden="true" />
          <span className="acp-status-label">{statusLabel}</span>
        </div>
      </header>
      <div className="acp-body">
        <div className="acp-history">
          <div className="acp-transcript" ref={scroll} tabIndex={hasHistory ? 0 : undefined}
            role={hasHistory ? "region" : undefined} aria-label={hasHistory ? t("acp.history") : undefined}
            // 跟隨時由這裡控制位置；瀏覽器的捲動錨定會往上修正，看起來像使用者捲動。
            style={{ overflowAnchor: showLatest ? undefined : "none" }}
            onScroll={updateScroll}
            onWheel={(event) => { if (event.deltaY) markScrollInput(event.deltaY < 0 ? "up" : "down"); }}
            onTouchMove={() => markScrollInput("unknown")}
            onKeyDown={(event) => {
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
              if (event.target instanceof Element && event.target.closest("summary")) stickToBottom.current = false;
            }}>
            <div className="acp-entries" ref={history}>
              <TranscriptEntries entries={entries} agentName={agentName} sessionId={id} />
              {view.notices.map((entry, index) => <div className="acp-entry acp-notice" key={index}>
                <strong role={entry.key === "acp.startError" ? "alert" : undefined}>
                  {entry.hint === "acp.hintInstall" ? t("acp.adapterMissing", { command }) :
                    entry.hint === "acp.hintAuth" ? t("acp.authRequired") :
                      entry.key === "acp.startError" && view.startupFailure?.kind === "timeout" ? t("acp.startTimeout") : t(entry.key)}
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
        {permission && <div className="acp-permission" role="group" aria-label={t("acp.approval")}>
          <div className="acp-permission-prompt" data-acp-focus tabIndex={-1}>
            <strong>{cleanAcpText(permission.title)}</strong>
            {permission.locations.map((path, index) => <code key={index}>{path}</code>)}
            {permission.details && <pre>{permission.details}</pre>}
          </div>
          <div className="acp-permission-options">
            {permission.options.map((option) => <button
              type="button"
              key={option.optionId}
              data-kind={option.kind}
              onClick={() => selectAcpPermission(id, permission, option.optionId)}
            >{cleanAcpText(option.name)}</button>)}
          </div>
        </div>}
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
                {slashCommand ? <div>{t("acp.handoffDeferredForCommand")}</div> : <label>
                  <input type="checkbox" checked={skipHandoff === handoffKey}
                    onChange={(event) => setSkipHandoff(event.target.checked ? handoffKey : undefined)} />
                  {t("acp.skipHandoff")}
                </label>}
                {handoffChanged && <div role="alert">{t("acp.handoffChanged")}</div>}
              </div>}
              {showModelPicker && view.phase === "ready" && <ModelPicker
                id={id}
                options={[modelConfig, effortConfig, modeConfig].filter((option) => option !== undefined)}
                modes={modes}
                disabled={!canSend || view.configPending === true}
                pending={view.configPending}
                error={view.configError}
                onClose={() => {
                  setShowModelPicker(false);
                  input.current?.focus();
                }}
              />}
              {commands.length > 0 && <ul className="acp-command-list" id={id + "-acp-commands"} aria-label={t("acp.commands")}>
                {commands.map((command, index) => <li key={command.name}>
                  <button type="button" data-current={index === commandIndex ? "" : undefined}
                    onClick={() => completeCommand(command)}>
                    <code>/{command.name}{command.input?.hint && " " + command.input.hint}</code>
                    {command.description && <span>{command.description}</span>}
                  </button>
                </li>)}
              </ul>}
              {files.length > 0 && <ul className="acp-attachments" aria-label={t("acp.attachments")}>
                {files.map((file) => <li key={file.uri}>
                  <span title={file.uri}>{file.name}</span>
                  {canSend && <button type="button" onClick={() => {
                    browsing.current = null;
                    setFiles((previous) => previous.filter(({ uri }) => uri !== file.uri));
                  }}
                    aria-label={t("acp.removeAttachment", { file: file.name })}>×</button>}
                </li>)}
              </ul>}
              {fileError && <div role="alert" className="acp-compose-error">{t("acp.fileError", { limit: MAX_ACP_FILES })}</div>}
              <div className="acp-compose-field">
                <span className="acp-compose-mark" aria-hidden="true">›</span>
                <textarea
                  data-agent-input
                  ref={input}
                  aria-label={t("acp.prompt", { agent: agentName })}
                  aria-controls={commands.length ? id + "-acp-commands" : undefined}
                  placeholder={suggestion?.text ?? t("acp.prompt", { agent: agentName })}
                  disabled={!canSend}
                  value={draft}
                  rows={1}
                  onChange={(event) => {
                    browsing.current = null;
                    setDraft(event.target.value);
                    setCommandIndex(0);
                    setDismissedCommands(undefined);
                  }}
                />
                {/* 兩顆按鈕分開給 key：沿用同一個節點時，取消的點擊會變成送出表單。 */}
                {view.busy ? <button
                  key="cancel"
                  ref={cancel}
                  className="acp-cancel"
                  data-acp-focus={view.permission ? undefined : ""}
                  type="button"
                  onClick={() => cancelAcpTurn(id)}
                ><span aria-hidden="true">■</span> {t("acp.cancel")}</button> :
                  <button key="send" className="acp-primary acp-send" type="submit" disabled={!canSend || view.configPending || (!draft.trim() && !files.length)}
                    // 連點兩下「取消」的第二下不能把剛放回的提示送出去。
                    onClick={(event) => { if (event.detail > 1) event.preventDefault(); }}
                    aria-label={t("acp.send")} title={t("acp.send")}>
                    <span aria-hidden="true">↵</span>
                  </button>}
              </div>
              {canSend && <div className="acp-input-actions">
                <button type="button" onClick={() => void addFiles()} title={t("acp.attachFile")} aria-label={t("acp.attachFile")}>@</button>
                {(model || effort || mode) && <button className="acp-model" type="button" onClick={() => setShowModelPicker((shown) => !shown)}
                  disabled={view.configPending} aria-expanded={showModelPicker} aria-label={t("acp.modelPicker")}>
                  {[[model, effort].filter(Boolean).join(" "), mode].filter(Boolean).join(" · ")}
                </button>}
                {suggestion && <button type="button" onClick={fillSuggestion}
                  title={t("acp.fillSuggestion")} aria-label={t("acp.fillSuggestion")}>
                  {t("acp.fillSuggestionShort")}
                </button>}
              </div>}
              <div className="acp-compose-footer">
                {model && !canSend && <span className="acp-model" title={model}>{model}{effort && ` ${effort}`}</span>}
                <code className="acp-cwd" title={cwd}><bdi>{cwd}</bdi></code>
                {contextRemaining !== undefined && <span className="acp-context">
                  {t("toolbar.contextLeftValue", { percent: Math.floor(contextRemaining) })}
                </span>}
              </div>
              {canSend && <div className="acp-hint">
                {t("acp.newline")}{(modelConfig || effortConfig || modeConfig || modes) && <> · {t("acp.modelHint")}</>}
              </div>}
            </div>
          )}
        </form>
      </div>
    </section>
  );
}
