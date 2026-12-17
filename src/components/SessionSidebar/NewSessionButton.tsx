import { useEffect, useRef, useState } from "react";
import { listLaunchers } from "../../agents/registry";
import { newSession } from "../../commands/actions";
import { handleDismissKey } from "../../focus/focusUtils";
import { handleListKey, hasNonShiftModifier } from "../../focus/listNav";
import { useT } from "../../i18n";

export function NewSessionButton({ workspaceId }: { workspaceId: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) menuRef.current?.querySelector("button")?.focus();
  }, [open]);

  const onMenuKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (handleDismissKey(e, () => {
      setOpen(false);
      triggerRef.current?.focus();
    })) return;
    if (!hasNonShiftModifier(e) && handleListKey(e.key, menuRef.current, "button")) {
      e.preventDefault();
    }
  };

  return (
    <div
      className="sidebar-new-session"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
    >
      <button className="sidebar-session-create" onClick={() => newSession(undefined, workspaceId)}>
        {t("sidebar.newSession")}
      </button>
      <button
        ref={triggerRef}
        className="sidebar-session-launchers"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("sidebar.chooseLauncher")}
        title={t("sidebar.chooseLauncher")}
        onClick={() => setOpen(!open)}
      >
        ▾
      </button>
      {open && (
        <div
          ref={menuRef}
          className="launcher-menu sidebar-launcher-menu"
          role="menu"
          aria-label={t("sidebar.chooseLauncher")}
          onKeyDown={onMenuKeyDown}
        >
          {listLaunchers().map((launcher, index) => (
            <button
              key={`${launcher.label}-${index}`}
              role="menuitem"
              onClick={() => {
                setOpen(false);
                newSession(launcher, workspaceId);
              }}
            >
              {launcher.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
