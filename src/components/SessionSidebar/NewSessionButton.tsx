import { listLaunchers } from "../../agents/registry";
import { newSession } from "../../commands/actions";
import { useT } from "../../i18n";
import { SidebarMenu } from "./SidebarMenu";

export function NewSessionButton({ workspaceId }: { workspaceId: string }) {
  const t = useT();
  return (
    <div className="sidebar-new-session">
      <button type="button" className="sidebar-session-create" onClick={() => newSession(undefined, workspaceId)}>
        {t("sidebar.newSession")}
      </button>
      <SidebarMenu
        label={t("sidebar.chooseLauncher")}
        triggerText="▾"
        triggerClass="sidebar-session-launchers"
        menuClass="sidebar-launcher-menu"
        items={listLaunchers().map((launcher, index) => ({
          id: `${launcher.label}-${index}`,
          label: launcher.label,
          mode: launcher.acp ? "ACP" : t("sidebar.terminalMode"),
          agentId: launcher.profileId ?? (launcher.acp ? null : undefined),
          onSelect: () => newSession(launcher, workspaceId),
        }))}
      />
    </div>
  );
}
