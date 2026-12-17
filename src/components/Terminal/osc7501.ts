// OSC 7501（Program Status Protocol）解碼（純函式，node 可測）。
// 規格：https://iterm2.com/documentation-escape-codes.html 的 Program Status 一節。
//
// 程式先送 `OSC 7501 ; ? ST` 探測，終端機原樣回 `ESC ] 7501 ; ? ESC \` 表示支援；
// 之後程式以 `OSC 7501 ; key=value : key=value ST` 回報自己的狀態。handler 收到的
// 是 `7501;` 之後那段。
//
// Claude Code（2.1.351 實測）**只有收到探測回覆才會回報狀態**，而且回報後就不再
// 在標題放 spinner —— 所以回覆探測等於把 Claude Code 的狀態來源從標題換成本協定，
// 兩者必須一起接（見 agents/programStatus.ts）。

/** 終端機對探測的回覆：原樣回送同一個序列，以 ST（ESC \）結尾。 */
export const OSC7501_PROBE_REPLY = "\x1b]7501;?\x1b\\";

export type ProgramState = "idle" | "working" | "blocked" | "done" | "error" | "clear";
export type ProgramBlockKind = "permission" | "question" | "auth";

export interface ProgramStatus {
  state: ProgramState;
  /** 只在 blocked 時有意義：等使用者做哪一類操作。 */
  kind?: ProgramBlockKind;
  /** 發出回報的程式（Claude Code 是 "claude-code"）。 */
  app?: string;
  /** 子任務 id；沒有 = 整個程式的狀態。 */
  id?: string;
  /** 已解碼的說明文字（規格上是 base64 的 UTF-8）。 */
  msg?: string;
}

const STATES: ReadonlySet<string> = new Set([
  "idle",
  "working",
  "blocked",
  "done",
  "error",
  "clear",
]);
const KINDS: ReadonlySet<string> = new Set(["permission", "question", "auth"]);

// 規格的字元限制。不合格的配對要略過，不能讓整則回報失效。
const KEY = /^[a-z]{1,16}$/;
const VALUE = /^[A-Za-z0-9_.,+/=-]*$/;
const MAX_LENGTH = 4096;
const MAX_MSG_BYTES = 2048;
// 解碼後文字不得含控制字元；規格規定這種回報整則丟棄。
const CONTROL = /[\x00-\x1f\x7f]/;

/** 回傳 null = 解碼失敗；整則回報應該丟棄。 */
function decodeBase64Utf8(value: string): string | null {
  const padded = value + "=".repeat((4 - (value.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    return null;
  }
  if (binary.length > MAX_MSG_BYTES) return null;
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  return CONTROL.test(text) ? null : text;
}

/**
 * 解碼 OSC 7501 payload。回傳 "probe" 代表這是支援度探測（呼叫端要回覆
 * OSC7501_PROBE_REPLY）；null 代表這則回報不合規格、應該忽略。
 */
export function decodeOsc7501(data: string): ProgramStatus | "probe" | null {
  if (data === "?") return "probe";
  if (!data || data.length > MAX_LENGTH) return null;
  const fields = new Map<string, string>();
  for (const pair of data.split(":")) {
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const key = pair.slice(0, eq);
    const value = pair.slice(eq + 1);
    if (!KEY.test(key) || !VALUE.test(value)) continue;
    fields.set(key, value);
  }
  const state = fields.get("state");
  if (!state || !STATES.has(state)) return null;
  const status: ProgramStatus = { state: state as ProgramState };
  const kind = fields.get("kind");
  if (state === "blocked" && kind && KINDS.has(kind)) {
    status.kind = kind as ProgramBlockKind;
  }
  const app = fields.get("app");
  if (app) status.app = app;
  const id = fields.get("id");
  if (id) status.id = id;
  const msg = fields.get("msg");
  if (msg) {
    const text = decodeBase64Utf8(msg);
    if (text === null) return null;
    if (text) status.msg = text;
  }
  return status;
}
