// 手機按鈕的檢查（docs/mobile-chat-design.md §4.2；純函式，node 測試）。
import { PROMPT_MAX } from "../agents/engine.ts";
import type { TelegramStatus } from "../ipc/telegram.ts";
import type { PhoneAccess } from "../store/sessionSnapshotSchema.ts";
import { allowsOperate } from "./access.ts";

export type PressAction = "approve" | "reject";

/** 能唯一指出「這一個審批」的資料；任何一項改變就是另一個審批。 */
export interface ApprovalIdentity {
  promptSeq: number;
  /** 同一個終端可以結束一個 agent 再開另一個。 */
  agentId?: string | null;
  /** PTY：hook 操作的內容與畫面上對話框的比對鍵。 */
  operationKey?: string;
  dialogKey?: string;
  /** PTY：哪一次工具呼叫；內容相同的另一次呼叫不同。 */
  invocation?: string;
  /** ACP：permission request。 */
  promptId?: string;
}

export interface Offer {
  sessionId: string;
  identity: ApprovalIdentity;
  approve: boolean;
  reject: boolean;
  /** ACP：提供按鈕當時的 optionId，執行時只能選它。 */
  optionIds?: { approve?: string; reject?: string };
}

/** 對方已確認過的私人聊天才會收到；格式不對回 undefined。 */
export function parsePress(data: string): { code: string; action: PressAction } | undefined {
  const match = /^([A-Za-z0-9_-]{16,62}):([ar])$/.exec(data);
  return match ? { code: match[1], action: match[2] === "a" ? "approve" : "reject" } : undefined;
}

export function sameApproval(a: ApprovalIdentity, b: ApprovalIdentity | undefined): boolean {
  // 兩邊都沒有內容依據時不算相同，否則只剩序號可比。
  return b !== undefined && a.promptSeq === b.promptSeq && a.agentId === b.agentId &&
    (a.promptId !== undefined ||
      (a.operationKey !== undefined && a.dialogKey !== undefined && a.invocation !== undefined)) &&
    a.invocation === b.invocation &&
    a.promptId === b.promptId && a.operationKey === b.operationKey && a.dialogKey === b.dialogKey;
}

/** 判斷「同一則手機訊息要不要沿用」的線索；沒有的欄位代表當時讀不到。 */
export interface PromptTrace {
  kind: string;
  text: string;
  promptSeq: number;
  promptId?: string;
  /** 哪一次工具呼叫。 */
  invocation?: string;
  dialogKey?: string;
}

/** 各來源在同一個操作前面加的字："approve Bash: ls"、"Approval requested: ls"、"Bash: ls"。 */
const SOURCE_PREFIX = /^(?:approval requested(?: by [^:]+)?:|approve|answer:|question(?: requested)?:|plan mode prompt:)\s+/i;
/** 不指出是哪一個操作的固定文字。 */
const GENERIC_PROMPT = /^(?:permission prompt|approval requested|do you want to proceed\?|would you like to .+\?)$/i;
const CUT_END = /(?:…|\.\.\.)$/;
/** 只憑開頭相同判斷時至少要有的長度。 */
const CUT_MIN = 20;

/** 兩段提示文字是不是同一件事：去掉來源的前綴後相同，或其中一段是另一段被截短的結果。 */
function sameText(a: string, b: string): boolean {
  const read = (raw: string) => {
    const text = raw.trim().replace(/\s+/g, " ").replace(SOURCE_PREFIX, "");
    return { text: text.replace(CUT_END, ""), cut: raw.length >= PROMPT_MAX || CUT_END.test(text) };
  };
  const matches = (x: ReturnType<typeof read>, y: ReturnType<typeof read>) => x.text === y.text ||
    (x.cut && x.text.length >= CUT_MIN && y.text.startsWith(x.text)) ||
    (y.cut && y.text.length >= CUT_MIN && x.text.startsWith(y.text));
  // 只有一邊帶工具名時才忽略它："Edit: a" 與 "Write: a" 是兩件事。
  const bare = (x: ReturnType<typeof read>) => ({ ...x, text: x.text.replace(/^[\w-]+: /, "") });
  const [x, y] = [read(a), read(b)];
  return matches(x, y) || matches(bare(x), y) || matches(x, bare(y));
}

/**
 * session 沒離開 waiting 時，新的提示是不是同一個（只更新訊息），或已經換成另一個（另送
 * 一則）。沒有同一件事的佐證就當成另一個：多一則訊息好過漏掉一次提醒。
 */
export function continuesPrompt(previous: PromptTrace, next: PromptTrace): boolean {
  if (previous.kind !== next.kind || previous.promptId !== next.promptId) return false;
  if (previous.invocation && next.invocation) return previous.invocation === next.invocation;
  if (previous.dialogKey && next.dialogKey) return previous.dialogKey === next.dialogKey;
  if (previous.promptSeq === next.promptSeq) return true;
  if (GENERIC_PROMPT.test(next.text.trim())) return false;
  // 先收到不指出操作的提示（Claude 長指令的 OSC 7501），完整的 hook 晚一點才到：先前沒有
  // 任何操作或對話框的線索，就視為同一個提示的補充。
  if (GENERIC_PROMPT.test(previous.text.trim()) && !previous.invocation && !previous.dialogKey) return true;
  return sameText(previous.text, next.text);
}

/**
 * xterm 自動送出的回覆（裝置屬性、游標位置、模式、顏色）、焦點回報，以及沒按按鍵的滑鼠
 * 移動，都不是在回答。Claude Code 會開啟滑鼠回報，滑鼠只是經過終端機就會寫入 PTY；2.1.358
 * 實測滑過選項不會改變選取。點擊、拖曳、滾輪與其他寫入 PTY 的資料一律當成本機輸入。
 */
const TERMINAL_REPLY = /^(?:\x1b\[(?:[?>=]?[\d;]*(?:[cnRt]|\$y)|[IO]|<(?:35|39|43|47|51|55|59|63);\d+;\d+M)|\x1b[P\]][^\x07\x1b]*(?:\x07|\x1b\\))+$/;

export function isTerminalReply(data: string): boolean {
  return TERMINAL_REPLY.test(data);
}

/**
 * 使用者剛在電腦上完成配對。啟動時讀到的既有配對不算：那時還沒有 bot 資料，從檔案
 * 載入的配對也沒有確認過。
 */
export function justPaired(previous: TelegramStatus, next: TelegramStatus): boolean {
  return next.paired !== null && next.operatorConfirmed && previous.bot !== null && next.paired.id !== previous.paired?.id;
}

export interface PressContext {
  offer: Offer | undefined;
  /** 按鈕所在訊息的 ID；送出的回應還沒回來時不知道。 */
  offerMessageId: number | undefined;
  messageId: number;
  action: PressAction;
  session: { phoneAccess?: PhoneAccess } | undefined;
  operatorConfirmed: boolean;
  /** 此刻重新讀取的審批，不是送出按鈕時的。 */
  current: () => ApprovalIdentity | undefined;
}

export type PressRefusal = "unknown" | "message" | "access" | "operator" | "changed" | "unavailable";

/** 依序檢查；通過回 null。 */
export function refusePress(ctx: PressContext): PressRefusal | null {
  const { offer, action } = ctx;
  if (!offer) return "unknown";
  if (ctx.offerMessageId === undefined || ctx.offerMessageId !== ctx.messageId) return "message";
  if (!allowsOperate(ctx.session?.phoneAccess)) return "access";
  if (!ctx.operatorConfirmed) return "operator";
  if (!sameApproval(offer.identity, ctx.current())) return "changed";
  return offer[action] ? null : "unavailable";
}

/** 手機傳來的文字超過這個時間就不處理（電腦睡眠或斷線後才送達）。 */
export const TEXT_MAX_AGE_MS = 120_000;

export function textReply(text: string, sentAt: number, now: number): "status" | "commands" | null {
  if (now - sentAt > TEXT_MAX_AGE_MS) return null;
  return /^\/status(?:@\w+)?(?:\s|$)/i.test(text.trim()) ? "status" : "commands";
}
