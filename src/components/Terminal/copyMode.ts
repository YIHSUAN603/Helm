// 終端機複製模式的游標與選取運算（純函式，node 可測；接線在 TerminalCopyMode.tsx）。
// 座標是 xterm buffer 的絕對列號與欄號（從 0 起算）。
import { hasNonShiftModifier } from "../../focus/listNav.ts";

export interface Pos {
  x: number;
  y: number;
}

/** 運算需要的 buffer 唯讀介面。 */
export interface CopyBuffer {
  cols: number;
  /** 可見列數（翻頁距離）。 */
  rows: number;
  /** buffer 總列數。 */
  length: number;
  /** 一列的每一格；全形字的第二格是 ""，空白格是 " "。 */
  cells(y: number): string[];
  /** 這一列是否接續上一列（自動折行）。 */
  wrapped(y: number): boolean;
}

export type CopyMotion =
  | "left" | "right" | "up" | "down"
  | "line-start" | "line-end"
  | "top" | "bottom"
  | "page-up" | "page-down" | "half-up" | "half-down"
  | "word-next" | "word-prev";

export type CopyAction = CopyMotion | "select" | "select-line" | "copy" | "open-link" | "search" | "exit";

export interface CopyBinding {
  keys: string[];
  /** 需要按住 Ctrl（vim 的 Ctrl+U／Ctrl+D）。 */
  ctrl?: boolean;
  action: CopyAction;
  titleKey: string;
}

export const COPY_TABLE: CopyBinding[] = [
  { keys: ["h", "ArrowLeft"], action: "left", titleKey: "shortcut.copy.left" },
  { keys: ["j", "ArrowDown"], action: "down", titleKey: "shortcut.copy.down" },
  { keys: ["k", "ArrowUp"], action: "up", titleKey: "shortcut.copy.up" },
  { keys: ["l", "ArrowRight"], action: "right", titleKey: "shortcut.copy.right" },
  { keys: ["w"], action: "word-next", titleKey: "shortcut.copy.wordNext" },
  { keys: ["b"], action: "word-prev", titleKey: "shortcut.copy.wordPrev" },
  { keys: ["0", "Home"], action: "line-start", titleKey: "shortcut.copy.lineStart" },
  { keys: ["$", "End"], action: "line-end", titleKey: "shortcut.copy.lineEnd" },
  { keys: ["u"], ctrl: true, action: "half-up", titleKey: "shortcut.copy.halfUp" },
  { keys: ["d"], ctrl: true, action: "half-down", titleKey: "shortcut.copy.halfDown" },
  { keys: ["PageUp"], action: "page-up", titleKey: "shortcut.copy.pageUp" },
  { keys: ["PageDown"], action: "page-down", titleKey: "shortcut.copy.pageDown" },
  { keys: ["g"], action: "top", titleKey: "shortcut.copy.top" },
  { keys: ["G"], action: "bottom", titleKey: "shortcut.copy.bottom" },
  { keys: ["v", " "], action: "select", titleKey: "shortcut.copy.select" },
  { keys: ["V"], action: "select-line", titleKey: "shortcut.copy.selectLine" },
  { keys: ["y", "Enter"], action: "copy", titleKey: "shortcut.copy.copy" },
  { keys: ["o"], action: "open-link", titleKey: "shortcut.copy.openLink" },
  { keys: ["/"], action: "search", titleKey: "shortcut.copy.search" },
  { keys: ["Escape", "q"], action: "exit", titleKey: "shortcut.copy.exit" },
];

export function resolveCopyKey(e: {
  key: string; ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean;
}): CopyAction | null {
  const ctrl = Boolean(e.ctrlKey) && !e.altKey && !e.metaKey;
  if (!ctrl && hasNonShiftModifier(e)) return null;
  return COPY_TABLE.find((b) => (b.ctrl ?? false) === ctrl && b.keys.includes(e.key))?.action ?? null;
}

const clamp = (n: number, max: number) => Math.max(0, Math.min(n, max));

/** 夾進 buffer 範圍，並讓游標停在全形字的第一格。 */
export function clampPos(buf: CopyBuffer, pos: Pos): Pos {
  const y = clamp(pos.y, buf.length - 1);
  let x = clamp(pos.x, buf.cols - 1);
  const cells = buf.cells(y);
  while (x > 0 && cells[x] === "") x -= 1;
  return { x, y };
}

function lineEnd(cells: string[]): number {
  let x = cells.length - 1;
  while (x > 0 && (cells[x] === " " || cells[x] === "")) x -= 1;
  return Math.max(x, 0);
}

const isSpace = (cell: string | undefined) => cell === undefined || cell === " ";

/** 往 step 方向找下一個單字開頭（以空白分隔，同 vim 的 W／B）；沒有就回 null。 */
function wordStart(buf: CopyBuffer, from: Pos, step: 1 | -1): Pos | null {
  let { x, y } = from;
  let cells = buf.cells(y);
  for (;;) {
    x += step;
    if (x < 0 || x >= buf.cols) {
      y += step;
      if (y < 0 || y >= buf.length) return null;
      cells = buf.cells(y);
      x = step > 0 ? 0 : buf.cols - 1;
    }
    // 折行接續的列，開頭若緊接上一列的字就不是新單字。
    const previous = x > 0 ? cells[x - 1] : buf.wrapped(y) ? buf.cells(y - 1)[buf.cols - 1] : " ";
    if (!isSpace(cells[x]) && cells[x] !== "" && isSpace(previous)) return { x, y };
  }
}

export function moveCursor(buf: CopyBuffer, pos: Pos, motion: CopyMotion): Pos {
  const at = (x: number, y: number) => clampPos(buf, { x, y });
  switch (motion) {
    case "left": return at(pos.x - 1, pos.y);
    case "right": {
      const cells = buf.cells(pos.y);
      let x = pos.x + 1;
      while (x < buf.cols && cells[x] === "") x += 1;
      return x < buf.cols ? at(x, pos.y) : pos;
    }
    case "up": return at(pos.x, pos.y - 1);
    case "down": return at(pos.x, pos.y + 1);
    case "line-start": return at(0, pos.y);
    case "line-end": return at(lineEnd(buf.cells(pos.y)), pos.y);
    case "top": return at(0, 0);
    case "bottom": return at(0, buf.length - 1);
    case "page-up": return at(pos.x, pos.y - buf.rows);
    case "page-down": return at(pos.x, pos.y + buf.rows);
    case "half-up": return at(pos.x, pos.y - Math.ceil(buf.rows / 2));
    case "half-down": return at(pos.x, pos.y + Math.ceil(buf.rows / 2));
    case "word-next": return wordStart(buf, pos, 1) ?? pos;
    case "word-prev": return wordStart(buf, pos, -1) ?? pos;
  }
}

/** 折行前的整個邏輯行所在的列範圍。 */
function logicalLine(buf: CopyBuffer, y: number): [number, number] {
  let first = y;
  let last = y;
  while (first > 0 && buf.wrapped(first)) first -= 1;
  while (last + 1 < buf.length && buf.wrapped(last + 1)) last += 1;
  return [first, last];
}

/** 傳給 xterm `select(column, row, length)` 的範圍；沒有 anchor 時只選游標那一格。 */
export function selectionRange(
  buf: CopyBuffer,
  cursor: Pos,
  anchor: Pos | null,
  lines: boolean,
): { x: number; y: number; length: number } {
  const from = anchor ?? cursor;
  const forward = from.y < cursor.y || (from.y === cursor.y && from.x <= cursor.x);
  let [start, end] = forward ? [from, cursor] : [cursor, from];
  if (lines) {
    start = { x: 0, y: logicalLine(buf, start.y)[0] };
    end = { x: buf.cols - 1, y: logicalLine(buf, end.y)[1] };
  }
  // 結尾是全形字時要涵蓋它的第二格。
  const cells = buf.cells(end.y);
  let endX = end.x;
  while (endX + 1 < buf.cols && cells[endX + 1] === "") endX += 1;
  return { x: start.x, y: start.y, length: (end.y - start.y) * buf.cols + endX - start.x + 1 };
}

const URL_PATTERN = /https?:\/\/[^\s"'<>`]+/g;

/** 游標所在邏輯行中的網址：優先取游標上或之後的第一個，否則取最後一個。 */
export function linkAt(buf: CopyBuffer, pos: Pos): string | null {
  const [first, last] = logicalLine(buf, pos.y);
  let text = "";
  let offset = 0;
  for (let y = first; y <= last; y += 1) {
    const cells = buf.cells(y);
    if (y === pos.y) offset = text.length + cells.slice(0, pos.x).join("").length;
    text += cells.join("");
  }
  const links = [...text.matchAll(URL_PATTERN)].map((m) => ({
    // 句尾標點與未成對的右括號通常不屬於網址。
    url: trimUrl(m[0]),
    end: m.index + m[0].length,
  }));
  return (links.find((l) => l.end > offset) ?? links[links.length - 1])?.url ?? null;
}

function trimUrl(url: string): string {
  let out = url;
  for (;;) {
    const last = out[out.length - 1];
    const open = last === ")" ? "(" : last === "]" ? "[" : undefined;
    const unbalanced = open !== undefined && out.split(open).length < out.split(last!).length;
    if (!unbalanced && !/[.,;:!?。，；：！？）」]$/.test(out)) return out;
    out = out.slice(0, -1);
  }
}
