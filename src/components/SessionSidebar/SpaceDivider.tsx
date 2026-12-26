// Space 清單與目前 Space 之間的高度把手：pointer 拖曳調整、雙擊或 Enter 回到自動、
// ↑／↓ 微調。模式沿用 SidebarResizer.tsx（pointer capture + body class）。
//
// 把手在 <aside> 裡面，但側欄的 region layer 只處理列上的按鍵（見 SessionSidebar
// 的 onKeyDown），焦點在把手上時不會撞鍵。
import { useEffect, useRef, useState } from "react";
import { useSettingsStore, SPACE_NAV_HEIGHT_MIN } from "../../store/settings";
import { focusActiveTerminal } from "../../focus/focusUtils";
import { hasNonShiftModifier } from "../../focus/listNav";
import { useT } from "../../i18n";
import "./SpaceDivider.css";

/** 方向鍵一次移動的 px。 */
const KEY_STEP = 16;
/** 終端清單至少保留的高度；與 SpaceDivider.css 的 min-height 一致。 */
const SESSION_LIST_MIN = 160;

/** 目前畫面上的 Space 清單高度，以及在終端清單不小於下限時可以長到多高。 */
function measure(bar: HTMLElement) {
  const nav = bar.previousElementSibling;
  const list = bar.parentElement?.querySelector(".session-list");
  if (!nav || !list) return undefined;
  const height = nav.getBoundingClientRect().height;
  const max = height + list.getBoundingClientRect().height - SESSION_LIST_MIN;
  return { height, max: Math.max(SPACE_NAV_HEIGHT_MIN, max) };
}

export function SpaceDivider() {
  const t = useT();
  const [dragging, setDragging] = useState(false);
  const [size, setSize] = useState({ height: SPACE_NAV_HEIGHT_MIN, max: SPACE_NAV_HEIGHT_MIN });
  const barRef = useRef<HTMLDivElement>(null);
  const endDrag = useRef<() => void>(undefined);

  // aria-value* 反映實際畫出來的高度：自動模式與被 CSS 夾住時都和儲存值不同。
  useEffect(() => {
    const bar = barRef.current;
    const nav = bar?.previousElementSibling;
    const list = bar?.parentElement?.querySelector(".session-list");
    if (!bar || !nav || !list) return;
    const observer = new ResizeObserver(() => {
      const next = measure(bar);
      if (next) setSize(next);
    });
    observer.observe(nav);
    observer.observe(list);
    return () => observer.disconnect();
  }, []);

  // 拖到一半把手被卸載（例如 Space 只剩一個）時，body class 不能留下來。
  useEffect(() => () => endDrag.current?.(), []);

  const setHeight = (height: number | null) =>
    useSettingsStore.getState().setSpaceNavHeight(height);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const target = e.currentTarget;
    const start = measure(target);
    if (!start) return;
    // 以按下當下的實際高度為原點，按下時不會跳動。
    const startY = e.clientY;
    let moved = false;
    target.setPointerCapture(e.pointerId);
    setDragging(true);
    document.body.classList.add("space-nav-resizing");

    const onMove = (ev: PointerEvent) => {
      // 沒有移動就不寫入：單純點擊（含雙擊的兩下）不該把自動模式固定下來。
      if (!moved && ev.clientY === startY) return;
      moved = true;
      setHeight(Math.min(start.max, start.height + ev.clientY - startY));
    };
    const cleanup = () => {
      target.removeEventListener("pointermove", onMove);
      target.removeEventListener("pointerup", cleanup);
      target.removeEventListener("pointercancel", cleanup);
      document.body.classList.remove("space-nav-resizing");
      endDrag.current = undefined;
      setDragging(false);
    };
    endDrag.current = cleanup;
    target.addEventListener("pointermove", onMove);
    target.addEventListener("pointerup", cleanup);
    target.addEventListener("pointercancel", cleanup);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (hasNonShiftModifier(e)) return;
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      const current = measure(e.currentTarget);
      if (!current) return;
      const step = e.key === "ArrowUp" ? -KEY_STEP : KEY_STEP;
      setHeight(Math.min(current.max, current.height + step));
    } else if (e.key === "Enter") {
      e.preventDefault();
      setHeight(null);
    } else if (e.key === "Escape") {
      e.preventDefault();
      focusActiveTerminal();
    }
  };

  return (
    <div
      ref={barRef}
      className={`space-divider ${dragging ? "dragging" : ""}`}
      role="separator"
      aria-orientation="horizontal"
      aria-label={t("sidebar.resizeSpaces")}
      aria-valuenow={Math.round(size.height)}
      aria-valuemin={SPACE_NAV_HEIGHT_MIN}
      aria-valuemax={Math.round(size.max)}
      tabIndex={0}
      title={t("sidebar.resizeSpaces")}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      onDoubleClick={() => setHeight(null)}
    />
  );
}
