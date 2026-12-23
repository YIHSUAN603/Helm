// Sidebar drag pointer geometry. Pure and DOM-free so the fiddly half of
// dragging is unit-testable (same split as Terminal/dropTarget.ts): the
// components own the events, this module owns the decisions.
//
// The drag *transport* is pointer events, not HTML5 DnD, so there are no
// dataTransfer MIME types to inspect any more — what is being dragged travels
// as `ActiveDrag` from dragContext.tsx, which also documents why HTML5 DnD is
// unusable inside Tauri on Windows.

/** Which half of a row the pointer is in. Exactly on the midpoint counts as
 *  "before", so the two halves partition the row and a pointer resting on the
 *  boundary cannot flicker between them. */
export function pointerHalf(
  clientY: number,
  rect: { top: number; height: number },
): "before" | "after" {
  return clientY > rect.top + rect.height / 2 ? "after" : "before";
}

/**
 * 指標位置對應的區塊插入索引（0 = 最前，rects.length = 最後）。以各區塊中線判斷，
 * 所以落在區塊之間的空隙、清單上下的留白也都有確定的答案，且不會落在區塊內部。
 */
export function blockInsertIndex(
  clientY: number,
  rects: readonly { top: number; height: number }[],
): number {
  return rects.filter((rect) => pointerHalf(clientY, rect) === "after").length;
}
