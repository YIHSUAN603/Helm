import { useState, type RefObject } from "react";
import { hasNonShiftModifier } from "../../focus/listNav";
import { useT } from "../../i18n";

const WIDTH_KEY = "helm.gitPanelWidth";
const DEFAULT_WIDTH = 340;
const MIN_WIDTH = 228;
const MAX_WIDTH = 680;
const KEY_STEP = 16;

function clampWidth(width: number): number {
  return Math.round(Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, width)));
}

export function loadGitPanelWidth(): number {
  try {
    const width = Number(localStorage.getItem(WIDTH_KEY));
    return Number.isFinite(width) && width > 0 ? clampWidth(width) : DEFAULT_WIDTH;
  } catch {
    return DEFAULT_WIDTH;
  }
}

interface GitPanelResizerProps {
  panelRef: RefObject<HTMLElement | null>;
  width: number;
  onWidthChange: (width: number) => void;
}

export function GitPanelResizer({ panelRef, width, onWidthChange }: GitPanelResizerProps) {
  const t = useT();
  const [dragging, setDragging] = useState(false);
  const setWidth = (value: number, persist = true) => {
    const next = clampWidth(value);
    onWidthChange(next);
    if (!persist) return;
    try {
      localStorage.setItem(WIDTH_KEY, String(next));
    } catch {
      // The resized width still applies when local storage is unavailable.
    }
  };
  const resizeAt = (clientX: number, persist: boolean) => {
    const right = panelRef.current?.getBoundingClientRect().right;
    if (right !== undefined) setWidth(right - clientX, persist);
  };
  return (
    <div
      className="files-resizer"
      data-dragging={dragging}
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-controls="workspace-changes"
      aria-label={t("files.resize")}
      aria-valuenow={width}
      aria-valuemin={MIN_WIDTH}
      aria-valuemax={MAX_WIDTH}
      title={t("files.resize")}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        setDragging(true);
      }}
      onPointerMove={(e) => {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) resizeAt(e.clientX, false);
      }}
      onPointerUp={(e) => {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) resizeAt(e.clientX, true);
      }}
      onLostPointerCapture={() => setDragging(false)}
      onDoubleClick={() => setWidth(DEFAULT_WIDTH)}
      onKeyDown={(e) => {
        if (hasNonShiftModifier(e)) return;
        switch (e.key) {
          case "ArrowLeft":
            setWidth(width + KEY_STEP);
            break;
          case "ArrowRight":
            setWidth(width - KEY_STEP);
            break;
          case "Home":
            setWidth(MIN_WIDTH);
            break;
          case "End":
            setWidth(MAX_WIDTH);
            break;
          case "Enter":
            setWidth(DEFAULT_WIDTH);
            break;
          default:
            return;
        }
        e.preventDefault();
      }}
    />
  );
}
