import { useEffect, useId, useRef, useState } from "react";
import { chooseWorkspaceFolder } from "../../commands/workspaceFolder";
import { handleDismissKey } from "../../focus/focusUtils";
import { useT } from "../../i18n";
import { useFolderStatusStore } from "../../store/folderStatus";
import { displayFolderPath, sidebarCharBudget } from "../../store/launchFolder";
import { useSettingsStore } from "../../store/settings";
import { useUiStore } from "../../store/ui";
import type { Workspace } from "../../store/workspaceGroups";
import { useWorkspaceStore } from "../../store/workspaces";
import { NewSessionButton } from "./NewSessionButton";
import { SidebarMenu } from "./SidebarMenu";
import "./CurrentSpaceHeader.css";

interface CurrentSpaceHeaderProps {
  workspace: Workspace;
  sessionCount: number;
  deletable: boolean;
  /** 「新增終端」按鈕是否擔任側欄的 region entry。 */
  regionEntry: boolean;
  onDelete: () => void;
}

export function CurrentSpaceHeader({ workspace, sessionCount, deletable, regionEntry, onDelete }: CurrentSpaceHeaderProps) {
  const t = useT();
  const confirmationId = useId();
  const manageTrigger = useRef<HTMLButtonElement>(null);
  const renameWorkspace = useWorkspaceStore((s) => s.renameWorkspace);
  const setWorkspaceFolder = useWorkspaceStore((s) => s.setWorkspaceFolder);
  const renaming = useUiStore((s) => s.renamingWorkspaceId === workspace.id);
  const setRenamingId = useUiStore((s) => s.setRenamingWorkspaceId);
  const pendingAction = useUiStore((s) => s.sidebarPendingAction);
  const setPendingAction = useUiStore((s) => s.setSidebarPendingAction);
  const setRecipeWorkspaceId = useUiStore((s) => s.setRecipeWorkspaceId);
  const probeFolder = useFolderStatusStore((s) => s.probe);
  const folderMissing = useFolderStatusStore((s) => workspace.folder ? s.missing[workspace.folder] === true : false);
  const sidebarWidth = useSettingsStore((s) => s.sidebarWidth);
  const [choosingFolder, setChoosingFolder] = useState(false);
  const [folderError, setFolderError] = useState(false);
  const confirming = pendingAction?.kind === "delete-workspace" && pendingAction.id === workspace.id;

  useEffect(() => {
    if (workspace.folder) probeFolder(workspace.folder);
  }, [workspace.folder, probeFolder]);

  // 從 Space 列以按鍵開始改名／刪除時，結束後焦點回到那一列；否則回到管理按鈕。
  const spaceRow = useRef<HTMLElement | null>(null);
  const rememberSpaceRow = (event: React.FocusEvent) => {
    if (event.currentTarget.contains(event.relatedTarget)) return;
    spaceRow.current = event.relatedTarget instanceof HTMLElement
      ? event.relatedTarget.closest<HTMLElement>(".space-navigation-space")
      : null;
  };
  const restoreManageFocus = () => requestAnimationFrame(() => {
    if (document.activeElement !== document.body) return;
    (spaceRow.current?.isConnected ? spaceRow.current : manageTrigger.current)?.focus();
  });

  const finishRename = (value?: string) => {
    if (useUiStore.getState().renamingWorkspaceId !== workspace.id) return;
    const name = value?.trim();
    if (name) renameWorkspace(workspace.id, name);
    setRenamingId(null);
  };

  const chooseFolder = async () => {
    setFolderError(false);
    setChoosingFolder(true);
    try {
      await chooseWorkspaceFolder(workspace.id);
    } catch {
      setFolderError(true);
    } finally {
      setChoosingFolder(false);
    }
  };

  const cancelDelete = () => {
    setPendingAction(null);
    restoreManageFocus();
  };

  return (
    <div className="workspace-head">
      <div className="workspace-header">
        {confirming ? (
          <div
            className="workspace-delete-confirmation"
            role="group"
            aria-labelledby={confirmationId}
            onFocus={rememberSpaceRow}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              handleDismissKey(event, cancelDelete);
            }}
          >
            <span className="sidebar-inline-confirm" id={confirmationId}>
              {t("sidebar.confirmDeleteWorkspace", { count: sessionCount })}
            </span>
            <button
              className="icon-btn confirm-yes"
              type="button"
              title={t("sidebar.confirmYes")}
              aria-label={t("sidebar.confirmYes")}
              autoFocus
              onClick={() => {
                setPendingAction(null);
                onDelete();
              }}
            >
              ✓
            </button>
            <button
              className="icon-btn confirm-no"
              type="button"
              title={t("sidebar.confirmNo")}
              aria-label={t("sidebar.confirmNo")}
              onClick={cancelDelete}
            >
              ✕
            </button>
          </div>
        ) : (
          <>
            {renaming ? (
              <input
                className="workspace-rename-input"
                aria-label={t("sidebar.renameSpace")}
                defaultValue={workspace.name}
                autoFocus
                onFocus={(event) => {
                  rememberSpaceRow(event);
                  event.currentTarget.select();
                }}
                onKeyDown={(event) => {
                  event.stopPropagation();
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                  if (event.key !== "Enter" && event.key !== "Escape") return;
                  event.preventDefault();
                  finishRename(event.key === "Enter" ? event.currentTarget.value : undefined);
                  restoreManageFocus();
                }}
                onBlur={(event) => finishRename(event.currentTarget.value)}
              />
            ) : (
              <h2 className="workspace-name" title={workspace.name} onDoubleClick={() => setRenamingId(workspace.id)}>
                {workspace.name}
              </h2>
            )}
            <NewSessionButton workspaceId={workspace.id} regionEntry={regionEntry} />
            <SidebarMenu
              label={t("sidebar.manageSpace")}
              triggerText="⋯"
              triggerClass="workspace-manage-trigger"
              triggerRef={manageTrigger}
              disabled={choosingFolder}
              items={[
                { id: "rename", label: t("sidebar.renameSpace"), onSelect: () => setRenamingId(workspace.id) },
                { id: "folder", label: t("sidebar.setSpaceFolder"), onSelect: () => void chooseFolder() },
                ...(workspace.folder ? [{
                  id: "clear-folder",
                  label: t("sidebar.clearFolder"),
                  onSelect: () => setWorkspaceFolder(workspace.id, undefined),
                }] : []),
                { id: "startup", label: t("sidebar.editSpaceStartup"), onSelect: () => setRecipeWorkspaceId(workspace.id) },
                ...(deletable ? [{
                  id: "delete",
                  label: t("sidebar.removeWorkspace"),
                  danger: true,
                  onSelect: () => setPendingAction({ kind: "delete-workspace", id: workspace.id }),
                }] : []),
              ]}
            />
          </>
        )}
      </div>
      {workspace.folder && (
        <div
          className="workspace-folder"
          data-missing={folderMissing || undefined}
          title={folderMissing ? `${workspace.folder}\n${t("sidebar.folderMissing")}` : workspace.folder}
        >
          <span className="workspace-folder-path">
            {displayFolderPath(workspace.folder, sidebarCharBudget(sidebarWidth, 5.5, 24))}
          </span>
        </div>
      )}
      {folderError && <div role="alert" className="workspace-folder-error">{t("sidebar.spaceFolderFailed")}</div>}
    </div>
  );
}
