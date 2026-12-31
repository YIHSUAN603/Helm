import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { handleDismissKey } from "../../focus/focusUtils";
import { handleListKey, hasNonShiftModifier } from "../../focus/listNav";

export function ToolbarDisclosure({
  className,
  label,
  summary,
  children,
}: {
  className: string;
  label: string;
  summary: ReactNode;
  children: ReactNode | ((close: () => void) => ReactNode);
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const id = useId();
  const close = () => setOpen(false);

  useEffect(() => {
    if (!open) return;
    const dismissOutside = (e: PointerEvent) => {
      if (e.target instanceof Node && !rootRef.current?.contains(e.target)) setOpen(false);
    };
    window.addEventListener("pointerdown", dismissOutside, true);
    return () => window.removeEventListener("pointerdown", dismissOutside, true);
  }, [open]);

  return (
    <div
      ref={rootRef}
      className={className}
      onBlur={(e) => {
        // WebKit pointer clicks on buttons can blur to null before click fires.
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) close();
      }}
      onKeyDown={(e) => {
        if (!open) return;
        if (handleDismissKey(e, () => {
          close();
          buttonRef.current?.focus();
        })) return;
        if (!hasNonShiftModifier(e) && handleListKey(e.key, rootRef.current, ".tb-disclosure-content button")) {
          e.preventDefault();
        }
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        className="tb-disclosure-toggle tb-files"
        aria-label={label}
        aria-controls={id}
        aria-expanded={open}
        title={label}
        onClick={(e) => {
          e.currentTarget.focus();
          setOpen((previous) => !previous);
        }}
      >
        {summary}
      </button>
      <div className="tb-disclosure-content" id={id} hidden={!open}>
        {typeof children === "function" ? open && children(close) : children}
      </div>
    </div>
  );
}
