import { useId, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { dismissAcpOpenedUrl, respondAcpElicitation } from "../../acp/runtime";
import {
  elicitationUrlParts, initialInputs, validateElicitation,
  type ElicitationField, type ElicitationOption, type FieldError, type FieldInput,
} from "../../acp/elicitation";
import type { ElicitationView, OpenedElicitation } from "../../acp/elicitationQueue";
import { focusActiveTerminal, handleDismissKey } from "../../focus/focusUtils";
import { useT } from "../../i18n";
import { openExternalUrl } from "../../ipc/opener";
import "./AcpElicitation.css";

const FORMAT_EXAMPLES = {
  email: "name@example.com",
  uri: "https://example.com",
  date: "2026-01-31",
  "date-time": "2026-01-31T09:30:00+08:00",
} as const;

/** 輸入框是空的時按 ↑：移到等待回答的提問（阻塞型優先）。 */
export function focusElicitation(pane: HTMLElement | null): boolean {
  const target = pane?.querySelector<HTMLElement>(".acp-elicitation[data-blocking] .acp-elicitation-title") ??
    pane?.querySelector<HTMLElement>(".acp-elicitation .acp-elicitation-title");
  target?.focus();
  return !!target;
}

function Choices({ name, multiple, options, selected, onToggle, invalid, describedBy }: {
  name: string;
  multiple: boolean;
  options: readonly ElicitationOption[];
  selected: (value: string) => boolean;
  onToggle: (value: string, checked: boolean) => void;
  invalid: boolean;
  describedBy?: string;
}) {
  return <div className="acp-elicitation-choices">
    {options.map((option, index) => <label key={index}>
      <input type={multiple ? "checkbox" : "radio"} name={name} checked={selected(option.value)}
        aria-invalid={invalid || undefined} aria-describedby={describedBy}
        onChange={(event) => onToggle(option.value, event.target.checked)} />
      <span>{option.title || option.value}
        {option.description && <small>{option.description}</small>}
      </span>
    </label>)}
  </div>;
}

function Field({ item, input, error, onChange }: {
  item: ElicitationField;
  input: FieldInput;
  error?: FieldError;
  onChange: (input: FieldInput) => void;
}) {
  const t = useT();
  const id = useId();
  const hint = item.type === "string" && item.pattern ? t("acp.elicitation.pattern", { pattern: item.pattern }) : undefined;
  const notes = [item.description && id + "-description", hint && id + "-hint", error && id + "-error"].filter(Boolean).join(" ") || undefined;
  const title = <>{item.title}{item.required && <span className="acp-elicitation-required"> {t("acp.elicitation.required")}</span>}</>;
  const extra = <>
    {item.description && <div className="acp-elicitation-note" id={id + "-description"}>{item.description}</div>}
    {hint && <div className="acp-elicitation-note" id={id + "-hint"}>{hint}</div>}
  </>;
  const problem = error && <div className="acp-elicitation-error" id={id + "-error"}>{t(error.key, error.params)}</div>;

  if (item.type === "select" || item.type === "boolean" || item.type === "multi") {
    const multiple = item.type === "multi";
    const options = item.type === "boolean"
      ? [{ value: "true", title: t("acp.elicitation.yes") }, { value: "false", title: t("acp.elicitation.no") }]
      : item.options;
    const chosen = Array.isArray(input) ? input : [];
    return <fieldset className="acp-elicitation-field">
      <legend>{title}</legend>
      {extra}
      <Choices name={id} multiple={multiple} options={options} invalid={!!error} describedBy={notes}
        selected={(value) => multiple ? chosen.includes(value) : input !== undefined && String(input) === value}
        onToggle={(value, checked) => {
          if (item.type === "multi") {
            // 依選項順序送出，和點選的先後無關。
            onChange(item.options.map((option) => option.value).filter((option) => option === value ? checked : chosen.includes(option)));
          } else onChange(item.type === "boolean" ? value === "true" : value);
        }} />
      {/* 單選按鈕本身不能取消選取；選填的題目要能回到「不回答」。 */}
      {!multiple && !item.required && input !== undefined && <button type="button" className="acp-elicitation-clear"
        onClick={(event) => {
          event.currentTarget.closest("fieldset")?.querySelector("input")?.focus();
          onChange(undefined);
        }}>{t("acp.elicitation.clear")}</button>}
      {problem}
    </fieldset>;
  }

  const common = {
    id, value: typeof input === "string" ? input : "", "aria-invalid": !!error || undefined,
    "aria-required": item.required || undefined, "aria-describedby": notes, autoComplete: "off",
  };
  // 一律用文字欄位而不是 date／number：全域按鍵層把文字欄位的 Ctrl+A 留給全選，驗證也由我們自己做。
  return <div className="acp-elicitation-field">
    <label htmlFor={id}>{title}</label>
    {extra}
    {item.type === "string" && !item.format && !item.secret
      ? <textarea {...common} rows={1} onChange={(event) => onChange(event.target.value)} />
      : <input {...common} type={item.type === "string" && item.secret ? "password" : "text"}
        inputMode={item.type === "string" ? undefined : "decimal"}
        placeholder={item.type === "string" && item.format ? FORMAT_EXAMPLES[item.format] : undefined}
        onChange={(event) => onChange(event.target.value)} />}
    {problem}
  </div>;
}

function ElicitationCard({ sessionId, elicitation, agentName, active }: {
  sessionId: string;
  elicitation: ElicitationView;
  agentName: string;
  active: boolean;
}) {
  const t = useT();
  const id = useId();
  const { request } = elicitation;
  const card = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLDivElement>(null);
  const [inputs, setInputs] = useState(() => request.mode === "form" ? initialInputs(request.fields) : []);
  const [attempted, setAttempted] = useState(false);
  const errors = attempted && request.mode === "form" ? validateElicitation(request.fields, inputs).errors : undefined;
  const url = request.mode === "url" ? elicitationUrlParts(request.url) : undefined;

  useLayoutEffect(() => {
    // 只有使用者沒在打字時才把焦點帶過來，而且停在標題上：原本要按給輸入框的 Enter 不會變成回答。
    const focused = document.activeElement;
    const idle = focused === document.body || (focused instanceof HTMLElement &&
      card.current?.closest(".acp-pane")?.contains(focused) &&
      (focused.matches(".acp-status, .acp-cancel") || (focused instanceof HTMLTextAreaElement && focused.matches("[data-agent-input]") && !focused.value)));
    if (active && request.blocking && idle) heading.current?.focus({ preventScroll: true });
    // 只在提問出現的當下判斷一次。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function submit() {
    if (request.mode === "url") {
      if (respondAcpElicitation(sessionId, elicitation, { action: "accept" })) void openExternalUrl(request.url);
      return;
    }
    const result = validateElicitation(request.fields, inputs);
    if (result.content) {
      respondAcpElicitation(sessionId, elicitation, { action: "accept", content: result.content });
      return;
    }
    setAttempted(true);
    const first = result.errors.findIndex(Boolean);
    card.current?.querySelectorAll(".acp-elicitation-field")[first]?.querySelector<HTMLElement>("input, textarea")?.focus();
  }

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    // 這裡的按鍵不能傳到 pane：Esc 與 Ctrl+C 在那一層會取消整個回合。
    event.stopPropagation();
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (handleDismissKey(event, () => {
      card.current?.closest(".acp-pane")?.querySelector<HTMLElement>("[data-agent-input]:not(:disabled)")?.focus();
    })) return;
    if (event.key !== "Enter" || event.target instanceof HTMLButtonElement) return;
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      // 網址只能由「在瀏覽器開啟」按鈕開啟。
      if (request.mode === "form") submit();
    }
  }

  return <div className="acp-elicitation" ref={card} role="group" aria-labelledby={id + "-title"} aria-describedby={id + "-message"}
    data-blocking={request.blocking || undefined} onKeyDown={onKeyDown}>
    <div className="acp-elicitation-title" id={id + "-title"} ref={heading} tabIndex={-1}
      data-acp-focus={request.blocking ? "" : undefined}>
      {t(url ? "acp.elicitation.urlTitle" : "acp.elicitation.title", { agent: agentName })}
    </div>
    {elicitation.from && <div className="acp-request-from">{t("acp.subagent.requestFrom", { name: elicitation.from })}</div>}
    <div className="acp-elicitation-message" id={id + "-message"}>{request.message}</div>
    {!request.blocking && <div className="acp-elicitation-note">{t("acp.elicitation.async")}</div>}
    {request.mode === "form" && <>
      {request.title && <strong>{request.title}</strong>}
      {request.description && <div className="acp-elicitation-note">{request.description}</div>}
      {request.fields.map((item, index) => <Field key={index} item={item} input={inputs[index]} error={errors?.[index]}
        onChange={(input) => setInputs((previous) => previous.map((value, position) => position === index ? input : value))} />)}
    </>}
    {url && <>
      <code className="acp-elicitation-url" dir="ltr">{url.before}<strong>{url.host}</strong>{url.after}</code>
      {url.warnings.map((warning) => <div key={warning} role="alert" className="acp-elicitation-error">
        {t("acp.elicitation.warning." + warning, { host: url.host })}
      </div>)}
    </>}
    <div className="acp-elicitation-actions">
      <button type="button" className="acp-primary" onClick={submit}>{t(url ? "acp.elicitation.open" : "acp.elicitation.submit")}</button>
      <button type="button" title={t("acp.elicitation.declineTitle")}
        onClick={() => respondAcpElicitation(sessionId, elicitation, { action: "decline" })}>{t("acp.elicitation.decline")}</button>
      <button type="button" title={t("acp.elicitation.cancelTitle")}
        onClick={() => respondAcpElicitation(sessionId, elicitation, { action: "cancel" })}>{t("acp.elicitation.cancel")}</button>
      <span className="acp-elicitation-note">{t(url ? "acp.elicitation.urlKeys" : "acp.elicitation.keys")}</span>
    </div>
  </div>;
}

/** ACP pane 裡 agent 的提問（elicitation）；多個請求依收到的順序全部列出，各自保留填到一半的內容。 */
export function AcpElicitations({ id, elicitations = [], opened = [], agentName, active }: {
  id: string;
  elicitations?: readonly ElicitationView[];
  opened?: readonly OpenedElicitation[];
  agentName: string;
  active: boolean;
}) {
  const t = useT();
  const count = elicitations.length;
  const previousCount = useRef(count);
  useLayoutEffect(() => {
    const answered = count < previousCount.current;
    previousCount.current = count;
    // 焦點原本在剛消失的表單裡：交還給下一個提問或輸入框。
    if (answered && active && document.activeElement === document.body) focusActiveTerminal();
  }, [count, active]);

  if (!count && !opened.length) return null;
  return <div className="acp-elicitations">
    {elicitations.map((elicitation) => <ElicitationCard key={elicitation.id} sessionId={id} elicitation={elicitation}
      agentName={agentName} active={active} />)}
    {opened.map((item) => <div key={item.elicitationId} className="acp-elicitation-opened" role="status">
      <span>{t(item.completed ? "acp.elicitation.completed" : "acp.elicitation.opened", { host: item.host })}</span>
      <button type="button" aria-label={t("acp.elicitation.dismiss")} title={t("acp.elicitation.dismiss")}
        onClick={() => dismissAcpOpenedUrl(id, item.elicitationId)}>×</button>
    </div>)}
  </div>;
}
