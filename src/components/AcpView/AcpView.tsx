import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { KeyboardEvent } from "react";
import {
  cancelAcpTurn, getAcpView, selectAcpPermission, sendAcpPrompt, setAcpSessionConfig, startAcp, subscribeAcp,
} from "../../acp/runtime";
import { cleanAcpText } from "../../acp/decode";
import { getProfile } from "../../agents/registry";
import type { TranscriptEntry } from "../../acp/transcript";
import type { ConfigOption, ContentBlock } from "../../acp/types";
import { handleDismissKey } from "../../focus/focusUtils";
import { useT } from "../../i18n";
import { useSessionStore, type Session } from "../../store/sessions";
import { useSettingsStore } from "../../store/settings";
import { AgentMark } from "../AgentMark/AgentMark";
import "./AcpView.css";

const statusSymbols = {
  idle: "−",
  starting: "…",
  ready: "✓",
  running: "…",
  approval: "!",
  exited: "×",
} as const;

function getAgentName(session: Session | undefined): string {
  if (!session?.acp) return "";
  const profile = getProfile(session.agentId);
  const label = cleanAcpText(session.agentLabel ?? "").trim();
  if (profile.id !== "generic") return label || cleanAcpText(profile.label).trim();
  return session.agentId === null || label !== profile.label ? label : "";
}

function MessageText({ text }: { text: string }) {
  // An unclosed fence is common while the agent is still streaming.
  const blocks = text.split(/^ {0,3}\x60{3}[^\n]*(?:\n|$)/m);
  return blocks.map((block, index) => index % 2
    ? <pre key={index}>{cleanAcpText(block)}</pre>
    : <div key={index}>{cleanAcpText(block)}</div>);
}

function blockText(block: ContentBlock): string | undefined {
  if (block.type === "text") return block.text;
  if (block.type === "resource_link") return block.name;
  if (block.type === "resource" && "text" in block.resource) return block.resource.text;
}

function Entry({ entry, agentName, agentId, showAgentMark }: {
  entry: TranscriptEntry;
  agentName: string;
  agentId?: string | null;
  showAgentMark: boolean;
}) {
  const t = useT();
  if (entry.kind === "tool") {
    const { tool } = entry;
    return (
      <article className="acp-entry acp-tool">
        <div className="acp-tool-heading">
          <strong>{cleanAcpText(tool.title)}</strong>
          <span className="acp-meta">
            {t("acp.toolMeta", {
              kind: t("acp.toolKind." + (tool.kind ?? "other")),
              status: t("acp.toolStatus." + (tool.status ?? "pending")),
            })}
          </span>
        </div>
        {tool.content?.map((item, index) => {
          if (item.type === "diff") {
            const lines = cleanAcpText(item.newText).split("\n", 13);
            return <div key={index}><code>{cleanAcpText(item.path)}</code><pre>
              {lines.slice(0, 12).join("\n")}{lines.length > 12 ? "\n…" : ""}
            </pre></div>;
          }
          if (item.type === "content") {
            const text = blockText(item.content);
            if (text) return <pre key={index}>{cleanAcpText(text)}</pre>;
          }
          return null;
        })}
      </article>
    );
  }
  if (entry.kind === "thought") {
    return <details className="acp-entry acp-thought">
      <summary>{t("acp.thought")}</summary>
      <MessageText text={entry.text} />
    </details>;
  }
  return <article className={"acp-entry acp-" + entry.kind}>
    <div className="acp-message-heading">
      {showAgentMark && <AgentMark agentId={agentId} />}
      <strong>{entry.kind === "agent" ? agentName : t("acp.role.user")}</strong>
    </div>
    <MessageText text={entry.text} />
    {entry.attachments.map((block, index) => {
      const text = blockText(block);
      return text && <pre key={index}>{cleanAcpText(text)}</pre>;
    })}
  </article>;
}

function TranscriptEntries({ entries, agentName, agentId }: {
  entries: readonly TranscriptEntry[];
  agentName: string;
  agentId?: string | null;
}) {
  let markShown = false;
  return entries.map((entry, index) => {
    if (entry.kind === "user") markShown = false;
    const showAgentMark = entry.kind === "agent" && !markShown;
    if (showAgentMark) markShown = true;
    return <Entry key={entry.kind === "tool" ? "tool:" + entry.tool.toolCallId : index}
      entry={entry} agentName={agentName} agentId={agentId} showAgentMark={showAgentMark} />;
  });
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
  const input = useRef<HTMLTextAreaElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const statusControl = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLFormElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const controlsOwnFocus = useRef(false);
  const canSend = view.phase === "ready" && !view.busy;
  const showStart = view.phase === "idle" && restored;
  const command = cleanAcpText(session?.acp?.command ?? "").trim();
  const adapter = command.split(/[\\/]/).pop() || command;
  const agentName = getAgentName(session) || adapter || t("acp.role.agent");
  const status = view.permission ? "approval" : view.busy ? "running" : view.phase;
  const statusKey = status === "approval" || status === "running" ? "acp." + status : "acp.phase." + status;
  const statusLabel = t(statusKey);
  const hasHistory = view.transcript.entries.length > 0 || view.notices.length > 0;
  const config = view.transcript.configOptions?.filter((item): item is SelectConfig => item.type === "select");
  const modelConfig = config?.find((item) => item.category === "model");
  const effortConfig = config?.find((item) => item.category === "thought_level");
  const model = selectedConfigLabel(modelConfig);
  const effort = selectedConfigLabel(effortConfig);

  useEffect(() => {
    if (!restored) startAcp(id);
  }, [id, restored]);

  useLayoutEffect(() => {
    const element = scroll.current;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      if (stickToBottom.current && element.clientHeight > 0) {
        element.scrollTop = element.scrollHeight;
      }
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const element = scroll.current;
    if (stickToBottom.current && element) element.scrollTop = element.scrollHeight;
  }, [view, active]);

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
    if (sendAcpPrompt(id, draft).ok) setDraft("");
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
        <div className="acp-connection">
          <span>ACP</span>
          {adapter && <code className="acp-adapter" title={command}>{adapter}</code>}
        </div>
        <div role="status" className="acp-status" data-state={status} ref={statusControl} title={statusLabel}
          tabIndex={-1} data-acp-focus={!canSend && !view.busy && !showStart && !view.permission ? "" : undefined}>
          <span className="acp-status-dot" aria-hidden="true" />
          <span className="acp-status-symbol" data-symbol={statusSymbols[status]} aria-hidden="true" />
          <span className="acp-status-label">{statusLabel}</span>
        </div>
      </header>
      <div className="acp-body">
        <div className="acp-transcript" ref={scroll} tabIndex={hasHistory ? 0 : undefined}
          role={hasHistory ? "region" : undefined} aria-label={hasHistory ? t("acp.history") : undefined}
          onScroll={(event) => {
            const element = event.currentTarget;
            if (element.clientHeight > 0) {
              stickToBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 32;
            }
          }}>
          <TranscriptEntries entries={view.transcript.entries} agentName={agentName} agentId={session?.agentId} />
          {view.notices.map((entry, index) => <div className="acp-entry acp-notice" key={index}>
            <strong>{t(entry.key)}</strong>
            {entry.detail && <pre>{cleanAcpText(entry.detail)}</pre>}
            {entry.hint && <div>{t(entry.hint)}</div>}
          </div>)}
        </div>
        {view.permission && <div className="acp-permission">
          <div className="acp-permission-prompt" data-acp-focus tabIndex={-1}>{view.permission.summary}</div>
          <div className="acp-permission-options">
            {view.permission.options.map((option) => <button
              type="button"
              key={option.optionId}
              onClick={() => view.permission && selectAcpPermission(id, view.permission, option.optionId)}
            >{cleanAcpText(option.name)}</button>)}
          </div>
        </div>}
        <form className="acp-composer" ref={composer} onSubmit={(event) => {
          event.preventDefault();
          submit();
        }} onFocus={() => { controlsOwnFocus.current = true; }} onBlur={(event) => {
          if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) controlsOwnFocus.current = false;
        }}>
          {showStart ? <div className="acp-reconnect"><button
            className="acp-primary" type="button" data-acp-focus onClick={() => startAcp(id)}
          >{t("acp.start")}</button></div> : (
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
                <textarea
                  data-agent-input
                  ref={input}
                  aria-label={t("acp.prompt", { agent: agentName })}
                  placeholder={t("acp.prompt", { agent: agentName })}
                  disabled={!canSend}
                  value={draft}
                  rows={2}
                  onChange={(event) => setDraft(event.target.value)}
                />
                <div className="acp-compose-actions">
                  {view.busy ? <button
                    ref={cancel}
                    data-acp-focus={view.permission ? undefined : ""}
                    type="button"
                    onClick={() => cancelAcpTurn(id)}
                  >{t("acp.cancel")}</button> :
                    <button className="acp-primary" type="submit" disabled={!canSend || view.configPending || !draft.trim()}>
                      {t("acp.send")}
                    </button>}
                </div>
              </div>
              {model && <span className="acp-model" title={model}>{model}{effort && " " + effort}</span>}
              {canSend && (modelConfig || effortConfig) && <div className="acp-meta">{t("acp.modelHint")}</div>}
            </div>
          )}
        </form>
      </div>
    </section>
  );
}
