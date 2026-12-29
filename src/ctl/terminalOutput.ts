// helm-ctl 讀取終端機輸出（`read`、`wait --output`，docs/scripting-design.md §12.4）。
//
// 一律從 xterm 的緩衝區取文字，不自己去除 ANSI：游標移動、重繪與跨 chunk 的多位元組
// 字元都已由 xterm 處理完，讀到的就是使用者看到的。
//
// 游標（outputCursor）是「這個位置之後的輸出」，以 xterm marker 追蹤，所以回捲淘汰與
// reflow 後仍指向同一列。編號全域遞增、不重複，拿舊終端機的編號來問只會得到「已失效」。
// 0 是特例：從緩衝區開頭算起。
//
// 限制：只比對一般畫面。全螢幕程式（alternate screen）的內容用 `read` 看，不能用
// `wait --output` 等。
import type { IMarker, Terminal } from "@xterm/xterm";
import { capTail, joinLogicalLines, sanitizeLine, trimTrailingBlank } from "../components/Terminal/replay";

/** 每個終端機保留幾個游標；超過時最舊的失效。 */
const MARKS_MAX = 100;
/** `read` 回傳的字元上限（留尾），遠低於 CLI 的 8 MB 回應上限。 */
const READ_CHARS_MAX = 512_000;
/** 等 xterm 消化已收到位元組的上限；一直有輸出的終端機不能讓請求卡住。 */
const SETTLE_MS = 100;

interface Mark {
  marker?: IMarker;
  /** 沒有 marker 時（畫面剛被清掉，或正在 alternate screen）的列號。 */
  row: number;
  col: number;
  /** marker 因清畫面或回捲淘汰而消失：改從當時的畫面頂端算起。 */
  cleared: boolean;
}

export interface TerminalOutput {
  /** 等已收到的位元組解析完，之後取的游標才不會把舊輸出算成新的。 */
  settle(): Promise<void>;
  /** 在目前的輸出結尾放一個游標。 */
  mark(): number;
  /**
   * 游標之後有沒有出現 text。有就回傳比對到的那一行之後的游標；沒有回 null；
   * 游標已失效回 "stale"。
   */
  find(cursor: number, text: string): number | "stale" | null;
  /** 最後幾行文字（alternate screen 時是目前畫面）。 */
  tail(lines: number): string;
  /** 程式是否要求方向鍵送 SS3 序列（DECCKM）。 */
  applicationCursorKeys(): boolean;
}

const outputs = new Map<string, TerminalOutput>();
const listeners = new Map<string, Set<() => void>>();
const arrivals = new Map<string, number>();
let lastCursor = 0;

/** 收到 PTY 位元組就記下時間；不等 xterm 解析，視窗縮到最小時它的計時器會變慢。 */
export function noteOutput(id: string): void {
  arrivals.set(id, Date.now());
}

/** 最後一次收到輸出的時間，沒有過是 0。 */
export function lastOutputAt(id: string): number {
  return arrivals.get(id) ?? 0;
}

export function terminalOutput(id: string): TerminalOutput | undefined {
  return outputs.get(id);
}

/** 終端機有新輸出（已解析進緩衝區）時通知。終端機還沒掛載也能先訂閱。 */
export function onTerminalOutput(id: string, fn: () => void): () => void {
  const set = listeners.get(id) ?? new Set();
  listeners.set(id, set.add(fn));
  return () => {
    set.delete(fn);
    if (set.size === 0 && listeners.get(id) === set) listeners.delete(id);
  };
}

export function registerTerminalOutput(id: string, term: Terminal): () => void {
  const marks = new Map<number, Mark>();
  const normal = () => term.buffer.normal;
  const inNormal = () => term.buffer.active.type === "normal";
  const cursorRow = () => normal().baseY + normal().cursorY;

  // registerMarker 只作用在目前的 buffer，alternate screen 期間先記列號，回來再補。
  const attach = (m: Mark) => {
    if (m.marker || !inNormal()) return;
    if (m.cleared) m.row = Math.min(m.row, normal().baseY);
    m.cleared = false;
    const marker = term.registerMarker(m.row - cursorRow());
    if (!marker) return;
    m.marker = marker;
    marker.onDispose(() => {
      // 這裡在 xterm 清除該列的迴圈內，不能立刻註冊新的 marker，等解析完再補。
      m.marker = undefined;
      m.row = normal().baseY;
      m.col = 0;
      m.cleared = true;
    });
  };

  const place = (row: number, col: number): number => {
    const m: Mark = { row, col, cleared: false };
    attach(m);
    marks.set(++lastCursor, m);
    for (const [id, old] of marks) {
      if (marks.size <= MARKS_MAX) break;
      marks.delete(id);
      old.marker?.dispose();
    }
    return lastCursor;
  };

  const readRows = (from: number, col: number, buf = normal()) => {
    const rows = [];
    for (let row = from; row < buf.length; row += 1) {
      const line = buf.getLine(row);
      if (line) rows.push({ text: line.translateToString(true, row === from ? col : 0), wrapped: line.isWrapped });
    }
    return rows;
  };

  const output: TerminalOutput = {
    settle: () =>
      new Promise((resolve) => {
        setTimeout(resolve, SETTLE_MS);
        term.write("", resolve);
      }),
    mark: () => place(cursorRow(), normal().cursorX),
    find(cursor, text) {
      const m = marks.get(cursor);
      if (!m && cursor !== 0) return "stale";
      const from = m ? (m.marker?.line ?? m.row) : 0;
      const rows = readRows(from, m?.col ?? 0);
      // shortcut: 每次從游標重掃到結尾，回捲上限很大且輸出很多時才需要記住掃到哪。
      let line = "";
      for (let i = 0; i < rows.length; i += 1) {
        line += rows[i].text;
        if (rows[i + 1]?.wrapped) continue;
        if (line.includes(text)) {
          const next = from + i + 1;
          return next <= cursorRow() ? place(next, 0) : output.mark();
        }
        line = "";
      }
      return null;
    },
    tail(lines) {
      const text = joinLogicalLines(readRows(0, 0, term.buffer.active)).map(sanitizeLine);
      return capTail(trimTrailingBlank(text), lines, READ_CHARS_MAX).join("\n");
    },
    applicationCursorKeys: () => term.modes.applicationCursorKeysMode,
  };

  // RIS（ESC c，例如 tsc --watch 的清畫面）會整個換掉 buffer，舊 marker 不會收到通知。
  const reset = term.parser.registerEscHandler({ final: "c" }, () => {
    for (const m of marks.values()) {
      m.marker?.dispose();
      Object.assign(m, { row: 0, col: 0, cleared: true });
    }
    return false;
  });
  const parsed = term.onWriteParsed(() => {
    for (const m of marks.values()) attach(m);
    for (const fn of [...(listeners.get(id) ?? [])]) fn();
  });
  outputs.set(id, output);
  return () => {
    parsed.dispose();
    reset.dispose();
    if (outputs.get(id) === output) {
      outputs.delete(id);
      arrivals.delete(id);
    }
  };
}
