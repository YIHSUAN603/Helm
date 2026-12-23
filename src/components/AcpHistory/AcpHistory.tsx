// 歷史對話：列出 agent 端既有的對話（含直接在 CLI 開始的），選一段在新的 Helm session 接續。
// 用來源窗格既有的連線查詢，不另外啟動行程；結果只在對話框開著時存在。
// 屬於 modal 層：Esc 走 handleDismissKey，Tab 由 trapTabKey 圈住。焦點留在搜尋框，
// 以 aria-activedescendant 選擇列。
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { currentLauncherKey, getAcpView, listAcpSessions, subscribeAcp } from "../../acp/runtime";
import { cleanAcpText, truncateDisplayText } from "../../acp/decode";
import {
  EMPTY_SESSION_LIST, filterSessionInfos, findOpenConversation, mergeSessionPage, SESSION_LIST_CAP, type AcpSessionInfo, type AcpSessionList,
} from "../../acp/sessionList";
import { openAcpHistory } from "../../commands/acpHistory";
import { focusActiveTerminal, handleDismissKey, trapTabKey } from "../../focus/focusUtils";
import { useT } from "../../i18n";
import { useLanguageStore } from "../../store/language";
import { useSessionStore } from "../../store/sessions";
import { useUiStore } from "../../store/ui";
import { relativeAge } from "../Terminal/replay";
import "./AcpHistory.css";

const PAGE_STEP = 8;

function formatAge(at: number, now: number, lang: string, justNow: string): string {
  const age = relativeAge(at, now);
  if (!age) return justNow;
  if (age.unit === "day" && age.value > 30) return new Date(at).toLocaleDateString(lang);
  return new Intl.RelativeTimeFormat(lang, { numeric: "auto" }).format(-age.value, age.unit);
}

// 清單可能有上千列：移動選取時只重繪前後兩列。
const Row = memo(function Row({ item, index, id, selected, open, now, onChoose, onHover }: {
  item: AcpSessionInfo;
  index: number;
  id: string;
  selected: boolean;
  open: boolean;
  now: number;
  onChoose: (item: AcpSessionInfo) => void;
  onHover: (index: number) => void;
}) {
  const t = useT();
  const lang = useLanguageStore((state) => state.name);
  const title = item.title ?? t("acp.historyUntitled");
  const cwd = cleanAcpText(item.cwd);
  // 不用 button：焦點一直在搜尋框，列不該進入 trapTabKey 的焦點圈。
  return <li role="option" id={id} aria-selected={selected} data-selected={selected || undefined}
    onClick={() => onChoose(item)} onMouseMove={() => onHover(index)}>
    <span className="acp-history-name" title={title}>{title}</span>
    <span className="acp-history-time" title={item.updatedAt === undefined ? undefined : new Date(item.updatedAt).toLocaleString(lang)}>
      {item.updatedAt !== undefined && formatAge(item.updatedAt, now, lang, t("acp.historyJustNow"))}
    </span>
    <span className="acp-history-cwd" title={cwd}><bdi>{cwd}</bdi></span>
    {open && <span className="acp-history-badge">{t("acp.historyAlreadyOpen")}</span>}
  </li>;
});

export function AcpHistory({ sessionId }: { sessionId: string }) {
  const t = useT();
  const sessions = useSessionStore((state) => state.sessions);
  const source = sessions.find((item) => item.id === sessionId);
  const view = useSyncExternalStore(
    useCallback((listener) => subscribeAcp(sessionId, listener), [sessionId]),
    () => getAcpView(sessionId),
  );
  const available = view.phase === "ready" && view.sessionHistory === true;
  const cwd = view.cwd;
  // 每次查詢是一個新物件：切換資料夾、重新載入或載入更多就換掉，較早查詢的結果直接丟棄。
  const [request, setRequest] = useState<{ allFolders: boolean; cursor?: string }>({ allFolders: false });
  const [result, setResult] = useState<{ request: object; list: AcpSessionList; error?: string; at: number }>();
  const [problem, setProblem] = useState("");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState(0);
  const cardRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const prevFocusRef = useRef<Element | null>(document.activeElement);
  const opening = useRef(false);
  const { allFolders } = request;
  const loading = result?.request !== request;
  // 從頭載入時不留著前一個範圍的項目；載入更多時保留。
  const list = result && !(loading && request.cursor === undefined) ? result.list : EMPTY_SESSION_LIST;
  const now = result?.at ?? 0;

  useEffect(() => {
    if (!available) return;
    let live = true;
    const { cursor } = request;
    const base = (previous: { list: AcpSessionList } | undefined) =>
      cursor === undefined || !previous ? EMPTY_SESSION_LIST : previous.list;
    listAcpSessions(sessionId, {
      ...(!request.allFolders && cwd && { cwd }), ...(cursor !== undefined && { cursor }),
    }).then((page) => {
      if (live) setResult((previous) => ({ request, list: mergeSessionPage(base(previous), page, cursor), at: Date.now() }));
    }, (error) => {
      if (live) setResult((previous) => ({
        request, list: base(previous), at: Date.now(),
        error: truncateDisplayText(cleanAcpText(error instanceof Error ? error.message : String(error)), 500),
      }));
    });
    return () => { live = false; };
  }, [available, sessionId, cwd, request]);

  const reload = (all: boolean) => {
    setRequest({ allFolders: all });
    setSelected(0);
  };
  // 重試與載入更多的按鈕按下後會消失：先把焦點移回搜尋框，免得掉出對話框（Esc 與 Tab 都會失效）。
  const loadPage = (cursor: string | undefined) => {
    setRequest({ allFolders, cursor });
    searchRef.current?.focus();
  };

  useEffect(() => {
    (searchRef.current ?? cardRef.current)?.focus();
  }, [available]);

  const shown = useMemo(() => filterSessionInfos(list.items, query), [list.items, query]);
  const selectedIndex = Math.min(selected, Math.max(0, shown.length - 1));
  const launcherKey = source && currentLauncherKey(source);
  const openIds = useMemo(() => new Set(launcherKey === undefined ? [] : list.items
    .filter((item) => findOpenConversation(sessions, launcherKey, item.sessionId, currentLauncherKey))
    .map((item) => item.sessionId)), [sessions, list.items, launcherKey]);
  const optionId = (index: number) => `acp-history-option-${index}`;

  const close = () => {
    useUiStore.getState().setHistorySessionId(null);
    const prev = prevFocusRef.current;
    if (prev instanceof HTMLElement && prev.isConnected) prev.focus();
    else focusActiveTerminal();
  };

  const choose = useCallback(async (item: AcpSessionInfo) => {
    if (opening.current) return;
    opening.current = true;
    setProblem("");
    const outcome = await openAcpHistory(sessionId, item);
    opening.current = false;
    // 開啟後焦點屬於那個窗格，不還給開啟對話框的按鈕。
    if (outcome === "opened" || outcome === "focused") useUiStore.getState().setHistorySessionId(null);
    else setProblem(outcome === "folderMissing"
      ? t("acp.historyFolderMissing", { cwd: cleanAcpText(item.cwd) }) : t("acp.historySourceGone"));
  }, [sessionId, t, setProblem]);

  const move = (to: number) => {
    const next = Math.min(shown.length - 1, Math.max(0, to));
    setSelected(next);
    document.getElementById(optionId(next))?.scrollIntoView({ block: "nearest" });
  };

  const onSearchKeyDown = (event: React.KeyboardEvent) => {
    if (!shown.length || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
    const target = { ArrowDown: selectedIndex + 1, ArrowUp: selectedIndex - 1,
      PageDown: selectedIndex + PAGE_STEP, PageUp: selectedIndex - PAGE_STEP }[event.key];
    if (target !== undefined) {
      event.preventDefault();
      move(target);
    } else if (event.key === "Enter" && !event.repeat) {
      event.preventDefault();
      void choose(shown[selectedIndex]);
    }
  };

  const agent = cleanAcpText(source?.agentLabel ?? source?.title ?? "");
  const unavailable = !source ? "acp.historySourceGone" : view.phase !== "ready" ? "acp.historyNotReady" : "acp.historyUnsupported";
  const empty = loading || result.error !== undefined || shown.length ? undefined
    : list.items.length ? "acp.historyNoMatch" : allFolders ? "acp.historyEmpty" : "acp.historyEmptyFolder";

  return <div className="acp-history-overlay">
    <div className="acp-history-backdrop" onClick={close} />
    <div className="acp-history-card" role="dialog" aria-modal="true" aria-label={t("acp.historyTitle", { agent })}
      tabIndex={-1} ref={cardRef} onKeyDown={(event) => {
        // 輸入法組字中的 Enter、Esc 與方向鍵屬於輸入法。
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        if (handleDismissKey(event, close)) return;
        if (event.key === "Tab" && cardRef.current) trapTabKey(event, cardRef.current);
        else if (event.target === searchRef.current) onSearchKeyDown(event);
      }}>
      <header className="acp-history-header">
        <h2>{t("acp.historyTitle", { agent })}</h2>
        <button type="button" onClick={close}>{t("acp.historyClose")}</button>
      </header>
      {!available ? <p className="acp-history-message" role="status">{t(unavailable)}</p> : <>
        <div className="acp-history-tools">
          <input type="search" ref={searchRef} value={query} role="combobox" aria-expanded={shown.length > 0} aria-autocomplete="list"
            aria-controls="acp-history-list" aria-activedescendant={shown.length ? optionId(selectedIndex) : undefined}
            aria-label={t("acp.historySearch")} placeholder={t("acp.historySearch")}
            onChange={(event) => {
              setQuery(event.target.value);
              setSelected(0);
              if (bodyRef.current) bodyRef.current.scrollTop = 0;
            }} />
          <label><input type="checkbox" checked={allFolders} onChange={(event) => reload(event.target.checked)} />
            {t("acp.historyAllFolders")}</label>
        </div>
        {problem && <p className="acp-history-message" role="alert">{problem}</p>}
        <div className="acp-history-body" ref={bodyRef} tabIndex={-1} aria-busy={loading}>
          <ul className="acp-history-list" id="acp-history-list" role="listbox" aria-label={t("acp.historyTitle", { agent })}
            onMouseDown={(event) => event.preventDefault()}>
            {shown.map((item, index) => <Row key={item.sessionId} item={item} index={index} id={optionId(index)} now={now}
              selected={index === selectedIndex} open={openIds.has(item.sessionId)}
              onChoose={choose} onHover={setSelected} />)}
          </ul>
          {empty && <p className="acp-history-message" role="status">{t(empty)}</p>}
          {loading && <p className="acp-history-message" role="status">{t("acp.historyLoading")}</p>}
          {!loading && result.error !== undefined && <p className="acp-history-message" role="alert">
            {t("acp.historyError")} {result.error}
            <button type="button" onClick={() => loadPage(request.cursor)}>{t("acp.retry")}</button>
          </p>}
        </div>
        <footer className="acp-history-footer">
          <span>{t("acp.historyKeys")}</span>
          <span role="status">{list.capped ? t("acp.historyCapped", { count: SESSION_LIST_CAP })
            : t("acp.historyCount", { count: list.items.length })}</span>
          {list.nextCursor !== undefined && <button type="button" aria-disabled={loading || undefined} onClick={() => {
            if (!loading) loadPage(list.nextCursor);
          }}>{t("acp.historyMore")}</button>}
          <button type="button" onClick={() => reload(allFolders)}>{t("acp.historyReload")}</button>
        </footer>
      </>}
    </div>
  </div>;
}
