// 轉接器「顯示用終端機」的指令輸出（tool_call 的 _meta.terminal_*）。
// Helm 不宣告 ACP 的 terminal 能力、不代 agent 執行指令；這裡只顯示轉接器自己回報的文字。
// 純邏輯、node 測試。輸出刻意不放進對話紀錄：高頻 chunk 只通知訂閱該 terminal 的卡片。
import type { TerminalEvent, TerminalExit, ToolCallUpdate } from "./types.ts";

/** 每個 terminal 與每個 pane 保留的輸出上限（UTF-8 位元組），超過時保留尾端。 */
export const TERMINAL_OUTPUT_CAP = 64 * 1024;
export const PANE_OUTPUT_CAP = 1024 * 1024;
export const TERMINAL_COUNT_CAP = 256;
/** 沒有換行的輸出超過這個長度就強制換行。 */
const LINE_MAX = 4_096;
/** 沒有結束的 OSC／DCS 最多吞掉這麼多字元，免得之後的輸出整個消失。 */
const SEQUENCE_MAX = 4_096;
const FLUSH_MS = 100;

const SPECIAL = /[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

function utf8Length(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    // 代理對的兩半各算 2，合計 4。
    bytes += code < 0x80 ? 1 : code < 0x800 || (code >= 0xd800 && code <= 0xdfff) ? 2 : 3;
  }
  return bytes;
}

type ParseState = "text" | "escape" | "intermediate" | "csi" | "string" | "stringEscape";

/**
 * 增量解析指令輸出：處理 \r、\b、\n 與行內清除／定位（CSI K、CSI G），其餘控制序列一律丟棄。
 * 解析狀態跨 chunk 保留（跳脫序列可能被切開）。只產生純文字，不會觸發任何終端機副作用。
 */
export class TerminalBuffer {
  truncated = false;
  private lines: { text: string; bytes: number }[] = [];
  private bytes = 0;
  private line = "";
  private column = 0;
  private state: ParseState = "text";
  private params = "";
  private length = 0;

  get size(): number {
    return this.bytes + utf8Length(this.line);
  }

  text(): string {
    return this.lines.map(({ text }) => text + "\n").join("") + this.line;
  }

  reset(): void {
    this.lines = [];
    this.bytes = 0;
    this.line = "";
    this.column = 0;
    this.state = "text";
    this.truncated = false;
  }

  write(data: string, cap = TERMINAL_OUTPUT_CAP): void {
    // 一次超過上限很多的資料，前段反正會被丟掉。
    if (data.length > cap * 2) {
      this.reset();
      this.truncated = true;
      const start = data.indexOf("\n", data.length - cap * 2);
      data = data.slice(start < 0 ? data.length - cap * 2 : start + 1);
    }
    let index = 0;
    while (index < data.length) {
      if (this.state === "text") {
        SPECIAL.lastIndex = index;
        const next = SPECIAL.exec(data)?.index ?? data.length;
        if (next > index) this.put(data.slice(index, next));
        if (next >= data.length) break;
        this.control(data[next]);
        index = next + 1;
      } else {
        this.sequence(data[index]);
        index++;
      }
    }
    this.trim(cap);
  }

  /** 丟掉最舊的內容直到不超過 max。 */
  trim(max: number): void {
    let excess = this.size - max;
    if (excess <= 0) return;
    this.truncated = true;
    let drop = 0;
    while (excess > 0 && drop < this.lines.length) {
      excess -= this.lines[drop].bytes;
      this.bytes -= this.lines[drop].bytes;
      drop++;
    }
    this.lines.splice(0, drop);
    if (excess > 0) {
      this.line = "";
      this.column = 0;
    }
  }

  private commit(): void {
    const bytes = utf8Length(this.line) + 1;
    this.lines.push({ text: this.line, bytes });
    this.bytes += bytes;
    this.line = "";
    this.column = 0;
  }

  private put(run: string): void {
    while (run) {
      if (this.column >= LINE_MAX) this.commit();
      const part = run.slice(0, LINE_MAX - this.column);
      const head = this.line.length < this.column ? this.line.padEnd(this.column) : this.line.slice(0, this.column);
      this.line = head + part + this.line.slice(this.column + part.length);
      this.column += part.length;
      run = run.slice(part.length);
    }
  }

  private control(char: string): void {
    switch (char) {
      case "\n": this.commit(); break;
      case "\r": this.column = 0; break;
      case "\b": this.column = Math.max(0, this.column - 1); break;
      case "\t": this.put("\t"); break;
      case "\x1b": this.begin("escape"); break;
      case "\x9b": this.begin("csi"); break;
      case "\x90": case "\x98": case "\x9d": case "\x9e": case "\x9f": this.begin("string"); break;
    }
  }

  private begin(state: ParseState): void {
    this.state = state;
    this.params = "";
    this.length = 0;
  }

  private sequence(char: string): void {
    // CAN／SUB 中止序列；換行代表序列壞了，不能讓它吞掉後面的輸出。
    if (char === "\x18" || char === "\x1a") {
      this.state = "text";
      return;
    }
    if (char === "\n" || char === "\r" || ++this.length > SEQUENCE_MAX) {
      this.state = "text";
      if (char === "\n" || char === "\r") this.control(char);
      return;
    }
    const code = char.charCodeAt(0);
    switch (this.state) {
      case "escape":
        if (char === "[") this.begin("csi");
        else if ("]P^_X".includes(char)) this.begin("string");
        else this.state = code >= 0x20 && code <= 0x2f ? "intermediate" : "text";
        break;
      case "intermediate":
        if (code >= 0x30) this.state = "text";
        break;
      case "csi":
        if (code >= 0x40 && code <= 0x7e) {
          this.csi(char);
          this.state = "text";
        } else if (char === "\x1b") this.begin("escape");
        else if (this.params.length < 16) this.params += char;
        break;
      case "string":
        if (char === "\x07" || char === "\x9c") this.state = "text";
        else if (char === "\x1b") this.state = "stringEscape";
        break;
      case "stringEscape":
        this.state = "text";
        if (char !== "\\") {
          this.begin("escape");
          this.sequence(char);
        }
        break;
    }
  }

  private csi(final: string): void {
    const value = /^\d*$/.test(this.params) ? Number(this.params) : NaN;
    if (Number.isNaN(value)) return;
    if (final === "K") {
      if (value === 0) this.line = this.line.slice(0, this.column);
      else if (value === 1) this.line = " ".repeat(Math.min(this.column, this.line.length)) + this.line.slice(this.column);
      else if (value === 2) this.line = "";
    } else if (final === "G") {
      this.column = Math.min(Math.max(value, 1) - 1, LINE_MAX - 1);
    }
  }
}

export interface TerminalView {
  readonly text: string;
  readonly truncated: boolean;
  readonly exit?: TerminalExit;
}

interface TerminalRecord {
  buffer: TerminalBuffer;
  bytes: number;
  exit?: TerminalExit;
  view?: TerminalView;
}

/** 一個 pane 的所有 terminal 輸出。卡片依 terminalId 訂閱；通知以固定間隔合併。 */
export class TerminalOutputStore {
  // Map 的順序就是最近寫入順序：超過 pane 上限時先裁最舊的。
  private readonly records = new Map<string, TerminalRecord>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly dirty = new Set<string>();
  private total = 0;
  private timer?: ReturnType<typeof setTimeout>;

  apply(events: readonly TerminalEvent[]): void {
    for (const event of events) {
      const record = this.records.get(event.terminalId) ?? { buffer: new TerminalBuffer(), bytes: 0 };
      this.records.delete(event.terminalId);
      this.records.set(event.terminalId, record);
      if ("exit" in event) record.exit = event.exit;
      else {
        if (event.replace) record.buffer.reset();
        record.buffer.write(event.data);
        this.measure(record);
      }
      this.dirty.add(event.terminalId);
    }
    this.bound();
    if (this.dirty.size && this.timer === undefined) this.timer = setTimeout(() => this.flush(), FLUSH_MS);
  }

  get(terminalId: string): TerminalView | undefined {
    return this.records.get(terminalId)?.view;
  }

  subscribe(terminalId: string, listener: () => void): () => void {
    const group = this.listeners.get(terminalId) ?? new Set();
    group.add(listener);
    this.listeners.set(terminalId, group);
    return () => {
      group.delete(listener);
      if (!group.size) this.listeners.delete(terminalId);
    };
  }

  /** 立刻發佈尚未通知的變更。 */
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const id of this.dirty) {
      const record = this.records.get(id);
      if (record) {
        record.view = { text: record.buffer.text(), truncated: record.buffer.truncated, exit: record.exit };
      }
      this.listeners.get(id)?.forEach((listener) => listener());
    }
    this.dirty.clear();
  }

  reset(terminalId: string): void {
    const record = this.records.get(terminalId);
    if (!record) return;
    this.total -= record.bytes;
    this.records.delete(terminalId);
    this.dirty.add(terminalId);
    this.flush();
  }

  /** session/load 重播的輸出取代同一個 terminal 先前的內容（附加式事件才不會重複）。 */
  adopt(replay: TerminalOutputStore): void {
    for (const [id, record] of replay.records) {
      this.total += record.bytes - (this.records.get(id)?.bytes ?? 0);
      this.records.delete(id);
      this.records.set(id, record);
      this.dirty.add(id);
    }
    clearTimeout(replay.timer);
    this.bound();
    this.flush();
  }

  clear(): void {
    for (const id of this.records.keys()) this.dirty.add(id);
    this.records.clear();
    this.total = 0;
    this.flush();
  }

  private measure(record: TerminalRecord): void {
    const bytes = record.buffer.size;
    this.total += bytes - record.bytes;
    record.bytes = bytes;
  }

  private bound(): void {
    for (const [id, record] of this.records) {
      if (this.records.size > TERMINAL_COUNT_CAP) {
        this.total -= record.bytes;
        this.records.delete(id);
      } else if (this.total > PANE_OUTPUT_CAP) {
        if (!record.bytes) continue;
        record.buffer.trim(Math.max(0, record.bytes - (this.total - PANE_OUTPUT_CAP)));
        this.measure(record);
      } else break;
      this.dirty.add(id);
    }
  }
}

/** store 裡的 key：主 session 直接用 terminalId，子 agent 的加上它的 session id。 */
export function terminalKey(scope: string | undefined, terminalId: string): string {
  return scope === undefined ? terminalId : JSON.stringify([scope, terminalId]);
}

const stores = new Map<string, TerminalOutputStore>();

export function paneTerminals(paneId: string): TerminalOutputStore {
  let store = stores.get(paneId);
  if (!store) stores.set(paneId, store = new TerminalOutputStore());
  return store;
}

export function dropPaneTerminals(paneId: string): void {
  stores.get(paneId)?.clear();
  stores.delete(paneId);
}

/**
 * 把一則工具更新裡的終端機事件寫進 store。回傳 true 表示這則更新只有終端機資料，
 * 呼叫端不必更新對話紀錄（背景指令的後續輸出也走這裡）。
 */
export function applyTerminalUpdate(
  store: TerminalOutputStore,
  entries: readonly { kind: string; archived?: true; tool?: { toolCallId: string } }[],
  update: ToolCallUpdate & { sessionUpdate: "tool_call" | "tool_call_update" },
  /** 子 agent 的 session id；主 session 不給。 */
  scope?: string,
): boolean {
  // 新的工具呼叫重用了舊 ID（轉接器重啟後）：不接在舊輸出後面。
  if (update.sessionUpdate === "tool_call" &&
      !entries.some((entry) => !entry.archived && entry.tool?.toolCallId === update.toolCallId)) {
    store.reset(terminalKey(scope, update.toolCallId));
  }
  if (!update.terminal) return false;
  store.apply(update.terminal.map((event) => ({ ...event, terminalId: terminalKey(scope, event.terminalId) })));
  return update.sessionUpdate === "tool_call_update" &&
    Object.keys(update).every((name) =>
      name === "sessionUpdate" || name === "toolCallId" || name === "terminal" ||
      name === "toolName" || name === "parentToolUseId");
}
