import { useTerminalDiagnosticsStore } from "../../store/terminalDiagnostics";
import { useT } from "../../i18n";

export function TerminalDiagnostics() {
  const t = useT();
  const entries = useTerminalDiagnosticsStore((s) => s.entries);
  const clear = useTerminalDiagnosticsStore((s) => s.clear);

  return (
    <section className="settings-group" aria-labelledby="settings-diagnostics-title">
      <h2 id="settings-diagnostics-title" className="settings-group-title">
        {t("diagnostics.title")}
      </h2>
      <p className="settings-hint">{t("diagnostics.hint")}</p>
      {entries.length === 0 ? (
        <p className="settings-hint">{t("diagnostics.empty")}</p>
      ) : (
        <>
          <div className="settings-row">
            <span>{t("diagnostics.count", { count: entries.length })}</span>
            <button className="settings-secondary" onClick={clear}>
              {t("diagnostics.clear")}
            </button>
          </div>
          {entries.map((entry) => (
            <div
              className="settings-diagnostic-entry"
              key={`${entry.sessionId}:${entry.operation}:${entry.firstSeen}:${entry.message}`}
            >
              <div>
                {new Date(entry.lastSeen).toLocaleString()} · {entry.operation} · ×{entry.count}
              </div>
              <div>{t("diagnostics.session", { id: entry.sessionId })}</div>
              <div>{entry.message}</div>
            </div>
          ))}
        </>
      )}
    </section>
  );
}
