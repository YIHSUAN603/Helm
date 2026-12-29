import { useRef, useState } from "react";
import { ACP_CUSTOM_SETUP } from "../../agents/acpCatalog";
import { AcpRegistryDialog } from "../AcpRegistryDialog/AcpRegistryDialog";
import { listLaunchers } from "../../agents/registry";
import { newSession } from "../../commands/actions";
import { useT } from "../../i18n";
import { openExternalUrl } from "../../ipc/opener";
import { useUiStore } from "../../store/ui";
import { SidebarMenu } from "./SidebarMenu";

export function NewSessionButton({ workspaceId, regionEntry }: {
  workspaceId: string;
  regionEntry: boolean;
}) {
  const t = useT();
  const [catalogOpen, setCatalogOpen] = useState(false);
  const launcherTrigger = useRef<HTMLButtonElement>(null);
  const launchers = listLaunchers();
  const entry = (launcher: (typeof launchers)[number], index: number) => ({
    id: `${launcher.label}-${index}`,
    label: launcher.label,
    mode: launcher.acp ? "ACP" : t("sidebar.terminalMode"),
    agentId: launcher.profileId ?? (launcher.acp ? null : undefined),
    onSelect: () => newSession(launcher, workspaceId),
  });
  const terminals = launchers.filter(({ acp }) => !acp).map(entry);
  const agents = launchers.filter(({ acp }) => acp).map(entry);
  return (
    <div className="sidebar-new-session">
      <button
        type="button"
        className="sidebar-session-create"
        data-region-entry={regionEntry ? "true" : undefined}
        onClick={() => newSession(undefined, workspaceId)}
      >
        {t("sidebar.newSession")}
      </button>
      <SidebarMenu
        label={t("sidebar.chooseLauncher")}
        triggerText="▾"
        triggerRef={launcherTrigger}
        triggerClass="sidebar-session-launchers"
        menuClass="sidebar-launcher-menu"
        // worktree 放在 ACP 之前：開啟時的預設焦點仍是第一個 launcher，End 仍到 ACP。
        items={[...terminals, {
          id: "worktree",
          label: t("worktree.menu"),
          onSelect: () => useUiStore.getState().setWorktreeWorkspaceId(workspaceId),
        }, {
          id: "acp",
          label: "ACP",
          backLabel: t("acp.backToLaunchers"),
          children: [...agents, {
            id: "acp-registry",
            label: t("acp.browseRegistry"),
            onSelect: () => setCatalogOpen(true),
          }, {
            id: "acp-custom-setup",
            label: t("acp.customSetup"),
            onSelect: () => void openExternalUrl(ACP_CUSTOM_SETUP),
          }],
        }]}
      />
      {catalogOpen && <AcpRegistryDialog workspaceId={workspaceId} onClose={(restoreFocus = true) => {
        setCatalogOpen(false);
        if (restoreFocus) requestAnimationFrame(() => launcherTrigger.current?.focus());
      }} />}
    </div>
  );
}
