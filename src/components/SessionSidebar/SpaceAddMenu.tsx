import { useState } from "react";
import { useT } from "../../i18n";
import { SidebarMenu } from "./SidebarMenu";
import "./SpaceAddMenu.css";

interface SpaceAddMenuProps {
  onCreateEmpty: () => void;
  onOpenFolder: () => Promise<void>;
}

export function SpaceAddMenu({ onCreateEmpty, onOpenFolder }: SpaceAddMenuProps) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  const openFolder = async () => {
    setBusy(true);
    setError(false);
    try {
      await onOpenFolder();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <SidebarMenu
        label={t("sidebar.newWorkspace")}
        triggerText="+"
        triggerClass="space-add-trigger"
        menuClass="space-add-options"
        disabled={busy}
        items={[
          { id: "empty", label: t("sidebar.newEmptyProject"), onSelect: () => {
            setError(false);
            onCreateEmpty();
          } },
          { id: "folder", label: t("sidebar.openProjectFolder"), onSelect: () => void openFolder() },
        ]}
      />
      {error && <div role="alert" className="space-add-error">{t("sidebar.openProjectFolderFailed")}</div>}
    </>
  );
}
