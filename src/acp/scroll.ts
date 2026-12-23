/** 上一次處理過的捲動位置與尺寸。 */
export interface ScrollMark {
  top: number;
  height: number;
  client: number;
}

/** 最近的使用者輸入。 */
export interface ScrollInput {
  /** 拖曳捲軸、觸控與移動焦點看不出方向。 */
  direction: "up" | "down" | "unknown";
  /** 往下捲時，輸入當下結尾的 scrollTop；平滑動畫的目標是它，不是後來長出的結尾。 */
  end?: number;
}

export const NEAR_END_PX = 32;
/** 只容許小數像素誤差：平滑捲動的第一格可能只有 1px，不能當成還在結尾。 */
const AT_END_PX = 1;

export function distanceToEnd({ top, height, client }: ScrollMark): number {
  return height - top - client;
}

/**
 * 捲動或尺寸改變後，是否繼續跟著最新內容。
 *
 * 只有使用者輸入造成的往上移動才會停止跟隨。瀏覽器夾住 scrollTop 或程式設定位置也會
 * 往上移，而且事件送達時尺寸可能已經恢復，單看位置與尺寸分不出來。
 */
export function shouldFollow(
  following: boolean, previous: ScrollMark, next: ScrollMark, input?: ScrollInput,
): boolean {
  const distance = distanceToEnd(next);
  if (distance < AT_END_PX) return true;
  if (next.top < previous.top && input && input.direction !== "down") return false;
  if (following) return true;
  if (next.top > previous.top) {
    if (distance < NEAR_END_PX) return true;
    // 串流時結尾一直往後移：到達先前量到的結尾就算回到底部。
    const end = Math.min(previous.height - previous.client, input?.end ?? Infinity);
    return !!input && input.direction !== "up" && next.top > end - NEAR_END_PX;
  }
  // 原本就在結尾、只多了一點內容（例如展開很短的輸出）。
  return next.top === previous.top && distance < NEAR_END_PX && distanceToEnd(previous) < AT_END_PX;
}
