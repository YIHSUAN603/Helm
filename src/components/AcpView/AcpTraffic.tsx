import { memo, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import {
  formatTraffic, openTrafficViewer, setTrafficRecording, subscribeTraffic, trafficLog, trafficVersion, trafficViewerPane,
  type TrafficEntry,
} from "../../acp/traffic";
import { focusActiveTerminal, handleDismissKey, trapTabKey } from "../../focus/focusUtils";
import { useT } from "../../i18n";
import { saveTextFile } from "../../ipc/saveText";
import "./AcpTraffic.css";

/** 連線資訊面板裡的入口。 */
export function AcpTrafficControls({ paneId }: { paneId: string }) {
  const t = useT();
  const recording = useSyncExternalStore(subscribeTraffic, () => !!trafficLog(paneId));
  return <div className="acp-traffic-controls">
    <label>
      <input type="checkbox" checked={recording} onChange={(event) => setTrafficRecording(paneId, event.target.checked)} />
      {t("acp.traffic.record")}
    </label>
    <button type="button" onClick={(event) => {
      const details = event.currentTarget.closest("details");
      if (details) details.open = false;
      details?.querySelector("summary")?.focus();
      openTrafficViewer(paneId);
    }}>{t("acp.traffic.view")}</button>
  </div>;
}

const Row = memo(function Row({ entry }: { entry: TrafficEntry }) {
  const [open, setOpen] = useState(false);
  return <li data-dir={entry.dir}>
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
      <time>{new Date(entry.at).toLocaleTimeString(undefined, { hour12: false })}</time>
      <span aria-label={entry.dir}>{entry.dir === "out" ? "→" : "←"}</span>
      <span className="acp-traffic-method">{entry.method}</span>
      <span className="acp-traffic-bytes">{entry.bytes} B</span>
    </button>
    {open && <pre>{entry.text}</pre>}
  </li>;
});

function Viewer({ paneId }: { paneId: string }) {
  const t = useT();
  useSyncExternalStore(subscribeTraffic, trafficVersion);
  const [filter, setFilter] = useState("");
  const [status, setStatus] = useState("");
  const dialog = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const log = trafficLog(paneId);
  const all = log?.entries() ?? [];
  const needle = filter.trim().toLowerCase();
  const shown = needle ? all.filter((entry) => entry.method.toLowerCase().includes(needle)) : all;

  useEffect(() => {
    const opener = document.activeElement;
    search.current?.focus();
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected && opener !== document.body) opener.focus();
      else focusActiveTerminal();
    };
  }, []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(formatTraffic(shown));
      setStatus(t("acp.traffic.copied"));
    } catch {
      setStatus(t("acp.traffic.copyFailed"));
    }
  }

  async function save() {
    setStatus("");
    try {
      const path = await saveTextFile("acp-traffic.log", formatTraffic(shown));
      if (path) setStatus(t("acp.traffic.saved", { path }));
    } catch (error) {
      setStatus(t("acp.traffic.saveFailed", { error: String(error) }));
    }
  }

  const close = () => openTrafficViewer(null);
  // portal 的事件仍沿 React 樹冒泡到 ACP pane，一律在這裡擋下。
  // 目標是 .app 而不是 body：主題變數定義在它上面。
  return createPortal(<div className="acp-traffic-backdrop" onClick={(event) => { if (event.target === event.currentTarget) close(); }}
    onKeyDown={(event) => {
      event.stopPropagation();
      if (handleDismissKey(event, close)) return;
      if (event.key === "Tab" && dialog.current) trapTabKey(event, dialog.current);
    }}>
    <div ref={dialog} className="acp-traffic" role="dialog" aria-modal="true" aria-label={t("acp.traffic.title")}>
      <header>
        <strong>{t("acp.traffic.title")}</strong>
        <button type="button" onClick={close}>{t("acp.traffic.close")}</button>
      </header>
      <p className="acp-traffic-warning">{t("acp.traffic.warning")}</p>
      <div className="acp-traffic-tools">
        <label>
          <input type="checkbox" checked={!!log} onChange={(event) => setTrafficRecording(paneId, event.target.checked)} />
          {t("acp.traffic.record")}
        </label>
        <input ref={search} type="search" value={filter} placeholder={t("acp.traffic.filter")}
          aria-label={t("acp.traffic.filter")} onChange={(event) => setFilter(event.target.value)} />
        <button type="button" disabled={!all.length} onClick={() => log?.clear()}>{t("acp.traffic.clear")}</button>
        <button type="button" disabled={!shown.length} onClick={() => void copy()}>{t("acp.traffic.copy")}</button>
        <button type="button" disabled={!shown.length} onClick={() => void save()}>{t("acp.traffic.export")}</button>
      </div>
      <div className="acp-traffic-status" role="status">
        {status || (log ? t("acp.traffic.count", { shown: shown.length, total: all.length }) : "")}
      </div>
      {shown.length
        ? <ul>{shown.map((entry) => <Row key={entry.seq} entry={entry} />)}</ul>
        : <p>{t(log ? "acp.traffic.empty" : "acp.traffic.off")}</p>}
    </div>
  </div>, document.querySelector(".app") ?? document.body);
}

export function AcpTrafficDialog({ paneId }: { paneId: string }) {
  const open = useSyncExternalStore(subscribeTraffic, () => trafficViewerPane() === paneId);
  return open ? <Viewer paneId={paneId} /> : null;
}
