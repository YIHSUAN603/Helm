// 時間軸（Ctrl+A j）：列出這個 ACP session 送過的每則訊息，Enter 捲到那則並短暫高亮。
// 屬於 modal 層：Esc 走 handleDismissKey，Tab 由 trapTabKey 圈住，關閉後把焦點還給原處。
import { useEffect, useMemo, useRef, useState } from "react";
import { getAcpView } from "../../acp/runtime";
import { restoreAcpHistory } from "../../acp/conversation";
import { userTimeline } from "../../acp/timeline";
import { focusActiveTerminal, handleDismissKey, trapTabKey } from "../../focus/focusUtils";
import { hasNonShiftModifier } from "../../focus/listNav";
import { useT } from "../../i18n";
import { useSessionStore } from "../../store/sessions";
import { useUiStore } from "../../store/ui";
import "./AcpTimeline.css";

function formatTime(at: number | undefined, fallback: string): string {
  if (at === undefined) return fallback;
  const date = new Date(at);
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return date.toDateString() === new Date().toDateString()
    ? time
    : date.toLocaleDateString([], { month: "numeric", day: "numeric" }) + " " + time;
}

export function AcpTimeline({ sessionId }: { sessionId: string }) {
  const t = useT();
  const history = useSessionStore((s) => s.sessions.find((item) => item.id === sessionId)?.acpConversation?.history);
  const cardRef = useRef<HTMLDivElement>(null);
  const selectedRef = useRef<HTMLButtonElement>(null);
  const prevFocusRef = useRef<Element | null>(document.activeElement);
  // 與 AcpView 取同一份 entries（索引要對得上畫面上的元素）：還沒啟動時用還原的歷史。
  const items = useMemo(() => {
    const view = getAcpView(sessionId);
    return userTimeline(view.phase === "idle" ? restoreAcpHistory(history ?? []) : view.transcript.entries);
  }, [sessionId, history]);
  // 預設選最後一則：通常是想回頭看剛剛送的。
  const [selected, setSelected] = useState(Math.max(0, items.length - 1));

  useEffect(() => cardRef.current?.focus(), []);
  // 必須用大括號：新版 Chromium 的 scrollIntoView 回傳 Promise，直接回傳會被 React
  // 當成清理函式呼叫，讓整個畫面卸載。
  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const close = () => {
    useUiStore.getState().setTimelineSessionId(null);
    const prev = prevFocusRef.current;
    if (prev instanceof HTMLElement && prev.isConnected) prev.focus();
    else focusActiveTerminal();
  };

  const jump = (index: number) => {
    const item = items[index];
    if (!item) return;
    useUiStore.getState().requestAcpJump(sessionId, item.index);
    close();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (handleDismissKey(e, close)) return;
    if (e.key === "Tab" && cardRef.current) {
      trapTabKey(e, cardRef.current);
      return;
    }
    if (hasNonShiftModifier(e) || items.length === 0) return;
    const move = (to: number) => {
      e.preventDefault();
      setSelected(Math.min(items.length - 1, Math.max(0, to)));
    };
    switch (e.key) {
      case "j": case "ArrowDown": move(selected + 1); break;
      case "k": case "ArrowUp": move(selected - 1); break;
      case "g": case "Home": move(0); break;
      case "G": case "End": move(items.length - 1); break;
      case "Enter":
        e.preventDefault();
        jump(selected);
        break;
    }
  };

  return (
    <div className="acp-timeline-overlay">
      <div className="acp-timeline-backdrop" onClick={close} />
      <div className="acp-timeline-card" role="dialog" aria-modal="true" aria-label={t("acp.timelineTitle")}
        tabIndex={-1} ref={cardRef} onKeyDown={onKeyDown}>
        <div className="acp-timeline-header">
          <span>{t("acp.timelineTitle")}</span>
          <span className="acp-timeline-hint">{t("acp.timelineHint")}</span>
        </div>
        {items.length === 0
          ? <p className="acp-timeline-empty">{t("acp.timelineEmpty")}</p>
          : <ul className="acp-timeline-list" role="listbox" aria-label={t("acp.timelineTitle")}>
            {items.map((item, index) => <li key={item.index} role="presentation">
              <button type="button" role="option" aria-selected={index === selected} tabIndex={-1}
                ref={index === selected ? selectedRef : undefined} data-selected={index === selected || undefined}
                onClick={() => jump(index)} onMouseMove={() => setSelected(index)}>
                <span className="acp-timeline-time">{formatTime(item.at, t("acp.timelineNoTime"))}</span>
                <span className="acp-timeline-preview">{item.preview}</span>
              </button>
            </li>)}
          </ul>}
      </div>
    </div>
  );
}
