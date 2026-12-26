import type {
  AgentAuthMethod, AvailableCommand, ConfigOption, ContentBlock, InitializeResult, NewSessionResult,
  PermissionRequest, PlanEntry, PromptResult, PromptSuggestion, SessionModeState, SessionUpdate, SubagentWorkState, TerminalEvent,
  ToolCallContent, ToolCallUpdate, ToolOrigin, UsageCost,
} from "./types.ts";
import { MAX_IMAGE_BASE64 } from "./images.ts";

type Decoder<T> = (value: unknown) => T;
type Fields = Record<string, unknown>;
type DecodeError = { error: string; responseId?: RpcId; requestId?: RpcId };
export type RpcId = string | number;

export type RpcMessage =
  | { kind: "result"; id: RpcId; result: unknown }
  | { kind: "error"; id: RpcId | null; error: { code: number; message: string; data?: unknown } }
  | { kind: "request"; id: RpcId; method: string; params?: unknown }
  | { kind: "notification"; method: string; params?: unknown };

const MAX_LINE = 16 * 1024 * 1024;
const MAX_TEXT = 1024 * 1024;
const MAX_LABEL = 4096;
const MAX_ID = 256;
const MAX_ITEMS = 1024;
const MAX_SUGGESTIONS = 8;

const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
const UNSAFE_KEY = /[\x00-\x1f\x7f-\x9f]/;
const INVALID = new Error("Invalid ACP value");

export function cleanAcpText(value: string): string {
  return value
    .replace(/(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)/g, "")
    .replace(/(?:\x1b[P^_X]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x1b\\|\x9c)/g, "")
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-~]/g, "")
    .replace(CONTROLS, "")
    .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
}

function read<T>(decode: Decoder<T>, value: unknown): T | null {
  try {
    return decode(value);
  } catch {
    return null;
  }
}

function record(value: unknown): Fields {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw INVALID;
  return value as Fields;
}

function string(value: unknown, max: number): string {
  if (typeof value !== "string" || value.length > max) throw INVALID;
  return value;
}

function controlFreeString(value: unknown, max: number): string {
  const result = string(value, max);
  if (UNSAFE_KEY.test(result)) throw INVALID;
  return result;
}

function key(value: unknown, max = MAX_ID): string {
  const result = controlFreeString(value, max);
  if (!result) throw INVALID;
  return result;
}

function id(value: unknown): string {
  return key(value);
}

export function truncateDisplayText(value: string, max: number): string {
  if (value.length <= max) return value;
  const marker = "… [truncated]".slice(0, max);
  const prefix = value.slice(0, max - marker.length);
  // Keep surrogate pairs intact at the boundary.
  const last = prefix.charCodeAt(prefix.length - 1);
  return (last >= 0xd800 && last <= 0xdbff ? prefix.slice(0, -1) : prefix) + marker;
}

function displayText(value: unknown, max: number): string {
  if (typeof value !== "string") throw INVALID;
  return truncateDisplayText(cleanAcpText(value), max);
}

function label(value: unknown): string {
  return displayText(value, MAX_LABEL);
}

function text(value: unknown): string {
  return displayText(value, MAX_TEXT);
}

function number(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw INVALID;
  return value;
}

function nonnegative(value: unknown): number {
  const result = number(value);
  if (result < 0) throw INVALID;
  return result;
}

function integer(value: unknown): number {
  const result = number(value);
  if (!Number.isSafeInteger(result)) throw INVALID;
  return result;
}

function count(value: unknown): number {
  const result = integer(value);
  if (result < 0) throw INVALID;
  return result;
}

function boolean(value: unknown): boolean {
  if (typeof value !== "boolean") throw INVALID;
  return value;
}

function knownValue<const T extends string>(value: unknown, ...allowed: T[]): T | undefined {
  const name = id(value);
  return allowed.includes(name as T) ? name as T : undefined;
}

function oneOf<const T extends string>(value: unknown, ...allowed: T[]): T {
  const match = knownValue(value, ...allowed);
  if (match === undefined) throw INVALID;
  return match;
}

// ACP optional fields can be omitted or null on the wire.
function optional<T>(decode: Decoder<T>, value: unknown): T | undefined {
  return value == null ? undefined : decode(value);
}

function array<T>(decode: Decoder<T>, value: unknown): T[] {
  if (!Array.isArray(value) || value.length > MAX_ITEMS) throw INVALID;
  return Array.from(value, decode);
}

function validItems<T>(decode: Decoder<T>, value: unknown): NonNullable<T>[] {
  return array((item) => read(decode, item), value).flatMap((item) => item == null ? [] : [item]);
}

function rpcId(value: unknown): RpcId {
  return typeof value === "number" ? integer(value) : id(value);
}

// Bound opaque values independently of the message that carries them.
function json(value: unknown, depth = 0, budget = { nodes: 100_000, text: MAX_TEXT }): unknown {
  if (--budget.nodes < 0 || depth > 64) throw INVALID;
  if (typeof value === "string") {
    budget.text -= value.length;
    if (budget.text < 0) throw INVALID;
    return string(value, MAX_TEXT);
  }
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return number(value);
  if (Array.isArray(value)) {
    for (const item of value) json(item, depth + 1, budget);
    return value;
  }
  for (const [name, item] of Object.entries(record(value))) {
    budget.text -= string(name, MAX_LABEL).length;
    if (budget.text < 0) throw INVALID;
    json(item, depth + 1, budget);
  }
  return value;
}

function opaque(value: unknown): unknown {
  try {
    return json(value);
  } catch {
    return undefined;
  }
}

function rpc(value: unknown): RpcMessage {
  const msg = record(value);
  if (msg.jsonrpc !== "2.0") throw INVALID;
  if ("method" in msg) {
    if ("result" in msg || "error" in msg) throw INVALID;
    const method = key(msg.method);
    const params = msg.params;
    if (params !== undefined && !Array.isArray(params)) record(params);
    return "id" in msg
      ? { kind: "request", id: rpcId(msg.id), method, params }
      : { kind: "notification", method, params };
  }
  if ("params" in msg || ("result" in msg) === ("error" in msg)) throw INVALID;
  if ("result" in msg) return { kind: "result", id: rpcId(msg.id), result: msg.result };
  const error = record(msg.error);
  return {
    kind: "error",
    id: msg.id === null ? null : rpcId(msg.id),
    error: { code: integer(error.code), message: label(error.message), data: opaque(error.data) },
  };
}

export function decodeLine(line: string): RpcMessage | DecodeError | null {
  if (line.endsWith("\r")) line = line.slice(0, -1);
  if (line.length > MAX_LINE || /[\r\n]/.test(line)) return { error: "Invalid ACP line framing or size" };
  if (!line.trim()) return null;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return { error: "Invalid ACP JSON" };
  }
  const message = read(rpc, value);
  if (message) return message;

  const error = "Invalid ACP JSON-RPC message";
  const envelope = read(record, value);
  const messageId = read(rpcId, envelope?.id);
  if (envelope && messageId !== null) {
    return "method" in envelope ? { error, requestId: messageId } : { error, responseId: messageId };
  }
  return { error };
}

function uri(value: unknown): string {
  return key(value, MAX_LABEL);
}

function path(value: unknown): string {
  return key(value, MAX_LABEL);
}

function contentBlock(value: unknown): ContentBlock | undefined {
  const item = record(value);
  const type = id(item.type);
  switch (type) {
    case "text":
      return { type, text: text(item.text) };
    case "image":
    case "audio":
      return { type, data: string(item.data, type === "image" ? MAX_IMAGE_BASE64 : MAX_TEXT), mimeType: id(item.mimeType), uri: optional(uri, item.uri) };
    case "resource": {
      const resource = record(item.resource);
      const base = { uri: uri(resource.uri), mimeType: optional(id, resource.mimeType) };
      if (("text" in resource) === ("blob" in resource)) throw INVALID;
      return { type, resource: "text" in resource
        ? { ...base, text: text(resource.text) }
        : { ...base, blob: string(resource.blob, MAX_TEXT) } };
    }
    case "resource_link":
      return {
        type, uri: uri(item.uri), name: label(item.name), title: optional(label, item.title),
        description: optional(label, item.description), mimeType: optional(id, item.mimeType),
        size: optional(count, item.size),
      };
    default:
      return undefined;
  }
}

function toolContent(value: unknown): ToolCallContent | undefined {
  const item = record(value);
  const type = id(item.type);
  switch (type) {
    case "content": {
      const content = contentBlock(item.content);
      return content && { type, content };
    }
    case "diff":
      return { type, path: path(item.path), oldText: optional(text, item.oldText) ?? null, newText: text(item.newText) };
    case "terminal":
      return { type, terminalId: id(item.terminalId) };
    case "session":
      return { type, sessionId: id(item.sessionId) };
    default:
      return undefined;
  }
}

function location(value: unknown) {
  const item = record(value);
  return { path: path(item.path), line: optional(count, item.line) };
}

const MAX_TERMINAL_DATA = 512 * 1024;

// 終端機輸出保留控制碼：跳脫序列可能被切在兩個 chunk，由 TerminalBuffer 增量處理。
// 格式不對的欄位只忽略該欄位，不讓整則工具更新失效。
function terminalEvents(value: unknown): TerminalEvent[] {
  const meta = read(record, value);
  if (!meta) return [];
  const events: TerminalEvent[] = [];
  for (const [name, replace] of [["terminal_output", true], ["terminal_output_delta", false]] as const) {
    const event = read((v) => {
      const item = record(v);
      if (typeof item.data !== "string") throw INVALID;
      return { terminalId: id(item.terminal_id), data: item.data.slice(-MAX_TERMINAL_DATA), replace };
    }, meta[name]);
    if (event) events.push(event);
  }
  const exit = read((v) => {
    const item = record(v);
    return {
      terminalId: id(item.terminal_id),
      exit: {
        code: read(integer, item.exit_code),
        signal: typeof item.signal === "string" ? truncateDisplayText(cleanAcpText(item.signal), 64) : null,
      },
    };
  }, meta.terminal_exit);
  if (exit) events.push(exit);
  return events;
}

function claudeMeta(item: Fields): Fields | null {
  return read((value) => record(record(value).claudeCode), item._meta);
}

// 每個欄位各自驗證；格式錯誤的 _meta 只會被忽略，不影響整筆更新。
function toolOrigin(meta: Fields | null): ToolOrigin {
  const toolName = read(id, meta?.toolName);
  const parentToolUseId = read(id, meta?.parentToolUseId);
  return { ...(toolName !== null && { toolName }), ...(parentToolUseId !== null && { parentToolUseId }) };
}

export function runsInBackground(rawInput: unknown): boolean {
  return read(record, rawInput)?.run_in_background === true;
}

/** 啟動結果表示 subagent 在背景執行；文字的判斷方式和 Claude adapter 相同。 */
export function isAsyncLaunch(value: unknown): boolean {
  const result = read(record, value);
  if (result) return result.isAsync === true || result.status === "async_launched";
  const first: unknown = Array.isArray(value) ? value[0] : value;
  const output = typeof first === "string" ? first : read(record, first)?.text;
  return typeof output === "string" && /^\s*Async agent launched\b/.test(output);
}

function toolCall(item: Fields): ToolCallUpdate {
  const meta = claudeMeta(item);
  const tool: ToolCallUpdate = { toolCallId: id(item.toolCallId), ...toolOrigin(meta) };
  // rawInput 與 rawOutput 的標記要先知道工具是 Agent／Task，由 transcript 合併時判斷。
  if (isAsyncLaunch(meta?.toolResponse)) tool.background = true;
  const title = optional(label, item.title);
  const kind = optional((v) => knownValue(v, "read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other") ?? "other", item.kind);
  const status = optional((v) => knownValue(v, "pending", "in_progress", "completed", "failed"), item.status);
  if (title !== undefined) tool.title = title;
  if (kind !== undefined) tool.kind = kind;
  if (status !== undefined) tool.status = status;
  if (item.content != null) tool.content = validItems(toolContent, item.content);
  if (item.locations != null) tool.locations = validItems(location, item.locations);
  if (item.rawInput !== undefined) tool.rawInput = opaque(item.rawInput);
  if (item.rawOutput !== undefined) tool.rawOutput = opaque(item.rawOutput);
  const terminal = terminalEvents(item._meta);
  if (terminal.length) tool.terminal = terminal;
  return tool;
}

function planEntry(value: unknown): PlanEntry {
  const item = record(value);
  return {
    content: label(item.content),
    priority: knownValue(item.priority, "high", "medium", "low") ?? "medium",
    status: oneOf(item.status, "pending", "in_progress", "completed"),
  };
}

function command(value: unknown): AvailableCommand {
  const item = record(value);
  return {
    name: key(item.name, MAX_LABEL),
    description: label(item.description),
    input: optional((v) => ({ hint: label(record(v).hint) }), item.input),
  };
}

function named(item: Fields) {
  return { name: label(item.name), description: optional(label, item.description) };
}

function namedId(value: unknown) {
  const item = record(value);
  return { id: id(item.id), ...named(item) };
}

function agentAuthMethod(value: unknown): AgentAuthMethod | null {
  const item = record(value);
  return item.type === undefined || item.type === "agent" ? namedId(item) : null;
}

function choice(value: unknown) {
  const item = record(value);
  return { value: controlFreeString(item.value, MAX_ID), ...named(item) };
}

function configGroup(value: unknown) {
  const item = record(value);
  return { group: id(item.group), name: label(item.name), options: array(choice, item.options) };
}

function config(value: unknown): ConfigOption {
  const item = record(value);
  const base = { id: id(item.id), ...named(item), category: optional(id, item.category) };
  const type = oneOf(item.type, "select", "boolean");
  if (type === "boolean") return { ...base, type, currentValue: boolean(item.currentValue) };
  if (!Array.isArray(item.options)) throw INVALID;
  const options = item.options.length > 0 && "group" in record(item.options[0])
    ? array(configGroup, item.options)
    : array(choice, item.options);
  return { ...base, type, currentValue: controlFreeString(item.currentValue, MAX_ID), options };
}

function configOptions(value: unknown): ConfigOption[] {
  return validItems(config, value);
}

function modes(value: unknown): SessionModeState {
  const item = record(value);
  return { currentModeId: id(item.currentModeId), availableModes: validItems(namedId, item.availableModes) };
}

function cost(value: unknown): UsageCost {
  const item = record(value);
  return { amount: nonnegative(item.amount), currency: id(item.currency) };
}

/** patch 欄位：省略與格式不對都是「不變」（schema 的 default-on-error），null 是清除。 */
function patch<T>(decode: Decoder<T>, value: unknown): T | null | undefined {
  return value === null ? null : value === undefined ? undefined : read(decode, value) ?? undefined;
}

/** 選填欄位格式不對時當成沒有。 */
function lenient<T>(decode: Decoder<T>, value: unknown): T | undefined {
  return patch(decode, value) ?? undefined;
}

function absolutePath(value: unknown): string {
  const result = path(value);
  if (!/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(result)) throw INVALID;
  return result;
}

function workState(value: unknown): SubagentWorkState {
  const item = record(value);
  const error = lenient((v) => label(record(v).message), item.error);
  const stopReason = lenient(id, item.stopReason);
  return { state: id(item.state), ...(stopReason && { stopReason }), ...(error && { error }) };
}

function requiredBlock(value: unknown): ContentBlock {
  const content = contentBlock(value);
  if (!content) throw INVALID;
  return content;
}

// 只接受純文字：agent 給的附件名稱可能和實際檔案不符，所以含其他區塊時丟掉整筆建議。
// 文字合計過長也整筆丟掉，絕不截斷，免得有人送出被切掉一半的提示。
function promptSuggestion(value: unknown): PromptSuggestion | null {
  let text = "";
  for (const block of array(contentBlock, record(value).prompt)) {
    if (block?.type !== "text") throw INVALID;
    text += block.text;
    if (text.length > MAX_LABEL) throw INVALID;
  }
  return text.trim() ? { text } : null;
}

function sessionUpdate(item: Fields): SessionUpdate {
  const sessionUpdate = item.sessionUpdate;
  switch (sessionUpdate) {
    case "user_message_chunk":
    case "agent_message_chunk":
    case "agent_thought_chunk": {
      const { parentToolUseId } = toolOrigin(claudeMeta(item));
      return { sessionUpdate, content: requiredBlock(item.content), messageId: optional(id, item.messageId), ...(parentToolUseId && { parentToolUseId }) };
    }
    case "subagent_update":
      return {
        sessionUpdate, sessionId: id(item.sessionId),
        title: patch(label, item.title), description: patch(label, item.description),
        // cancel 只有「是物件」才算支援。
        capabilities: patch((v) => ({ cancel: lenient(record, record(v).cancel) !== undefined }), item.capabilities),
        state: patch(workState, item.state), cwd: patch(absolutePath, item.cwd),
      };
    case "session_message":
      return {
        sessionUpdate, messageId: id(item.messageId),
        senderSessionId: patch(id, item.senderSessionId), recipientSessionId: patch(id, item.recipientSessionId),
        content: patch((v) => validItems(contentBlock, v), item.content),
      };
    case "session_message_chunk":
      return { sessionUpdate, messageId: id(item.messageId), content: requiredBlock(item.content) };
    case "compaction_update":
      return {
        sessionUpdate, compactionId: id(item.compactionId), status: id(item.status),
        summary: patch((v) => validItems(contentBlock, v), item.summary), error: patch(label, item.error),
      };
    case "compaction_summary_chunk":
      return { sessionUpdate, compactionId: id(item.compactionId), content: requiredBlock(item.content) };
    case "notice": {
      const title = label(item.title).trim();
      if (!title) throw INVALID;
      return { sessionUpdate, severity: id(item.severity), title, description: lenient(label, item.description) };
    }
    case "tool_call":
      return { sessionUpdate, ...toolCall(item), title: label(item.title) };
    case "tool_call_update":
      return { sessionUpdate, ...toolCall(item) };
    case "plan":
      return { sessionUpdate, entries: validItems(planEntry, item.entries) };
    case "available_commands_update":
      return { sessionUpdate, availableCommands: array(command, item.availableCommands) };
    case "current_mode_update":
      return { sessionUpdate, currentModeId: id(item.currentModeId) };
    case "config_option_update":
      return { sessionUpdate, configOptions: configOptions(item.configOptions) };
    case "session_info_update":
      return {
        sessionUpdate,
        title: item.title === null ? null : optional(label, item.title),
        updatedAt: item.updatedAt === null ? null : optional(id, item.updatedAt),
      };
    case "usage_update":
      return { sessionUpdate, used: count(item.used), size: count(item.size), cost: optional(cost, item.cost) };
    case "prompt_suggestions_update":
      return { sessionUpdate, suggestions: validItems(promptSuggestion, item.suggestions).slice(0, MAX_SUGGESTIONS) };
    default:
      throw INVALID;
  }
}

export function decodeSessionUpdate(value: unknown): { sessionId: string; update: SessionUpdate } | null {
  return read((v) => {
    const item = record(v);
    return { sessionId: id(item.sessionId), update: sessionUpdate(record(item.update)) };
  }, value);
}

export function decodePermissionRequest(value: unknown): PermissionRequest | null {
  return read((v) => {
    const item = record(v);
    const options = array((value) => {
      const option = record(value);
      return {
        optionId: id(option.optionId), name: label(option.name),
        kind: id(option.kind),
      };
    }, item.options);
    if (!options.length || new Set(options.map(({ optionId }) => optionId)).size !== options.length) throw INVALID;
    return { sessionId: id(item.sessionId), toolCall: toolCall(record(item.toolCall)), options };
  }, value);
}

export function decodeInitializeResult(value: unknown): InitializeResult | null {
  return read((v) => {
    const item = record(v);
    const caps = optional(record, item.agentCapabilities) ?? {};
    return {
      protocolVersion: count(item.protocolVersion),
      agentCapabilities: {
        loadSession: optional(boolean, caps.loadSession),
        promptCapabilities: optional((value) => {
          const prompt = record(value);
          return {
            image: optional(boolean, prompt.image),
            audio: optional(boolean, prompt.audio),
            embeddedContext: optional(boolean, prompt.embeddedContext),
          };
        }, caps.promptCapabilities),
        sessionCapabilities: optional((value) => {
          const session = record(value);
          return {
            list: optional(record, session.list), resume: optional(record, session.resume),
            close: optional(record, session.close), fork: optional(record, session.fork),
          };
        }, caps.sessionCapabilities),
        mcpCapabilities: optional((value) => {
          const mcp = record(value);
          return { http: optional(boolean, mcp.http), sse: optional(boolean, mcp.sse) };
        }, caps.mcpCapabilities),
        // unstable 且只影響用量顯示：格式不對就當成不支援，不能讓連線失敗。
        quota: read(record, caps.quota) ?? undefined,
      },
      agentInfo: optional((value) => {
        const info = record(value);
        return { name: label(info.name), version: label(info.version), title: optional(label, info.title) };
      }, item.agentInfo),
      authMethods: item.authMethods == null ? [] : validItems(agentAuthMethod, item.authMethods),
    };
  }, value);
}

export function decodeAuthenticateResult(value: unknown): Record<string, never> | null {
  return read((v) => {
    record(v);
    return {};
  }, value);
}

export function decodeReconnectResult(value: unknown): Omit<NewSessionResult, "sessionId"> | null {
  return read((v) => {
    const item = record(v);
    return {
      modes: read(modes, item.modes) ?? undefined,
      configOptions: read(configOptions, item.configOptions) ?? undefined,
    };
  }, value);
}

export function decodeNewSessionResult(value: unknown): NewSessionResult | null {
  return read((v) => {
    const item = record(v);
    return {
      sessionId: id(item.sessionId),
      modes: read(modes, item.modes) ?? undefined,
      configOptions: read(configOptions, item.configOptions) ?? undefined,
    };
  }, value);
}

export function decodePromptResult(value: unknown): PromptResult | null {
  return read((v) => {
    const outputTokens = read((usage) => count(record(usage).outputTokens), record(v).usage) ?? undefined;
    return {
      stopReason: knownValue(record(v).stopReason, "end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled") ?? "unknown",
      // usage 是選用欄位，格式不對時只是少了 token 數，不能讓整個回應失效。
      ...(outputTokens !== undefined && { outputTokens }),
    };
  }, value);
}

export function decodeConfigResult(value: unknown): { configOptions: ConfigOption[] } | null {
  return read((v) => ({ configOptions: configOptions(record(v).configOptions) }), value);
}

export function decodeModeResult(value: unknown): object | null {
  return value === null ? {} : read(record, value);
}

// elicitation.ts 沿用同一套嚴格驗證。
export { array, boolean, count, displayText, integer, key, number, oneOf, optional, read, record, rpcId, string };
