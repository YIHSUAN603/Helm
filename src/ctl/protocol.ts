// helm-ctl 協定：指令、參數驗證與回應的形狀（docs/scripting-design.md §11.4）。
//
// 純函式，node 測試可直接載入。
//
// 錯誤訊息一律是固定英文、不經過 i18n：它是回給 CLI 的協定內容，不是 Helm 的
// UI 文字。Windows PowerShell 用 `2>&1`／`>` 擷取 stderr 時會以 ANSI code page
// （cp950 等）解碼，中文訊息會變成亂碼；英文在任何 code page 下都一樣。
//
// 驗證刻意嚴格：Rust 端只檢查 `v` 和 `cmd` 是否存在，參數形狀全靠這裡把關。
// 任何一個欄位型別不對就整個請求回 bad_request，絕不「盡量猜」——腳本拿到明確的
// 失敗，比在錯的 session 上做了半套動作好得多。不認得的多餘欄位則忽略，讓 CLI
// 之後加選項時不必和前端同步升版。

import { encodeKeys } from "./keys.ts";

export type CtlCommand =
  | "list"
  | "get"
  | "workspaces"
  | "wait"
  | "new"
  | "split"
  | "send"
  | "keys"
  | "read"
  | "rename"
  | "focus"
  | "close"
  | "approve"
  | "reject";

export type WaitUntil =
  | "done"
  | "error"
  | "finished"
  | "waiting"
  | "idle"
  | "exit"
  /** `new --prompt` 的第一句已送出或已放棄（firstMessage 不再是 pending）。 */
  | "prompted";

export type ChildrenMode = "any" | "all";

/** 窮舉表：新增指令時 TS 會強制在這裡補上，validateRequest 才認得它。 */
const COMMANDS: Record<CtlCommand, true> = {
  list: true,
  get: true,
  workspaces: true,
  wait: true,
  new: true,
  split: true,
  send: true,
  keys: true,
  read: true,
  rename: true,
  focus: true,
  close: true,
  approve: true,
  reject: true,
};

const WAIT_UNTIL: Record<WaitUntil, true> = {
  done: true,
  error: true,
  finished: true,
  waiting: true,
  idle: true,
  exit: true,
  prompted: true,
};

/** 單次長輪詢上限（§11.2）：Rust 的回覆期限是 pollMs + 5000，超過這個值沒有意義。 */
export const WAIT_POLL_MAX_MS = 60_000;

/** target / workspace / launcher 這類識別字串的長度上限：擋掉病態輸入，不影響正常用法。 */
const REF_MAX = 256;

/** `new --command` 的長度上限：指令列本來就短，這只是擋病態輸入。 */
const COMMAND_MAX = 8192;

/** `wait --children` 的 after 表最多幾筆：子 session 再多也不會到這個數量。 */
const AFTER_MAP_MAX = 256;

/** `wait --output` 的比對文字長度上限。 */
const OUTPUT_MAX = 1024;

/** `keys` 一次最多幾個鍵。 */
const KEYS_MAX = 64;

/** `read --lines` 的預設值與上限。 */
export const READ_LINES_DEFAULT = 100;
const READ_LINES_MAX = 2000;

/** promptTimeoutMs 上限（與 firstMessage.ts 的 PROMPT_TIMEOUT_MAX_MS 一致）。 */
const PROMPT_TIMEOUT_MAX = 30 * 60_000;

export type CtlRequest =
  | { cmd: "list"; workspace?: string; children: boolean }
  | { cmd: "get"; target: string }
  | { cmd: "workspaces" }
  /** until 有多個時任一成立就返回。 */
  | { cmd: "wait"; target: string; until: WaitUntil[]; after?: number; pollMs: number }
  /** `wait --output`（§12.4 ④）；since 是 outputCursor，沒給時從此刻算起。 */
  | { cmd: "wait"; target: string; output: string; since?: number; pollMs: number }
  | {
      cmd: "wait";
      /** 等呼叫者的子 session（§12.3 ③）；沒有 target。 */
      children: ChildrenMode;
      until: WaitUntil[];
      /** 各子 session 的基準 stateSeq；第一次輪詢不帶，之後帶第一次回傳的 stateSeqs。 */
      after?: Record<string, number>;
      /** 只看這個游標（上一次回傳的 cursor）之後的變化；只能搭配 any，與 after 互斥。 */
      since?: number;
      pollMs: number;
    }
  | {
      cmd: "new";
      workspace?: string;
      cwd?: string;
      launcher?: string;
      title?: string;
      /** 穩定名稱（§12.3 ①）；格式在 preflight 用 names.ts 檢查。 */
      name?: string;
      /** 臨時 launcher 的指令（§12.3 ②），與 launcher 互斥。 */
      command?: string;
      /** agent 就緒後以 bracketed paste 送出的第一句任務。 */
      prompt?: string;
      promptTimeoutMs?: number;
      /** 同意其他 session 讀取它的輸出（§12.4 ⑥）。 */
      shared: boolean;
      recipe: boolean;
      focus: boolean;
    }
  | {
      cmd: "split";
      target: string;
      dir: "right" | "down";
      launcher?: string;
      name?: string;
      focus: boolean;
    }
  | { cmd: "send"; target: string; text: string; enter: boolean; paste: boolean }
  | { cmd: "keys"; target: string; keys: string[] }
  | { cmd: "read"; target: string; lines: number }
  | { cmd: "rename"; target: string; title: string }
  | { cmd: "focus"; target: string }
  | { cmd: "close"; target: string; tree: boolean }
  | { cmd: "approve" | "reject"; target: string; seq?: number };

/** 前端產生的錯誤碼（§11.5）。`internal` 是未預期的例外，CLI 視為一般錯誤（exit 1）。 */
export type CtlErrorCode =
  | "bad_request"
  | "not_found"
  | "ambiguous"
  | "gone"
  | "failed"
  | "disabled"
  | "self_influence"
  | "not_descendant"
  | "not_approval"
  | "no_approval"
  | "stale"
  | "invalid_state"
  | "bad_name"
  | "name_taken"
  | "internal";

/** 純函式回報的失敗：錯誤碼 + 給人看的固定英文訊息（原樣放進回應）。 */
export interface CtlFailure {
  code: CtlErrorCode;
  message: string;
}

/** 回給 Rust 的整個回應物件（§11.2），Rust 原樣當 HTTP body。 */
export type CtlResponse =
  | { ok: true; result: unknown }
  | { ok: false; error: { code: string; message: string } };

export type Validated = { ok: true; req: CtlRequest } | { ok: false; failure: CtlFailure };

function badField(field: string): Validated {
  return { ok: false, failure: { code: "bad_request", message: `Invalid argument: ${field}` } };
}

/** 驗證失敗時往外丟的標記；只在本模組內部使用，validateRequest 一定會接住。 */
class FieldError {
  readonly field: string;
  constructor(field: string) {
    this.field = field;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function own(args: Record<string, unknown>, key: string): unknown {
  // hasOwnProperty：`args.toString` 之類的原型鍵不能被當成有給值。
  return Object.prototype.hasOwnProperty.call(args, key) ? args[key] : undefined;
}

/** 必填的識別字串（target 等）：非空、長度有上限。 */
function refField(args: Record<string, unknown>, key: string): string {
  const v = own(args, key);
  if (typeof v !== "string" || v.length === 0 || v.length > REF_MAX) throw new FieldError(key);
  return v;
}

function optRefField(args: Record<string, unknown>, key: string): string | undefined {
  const v = own(args, key);
  if (v === undefined || v === null) return undefined;
  return refField(args, key);
}

function textField(args: Record<string, unknown>, key: string): string {
  const v = own(args, key);
  if (typeof v !== "string") throw new FieldError(key);
  return v;
}

/** 選填的非空文字（command / prompt）：給了就不能是空字串，空的任務沒有意義。 */
function optTextField(args: Record<string, unknown>, key: string, max: number): string | undefined {
  const v = own(args, key);
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || v.length === 0 || v.length > max) throw new FieldError(key);
  return v;
}

/** until：一個條件，或以逗號分隔的多個條件。 */
function untilField(args: Record<string, unknown>): WaitUntil[] {
  const v = own(args, "until");
  const list = typeof v === "string" ? v.split(",") : [];
  if (list.length === 0 || !list.every((u) => Object.prototype.hasOwnProperty.call(WAIT_UNTIL, u))) {
    throw new FieldError("until");
  }
  return list as WaitUntil[];
}

/** `wait --children` 的 after：session id → 非負整數。 */
function afterMapField(args: Record<string, unknown>): Record<string, number> | undefined {
  const v = own(args, "after");
  if (v === undefined || v === null) return undefined;
  if (!isRecord(v)) throw new FieldError("after");
  const entries = Object.entries(v);
  if (entries.length > AFTER_MAP_MAX) throw new FieldError("after");
  const out: Record<string, number> = {};
  for (const [id, seq] of entries) {
    if (id.length === 0 || id.length > REF_MAX) throw new FieldError("after");
    if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) throw new FieldError("after");
    out[id] = seq;
  }
  return out;
}

function optBoolField(args: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const v = own(args, key);
  if (v === undefined || v === null) return fallback;
  if (typeof v !== "boolean") throw new FieldError(key);
  return v;
}

/** 非負整數（seq、after）：小數或負數一律視為格式錯誤，而不是四捨五入。 */
function optCountField(args: Record<string, unknown>, key: string): number | undefined {
  const v = own(args, key);
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw new FieldError(key);
  return v;
}

/**
 * 是不是絕對路徑。相對路徑一律拒絕：Helm 不知道腳本當下的工作目錄（session 的
 * cwd 是建立時的快照，`cd` 之後就過期了），拿 Helm 行程自己的目錄去解析等於讓
 * agent 在錯的地方啟動 —— 正是 §4.3「--cwd 不存在就明確失敗」要避免的事。
 */
export function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\");
}

function cwdField(args: Record<string, unknown>): string | undefined {
  const v = optRefField(args, "cwd");
  if (v !== undefined && !isAbsolutePath(v)) throw new FieldError("cwd");
  return v;
}

/** 驗證一個請求的 cmd 與 args，回傳型別化的請求或 bad_request。 */
export function validateRequest(cmd: unknown, args: unknown): Validated {
  if (typeof cmd !== "string" || !Object.prototype.hasOwnProperty.call(COMMANDS, cmd)) {
    return {
      ok: false,
      failure: {
        code: "bad_request",
        message: `Unknown command: ${typeof cmd === "string" ? cmd.slice(0, 40) : String(cmd)}`,
      },
    };
  }
  // 沒有必填欄位的指令（list / workspaces）允許省略 args；其他型別一律拒絕。
  if (args !== undefined && args !== null && !isRecord(args)) return badField("args");
  const a: Record<string, unknown> = isRecord(args) ? args : {};
  const command = cmd as CtlCommand;
  try {
    return { ok: true, req: parseArgs(command, a) };
  } catch (e) {
    if (e instanceof FieldError) return badField(e.field);
    throw e;
  }
}

function parseArgs(cmd: CtlCommand, a: Record<string, unknown>): CtlRequest {
  switch (cmd) {
    case "list":
      return {
        cmd,
        workspace: optRefField(a, "workspace"),
        children: optBoolField(a, "children", false),
      };
    case "workspaces":
      return { cmd };
    case "get":
    case "focus":
      return { cmd, target: refField(a, "target") };
    case "close":
      return { cmd, target: refField(a, "target"), tree: optBoolField(a, "tree", false) };
    case "wait": {
      const pollMs = own(a, "pollMs");
      if (typeof pollMs !== "number" || !Number.isFinite(pollMs) || pollMs < 0) {
        throw new FieldError("pollMs");
      }
      const output = optTextField(a, "output", OUTPUT_MAX);
      if (output !== undefined) {
        // 逐行比對，含換行或控制字元的文字不可能出現，早點報錯勝過等到逾時。
        if (/\p{Cc}/u.test(output)) throw new FieldError("output");
        for (const other of ["until", "children", "after"]) {
          if (own(a, other) !== undefined) throw new FieldError(other);
        }
        return {
          cmd,
          target: refField(a, "target"),
          output,
          since: optCountField(a, "since"),
          pollMs: Math.min(Math.floor(pollMs), WAIT_POLL_MAX_MS),
        };
      }
      const until = untilField(a);
      const children = own(a, "children");
      if (children !== undefined && children !== null) {
        if (children !== "any" && children !== "all") throw new FieldError("children");
        // 子 session 模式不帶 target：等的是「呼叫者的子 session」，不是某一個 session。
        if (own(a, "target") !== undefined) throw new FieldError("target");
        const after = afterMapField(a);
        const since = optCountField(a, "since");
        // 「全部都有新消息」沒有明確的意義；prompted 不是邊緣，配 since 每次都會立刻成立。
        if (since !== undefined && (children !== "any" || after !== undefined || until.includes("prompted"))) {
          throw new FieldError("since");
        }
        return {
          cmd,
          children,
          until,
          after,
          since,
          pollMs: Math.min(Math.floor(pollMs), WAIT_POLL_MAX_MS),
        };
      }
      if (own(a, "since") !== undefined) throw new FieldError("since");
      return {
        cmd,
        target: refField(a, "target"),
        until,
        after: optCountField(a, "after"),
        // 夾在上限內而不是拒絕：超出上限的值意思很清楚（「等久一點」），回錯誤
        // 只會讓 CLI 和前端對上限的認知一不一致就整個不能用。
        pollMs: Math.min(Math.floor(pollMs), WAIT_POLL_MAX_MS),
      };
    }
    case "new": {
      const launcher = optRefField(a, "launcher");
      const command = optTextField(a, "command", COMMAND_MAX);
      // 兩個都給時沒有「哪個比較具體」可言（launcher 勝過 recipe 是因為它比較具體），
      // 猜一個只會讓腳本以為跑的是另一個指令。
      if (launcher !== undefined && command !== undefined) throw new FieldError("command");
      const prompt = optTextField(a, "prompt", Number.POSITIVE_INFINITY);
      const timeout = optCountField(a, "promptTimeoutMs");
      if (timeout !== undefined && (prompt === undefined || timeout > PROMPT_TIMEOUT_MAX)) {
        throw new FieldError("promptTimeoutMs");
      }
      return {
        cmd,
        workspace: optRefField(a, "workspace"),
        cwd: cwdField(a),
        launcher,
        title: optRefField(a, "title"),
        name: optRefField(a, "name"),
        command,
        prompt,
        promptTimeoutMs: timeout,
        shared: optBoolField(a, "shared", false),
        recipe: optBoolField(a, "recipe", true),
        focus: optBoolField(a, "focus", false),
      };
    }
    case "split": {
      const dir = own(a, "dir");
      if (dir !== "right" && dir !== "down") throw new FieldError("dir");
      return {
        cmd,
        target: refField(a, "target"),
        dir,
        launcher: optRefField(a, "launcher"),
        name: optRefField(a, "name"),
        focus: optBoolField(a, "focus", false),
      };
    }
    case "send":
      return {
        cmd,
        target: refField(a, "target"),
        // 空字串合法：搭配 enter 就是「按一下 Enter」。
        text: textField(a, "text"),
        enter: optBoolField(a, "enter", false),
        paste: optBoolField(a, "paste", false),
      };
    case "keys": {
      const keys = own(a, "keys");
      if (
        !Array.isArray(keys) || keys.length === 0 || keys.length > KEYS_MAX ||
        !keys.every((k): k is string => typeof k === "string") || encodeKeys(keys, false) === null
      ) {
        throw new FieldError("keys");
      }
      return { cmd, target: refField(a, "target"), keys };
    }
    case "read": {
      const lines = optCountField(a, "lines") ?? READ_LINES_DEFAULT;
      if (lines < 1 || lines > READ_LINES_MAX) throw new FieldError("lines");
      return { cmd, target: refField(a, "target"), lines };
    }
    case "rename":
      // 空標題合法：和側欄改名一樣，代表解除鎖定、交還自動標題。
      return { cmd, target: refField(a, "target"), title: textField(a, "title") };
    case "approve":
    case "reject":
      return { cmd, target: refField(a, "target"), seq: optCountField(a, "seq") };
  }
}

/** 請求是否帶 target（list / workspaces / new / wait --children 沒有）。 */
export function targetOf(req: CtlRequest): string | null {
  return "target" in req ? req.target : null;
}

/** bracketed paste 的起訖序列。 */
export const PASTE_START = "\x1b[200~";
export const PASTE_END = "\x1b[201~";

/**
 * `send` 實際寫進 PTY 的位元組。paste 時先拿掉文字裡夾帶的起訖序列 —— 否則一段
 * 內含 `ESC[201~` 的文字會提早結束 bracketed paste，後半段被當成逐字輸入，
 * 換行就直接送出了（xterm 自己貼上時也做同樣的清理）。Enter 另外寫入（typeText.ts）。
 */
export function encodeSendData(text: string, paste: boolean): string {
  return paste
    ? `${PASTE_START}${text.split(PASTE_START).join("").split(PASTE_END).join("")}${PASTE_END}`
    : text;
}

/**
 * 寫入文字後最多等多久就按 Enter（見 typeText.ts）。目標正在工作時會一直重繪，等不到
 * 安靜，所以要有上限；25 秒低於 Rust 給 send 的回覆期限（ctl.rs 的 SEND_MAX_MS）。
 */
export function enterMaxWaitMs(text: string): number {
  return Math.min(1500 + text.length * 4, 25_000);
}
