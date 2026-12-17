import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { handleDismissKey } from "../../focus/focusUtils";

/** Content is inline at wide sizes and revealed by the button at compact sizes. */
export function ToolbarDisclosure({
  className,
  label,
  title,
  summary,
  children,
}: {
  className: string;
  label: string;
  title?: string;
  summary: ReactNode;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const id = useId();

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
      title={title}
      data-open={open}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(e) => {
        if (open) handleDismissKey(e, () => {
          setOpen(false);
          buttonRef.current?.focus();
        });
      }}
    >
      <button
        ref={buttonRef}
        className="tb-disclosure-toggle tb-files"
        aria-label={label}
        aria-controls={id}
        aria-expanded={open}
        title={label}
        onClick={() => setOpen(!open)}
      >
        {summary}
      </button>
      <div className="tb-disclosure-content" id={id}>{children}</div>
    </div>
  );
}
