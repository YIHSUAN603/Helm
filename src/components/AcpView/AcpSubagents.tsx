// 子 agent：對話裡的可收合卡片、工具呼叫裡的連結，以及輸入框上方的執行摘要。
// 卡片自己訂閱那一個子 agent，所以它串流時不會重繪整份主對話。
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { create } from "zustand";
import { cancelAcpSubagent, getAcpView } from "../../acp/runtime";
import {
  isSubagentActive, lastSubagentActivity, subagentPath, subagentStatus, subagentTitle, type Subagent, type SubagentTree,
} from "../../acp/subagents";
import { cleanAcpText } from "../../acp/decode";
import { contextLeftPercent } from "../../acp/transcript";
import { useT } from "../../i18n";
import { useSettingsStore } from "../../store/settings";
import { TerminalScope } from "./AcpTerminal";
import { TranscriptEntries } from "./AcpTranscript";
import { subscribeOnFrame } from "./subscribeOnFrame";
import "./AcpSubagents.css";

const MARKS = { running: "●", waiting: "!", done: "✓", stopped: "–", cancelled: "–", failed: "×", unknown: "?" } as const;

const MAX_OPEN = 256;
const cardKey = (paneId: string, childId: string) => paneId + "\n" + childId;

/**
 * 展開的卡片與剛要求捲到的那一張。放在共用 store 而不是卡片裡：巢狀的卡片要等親代展開才會掛載，
 * 從摘要或工具呼叫跳過去時要一次打開整條路徑。
 */
const useCards = create<{ open: ReadonlySet<string>; target?: string }>(() => ({ open: new Set() }));

function setOpen(keys: readonly string[], open: boolean): void {
  const next = new Set(useCards.getState().open);
  for (const key of keys) {
    next.delete(key);
    if (open) next.add(key);
  }
  useCards.setState({ open: new Set([...next].slice(-MAX_OPEN)) });
}

function reveal(paneId: string, childId: string): void {
  const { subagents } = getAcpView(paneId);
  if (!subagents) return;
  setOpen(subagentPath(subagents, childId).map((id) => cardKey(paneId, id)), true);
  useCards.setState({ target: cardKey(paneId, childId) });
}

/** 訂閱 pane 狀態裡的一個值；選出的值要可以用 === 比較。 */
function useAcpValue<T>(id: string, read: (tree: SubagentTree | undefined) => T): T {
  const subscribe = useCallback((listener: () => void) => subscribeOnFrame(id, listener), [id]);
  return useSyncExternalStore(subscribe, () => read(getAcpView(id).subagents));
}

/** 顯示用的 session 名稱：主代理程式、子代理程式的標題，或不認得的 session。 */
export function useSessionName(paneId: string, sessionId: string | undefined): string {
  const t = useT();
  return useAcpValue(paneId, (tree) => {
    if (sessionId === undefined) return t("acp.subagent.otherSession");
    if (sessionId === tree?.rootId) return t("acp.subagent.main");
    const child = tree?.children.get(sessionId);
    return child ? cleanAcpText(subagentTitle(child) ?? t("acp.subagent.untitled")) : t("acp.subagent.otherSession");
  });
}

/** 工具呼叫的 `session` 內容：只連到子 agent 的卡片，不代表它的狀態。 */
export function SubagentLink({ paneId, childId }: { paneId: string; childId: string }) {
  const t = useT();
  const name = useSessionName(paneId, childId);
  const known = useAcpValue(paneId, (tree) => !!tree?.children.has(childId));
  if (!known) return <div className="acp-subagent-missing">{t("acp.subagent.link", { name })}</div>;
  return <button type="button" className="acp-subagent-link" onClick={() => reveal(paneId, childId)}>
    {t("acp.subagent.link", { name })}
  </button>;
}

function CancelButton({ paneId, child, name }: { paneId: string; child: Subagent; name: string }) {
  const t = useT();
  if (!child.cancel || !isSubagentActive(child)) return null;
  const label = t("acp.subagent.cancel", { name });
  return <button type="button" className="acp-subagent-cancel" disabled={child.cancelling} title={label} aria-label={label}
    onClick={() => cancelAcpSubagent(paneId, child.id)}>
    <span aria-hidden="true">■</span> {t(child.cancelling ? "acp.subagent.cancelling" : "acp.subagent.stop")}
  </button>;
}

function useActivityText(child: Subagent): string {
  const t = useT();
  const last = lastSubagentActivity(child.transcript);
  if (!last) return child.description ?? "";
  return last.kind === "text" ? cleanAcpText(last.text)
    : `${t("acp.toolKind." + (last.tool.kind ?? "other"))} ${cleanAcpText(last.tool.title)}`;
}

export function SubagentCard({ paneId, childId }: { paneId: string; childId: string }) {
  const t = useT();
  const child = useAcpValue(paneId, (tree) => tree?.children.get(childId));
  if (!child) return <div className="acp-entry acp-subagent-missing">{t("acp.subagent.removed")}</div>;
  return <LoadedCard paneId={paneId} child={child} />;
}

function LoadedCard({ paneId, child }: { paneId: string; child: Subagent }) {
  const t = useT();
  const key = cardKey(paneId, child.id);
  const open = useCards((state) => state.open.has(key));
  const targeted = useCards((state) => state.target === key);
  const card = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const showThoughts = useSettingsStore((state) => state.acpShowThoughts);
  const permission = useAcpValue(paneId, () => {
    const pending = getAcpView(paneId).permission;
    return pending?.childId === child.id ? pending.toolCallId : undefined;
  });
  const activity = useActivityText(child);
  const status = subagentStatus(child);
  const statusLabel = t("acp.subagent.status." + status);
  const name = cleanAcpText(subagentTitle(child) ?? t("acp.subagent.untitled"));
  const { entries, plan, usage } = child.transcript;

  useEffect(() => {
    if (!targeted) return;
    useCards.setState({ target: undefined });
    card.current?.scrollIntoView({ block: "nearest" });
    card.current?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
  }, [targeted]);

  useLayoutEffect(() => {
    if (open && stick.current && body.current) body.current.scrollTop = body.current.scrollHeight;
  }, [open, entries]);

  const contextLeft = usage && contextLeftPercent(usage.used, usage.size);
  const details = [
    child.model,
    contextLeft !== undefined && t("toolbar.contextLeftValue", { percent: Math.floor(contextLeft) }),
    child.cwd && cleanAcpText(child.cwd),
  ].filter(Boolean).join(" · ");
  const bodyId = `${paneId}-subagent-${child.id}`;
  return <div className="acp-entry acp-subagent" ref={card} data-status={status} role="group" aria-label={t("acp.subagent.named", { name })}>
    <div className="acp-subagent-heading">
      <button type="button" className="acp-subagent-toggle" aria-expanded={open} aria-controls={open ? bodyId : undefined}
        title={child.description ? `${name}\n${cleanAcpText(child.description)}` : name} onClick={() => { stick.current = true; setOpen([key], !open); }}>
        <span className="acp-tool-mark" aria-hidden="true">{MARKS[status]}</span>
        <span className="acp-subagent-title">{name}</span>
        <span className="acp-subagent-status">{statusLabel}</span>
        <span className="acp-subagent-disclosure" aria-hidden="true">{open ? "▾" : "▸"}</span>
      </button>
      <CancelButton paneId={paneId} child={child} name={name} />
    </div>
    {!open && activity && <div className="acp-subagent-activity">{activity}</div>}
    {status === "failed" && child.state?.error && <div className="acp-subagent-error">{cleanAcpText(child.state.error)}</div>}
    {open && <div className="acp-subagent-body" id={bodyId} ref={body} tabIndex={0} role="region" aria-label={t("acp.subagent.history", { name })}
      onScroll={(event) => {
        const element = event.currentTarget;
        stick.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
      }}>
      {child.description && <div className="acp-subagent-note">{cleanAcpText(child.description)}</div>}
      {details && <div className="acp-subagent-note">{details}</div>}
      {child.trimmed && <div className="acp-subagent-note">{t("acp.subagent.trimmed")}</div>}
      {plan.length > 0 && <ul className="acp-subagent-plan">
        {plan.map((entry, index) => <li key={index} data-status={entry.status}>
          <span aria-hidden="true">{entry.status === "completed" ? "✓" : entry.status === "in_progress" ? "›" : "○"}</span> {cleanAcpText(entry.content)}
        </li>)}
      </ul>}
      <TerminalScope value={child.id}>
        <TranscriptEntries entries={entries} agentName={name} sessionId={paneId} showThoughts={showThoughts}
          permissionToolCallId={permission} busy={isSubagentActive(child)} />
      </TerminalScope>
      {!entries.length && <div className="acp-subagent-note">{t("acp.subagent.empty")}</div>}
    </div>}
  </div>;
}

/** 輸入框上方的摘要：有子 agent 在跑或等處理時才出現，展開列出它們並可取消。 */
export function SubagentBar({ paneId, tree, onReveal }: {
  paneId: string;
  tree: SubagentTree | undefined;
  /** 捲到卡片之前呼叫，讓對話停止跟隨最新訊息。 */
  onReveal: () => void;
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const active = tree ? [...tree.children.values()].filter(isSubagentActive) : [];
  if (!active.length) return null;
  const waiting = active.filter((child) => subagentStatus(child) === "waiting").length;
  const running = active.length - waiting;
  const label = [
    running > 0 && t("acp.subagent.running", { count: running }),
    waiting > 0 && t("acp.subagent.waiting", { count: waiting }),
  ].filter(Boolean).join(" · ");
  return <div className="acp-subagent-bar" data-waiting={waiting > 0 || undefined}>
    <button type="button" className="acp-subagent-summary" aria-expanded={expanded} title={label} onClick={() => setExpanded(!expanded)}>
      <span aria-hidden="true">{expanded ? "▾" : "▸"}</span> <span className="acp-subagent-title">{label}</span>
    </button>
    {expanded && <ul className="acp-subagent-list">
      {active.map((child) => <ActiveRow key={child.id} paneId={paneId} child={child} onReveal={onReveal} />)}
    </ul>}
  </div>;
}

function ActiveRow({ paneId, child, onReveal }: { paneId: string; child: Subagent; onReveal: () => void }) {
  const t = useT();
  const status = subagentStatus(child);
  const name = cleanAcpText(subagentTitle(child) ?? t("acp.subagent.untitled"));
  const activity = useActivityText(child);
  return <li data-status={status}>
    <button type="button" className="acp-subagent-toggle" title={name} onClick={() => {
      onReveal();
      reveal(paneId, child.id);
    }}>
      <span className="acp-tool-mark" aria-hidden="true">{MARKS[status]}</span>
      <span className="acp-subagent-title">{name}</span>
      <span className="acp-subagent-status">{t("acp.subagent.status." + status)}</span>
      <span className="acp-subagent-activity">{activity}</span>
    </button>
    <CancelButton paneId={paneId} child={child} name={name} />
  </li>;
}
