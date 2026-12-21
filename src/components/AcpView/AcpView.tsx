import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { KeyboardEvent } from "react";
import {
  cancelAcpTurn, getAcpView, selectAcpPermission, sendAcpPrompt, setAcpSessionConfig, startAcp, subscribeAcp,
} from "../../acp/runtime";
import { cleanAcpText } from "../../acp/decode";
import { contextLeftPercent } from "../../acp/transcript";
import type { ConfigOption } from "../../acp/types";
import { getProfile } from "../../agents/registry";
import { handleDismissKey } from "../../focus/focusUtils";
import { useT } from "../../i18n";
import { openExternalUrl } from "../../ipc/opener";
import { useSessionStore, type Session } from "../../store/sessions";
import { useSettingsStore } from "../../store/settings";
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

const installGuides = [
  {
    command: "claude-agent-acp",
    package: "@agentclientprotocol/claude-agent-acp",
    docs: "https://github.com/agentclientprotocol/claude-agent-acp#standalone-executables",
  },
  {
    command: "codex-acp",
    package: "@agentclientprotocol/codex-acp",
    docs: "https://github.com/agentclientprotocol/codex-acp#installation",
  },
];

function AdapterSetup({ command }: { command: string }) {
  const t = useT();
  const guide = installGuides.find((item) => item.command === command);
  const [copyLabel, setCopyLabel] = useState("acp.copyInstall");
  const install = guide && `npm install -g ${guide.package}`;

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
      <pre><code>{install}</code></pre>
      <div className="acp-setup-actions">
        <button type="button" aria-live="polite" onClick={() => void copyInstall()}>{t(copyLabel)}</button>
        <button type="button" onClick={() => void openExternalUrl(guide.docs)}>{t("acp.installDocs")}</button>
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

function ModelPicker({ id, options, disabled, pending, error, onClose }: {
  id: string;
  options: SelectConfig[];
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
      <span>{t(option.category === "model" ? "acp.model" : "acp.reasoningEffort")}</span>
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
    {options.length === 0 && <div role="status">{t("acp.modelUnavailable")}</div>}
    {pending && <div role="status">{t("acp.modelUpdating")}</div>}
    {error && <div role="alert">{t("acp.modelError")} <span>{error}</span></div>}
    <button type="button" ref={close} onClick={onClose}>{t("acp.modelDone")}</button>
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
  const cwd = cleanAcpText(view.cwd ?? session?.cwd ?? "~");
  const adapter = command.split(/[\\/]/).pop() || command;
  const agentName = getAgentName(session) || adapter || t("acp.role.agent");
  const status = view.permission ? "approval" : view.busy ? "running" : view.phase;
  const statusKey = status === "approval" || status === "running" ? "acp." + status : "acp.phase." + status;
  const statusLabel = t(statusKey);
  const hasHistory = view.transcript.entries.length > 0 || view.notices.length > 0;
  const permission = view.permission;
  const usage = view.transcript.usage;
  const contextRemaining = usage && contextLeftPercent(usage.used, usage.size);
  const config = view.transcript.configOptions?.filter((item): item is SelectConfig => item.type === "select");
  const modelConfig = config?.find((item) => item.category === "model");
  const effortConfig = config?.find((item) => item.category === "thought_level");
  const model = selectedConfigLabel(modelConfig);
  const effort = selectedConfigLabel(effortConfig);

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
    const focused = document.activeElement;
    const ownsFocus = focused === statusControl.current || (controlsOwnFocus.current &&
      (focused === document.body || composer.current?.contains(focused)));
    if (!ownsFocus) return;
    if (canSend) input.current?.focus();
    else if (view.busy) cancel.current?.focus();
  }, [active, canSend, view.busy]);

  function submit() {
    if (!draft.trim()) return;
    if (canSend && draft.trim() === "/model") {
      setDraft("");
      setShowModelPicker(true);
      return;
    }
    if (sendAcpPrompt(id, draft).ok) {
      setDraft("");
      jumpToLatest();
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing || event.defaultPrevented) return;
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
        <strong className="acp-agent-name" title={agentName}>{agentName}</strong>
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
            onScroll={updateScroll}
            onClickCapture={(event) => {
              // Keep a disclosure in place when the user expands a large output.
              if (event.target instanceof Element && event.target.closest("summary")) stickToBottom.current = false;
            }}>
            <div className="acp-entries" ref={history}>
              <TranscriptEntries entries={view.transcript.entries} agentName={agentName} />
              {view.notices.map((entry, index) => <div className="acp-entry acp-notice" key={index}>
                <strong role={entry.key === "acp.startError" ? "alert" : undefined}>
                  {entry.hint === "acp.hintInstall" ? t("acp.adapterMissing", { command }) : t(entry.key)}
                </strong>
                {entry.hint === "acp.hintInstall" ? <AdapterSetup command={command} /> : entry.hint && <div>{t(entry.hint)}</div>}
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
          >{t(view.canRetry ? "acp.retry" : "acp.start")}</button></div> : (
            <div className="acp-compose-content">
              {showModelPicker && view.phase === "ready" && <ModelPicker
                id={id}
                options={[modelConfig, effortConfig].filter((option) => option !== undefined)}
                disabled={!canSend || view.configPending === true}
                pending={view.configPending}
                error={view.configError}
                onClose={() => {
                  setShowModelPicker(false);
                  input.current?.focus();
                }}
              />}
              <div className="acp-compose-field">
                <span className="acp-compose-mark" aria-hidden="true">›</span>
                <textarea
                  data-agent-input
                  ref={input}
                  aria-label={t("acp.prompt", { agent: agentName })}
                  placeholder={t("acp.prompt", { agent: agentName })}
                  disabled={!canSend}
                  value={draft}
                  rows={1}
                  onChange={(event) => setDraft(event.target.value)}
                />
                {view.busy ? <button
                  ref={cancel}
                  className="acp-cancel"
                  data-acp-focus={view.permission ? undefined : ""}
                  type="button"
                  onClick={() => cancelAcpTurn(id)}
                ><span aria-hidden="true">■</span> {t("acp.cancel")}</button> :
                  <button className="acp-primary acp-send" type="submit" disabled={!canSend || view.configPending || !draft.trim()}
                    aria-label={t("acp.send")} title={t("acp.send")}>
                    <span aria-hidden="true">↵</span>
                  </button>}
              </div>
              <div className="acp-compose-footer">
                {model && <span className="acp-model" title={model}>{model}{effort && ` ${effort}`}</span>}
                <code className="acp-cwd" title={cwd}><bdi>{cwd}</bdi></code>
                {contextRemaining !== undefined && <span className="acp-context">
                  {t("toolbar.contextLeftValue", { percent: Math.floor(contextRemaining) })}
                </span>}
              </div>
              {canSend && <div className="acp-hint">
                {t("acp.newline")}{(modelConfig || effortConfig) && <> · {t("acp.modelHint")}</>}
              </div>}
            </div>
          )}
        </form>
      </div>
    </section>
  );
}
