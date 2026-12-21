import { useEffect, useRef, useState } from "react";
import {
  ACP_CUSTOM_SETUP, ACP_REGISTRY_SITE, catalogCommandPreview, catalogLauncher, removeCatalogAgent,
  saveCatalogAgent, savedCatalogAgents, type CatalogAgent,
} from "../../agents/acpCatalog";
import { newSession } from "../../commands/actions";
import { handleDismissKey, trapTabKey } from "../../focus/focusUtils";
import { useT } from "../../i18n";
import { fetchAcpCatalog } from "../../ipc/acpRegistry";
import { openExternalUrl } from "../../ipc/opener";
import "./AcpRegistryDialog.css";

/** `onClose(false)` means a session was started: focus belongs to the new pane, not the opener. */
export function AcpRegistryDialog({ workspaceId, onClose }: {
  workspaceId: string;
  onClose: (restoreFocus?: boolean) => void;
}) {
  const t = useT();
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState("");
  const [saved, setSaved] = useState(savedCatalogAgents);
  const [agents, setAgents] = useState<CatalogAgent[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<"loading" | "failed" | "ready">("loading");
  const [saveError, setSaveError] = useState(false);

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  useEffect(() => {
    let mounted = true;
    void fetchAcpCatalog().then(
      (result) => { if (mounted) { setAgents(result); setStatus("ready"); } },
      () => { if (mounted) setStatus("failed"); },
    );
    return () => { mounted = false; };
  }, [attempt]);

  const registered = new Map(saved.map((agent) => [agent.id, agent]));
  const latest = new Map(agents.map((agent) => [agent.id, agent]));
  const search = query.trim().toLowerCase();
  const shown = [...new Set([...registered.keys(), ...latest.keys()])].flatMap((id) => {
    const agent = latest.get(id) ?? registered.get(id);
    return agent && [agent.name, agent.id, agent.description, agent.distribution?.package]
      .some((part) => part?.toLowerCase().includes(search)) ? [agent] : [];
  });

  function install(agent: CatalogAgent) {
    const launcher = catalogLauncher(agent);
    if (!launcher) return;
    try {
      saveCatalogAgent(agent);
    } catch {
      setSaveError(true);
      return;
    }
    onClose(false);
    newSession(launcher, workspaceId);
  }

  function remove(id: string) {
    try {
      removeCatalogAgent(id);
      setSaved(savedCatalogAgents());
      setSaveError(false);
    } catch {
      setSaveError(true);
    }
  }

  return <dialog className="acp-registry-dialog" ref={dialog} aria-label={t("acp.browseRegistry")}
    onKeyDown={(event) => {
      if (handleDismissKey(event, () => onClose())) return;
      if (event.key === "Tab" && dialog.current) trapTabKey(event, dialog.current);
    }}
    onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <header>
      <h2>{t("acp.browseRegistry")}</h2>
      <button type="button" onClick={() => onClose()}>{t("acp.catalogClose")}</button>
    </header>
    <input type="search" value={query} aria-label={t("acp.catalogSearch")} placeholder={t("acp.catalogSearch")}
      onChange={(event) => setQuery(event.target.value)} autoFocus />
    <div className="acp-registry-list">
      <p>{t("acp.catalogInstallHint")}</p>
      {status === "loading" && <p role="status">{t("acp.catalogLoading")}</p>}
      {status === "failed" && <p role="alert">{t("acp.catalogLoadError")}{" "}
        <button type="button" onClick={() => { setStatus("loading"); setAttempt(attempt + 1); }}>{t("acp.retry")}</button>
      </p>}
      {saveError && <p role="alert">{t("acp.catalogSaveError")}</p>}
      {status === "ready" && shown.length === 0 && <p role="status">{t("acp.catalogEmpty")}</p>}
      <ul>
        {shown.map((agent) => {
          const savedAgent = registered.get(agent.id);
          const launcher = catalogLauncher(agent);
          const savedLauncher = savedAgent && catalogLauncher(savedAgent);
          const pkg = agent.distribution;
          const needsInstall = launcher && pkg && JSON.stringify(launcher.acp) !== JSON.stringify(savedLauncher?.acp);
          return <li key={agent.id}>
            <strong>{agent.name}</strong> <span>{agent.version}</span>
            {agent.description && <p>{agent.description}</p>}
            {launcher && <code>{catalogCommandPreview(launcher)}</code>}
            <div className="acp-registry-actions">
              {needsInstall && <button type="button" onClick={() => install(agent)}
                aria-label={t("acp.catalogInstallNamed", { agent: agent.name, package: pkg.package, runtime: pkg.runtime })}>
                {t("acp.catalogInstall")}
              </button>}
              {savedLauncher && <>
                <button type="button" onClick={() => { onClose(false); newSession(savedLauncher, workspaceId); }}>
                  {t("acp.catalogStartSaved", { version: savedAgent.version })}
                </button>
                <button type="button" onClick={() => remove(agent.id)}>{t("acp.catalogRemove")}</button>
              </>}
              {!launcher && <button type="button" onClick={() => void openExternalUrl(ACP_CUSTOM_SETUP)}>{t("acp.customSetup")}</button>}
              {agent.docs && <button type="button" onClick={() => void openExternalUrl(agent.docs ?? ACP_REGISTRY_SITE)}>{t("acp.installDocs")}</button>}
            </div>
          </li>;
        })}
      </ul>
    </div>
    <footer>
      <button type="button" onClick={() => void openExternalUrl(ACP_REGISTRY_SITE)}>{t("acp.catalogWebsite")}</button>
    </footer>
  </dialog>;
}
