import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { KeyboardEvent } from "react";
import {
  authenticateAcp, cancelAcpTurn, clearAcpConversation, getAcpHandoff, getAcpView, selectAcpPermission, sendAcpPrompt,
  setAcpSessionConfig, setAcpSessionMode, startAcp, subscribeAcp, switchAcpAgent,
} from "../../acp/runtime";
import { acpLauncherKey, matchesAcpLauncher, restoreAcpHistory } from "../../acp/conversation";
import { cleanAcpText } from "../../acp/decode";
import {
  acpFileLink, isAcpClearCommand, isAcpCommandPrefix, isAcpSlashCommand, matchAcpCommands, MAX_ACP_FILES,
  opensAcpModelPicker, type AcpFileLink,
} from "../../acp/promptInput";
import { contextLeftPercent } from "../../acp/transcript";
import type { AvailableCommand, ConfigOption } from "../../acp/types";
import { getProfile, listLaunchers } from "../../agents/registry";
import { focusActiveTerminal, handleDismissKey } from "../../focus/focusUtils";
import { useT } from "../../i18n";
import { pickFiles } from "../../ipc/dialog";
import { openExternalUrl } from "../../ipc/opener";
import { useSessionStore, type Session } from "../../store/sessions";
import { useSettingsStore } from "../../store/settings";
import type { AcpInstallGuide } from "../../agents/types";
import { SidebarMenu } from "../SessionSidebar/SidebarMenu";
import { AgentMark } from "../AgentMark/AgentMark";
import { TranscriptEntries } from "./AcpTranscript";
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

function WorkingLine({ startedAt, active }: { startedAt: number; active: boolean }) {
  const t = useT();
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (!active) return;
    const update = () => setSeconds(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [active, startedAt]);
  const duration = seconds < 60
    ? t("acp.elapsedSeconds", { seconds })
    : t("acp.elapsedMinutes", { minutes: Math.floor(seconds / 60), seconds: seconds % 60 });
  return <div className="acp-working">
    <span aria-hidden="true">•</span> {t("acp.working", { duration })}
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
  const [commandsOpen, setCommandsOpen] = useState(false);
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
  const modelConfig = config?.find((item) => item.category === "model" && configChoices(item).length);
  const effortConfig = config?.find((item) => item.category === "thought_level" && configChoices(item).length);
  const modeConfig = config?.find((item) => item.category === "mode");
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
  const showCommands = canSend && commandsOpen && !showModelPicker;
  const commands = showCommands
    ? matchAcpCommands(isAcpCommandPrefix(draft) ? draft : "/", availableCommands,
      hasModelConfig ? t("acp.modelShortcut") : undefined, t("acp.clearShortcut"))
    : [];
  const selectedIndex = commandIndex < commands.length ? commandIndex : 0;
  const selected = commands[selectedIndex];
  const commandListId = id + "-acp-commands";

  useLayoutEffect(() => {
    if (active) selectedOption.current?.scrollIntoView({ block: "nearest" });
  }, [active, selectedIndex, selected?.name, draft]);

  useEffect(() => {
    if (!restored) startAcp(id);
  }, [id, restored]);

  const updateScroll = useCallback(() => {
    const element = scroll.current;
    if (!element || !element.clientHeight) return;
    const nearEnd = element.scrollHeight - element.scrollTop - element.clientHeight < 32;
    stickToBottom.current = nearEnd;
    setShowLatest(!nearEnd);
  }, []);

  const jumpToLatest = useCallback(() => {
    const element = scroll.current;
    if (!element) return;
    element.scrollTop = element.scrollHeight;
    updateScroll();
  }, [updateScroll]);

  useLayoutEffect(() => {
    const element = scroll.current;
    const content = history.current;
    if (!element || !content) return;
    // Follow both streamed text and late layout changes (Markdown, split resize).
    const observer = new ResizeObserver(() => {
      if (stickToBottom.current) jumpToLatest();
      else updateScroll();
    });
    observer.observe(element);
    observer.observe(content);
    return () => observer.disconnect();
  }, [jumpToLatest, updateScroll]);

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
    if (canSend) input.current?.focus();
    else if (view.busy) cancel.current?.focus();
  }, [active, canSend, view.busy]);

  function toggleCommands() {
    if (!draft.trim()) setDraft("/");
    setCommandIndex(0);
    setShowModelPicker(false);
    setCommandsOpen(!showCommands);
    input.current?.focus();
  }

  function completeCommand(command: AvailableCommand) {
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

  async function addFiles() {
    if (!canSend || picking.current) return;
    picking.current = true;
    setFileError(false);
    try {
      const paths = await pickFiles(directory);
      const links = paths.map(acpFileLink).filter((file) => file !== undefined);
      const combined = [...new Map([...files, ...links].map((file) => [file.uri, file])).values()];
      if (paths.length !== links.length || combined.length > MAX_ACP_FILES) setFileError(true);
      setFiles(combined.slice(0, MAX_ACP_FILES));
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
    if (draft.trim() === "@") {
      void addFiles();
      return;
    }
    if (canSend && opensAcpModelPicker(draft, hasModelConfig, availableCommands)) {
      openModelPicker();
      return;
    }
    if (canSend && clearCommand) {
      setDraft("");
      setCommandsOpen(false);
      setSkipHandoff(undefined);
      setHandoffChanged(false);
      void clearAcpConversation(id).then((cleared) => {
        if (cleared) jumpToLatest();
      });
      return;
    }
    const result = sendAcpPrompt(id, draft, {
      handoff: handoff && skipHandoff !== handoffKey ? handoff : null,
      files,
    });
    if (result.ok) {
      setDraft("");
      setCommandsOpen(false);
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
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || event.defaultPrevented) return;
    if (showCommands && handleDismissKey(event, () => setCommandsOpen(false))) return;
    if (event.target === input.current && selected && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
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
          tabIndex={-1} data-acp-focus={!canSend && !view.busy && !showLaunch && !view.permission ? "" : undefined}>
          <span className="acp-status-dot" aria-hidden="true" />
          <span className="acp-status-symbol" data-symbol={statusSymbols[status]} aria-hidden="true" />
          <span className="acp-status-label">{statusLabel}</span>
        </div>
        {contextRemaining !== undefined && <span className="acp-context">
          {t("toolbar.contextLeftValue", { percent: Math.floor(contextRemaining) })}
        </span>}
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
      </header>
      <div className="acp-body">
        <div className="acp-history">
          <div className="acp-transcript" ref={scroll} tabIndex={hasHistory ? 0 : undefined}
            role={hasHistory ? "region" : undefined} aria-label={hasHistory ? t("acp.history") : undefined}
            onScroll={updateScroll}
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
        {status === "running" && view.turnStartedAt !== undefined && (
          <WorkingLine key={view.turnStartedAt} startedAt={view.turnStartedAt} active={active} />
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
              {files.length > 0 && <ul className="acp-attachments" aria-label={t("acp.attachments")}>
                {files.map((file) => <li key={file.uri}>
                  <span title={file.uri}>{file.name}</span>
                  {canSend && <button type="button" onClick={() => setFiles((previous) => previous.filter(({ uri }) => uri !== file.uri))}
                    aria-label={t("acp.removeAttachment", { file: file.name })}>×</button>}
                </li>)}
              </ul>}
              {fileError && <div role="alert" className="acp-compose-error">{t("acp.fileError", { limit: MAX_ACP_FILES })}</div>}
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
              <div className="acp-compose-field">
                <span className="acp-compose-mark" aria-hidden="true">›</span>
                <textarea
                  data-agent-input
                  ref={input}
                  aria-label={t("acp.prompt", { agent: agentName })}
                  aria-autocomplete="list"
                  aria-controls={selected ? commandListId : undefined}
                  aria-activedescendant={selected ? commandListId + "-" + selectedIndex : undefined}
                  aria-describedby={selected ? commandListId + "-keys" : undefined}
                  placeholder={t("acp.prompt", { agent: agentName })}
                  disabled={!canSend}
                  value={draft}
                  rows={1}
                  onChange={(event) => {
                    setDraft(event.target.value);
                    setCommandIndex(0);
                    setCommandsOpen(isAcpCommandPrefix(event.target.value));
                    setShowModelPicker(false);
                  }}
                />
              </div>
              <div className="acp-compose-footer">
                <div className="acp-input-actions">
                  {canSend && <>
                    <button type="button" onClick={toggleCommands} title={t("acp.commands")} aria-label={t("acp.commands")}
                      aria-expanded={showCommands} aria-controls={selected ? commandListId : undefined} aria-haspopup="listbox">/</button>
                    <button type="button" onClick={() => void addFiles()} title={t("acp.attachFile")} aria-label={t("acp.attachFile")}>@</button>
                  </>}
                  {view.busy ? <button
                    ref={cancel}
                    className="acp-cancel"
                    data-acp-focus={view.permission ? undefined : ""}
                    type="button"
                    onClick={() => cancelAcpTurn(id)}
                  ><span aria-hidden="true">■</span> {t("acp.cancel")}</button> :
                    <button className="acp-primary acp-send" type="submit" disabled={!canSend || view.configPending || (!draft.trim() && !files.length)}
                      aria-label={t("acp.send")} title={t("acp.send")}>
                      <span aria-hidden="true">↵</span>
                    </button>}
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
                {canSend && !showCommands && <span className="acp-hint">{t("acp.promptHelp")}</span>}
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
