// Persist rendered cells, never the original PTY stream. Only this module
// generates control sequences for the dedicated read-only xterm.
import type { IBufferCell, IBufferLine, Terminal } from "@xterm/xterm";
import {
  capTail,
  MAX_SNAPSHOT_LINES,
  parseSnapshot,
  sanitizeLine,
  type ScrollbackSnapshot,
} from "./replay.ts";

type Run = [sgr: string, text: string];
type Row = Run[];
export interface Screen {
  cols: number;
  rows: number;
  alternate: boolean;
  viewportY: number;
  cursorX: number;
  cursorY: number;
  cursorHidden: boolean;
  grid: Row[];
}

export interface SavedTerminal extends ScrollbackSnapshot {
  screen?: Screen;
}

const MAX_BYTES = 512 * 1024; // appstore.rs MAX_READ_BYTES
const encoder = new TextEncoder();

function style(cell: IBufferCell): string {
  if (cell.isAttributeDefault()) return "";
  const codes: number[] = [];
  if (cell.isBold()) codes.push(1);
  if (cell.isDim()) codes.push(2);
  if (cell.isItalic()) codes.push(3);
  if (cell.isUnderline()) codes.push(4);
  if (cell.isInverse()) codes.push(7);
  if (cell.isStrikethrough()) codes.push(9);
  if (cell.isOverline()) codes.push(53);
  const fg = cell.getFgColor();
  const bg = cell.getBgColor();
  if (cell.isFgPalette()) codes.push(38, 5, fg);
  if (cell.isFgRGB()) codes.push(38, 2, fg >> 16, (fg >> 8) & 255, fg & 255);
  if (cell.isBgPalette()) codes.push(48, 5, bg);
  if (cell.isBgRGB()) codes.push(48, 2, bg >> 16, (bg >> 8) & 255, bg & 255);
  return codes.join(";");
}

function captureRow(line: IBufferLine, cell: IBufferCell, cols: number): Row {
  const runs: Row = [];
  for (let x = 0; x < cols; x++) {
    if (!line.getCell(x, cell) || cell.getWidth() === 0) continue;
    const sgr = style(cell);
    const chars = cell.isInvisible() ? " ".repeat(cell.getWidth()) : cell.getChars() || " ";
    const last = runs[runs.length - 1];
    if (last && last[0] === sgr) last[1] += chars;
    else runs.push([sgr, chars]);
  }
  const last = runs[runs.length - 1];
  if (last && !last[0]) last[1] = last[1].trimEnd();
  return runs;
}

/** Keep the exact viewport even when scrolled past the normal history cap.
 * Outside the viewport plain physical rows suffice for scrolling and search. */
export function captureScreen(term: Terminal): Screen {
  const { cols, rows } = term;
  const buf = term.buffer.active;
  const first = Math.max(0, Math.min(buf.viewportY, buf.baseY - MAX_SNAPSHOT_LINES));
  const end = Math.min(buf.length, first + rows + MAX_SNAPSHOT_LINES);
  const cell = buf.getNullCell();
  const grid: Row[] = [];
  for (let i = first; i < end; i++) {
    const line = buf.getLine(i);
    if (!line) grid.push([]);
    else if (i >= buf.viewportY && i < buf.viewportY + rows) {
      grid.push(captureRow(line, cell, cols));
    } else {
      grid.push([["", line.translateToString(true, 0, cols)]]);
    }
  }
  // xterm 5 exposes cursor coordinates publicly but not DECTCEM visibility.
  const internal = term as Terminal & { _core?: { coreService?: { isCursorHidden?: boolean } } };
  return {
    cols, rows, grid,
    alternate: buf.type === "alternate",
    viewportY: buf.viewportY - first,
    cursorX: buf.cursorX,
    cursorY: buf.cursorY,
    cursorHidden: end < buf.length || !!internal._core?.coreService?.isCursorHidden,
  };
}

/** Prefer the visible screen over duplicate scrollback when hitting the
 * native byte limit. Extremely dense styles degrade to plain text. */
export function serializeTerminal(screen: Screen, lines: string[], savedAt: number): string | null {
  const encode = () => JSON.stringify({ version: 2, savedAt, lines, screen });
  let text = encode();
  if (encoder.encode(text).length <= MAX_BYTES) return text;
  const offset = screen.grid.length - screen.rows - screen.viewportY;
  screen = {
    ...screen,
    grid: screen.grid.slice(screen.viewportY, screen.viewportY + screen.rows),
    viewportY: 0,
    cursorY: Math.min(screen.rows - 1, screen.cursorY + offset),
    cursorHidden: screen.cursorHidden || screen.cursorY + offset >= screen.rows,
  };
  while (true) {
    text = encode();
    if (encoder.encode(text).length <= MAX_BYTES) return text;
    if (lines.length === 0) break;
    lines = lines.slice(Math.ceil(lines.length / 2));
  }
  screen.grid = screen.grid.map((row) => [["", row.map(([, chars]) => chars).join("")]]);
  text = encode();
  return encoder.encode(text).length <= MAX_BYTES ? text : null;
}

function between(n: unknown, min: number, max: number): n is number {
  return typeof n === "number" && Number.isInteger(n) && n >= min && n <= max;
}

function validScreen(screen: Screen): boolean {
  if (!screen) return false;
  const { cols, rows, grid, alternate, cursorHidden, viewportY, cursorX, cursorY } = screen;
  return between(cols, 2, 1024) && between(rows, 1, 512) && cols * rows <= 128_000 &&
    typeof alternate === "boolean" && typeof cursorHidden === "boolean" &&
    between(cursorX, 0, cols) && between(cursorY, 0, rows - 1) &&
    Array.isArray(grid) && between(grid.length, rows, rows + (alternate ? 0 : MAX_SNAPSHOT_LINES)) &&
    between(viewportY, 0, grid.length - rows) &&
    grid.every((row) => Array.isArray(row) && row.every((run) =>
      Array.isArray(run) && run.length === 2 &&
      typeof run[0] === "string" && /^[0-9;]{0,96}$/.test(run[0]) && typeof run[1] === "string",
    ));
}

export function parseTerminal(text: string): SavedTerminal | null {
  if (!text.startsWith("{")) return parseSnapshot(text);
  try {
    const { version, savedAt, lines, screen } = JSON.parse(text);
    if (version !== 2 || !Number.isFinite(savedAt) || !validScreen(screen) ||
        !Array.isArray(lines) || !lines.every((line) => typeof line === "string")) return null;
    return { version, savedAt, lines: capTail(lines.map(sanitizeLine)), screen };
  } catch {
    return null;
  }
}

/** The only escapes come from fixed constants, bounded integer coordinates
 * and validated digit-only SGR parameters. Strip both C0 and C1 from text. */
export function paintScreen(term: Terminal, snapshot: SavedTerminal, done: () => void): void {
  const screen = snapshot.screen;
  if (!screen) {
    // v1 has logical lines only. No framing, fresh prompt or resume hint.
    term.write("\x1b[?25l" + snapshot.lines.map(sanitizeLine).join("\r\n"), done);
    return;
  }
  const { cols, rows, grid, cursorHidden, cursorY, cursorX, alternate, viewportY } = screen;
  term.resize(cols, rows);
  const body = grid.map((row) => row.map(([sgr, text]) =>
    (sgr ? `\x1b[0;${sgr}m` : "\x1b[0m") + sanitizeLine(text),
  ).join("")).join("\x1b[0m\r\n");
  const prefix = (alternate ? "\x1b[?1049h" : "") + (cursorHidden ? "\x1b[?25l" : "");
  const cursor = `\x1b[0m\x1b[${cursorY + 1};${Math.min(cols, cursorX + 1)}H`;
  term.write(prefix + body + cursor, () => {
    term.scrollToLine(viewportY);
    done();
  });
}
