// ACP 權限請求能不能從手機回答（docs/mobile-chat-design.md §4；純函式，node 測試）。
// 任何一項無法確認就完全不給按鈕，只通知；桌面的核准不經過這裡。
import type { PermissionOption, ToolCallUpdate } from "../acp/types.ts";

/**
 * 依 claude-agent-acp 0.119.2 與 codex-acp 2.18.0 的權限請求確認：
 * - execute：Claude 的 Bash／PowerShell（{command, description…}）、Codex 的指令（{command, cwd}）。
 * - edit：Claude 的 Edit／Write 帶完整內容；Codex 的檔案變更沒有 rawInput，所以不會有按鈕。
 * switch_mode（計畫）、other（MCP、Codex 的權限授予、未知類型）與沒有標示的一律不行。
 */
const OPERABLE_KINDS: ReadonlySet<string | undefined> = new Set(["execute", "edit"]);
/** 只要放行範圍超過這一次操作，即使標成 allow_once 也不算「核准一次」。 */
const WIDE_OPTION = /\b(?:turn|session|conversation|always|permissions?|mode|auto)\b|don.t ask/i;
/** Codex 的網路授權也是 execute 並帶著 command，但核准的是連線；socks 的主機只寫在 title。 */
const NETWORK_TITLE = /^\S+ network access to /i;
/** url：Codex 的網路授權。 */
const GRANT_FIELDS = ["url", "permissions", "additionalPermissions", "additional_permissions", "requestedPermissions"];
/** 編輯的實際內容；只有路徑或說明不算。 */
const EDIT_FIELDS = ["content", "file_text", "file_content", "new_string", "newString", "newText", "new_text", "new_source", "patch", "diff", "edits", "changes"];

export interface AcpOfferRequest {
  /** 請求本身的欄位。 */
  tool: ToolCallUpdate;
  /** 同一個工具呼叫先前回報過的內容；請求可以只帶 toolCallId。 */
  known?: Readonly<ToolCallUpdate>;
  /** 請求自己帶的 rawInput 沒有缺少、改寫或過長。 */
  complete: boolean;
  options: readonly PermissionOption[];
}

export interface AcpOffer {
  /** 計畫確認：以 plan 訊息通知。 */
  plan: boolean;
  /** 可以從手機選的 optionId；沒有就不給那個按鈕。 */
  approve?: string;
  reject?: string;
}

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 值裡所有的字串，包含巢狀物件與陣列。 */
export function stringsIn(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return typeof value === "object" && value !== null ? Object.values(value).flatMap(stringsIn) : [];
}

function samePath(a: string, b: string): boolean {
  const [x, y] = [a, b].map((path) => path.replace(/\\/g, "/").replace(/^\.\//, ""));
  return x === y || (y !== "" && x.endsWith(`/${y}`)) || (x !== "" && y.endsWith(`/${x}`));
}

function describesOperation(kind: string | undefined, input: Fields): boolean {
  if (kind === "execute") return typeof input.command === "string" && input.command.trim() !== "";
  return EDIT_FIELDS.some((field) => {
    const value = input[field];
    return typeof value === "string" || (Array.isArray(value) ? value.length > 0 : isFields(value) && Object.keys(value).length > 0);
  });
}

/** 桌面會顯示 content，手機只顯示 rawInput，所以 diff 與請求附的文字都必須在 rawInput 裡。 */
function coversContent(input: Fields, tool: ToolCallUpdate, known: Readonly<ToolCallUpdate> | undefined): boolean {
  const shown = stringsIn(input);
  const explained = (tool.content ?? []).every((item) => item.type !== "content" ||
    (item.content.type === "text" && shown.some((text) => item.content.type === "text" && text.includes(item.content.text.trim()))));
  return explained && [known, tool].flatMap((tool) => tool?.content ?? []).every((item) => item.type !== "diff" || (
    shown.some((text) => samePath(item.path, text)) &&
    [item.oldText ?? "", item.newText].every((part) => shown.some((text) => text.includes(part)))));
}

export function acpOffer({ tool, known, complete, options }: AcpOfferRequest): AcpOffer {
  const kind = tool.kind ?? known?.kind;
  if (kind === "switch_mode" || known?.kind === "switch_mode") return { plan: true };
  const input = tool.rawInput;
  const [allow, ...others] = options.filter((option) => option.kind === "allow_once");
  if (!complete || !OPERABLE_KINDS.has(kind) || !isFields(input) || !allow || others.length > 0 || WIDE_OPTION.test(allow.name) ||
      new Set(options.map(({ optionId }) => optionId)).size !== options.length ||
      GRANT_FIELDS.some((field) => input[field] != null) || NETWORK_TITLE.test(tool.title ?? known?.title ?? "") ||
      !describesOperation(kind, input) || !coversContent(input, tool, known)) return { plan: false };
  // Codex 的指令有兩個 reject_once（不執行並繼續、不執行並停下），兩個都不會執行；和桌面一樣取第一個。
  return { plan: false, approve: allow.optionId, reject: options.find((option) => option.kind === "reject_once")?.optionId };
}
