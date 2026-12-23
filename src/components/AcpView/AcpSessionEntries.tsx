// 對話紀錄裡不是使用者／agent 訊息的項目：session 之間的訊息、context 壓縮，以及輸入框上方的即時通知。
import { useEffect } from "react";
import { cleanAcpText } from "../../acp/decode";
import { INFO_NOTICE_MS, type SessionNotice } from "../../acp/notices";
import { dismissAcpSessionNotice } from "../../acp/runtime";
import { timelinePreview } from "../../acp/timeline";
import type { CompactionEntry, SessionMessageEntry } from "../../acp/transcript";
import { useT } from "../../i18n";
import { AcpImageView } from "./AcpImageView";
import { useSessionName } from "./AcpSubagents";
import { blockText, MessageText } from "./AcpTranscript";

function EntryContent({ entry }: { entry: SessionMessageEntry | CompactionEntry }) {
  return <>
    {entry.text && <MessageText text={entry.text} />}
    {entry.attachments.map((block, index) => {
      if (block.type === "image") return <AcpImageView key={index} block={block} />;
      const text = blockText(block);
      return text && <pre key={index}>{cleanAcpText(text)}</pre>;
    })}
  </>;
}

/** 標成「誰 → 誰」，不會被看成使用者送的訊息。 */
export function SessionMessageRow({ entry, paneId }: { entry: SessionMessageEntry; paneId: string }) {
  const from = useSessionName(paneId, entry.from);
  const to = useSessionName(paneId, entry.to);
  const route = `${from} → ${to}`;
  return <details className="acp-entry acp-tool acp-session-message">
    <summary className="acp-tool-heading" aria-label={route}>
      <span className="acp-tool-mark" aria-hidden="true">✉</span>
      <span className="acp-session-route" title={route}>{route}</span>
      <span className="acp-tool-title">{timelinePreview(cleanAcpText(entry.text.slice(0, 2_000)))}</span>
      <span className="acp-tool-disclosure" aria-hidden="true">▸</span>
    </summary>
    <div className="acp-tool-output"><EntryContent entry={entry} /></div>
  </details>;
}

const KNOWN_COMPACTION = new Set(["in_progress", "completed", "failed", "cancelled"]);

export function CompactionRow({ entry }: { entry: CompactionEntry }) {
  const t = useT();
  const running = entry.status === "in_progress" && !entry.stale;
  const label = t("acp.compaction." + (KNOWN_COMPACTION.has(entry.status) && (running || entry.status !== "in_progress") ? entry.status : "other"));
  const hasSummary = !!entry.text || entry.attachments.length > 0;
  const heading = <>
    <span aria-hidden="true">⇲</span> <span>{label}</span>
    {hasSummary && <span className="acp-compaction-more">{t("acp.compaction.summary")}</span>}
  </>;
  const error = entry.error && <div className="acp-subagent-error">{cleanAcpText(entry.error)}</div>;
  if (!hasSummary) {
    return <div className="acp-entry acp-compaction" data-status={running ? "in_progress" : entry.status} role="note">
      <div className="acp-compaction-heading">{heading}</div>{error}
    </div>;
  }
  return <details className="acp-entry acp-compaction" data-status={running ? "in_progress" : entry.status}>
    <summary className="acp-compaction-heading">{heading}</summary>
    {error}
    <div className="acp-tool-output"><EntryContent entry={entry} /></div>
  </details>;
}

function NoticeRow({ paneId, notice, active }: { paneId: string; notice: SessionNotice; active: boolean }) {
  const t = useT();
  const { id, tone } = notice;
  // info 在畫面上顯示一段時間後收起；看不到的 pane 不計時。
  useEffect(() => {
    if (!active || tone !== "info") return;
    const timer = window.setTimeout(() => dismissAcpSessionNotice(paneId, id), INFO_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [active, tone, paneId, id]);
  return <li className="acp-session-notice" data-tone={tone}>
    <div>
      <strong>{t("acp.noticeTone." + tone)}{notice.from ? `（${notice.from}）` : ""}</strong> {cleanAcpText(notice.title)}
      {notice.count > 1 && <span className="acp-session-notice-count"> ×{notice.count}</span>}
      {notice.description && <div className="acp-session-notice-detail">{cleanAcpText(notice.description)}</div>}
    </div>
    <button type="button" aria-label={t("acp.noticeDismiss")} title={t("acp.noticeDismiss")}
      onClick={() => dismissAcpSessionNotice(paneId, id)}>×</button>
  </li>;
}

export function SessionNotices({ paneId, notices = [], active }: { paneId: string; notices?: readonly SessionNotice[]; active: boolean }) {
  const t = useT();
  // 容器一直都在，螢幕閱讀器才會念出後來加入的通知。
  return <ul className="acp-session-notices" role="log" aria-live="polite" aria-label={t("acp.notices")}>
    {notices.map((notice) => <NoticeRow key={notice.id} paneId={paneId} notice={notice} active={active} />)}
  </ul>;
}
