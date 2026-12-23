import { useCallback, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { paneTerminals, type TerminalView } from "../../acp/terminalOutput";
import { useT } from "../../i18n";

/** 訂閱一個 terminal 的輸出；只有這張卡片會隨輸出重繪。 */
export function useTerminalView(paneId: string, terminalId: string): TerminalView | undefined {
  const subscribe = useCallback((listener: () => void) => paneTerminals(paneId).subscribe(terminalId, listener), [paneId, terminalId]);
  return useSyncExternalStore(subscribe, () => paneTerminals(paneId).get(terminalId));
}

/** 指令輸出（純文字，控制碼已在 TerminalBuffer 處理掉）。 */
export function AcpTerminal({ view, running }: { view: TerminalView | undefined; running: boolean }) {
  const t = useT();
  const output = useRef<HTMLPreElement>(null);
  const follow = useRef(true);
  const scrollToEnd = useCallback(() => {
    const element = output.current;
    if (element && follow.current) element.scrollTop = element.scrollHeight;
  }, []);
  useLayoutEffect(scrollToEnd, [view?.text, scrollToEnd]);
  const empty = !view?.text;
  // 收合中的卡片沒有高度；展開時才捲得到底。
  useLayoutEffect(() => {
    if (!output.current) return;
    const observer = new ResizeObserver(scrollToEnd);
    observer.observe(output.current);
    return () => observer.disconnect();
  }, [scrollToEnd, empty]);
  const exit = view?.exit;
  return <div className="acp-terminal">
    {view?.truncated && <div className="acp-shell-note">{t("acp.terminalTruncated")}</div>}
    {view?.text
      ? <pre ref={output} className="acp-terminal-output" tabIndex={0} aria-label={t("acp.terminalOutput")}
        onScroll={(event) => {
          const element = event.currentTarget;
          if (element.clientHeight) follow.current = element.scrollHeight - element.scrollTop - element.clientHeight < 8;
        }}>{view.text}</pre>
      : <div className="acp-shell-note">{t(running ? "acp.terminalWaiting" : "acp.shellNoOutput")}</div>}
    {exit && <div className="acp-terminal-exit" data-failed={!!exit.signal || !!exit.code || undefined}>
      {exit.signal ? t("acp.terminalSignal", { signal: exit.signal })
        : exit.code === null ? t("acp.terminalExitUnknown") : t("acp.shellExit", { code: exit.code })}
    </div>}
  </div>;
}
