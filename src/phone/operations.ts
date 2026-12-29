// PermissionRequest hook 帶來的完整操作內容，以及「它是不是畫面上正在問的那一個」。
//
// 平行的工具呼叫會在 A 的對話框還在時就送出 B 的 hook，子行程也會繼承 hook token，
// 所以 hook 內容只有和畫面上的對話框對得起來才能當核准依據。有任何對不上的地方就
// 當作無法確認（沒有按鈕），寧可讓使用者回電腦處理。
//
// 只存在記憶體：不寫快照、不放進 Session，也不經過 helm-ctl。
import { CODEX_TITLE_START, type ApprovalDialog, type TruncationMarker } from "../agents/engine.ts";
import type { HookOperation } from "../agents/hookEvents.ts";
import { stringsIn } from "./acpOffer.ts";

export interface PendingOperation extends HookOperation {
  /** 送出 hook 的 agent（profile id）。 */
  agentId: string | null;
  /** 內容相同就相同。 */
  key: string;
  /**
   * 這一次工具呼叫：hook 的識別碼，沒有時由 Helm 編號。內容相同的下一次呼叫一定不同，
   * 所以舊按鈕不會用在新的呼叫上。
   */
  invocation: string;
}

let lastInvocation = 0;

/** 超過就不再判斷：丟掉任何一筆都可能漏掉另一個也符合畫面的操作。 */
export const MAX_PENDING_OPERATIONS = 16;

const pending = new Map<string, PendingOperation[]>();

/** 欄位依名稱排序：同一個操作在不同事件裡的欄位順序可能不同。 */
function operationKey({ tool, input }: HookOperation): string {
  return JSON.stringify([tool, input], (_, value) => isRecord(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
    : value);
}

export function rememberOperation(sessionId: string, agentId: string | null, operation: HookOperation): void {
  const list = pending.get(sessionId) ?? [];
  const key = operationKey(operation);
  // hook 重複安裝時，同一次呼叫會收到兩次。
  if (list.some((item) => item.agentId === agentId && item.key === key && item.id === operation.id)) return;
  // 多留一筆代表「超過上限」，之後的不必再記。
  if (list.length <= MAX_PENDING_OPERATIONS) {
    const invocation = operation.id === undefined ? `helm:${++lastInvocation}` : `hook:${operation.id}`;
    pending.set(sessionId, [...list, { ...operation, agentId, key, invocation }]);
  }
}

/**
 * 工具執行完成。兩邊都有識別碼時以它為準；否則移除所有內容相同的操作，分不出完成的是
 * 哪一筆就都不能再核准。回傳移除的操作。
 */
export function forgetOperation(sessionId: string, operation: HookOperation): PendingOperation[] {
  const list = pending.get(sessionId);
  // 超過上限後不知道漏記了哪些，等 session 離開 waiting 再重新開始。
  if (!list || list.length > MAX_PENDING_OPERATIONS) return [];
  const key = operationKey(operation);
  const done = (item: PendingOperation) => operation.id && item.id ? item.id === operation.id : item.key === key;
  pending.set(sessionId, list.filter((item) => !done(item)));
  return list.filter(done);
}

export function clearOperations(sessionId: string): void {
  pending.delete(sessionId);
}

export function operationSessions(): string[] {
  return [...pending.keys()];
}

export function pendingOperations(sessionId: string): readonly PendingOperation[] {
  return pending.get(sessionId) ?? [];
}

const isSpace = (char: string | undefined) => char !== undefined && /\s/.test(char);

/**
 * 從頭比對畫面上的幾行與原文，回傳原文用掉的長度，對不上回 -1。TUI 折行會吃掉或
 * 多出空白，所以換行處的空白不計；同一行內的空白必須對到空白，原文的換行則必須
 * 對到畫面的換行，否則 "rm a b" 會等於 "rm ab"。
 */
function consume(lines: readonly string[], source: string): number {
  let at = 0;
  const skip = () => { while (isSpace(source[at])) at++; };
  for (const line of lines) {
    skip();
    for (let i = 0; i < line.length;) {
      if (isSpace(line[i])) {
        const from = at;
        while (isSpace(source[at]) && source[at] !== "\n") at++;
        if (at === from) return -1;
        while (isSpace(line[i])) i++;
      } else if (line[i++] !== source[at++]) return -1;
    }
  }
  skip();
  return at;
}

const reversed = (text: string) => text.split("").reverse().join("");

function consumeEnd(lines: readonly string[], source: string): number {
  return consume([...lines].reverse().map(reversed), reversed(source));
}

/** 這段原文最多會顯示成幾列；依字折行時，相鄰兩列合計一定超過畫面寬度。 */
function maxRows(text: string, width: number): number {
  return text.split("\n").reduce((sum, line) => sum + Math.floor((2 * line.length) / width) + 1, 0);
}

/**
 * 畫面的指令列是不是這段原文。有截斷標記時，標記前後要對到原文的開頭與結尾，中間必須
 * 真的有沒顯示的內容，而且份量和標記的行數相符。`extra`：一起被裁掉的其他列數。
 */
function showsCommand(rows: readonly string[], marker: TruncationMarker | undefined, source: string, extra = 0): boolean {
  if (rows.length === 0) return false;
  if (!marker) return consume(rows, source) === source.length;
  const head = consume(rows.slice(0, marker.at), source);
  const tail = consumeEnd(rows.slice(marker.at), source);
  const end = source.length - tail;
  if (head < 0 || tail < 0 || head >= end) return false;
  const width = Math.max(...rows.map((row) => row.length));
  // 交界處的空白列也可能被裁掉，只計入上限。
  const from = source.slice(0, head).trimEnd().length;
  const to = source.length - source.slice(end).trimStart().length;
  return marker.lines >= source.slice(head, end).split("\n").length &&
    marker.lines <= maxRows(source.slice(from, to), width) + extra;
}

/** Codex 的指令從 "$ " 開始；前面只接受已知不影響操作的說明列。 */
function codexCommand({ rows, marker }: ApprovalDialog): Pick<ApprovalDialog, "rows" | "marker"> | undefined {
  const at = rows.findIndex((line) => line.startsWith("$ "));
  // 不只一列像指令開頭時，分不出前面是說明還是指令。
  if (at < 0 || rows.slice(at + 1).some((line) => line.startsWith("$ ")) || (marker && marker.at <= at)) return;
  let inReason = false;
  for (const line of rows.slice(0, at)) {
    if (/^Reason: /.test(line)) inReason = true;
    else if (/^[A-Z][A-Za-z ]*:/.test(line) ? line !== "Environment: local" : !inReason) return;
  }
  return { rows: [rows[at].slice(2), ...rows.slice(at + 1)], marker: marker && { ...marker, at: marker.at - at } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 只支援 shell 指令：檔案編輯與 MCP 的對話框以 diff 或縮寫呈現，沒有可靠的方法確認
 * 畫面和 tool_input 是同一份內容。
 */
export function operationMatchesDialog(operation: PendingOperation, dialog: ApprovalDialog): boolean {
  const { tool, input, agentId } = operation;
  if (!isRecord(input) || typeof input.command !== "string" || !input.command.trim()) return false;
  const { command, description } = input;

  if (agentId === "codex") {
    // Codex 的 shell 工具在 hook 裡一律叫 Bash；其他名稱沒有實際樣本，只通知。
    if (tool !== "Bash" || !/^Would you like to run the following command\?$/.test(dialog.question)) return false;
    const shown = codexCommand(dialog);
    return shown !== undefined && showsCommand(shown.rows, shown.marker, command);
  }
  if (agentId !== "claude-code" || !/^Do you want to proceed\?$/i.test(dialog.question)) return false;
  if (tool !== "Bash" && tool !== "PowerShell") return false;
  const note = typeof description === "string" ? description.trim() : "";
  if (dialog.marker) {
    // 標題、說明與框線也在被裁掉的範圍內。
    return showsCommand(dialog.rows, dialog.marker, command, maxRows(note, Math.max(...dialog.rows.map((row) => row.length))) + 5);
  }
  const heading = `${tool} command`;
  if (dialog.heading !== heading &&
      !(input.dangerouslyDisableSandbox === true && dialog.heading === `${heading} (unsandboxed)`)) return false;
  // 說明與指令分開比對，不能互相頂替。
  return consume(dialog.description ?? [], note) === note.length && showsCommand(dialog.rows, undefined, command);
}

/** 空白也全部去掉再比：\uFEFF、\t 等字元同時算空白，夾在單字中間時不能變成空格。 */
const COMPACT_TITLE_START = new RegExp(CODEX_TITLE_START.source.replace(/ /g, ""));

/**
 * 操作內容裡有 Codex 對話框標題的開頭。真正的標題被捲走時，折行會讓它剛好獨占一列，
 * 畫面就像另一個指令，所以不論在哪個位置、怎麼換行都算。終端機不顯示的字元先去掉。
 */
function imitatesTitle({ agentId, input }: PendingOperation): boolean {
  return agentId === "codex" && stringsIn(input).some((text) => COMPACT_TITLE_START.test(
    text.replace(/[\s\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")));
}

/** 畫面上正在問的那一次呼叫；沒有、不只一個，或記錄不完整時為 undefined。 */
export function matchOperation(
  operations: readonly PendingOperation[],
  dialog: ApprovalDialog,
  agentId: string | null,
): PendingOperation | undefined {
  if (operations.length > MAX_PENDING_OPERATIONS || operations.some(imitatesTitle)) return;
  const matches = operations.filter((item) => item.agentId === agentId && operationMatchesDialog(item, dialog));
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * 完整且固定格式的操作內容；不是物件或沒有任何欄位時為 undefined。command 放最後並
 * 保留原本的換行，其他欄位以單行 JSON 表示，指令內容就無法偽裝成另一個欄位。`note` 是
 * agent 在對話框裡對這個操作的提醒，核准前也要看得到。
 */
export function renderOperation({ tool, input }: HookOperation, note?: string): string | undefined {
  if (/[\r\n]/.test(tool)) return;
  if (typeof input === "string") return input.trim() ? `${tool}\n\n${input}` : undefined;
  if (!isRecord(input)) return;
  const { command, ...rest } = input;
  const raw = typeof command === "string" ? command : undefined;
  const fields = Object.entries(raw === undefined ? input : rest)
    .map(([key, value]) => `${/^\w+$/.test(key) ? key : JSON.stringify(key)}: ${JSON.stringify(value)}`);
  if (raw === undefined && fields.length === 0) return;
  return [tool, ...fields, ...(note ? [`❗ ${note}`] : []), ...(raw === undefined ? [] : ["", raw])].join("\n");
}
