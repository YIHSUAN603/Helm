// ACP `session/list`：agent 端既有對話的解碼、分頁合併、搜尋與「已經開著」的判斷。全部是純函式。
//
// 清單由 agent 提供，不可信：每筆的 sessionId／cwd 嚴格驗證（無效的只丟那一筆），標題去控制字元並
// 截短，總數有上限。cursor 是不透明的 token，只原樣送回，不解析也不持久化。
import type { Session } from "../store/sessions.ts";
import { EMPTY_CONVERSATION } from "./conversation.ts";
import { displayText, key, optional, read, record, string } from "./decode.ts";
import { TRANSCRIPT_ENTRY_CAP, type TranscriptEntry } from "./transcript.ts";
import type { InitializeResult } from "./types.ts";

/** 一個對話框最多保留的對話數（單頁與累計共用）。 */
export const SESSION_LIST_CAP = 1_000;
const MAX_TITLE = 200;
const MAX_CWD = 4_096;
const MAX_CURSOR = 64 * 1024;
const MAX_TIMESTAMP = 64;

export interface AcpSessionInfo {
  sessionId: string;
  cwd: string;
  title?: string;
  /** 最後活動時間（毫秒）。 */
  updatedAt?: number;
}

export interface AcpSessionPage {
  sessions: AcpSessionInfo[];
  nextCursor?: string;
  /** 這一頁超過上限，後面的沒有收下。 */
  truncated: boolean;
}

/** 可以列出且能接續才有意義：需要 list，以及 loadSession 或 resume 其中之一。 */
export function supportsSessionHistory(capabilities: InitializeResult["agentCapabilities"]): boolean {
  const { loadSession, sessionCapabilities } = capabilities;
  return !!sessionCapabilities?.list && (loadSession === true || !!sessionCapabilities.resume);
}

/** 規格要求絕對路徑：POSIX `/…`、Windows `C:\…`、UNC `\\…`。 */
function isAbsoluteCwd(path: string): boolean {
  return /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(path);
}

function sessionInfo(value: unknown): AcpSessionInfo | null {
  const item = record(value);
  const cwd = key(item.cwd, MAX_CWD);
  if (!isAbsoluteCwd(cwd)) return null;
  // title 與 updatedAt 是選填：格式不對時只是沒有，不影響整筆。
  const title = read((v) => displayText(v, MAX_TITLE).replace(/\s+/g, " ").trim(), item.title);
  const updatedAt = Date.parse(read((v) => string(v, MAX_TIMESTAMP), item.updatedAt) ?? "");
  return {
    sessionId: key(item.sessionId), cwd,
    ...(title && { title }),
    ...(Number.isFinite(updatedAt) && { updatedAt }),
  };
}

export function decodeSessionListResult(value: unknown): AcpSessionPage | null {
  return read((v) => {
    const { sessions, nextCursor } = record(v);
    if (!Array.isArray(sessions)) throw new Error("Invalid ACP session list");
    return {
      sessions: sessions.slice(0, SESSION_LIST_CAP).flatMap((item) => read(sessionInfo, item) ?? []),
      nextCursor: optional((cursor) => string(cursor, MAX_CURSOR), nextCursor),
      truncated: sessions.length > SESSION_LIST_CAP,
    };
  }, value);
}

/** 套用一則重播更新後，最舊的項目是否因為 TRANSCRIPT_ENTRY_CAP 被裁掉（滿了又接上新的，原本的最後一筆往前移一格）。 */
export function droppedOldest(previous: readonly TranscriptEntry[], next: readonly TranscriptEntry[]): boolean {
  return previous.length === TRANSCRIPT_ENTRY_CAP && next.length === TRANSCRIPT_ENTRY_CAP &&
    next[TRANSCRIPT_ENTRY_CAP - 2] === previous[TRANSCRIPT_ENTRY_CAP - 1];
}

export interface AcpSessionList {
  items: readonly AcpSessionInfo[];
  nextCursor?: string;
  /** 達到上限，還有沒顯示的對話。 */
  capped: boolean;
  /** 已經用過的 cursor：agent 重複給同一個時視為結束，不會一直載入同一頁。 */
  usedCursors: readonly string[];
}

export const EMPTY_SESSION_LIST: AcpSessionList = { items: [], capped: false, usedCursors: [] };

/** 併入一頁（`cursor` 是取得這一頁時送出的 cursor）。同一個 sessionId 只留先出現的，維持 agent 給的順序。 */
export function mergeSessionPage(list: AcpSessionList, page: AcpSessionPage, cursor?: string): AcpSessionList {
  const items = new Map(list.items.map((item) => [item.sessionId, item]));
  for (const item of page.sessions) if (!items.has(item.sessionId)) items.set(item.sessionId, item);
  const usedCursors = cursor === undefined ? list.usedCursors : [...list.usedCursors, cursor];
  const nextCursor = page.nextCursor !== undefined && !usedCursors.includes(page.nextCursor) ? page.nextCursor : undefined;
  const capped = list.capped || page.truncated || items.size > SESSION_LIST_CAP ||
    (items.size === SESSION_LIST_CAP && nextCursor !== undefined);
  return {
    items: [...items.values()].slice(0, SESSION_LIST_CAP), capped, usedCursors,
    ...(!capped && nextCursor !== undefined && { nextCursor }),
  };
}

/** 以空白分隔的每個詞都要出現在標題、工作目錄或 id 裡（不分大小寫）。 */
export function filterSessionInfos(items: readonly AcpSessionInfo[], query: string): readonly AcpSessionInfo[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return items;
  return items.filter((item) => {
    const text = `${item.title ?? ""}\n${item.cwd}\n${item.sessionId}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

/** 這段對話已經在哪個 Helm session 裡（launcher key + ACP sessionId 都相同）。 */
export function findOpenConversation(
  sessions: readonly Session[],
  launcherKey: string,
  sessionId: string,
  keyOf: (session: Session) => string,
): string | undefined {
  return sessions.find((session) =>
    session.kind === "acp" && session.acp?.sessionId === sessionId && keyOf(session) === launcherKey)?.id;
}

/**
 * 為一段既有對話組出新的 Helm session：沿用來源窗格的 launcher（指令、環境變數、agent 身分）與
 * Space，工作目錄用對話自己的。帶著 sessionId 啟動，所以會走 session/load 或 session/resume。
 */
export function sessionFromHistory(
  source: Session,
  launcherKey: string,
  item: AcpSessionInfo,
  id: string,
  now: number,
): Session | undefined {
  if (!source.acp) return undefined;
  const { command, args, env } = source.acp;
  return {
    id, kind: "acp",
    acp: { command, args: [...args], ...(env && { env: { ...env } }), sessionId: item.sessionId },
    acpConversation: { ...EMPTY_CONVERSATION, activeKey: launcherKey },
    // 不鎖定：等同 agent 自己給的標題，之後的 session_info_update 仍會更新。
    title: item.title ?? source.agentLabel ?? command,
    status: "idle",
    createdAt: now,
    workspaceId: source.workspaceId,
    cwd: item.cwd,
    env: source.env,
    agentId: source.agentId,
    agentLabel: source.agentLabel,
    agentRunning: true,
    agentSessionIds: [item.sessionId],
  };
}
