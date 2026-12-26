// ACP 流量記錄（除錯用）。預設關閉、只存記憶體；寫入前先遮蔽敏感值與大型 base64。
// 關閉時 recordTraffic 只是一次 Map.get。純邏輯、node 測試。

export const TRAFFIC_ENTRY_CAP = 500;
export const TRAFFIC_BYTE_CAP = 2 * 1024 * 1024;
const ENTRY_TEXT_CAP = 16 * 1024;
const STRING_CAP = 4 * 1024;
/** 超過這個長度的行不解析，只記大小（通常是貼圖）。 */
const PARSE_CAP = 1024 * 1024;
const PENDING_CAP = 256;
const NOTIFY_MS = 200;
const REDACTED = "[redacted]";

export type TrafficDirection = "out" | "in";

export interface TrafficEntry {
  readonly seq: number;
  readonly dir: TrafficDirection;
  readonly at: number;
  readonly method: string;
  /** 原始行的 UTF-8 位元組數。 */
  readonly bytes: number;
  /** 遮蔽後的內容。 */
  readonly text: string;
}

const SECRET_KEY = /token|secret|passw(or)?d|passphrase|authorization|api[-_]?key|cookie|credential|private[-_]?key/i;
const SECRET_FLAG = /^-{1,2}[\w-]*(token|secret|password|passwd|api[-_]?key|key|header|auth)$/i;
const SECRET_TEXT: readonly [RegExp, string][] = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, "$1 " + REDACTED],
  [/((?:token|secret|password|passwd|api[-_]?key|access[-_]?key|authorization)(?:\\?["'])?\s*[=:]\s*(?:\\?["'])?)(?!Bearer |Basic |\[)[^\s"'&,;\\]+/gi, "$1" + REDACTED],
  [/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[\w-]{30,}|eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]+)/g, REDACTED],
  [/(\/\/)[^/\s:@"]+:[^/\s@"]+@/g, "$1" + REDACTED + "@"],
];
const BASE64 = /^[A-Za-z0-9+/_=\r\n-]+$/;

function redactString(value: string, name: string): string {
  const binary = (name === "data" || name === "blob") && value.length > 256;
  if ((binary || value.length > 512) && BASE64.test(value)) return `[base64 ${value.length} chars]`;
  if (value.length > 256 && /^data:[^,]{0,128};base64,/.test(value)) return `[base64 ${value.length} chars]`;
  let text = value.length > STRING_CAP * 2 ? value.slice(0, STRING_CAP * 2) : value;
  for (const [pattern, replacement] of SECRET_TEXT) text = text.replace(pattern, replacement);
  return text.length > STRING_CAP || text.length < value.length && value.length > STRING_CAP
    ? `${text.slice(0, STRING_CAP)}… [${value.length} chars]` : text;
}

/** MCP server 的 env／headers：名稱保留，值一律遮蔽。 */
function redactPairs(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => item && typeof item === "object" && "name" in item
      ? { name: (item as { name: unknown }).name, value: REDACTED } : REDACTED);
  }
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).map((name) => [name, REDACTED]));
  return value == null ? value : REDACTED;
}

export function redactValue(value: unknown, name = "", depth = 0): unknown {
  if (depth > 32) return "[too deep]";
  if (name === "env" || name === "headers") return redactPairs(value);
  if (SECRET_KEY.test(name) && (typeof value === "string" || value && typeof value === "object")) return REDACTED;
  if (typeof value === "string") return redactString(value, name);
  if (Array.isArray(value)) {
    return value.map((item, index) => {
      const previous = value[index - 1];
      return typeof item === "string" && typeof previous === "string" && SECRET_FLAG.test(previous)
        ? REDACTED : redactValue(item, name, depth + 1);
    });
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactValue(item, key, depth + 1)]));
  }
  return value;
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export class TrafficLog {
  private items: TrafficEntry[] = [];
  private cached?: readonly TrafficEntry[];
  private size = 0;
  private seq = 0;
  /** 兩個方向各自的 request id → method，讓回應顯示得出是哪個方法。 */
  private readonly pending = { out: new Map<unknown, string>(), in: new Map<unknown, string>() };
  private readonly onChange?: () => void;

  constructor(onChange?: () => void) {
    this.onChange = onChange;
  }

  entries(): readonly TrafficEntry[] {
    return this.cached ??= this.items.slice();
  }

  clear(): void {
    this.items = [];
    this.cached = undefined;
    this.size = 0;
    this.onChange?.();
  }

  add(dir: TrafficDirection, line: string, at = Date.now()): void {
    let method: string;
    let text: string;
    if (line.length > PARSE_CAP) {
      method = /"method"\s*:\s*"([^"\\]{1,128})"/.exec(line.slice(0, 2_048))?.[1] ?? "?";
      text = `[omitted: ${line.length} chars]`;
    } else {
      let message: Record<string, unknown> | undefined;
      try {
        message = record(JSON.parse(line));
      } catch {
        // 不是 JSON 的行照樣記錄（正是除錯要看的東西）。
      }
      method = message ? this.describe(dir, message) : "(invalid)";
      text = message ? JSON.stringify(redactValue(message)) : redactString(line, "");
      if (text.length > ENTRY_TEXT_CAP) text = text.slice(0, ENTRY_TEXT_CAP) + "… [truncated]";
    }
    const entry = { seq: ++this.seq, dir, at, method: method.slice(0, 160), bytes: utf8Bytes(line), text };
    this.items.push(entry);
    this.size += text.length;
    while (this.items.length > TRAFFIC_ENTRY_CAP || this.size > TRAFFIC_BYTE_CAP) this.size -= this.items.shift()!.text.length;
    this.cached = undefined;
    this.onChange?.();
  }

  private describe(dir: TrafficDirection, message: Record<string, unknown>): string {
    const id = message.id;
    if (typeof message.method === "string") {
      if (id !== undefined) {
        const map = this.pending[dir];
        map.set(id, message.method);
        if (map.size > PENDING_CAP) map.delete(map.keys().next().value);
        return message.method;
      }
      const kind = record(record(message.params)?.update)?.sessionUpdate;
      return typeof kind === "string" ? `${message.method} · ${kind}` : message.method;
    }
    const map = this.pending[dir === "out" ? "in" : "out"];
    const method = map.get(id) ?? "?";
    map.delete(id);
    return `${method} (${"error" in message ? "error" : "response"})`;
  }
}

export function formatTraffic(entries: readonly TrafficEntry[]): string {
  return entries.map((entry) =>
    `${new Date(entry.at).toISOString()} ${entry.dir === "out" ? "->" : "<-"} ${entry.method} (${entry.bytes} bytes)\n${entry.text}\n`,
  ).join("");
}

// ───── 每個 pane 的記錄開關與檢視器狀態 ─────

const logs = new Map<string, TrafficLog>();
const listeners = new Set<() => void>();
let viewer: string | null = null;
let version = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

function emit(): void {
  clearTimeout(timer);
  timer = undefined;
  version++;
  listeners.forEach((listener) => listener());
}

function schedule(): void {
  timer ??= setTimeout(emit, NOTIFY_MS);
}

export function subscribeTraffic(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export const trafficVersion = (): number => version;
export const trafficLog = (paneId: string): TrafficLog | undefined => logs.get(paneId);
export const trafficViewerPane = (): string | null => viewer;

/** 開啟記錄或關閉（關閉即清除）。 */
export function setTrafficRecording(paneId: string, on: boolean): void {
  if (on === logs.has(paneId)) return;
  if (on) logs.set(paneId, new TrafficLog(schedule));
  else logs.delete(paneId);
  emit();
}

export function recordTraffic(paneId: string, dir: TrafficDirection, line: string): void {
  logs.get(paneId)?.add(dir, line);
}

export function openTrafficViewer(paneId: string | null): void {
  if (viewer === paneId) return;
  viewer = paneId;
  emit();
}

/** pane 關閉：清除記錄與檢視器。 */
export function dropTraffic(paneId: string): void {
  logs.delete(paneId);
  if (viewer === paneId) viewer = null;
  emit();
}
