// ACP elicitation（agent 向使用者提問）的解碼、表單驗證與 URL 判斷。全部是純函式。
//
// agent 送來的 schema 與文字都不可信：欄位與選項數量、字串長度都有上限，顯示用的文字一律去掉
// 控制序列，schema 裡的 pattern 只顯示、不在前端執行（見 validateElicitation）。
import {
  array, boolean, count, displayText, key, number, oneOf, optional, read, record, rpcId, string, type RpcId,
} from "./decode.ts";

const MAX_FIELDS = 64;
const MAX_OPTIONS = 512;
const MAX_VALUE = 4096;
const MAX_URL = 8192;
const MAX_MESSAGE = 16_000;
const MAX_LABEL = 2_000;
/** 使用者輸入的數字文字上限：再長也沒有意義，且讓解析成本固定。 */
const MAX_NUMBER_TEXT = 64;

export type StringFormat = "email" | "uri" | "date" | "date-time";

export interface ElicitationOption {
  value: string;
  title: string;
  description?: string;
}

export type ElicitationField = {
  key: string;
  title: string;
  description?: string;
  required: boolean;
  /** Codex 以 _meta.codex.isSecret 標記的欄位；文字欄位輸入時遮住，任何型別都不能送到手機。 */
  secret?: true;
} & (
  | {
    type: "string"; minLength?: number; maxLength?: number; pattern?: string; format?: StringFormat;
    default?: string;
  }
  | { type: "number" | "integer"; minimum?: number; maximum?: number; default?: number }
  | { type: "boolean"; default?: boolean }
  | { type: "select"; options: ElicitationOption[]; default?: string }
  | { type: "multi"; options: ElicitationOption[]; minItems?: number; maxItems?: number; default?: string[] }
);

export type ElicitationRequest = {
  message: string;
  /** 不阻塞回合的提問（Codex 的 `_meta.codex.delivery: "async"`）：agent 不等答案就繼續工作。 */
  blocking: boolean;
  /** 顯示的文字和 agent 送來的不同（清掉字元、截短，或捨棄重複的選項與無效的說明）：看到的不完整，不能從手機回答。 */
  altered?: true;
  /** 綁在 session 上；沒有的話就是綁在 requestId 指的那個請求（例如登入）。 */
  sessionId?: string;
  requestId?: RpcId;
} & (
  | { mode: "form"; title?: string; description?: string; fields: ElicitationField[] }
  | { mode: "url"; elicitationId: string; url: string }
);

export type ElicitationValue = string | number | boolean | string[];
export type ElicitationResponse =
  | { action: "accept"; content?: Record<string, ElicitationValue> }
  | { action: "decline" | "cancel" };

const invalid = () => new Error("Invalid elicitation");

/** 規格標為「解碼失敗時當成沒有」的欄位（title、description、default、toolCallId、_meta）。 */
function lenient<T>(decode: (value: unknown) => T, value: unknown): T | undefined {
  return value == null ? undefined : read(decode, value) ?? undefined;
}

/** 這次解碼有沒有清掉字元、截短或捨棄文字；解碼是同步的，decodeElicitationRequest 每次重設。 */
let altered = false;

function shownText(value: unknown, max: number): string {
  const text = displayText(value, max);
  altered ||= text !== value;
  return text;
}

const label = (value: unknown) => shownText(value, MAX_LABEL);

/** 格式不對的說明文字會被捨棄，也算和 agent 送來的不同。 */
function optionalLabel(value: unknown): string | undefined {
  const text = lenient(label, value);
  altered ||= value != null && text === undefined;
  return text;
}
const optionValue = (value: unknown) => string(value, MAX_VALUE);

/** 上下限矛盾時沒有任何答案能通過，直接視為無效請求。 */
function range(min: number | undefined, max: number | undefined): void {
  if (min !== undefined && max !== undefined && min > max) throw invalid();
}

function uniqueOptions(options: ElicitationOption[]): ElicitationOption[] {
  if (!options.length || options.length > MAX_OPTIONS) throw invalid();
  const seen = new Set<string>();
  const unique = options.filter(({ value }) => !seen.has(value) && seen.add(value));
  altered ||= unique.length !== options.length;
  return unique;
}

function plainOptions(value: unknown): ElicitationOption[] {
  return uniqueOptions(array(optionValue, value).map((item) => ({ value: item, title: label(item) })));
}

function titledOptions(value: unknown): ElicitationOption[] {
  return uniqueOptions(array((entry) => {
    const item = record(entry);
    return { value: optionValue(item.const), title: label(item.title), description: optionalLabel(item.description) };
  }, value));
}

function wholeNumber(value: unknown): number {
  // int64 的界線可能超出安全整數，這裡只用來比大小。
  const result = number(value);
  if (!Number.isInteger(result)) throw invalid();
  return result;
}

function codexMeta(value: unknown): Record<string, unknown> {
  return lenient((meta) => record(record(meta).codex), value) ?? {};
}

function field(name: string, value: unknown, required: boolean): ElicitationField {
  const item = record(value);
  const base = {
    key: key(name),
    title: optionalLabel(item.title) || label(name),
    description: optionalLabel(item.description),
    required,
    ...(codexMeta(item._meta).isSecret === true && { secret: true as const }),
  };
  const type = oneOf(item.type, "string", "number", "integer", "boolean", "array");
  switch (type) {
    case "string": {
      const options = item.oneOf != null ? titledOptions(item.oneOf) : item.enum != null ? plainOptions(item.enum) : undefined;
      const initial = lenient((v) => string(v, MAX_MESSAGE), item.default);
      if (options) {
        return { ...base, type: "select", options, default: options.some((option) => option.value === initial) ? initial : undefined };
      }
      const minLength = optional(count, item.minLength);
      const maxLength = optional(count, item.maxLength);
      range(minLength, maxLength);
      return {
        ...base, type, minLength, maxLength,
        pattern: optional(label, item.pattern),
        format: optional((v) => oneOf(v, "email", "uri", "date", "date-time"), item.format),
        default: initial,
      };
    }
    case "number":
    case "integer": {
      const decode = type === "integer" ? wholeNumber : number;
      const minimum = optional(decode, item.minimum);
      const maximum = optional(decode, item.maximum);
      range(minimum, maximum);
      return { ...base, type, minimum, maximum, default: lenient(decode, item.default) };
    }
    case "boolean":
      return { ...base, type, default: lenient(boolean, item.default) };
    case "array": {
      const items = record(item.items);
      // 有標題的選項以 anyOf 表示（沒有 type）；純字串選項是 { type: "string", enum }。
      const options = items.anyOf != null
        ? titledOptions(items.anyOf)
        : (oneOf(items.type, "string"), plainOptions(items.enum));
      const minItems = optional(count, item.minItems);
      const maxItems = optional(count, item.maxItems);
      range(minItems, maxItems);
      range(minItems, options.length);
      const initial = lenient((v) => array((entry) => entry, v), item.default);
      return {
        ...base, type: "multi", options, minItems, maxItems,
        default: initial && options.map((option) => option.value).filter((option) => initial.includes(option)),
      };
    }
  }
}

function schema(value: unknown) {
  const item = record(value);
  if (item.type != null && item.type !== "object") throw invalid();
  const properties = optional(record, item.properties) ?? {};
  const names = Object.keys(properties);
  if (names.length > MAX_FIELDS) throw invalid();
  const required = new Set(optional((v) => array((entry) => string(entry, MAX_VALUE), v), item.required) ?? []);
  // 要求一個不存在的欄位：不管怎麼填都不可能合格。
  if ([...required].some((name) => !names.includes(name))) throw invalid();
  return {
    title: optionalLabel(item.title),
    description: optionalLabel(item.description),
    fields: names.map((name) => field(name, properties[name], required.has(name))),
  };
}

function httpUrl(value: unknown): string {
  const text = string(value, MAX_URL);
  const url = new URL(text);
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) throw invalid();
  // 正規化後的字串（punycode 網域、跳脫過的路徑）就是之後實際開啟的內容，畫面也顯示它。
  return url.href;
}

export function decodeElicitationRequest(value: unknown): ElicitationRequest | null {
  return read((v): ElicitationRequest => {
    altered = false;
    const item = record(v);
    const sessionId = optional(key, item.sessionId);
    const base = {
      message: shownText(item.message, MAX_MESSAGE),
      blocking: codexMeta(item._meta).delivery !== "async",
      ...(sessionId !== undefined ? { sessionId } : { requestId: rpcId(item.requestId) }),
    };
    const mode = oneOf(item.mode, "form", "url");
    const request: ElicitationRequest = mode === "form"
      ? { ...base, mode, ...schema(item.requestedSchema) }
      : { ...base, mode, elicitationId: key(item.elicitationId, MAX_VALUE), url: httpUrl(item.url) };
    return altered ? { ...request, altered } : request;
  }, value);
}

export function decodeElicitationComplete(value: unknown): string | null {
  return read((v) => key(record(v).elicitationId, MAX_VALUE), value);
}

export function decodeCancelledRequestId(value: unknown): RpcId | null {
  return read((v) => rpcId(record(v).requestId), value);
}

// ───────────────────────── 表單 ─────────────────────────

/** 表單裡一個欄位目前的輸入：文字／數字／單選是字串，複選是字串陣列，尚未作答是 undefined。 */
export type FieldInput = string | boolean | string[] | undefined;

export function initialInputs(fields: readonly ElicitationField[]): FieldInput[] {
  return fields.map((item) => typeof item.default === "number" ? String(item.default) : item.default);
}

export interface FieldError {
  key: string;
  params?: Record<string, string | number>;
}

type FieldResult = { value?: ElicitationValue; error?: FieldError };

const error = (name: string, params?: FieldError["params"]): FieldResult => ({ error: { key: "acp.elicitation.error." + name, params } });

function validDate(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(text + "T00:00:00Z");
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(text);
}

function isUri(text: string): boolean {
  try {
    return !!new URL(text);
  } catch {
    return false;
  }
}

function validFormat(text: string, format: StringFormat): boolean {
  switch (format) {
    case "email":
      return /^[^\s@]+@[^\s@]+$/.test(text);
    case "uri":
      return isUri(text);
    case "date":
      return validDate(text);
    case "date-time":
      return /^.{10}[Tt]([01]\d|2[0-3]):[0-5]\d:([0-5]\d|60)(\.\d{1,9})?([Zz]|[+-]([01]\d|2[0-3]):[0-5]\d)$/.test(text) &&
        validDate(text.slice(0, 10));
  }
}

function validateField(item: ElicitationField, input: FieldInput): FieldResult {
  if (item.type === "multi") {
    const value = Array.isArray(input) ? input : [];
    if (!value.length && !item.required && !item.default?.length) return {};
    if (item.minItems !== undefined && value.length < item.minItems) return error("minItems", { count: item.minItems });
    if (item.maxItems !== undefined && value.length > item.maxItems) return error("maxItems", { count: item.maxItems });
    return { value };
  }
  if (item.type === "boolean") {
    return typeof input === "boolean" ? { value: input } : item.required ? error("required") : {};
  }
  // 單選的選項值可以是空字串，所以「沒選」只看 undefined。
  if (item.type === "select") {
    return typeof input === "string" ? { value: input } : item.required ? error("required") : {};
  }
  const text = typeof input === "string" ? input : "";
  if (item.type === "string") {
    if (!text) return item.required ? error("required") : {};
    // JSON Schema 的長度以 code point 計算。
    const length = [...text].length;
    if (item.minLength !== undefined && length < item.minLength) return error("minLength", { count: item.minLength });
    if (item.maxLength !== undefined && length > item.maxLength) return error("maxLength", { count: item.maxLength });
    if (item.format && !validFormat(text, item.format)) return error("format." + item.format);
    // pattern 刻意不檢查：它是 agent 給的正規表示式，JS 引擎會回溯，惡意或寫壞的 pattern 能卡住
    // 整個 UI。畫面上會顯示 pattern，由 agent 自己再驗一次（規格本來就要求它這麼做）。
    return { value: text };
  }
  const trimmed = text.trim();
  if (!trimmed) return item.required ? error("required") : {};
  if (trimmed.length > MAX_NUMBER_TEXT || !/^[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?$/i.test(trimmed)) return error("number");
  const value = Number(trimmed);
  if (!Number.isFinite(value)) return error("number");
  if (item.type === "integer" && !Number.isSafeInteger(value)) return error("integer");
  if (item.minimum !== undefined && value < item.minimum) return error("minimum", { value: item.minimum });
  if (item.maximum !== undefined && value > item.maximum) return error("maximum", { value: item.maximum });
  return { value };
}

/** 送出前的驗證。全部通過才有 content；沒作答的選填欄位不會出現在 content 裡。 */
export function validateElicitation(
  fields: readonly ElicitationField[],
  inputs: readonly FieldInput[],
): { content: Record<string, ElicitationValue>; errors?: undefined } | { content?: undefined; errors: (FieldError | undefined)[] } {
  const results = fields.map((item, index) => validateField(item, inputs[index]));
  if (results.some((result) => result.error)) return { errors: results.map((result) => result.error) };
  // fromEntries 會建立自有屬性，欄位叫 `__proto__` 也不會動到原型。
  return {
    content: Object.fromEntries(results.flatMap((result, index) =>
      result.value === undefined ? [] : [[fields[index].key, result.value]])),
  };
}

// ───────────────────────── URL ─────────────────────────

export interface ElicitationUrlParts {
  before: string;
  host: string;
  after: string;
  warnings: ("insecure" | "punycode" | "credentials")[];
}

/** 把網址拆成「網域前／網域／網域後」以便突顯網域，並列出需要警示的情況。 */
export function elicitationUrlParts(href: string): ElicitationUrlParts {
  const url = new URL(href);
  const authority = url.protocol.length + 2;
  const end = href.slice(authority).search(/[/?#]/);
  const authorityEnd = end < 0 ? href.length : authority + end;
  // `https://bank.example@evil.example/` 的網域是最後一個 @ 之後那段。
  const start = authority + href.slice(authority, authorityEnd).lastIndexOf("@") + 1;
  const warnings: ElicitationUrlParts["warnings"] = [];
  if (url.protocol !== "https:") warnings.push("insecure");
  if (url.hostname.split(".").some((part) => part.startsWith("xn--"))) warnings.push("punycode");
  if (url.username || url.password) warnings.push("credentials");
  return {
    before: href.slice(0, start),
    host: url.hostname,
    after: href.slice(start + url.hostname.length),
    warnings,
  };
}
