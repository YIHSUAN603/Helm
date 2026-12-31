import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { handleDismissKey } from "../../focus/focusUtils";
import { handleListKey, hasNonShiftModifier } from "../../focus/listNav";
import { AgentMark } from "../AgentMark/AgentMark";
import "./SidebarMenu.css";

interface SidebarMenuItem {
  id: string;
  label: string;
  onSelect?: () => void;
  children?: SidebarMenuItem[];
  backLabel?: string;
  danger?: boolean;
  /** 在這一項上方畫分隔線。 */
  separated?: boolean;
  mode?: string;
  agentId?: string | null;
}

interface SidebarMenuProps {
  label: string;
  triggerText: string;
  triggerClass: string;
  menuClass?: string;
  triggerRef?: React.RefObject<HTMLButtonElement | null>;
  disabled?: boolean;
  items: SidebarMenuItem[];
}

export function SidebarMenu({
  label,
  triggerText,
  triggerClass,
  menuClass = "",
  triggerRef,
  disabled = false,
  items,
}: SidebarMenuProps) {
  const id = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const localTriggerRef = useRef<HTMLButtonElement>(null);
  const trigger = triggerRef ?? localTriggerRef;
  const menuRef = useRef<HTMLDivElement>(null);
  /** 開啟前的焦點：以快捷鍵從某一列開啟時，關閉後要回到那一列而不是觸發按鈕。 */
  const openerRef = useRef<Element | null>(null);
  const [open, setOpen] = useState(false);
  const [sectionId, setSectionId] = useState<string>();
  const section = items.find((item) => item.id === sectionId);
  const shownItems = section?.children ?? items;
  function close() {
    setOpen(false);
    setSectionId(undefined);
  }

  useLayoutEffect(() => {
    if (!open) return;
    if (!rootRef.current?.contains(document.activeElement)) openerRef.current = document.activeElement;
    menuRef.current?.querySelector<HTMLButtonElement>("[role=menuitem]")?.focus();
  }, [open, sectionId]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) {
        close();
      }
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  const dismiss = () => {
    close();
    const opener = openerRef.current;
    openerRef.current = null;
    const inSidebar = opener?.isConnected && opener.closest('[data-focus-region="sidebar"]');
    (inSidebar ? opener as HTMLElement : trigger.current)?.focus();
  };

  return (
    <div
      className="sidebar-menu"
      ref={rootRef}
      onBlur={(event) => {
        // Some WebViews omit relatedTarget on pointer blur. The pointerdown
        // handler still dismisses outside clicks in that case.
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) {
          close();
        }
      }}
      onKeyDown={(event) => {
        if (!open || event.nativeEvent.isComposing || event.keyCode === 229 || hasNonShiftModifier(event)) return;
        if (handleDismissKey(event, dismiss)) return;
        if (event.key === "Tab") {
          requestAnimationFrame(close);
          return;
        }
        if (handleListKey(event.key, menuRef.current, "[role=menuitem]")) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    >
      <button
        ref={trigger}
        className={triggerClass}
        type="button"
        aria-label={label}
        title={label}
        aria-disabled={disabled || undefined}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => {
          if (!disabled) {
            if (open) close();
            else setOpen(true);
          }
        }}
        onKeyDown={(event) => {
          if (disabled || open || event.nativeEvent.isComposing || event.keyCode === 229 || hasNonShiftModifier(event)) return;
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            event.stopPropagation();
            setOpen(true);
          }
        }}
      >
        {triggerText}
      </button>
      {open && (
        <div ref={menuRef} id={id} role="menu" className={`sidebar-menu-options ${menuClass}`} aria-label={section?.label ?? label}>
          {section && <button role="menuitem" type="button" tabIndex={-1}
            onClick={() => setSectionId(undefined)}>{section.backLabel ?? label}</button>}
          {shownItems.map(({ id, label, onSelect, danger, agentId, mode, children, separated }) => (
            <Fragment key={id}>
            {separated && <hr />}
            <button
              type="button"
              role="menuitem"
              aria-label={mode ? label : undefined}
              tabIndex={-1}
              data-danger={danger || undefined}
              onClick={() => {
                if (children) {
                  setSectionId(id);
                } else {
                  dismiss();
                  onSelect?.();
                }
              }}
            >
              {mode ? <>
                <span className="sidebar-launcher-label">
                  {agentId !== undefined && <AgentMark agentId={agentId} />}
                  <span>{mode === "ACP" ? label.replace(/ \(ACP\)$/, "") : label}</span>
                </span>
                <span className="sidebar-mode">{mode}</span>
              </> : label}
            </button>
            </Fragment>
          ))}
        </div>
      )}
    </div>
  );
}
