// ACP 輸入框的純函式：`@` 檔案提及、`!` shell 結果附件、快速切換模式與模型。
// 介面行為參考 opencode 的 TUI 輸入框；這裡只放可在 node 測試的邏輯，I/O 在 runtime 與 AcpView。
import { cleanAcpText, truncateDisplayText } from "./decode.ts";
import type { ContentBlock } from "./types.ts";

// ───────────────────────── @ 檔案提及 ─────────────────────────

/** 游標所在、正在輸入的 `@` 詞。`start` 是 `@` 的位置，`end` 是整個詞的結尾。 */
export interface MentionToken {
  start: number;
  end: number;
  query: string;
}

const MENTION_BOUNDARY = /\s/;

/**
 * 游標所在的 `@` 詞：`@` 前面是開頭或空白，`@` 到游標之間沒有空白。
 * 已經打了 `#`（行範圍）或引號時不再補全。
 */
export function activeMention(draft: string, caret: number): MentionToken | undefined {
  let start = caret - 1;
  while (start >= 0 && !MENTION_BOUNDARY.test(draft[start]) && draft[start] !== "@") start--;
  if (start < 0 || draft[start] !== "@") return;
  if (start > 0 && !MENTION_BOUNDARY.test(draft[start - 1])) return;
  const query = draft.slice(start + 1, caret);
  if (/[#"]/.test(query)) return;
  let end = caret;
  while (end < draft.length && !MENTION_BOUNDARY.test(draft[end])) end++;
  return { start, end, query };
}

/** 含空白的路徑要加引號，`parseMentions` 才能完整取回。 */
export function mentionText(path: string): string {
  return /\s/.test(path) ? `@"${path}"` : "@" + path;
}

/** 以選中的路徑取代正在輸入的 `@` 詞，並在後面補一個空白。 */
export function completeMention(draft: string, token: MentionToken, path: string): { draft: string; caret: number } {
  const insert = mentionText(path) + " ";
  const rest = draft.slice(token.end).replace(/^[ \t]/, "");
  return { draft: draft.slice(0, token.start) + insert + rest, caret: token.start + insert.length };
}

export interface Mention {
  path: string;
  /** 1 起算；沒有行範圍時為 undefined。 */
  start?: number;
  end?: number;
}

const MENTION_PATTERN = /(^|\s)@(?:"([^"\r\n]+)"|([^\s"]+))/g;
const RANGE_SUFFIX = /#(\d{1,7})(?:-(\d{1,7}))?$/;
const TRAILING_PUNCTUATION = /[.,;:!?)\]}'"]+$/;

function withRange(path: string, from?: string, to?: string): Mention | undefined {
  if (!path) return;
  if (from === undefined) return { path };
  const start = Number(from);
  const end = to === undefined ? start : Number(to);
  if (start < 1 || end < start) return;
  return { path, start, end };
}

/**
 * 找出文字裡指到已知檔案的 `@` 提及（`@path`、`@path#20-45`、`@"含 空白"#3`）。
 * 不在清單裡的 `@` 詞（例如 email、人名）保持一般文字；句尾標點會先剝掉再比對。
 * 同一個路徑與範圍只回傳一次。
 */
export function parseMentions(text: string, known: ReadonlySet<string>): Mention[] {
  const found = new Map<string, Mention>();
  for (const match of text.matchAll(MENTION_PATTERN)) {
    let raw = match[2] ?? match[3] ?? "";
    let mention: Mention | undefined;
    if (match[2] !== undefined) {
      const after = text.slice((match.index ?? 0) + match[0].length);
      const range = /^#(\d{1,7})(?:-(\d{1,7}))?/.exec(after);
      mention = withRange(raw, range?.[1], range?.[2]);
    } else {
      for (let attempt = 0; attempt < 2 && !mention; attempt++) {
        const range = RANGE_SUFFIX.exec(raw);
        const path = range ? raw.slice(0, range.index) : raw;
        if (known.has(path)) mention = withRange(path, range?.[1], range?.[2]);
        raw = raw.replace(TRAILING_PUNCTUATION, "");
      }
    }
    if (!mention || !known.has(mention.path)) continue;
    found.set(JSON.stringify([mention.path, mention.start, mention.end]), mention);
  }
  return [...found.values()];
}

/** 把 cwd 與以 `/` 分隔的相對路徑接成絕對路徑（給 acpFileLink 用）。 */
export function joinCwd(cwd: string, relative: string): string {
  return cwd.replace(/[\\/]+$/, "") + "/" + relative;
}

/** 行範圍顯示用的標籤，例如 `src/a.ts#20-45`。 */
export function mentionLabel(mention: Mention): string {
  if (mention.start === undefined) return mention.path;
  return mention.path + "#" + (mention.start === mention.end ? mention.start : `${mention.start}-${mention.end}`);
}

/** 轉接器支援 embeddedContext 時送 embedded resource；URI 帶 `#L起-迄` 片段標示範圍。 */
export function rangedResource(uri: string, start: number, end: number, text: string): ContentBlock {
  return { type: "resource", resource: { uri: `${uri}#L${start}-${end}`, mimeType: "text/plain", text } };
}

/** 轉接器不支援 embeddedContext 時改送純文字。 */
export function rangedText(path: string, start: number, end: number, text: string, truncated: boolean): ContentBlock {
  const body = text.endsWith("\n") ? text : text + "\n";
  return {
    type: "text",
    text: `File: ${path} (lines ${start}-${end}${truncated ? ", truncated" : ""})\n\`\`\`\n${body}\`\`\``,
  };
}

function segmentStart(path: string, index: number): boolean {
  return index === 0 || "/\\._- ".includes(path[index - 1]);
}

/** 模糊比對分數，越大越前面；不符合時回 undefined。 */
function fuzzyScore(query: string, path: string): [number, number] | undefined {
  const lower = path.toLowerCase();
  const base = lower.slice(lower.lastIndexOf("/") + 1);
  if (base.startsWith(query)) return [4, -path.length];
  if (base.includes(query)) return [3, -path.length];
  if (lower.includes(query)) return [2, -path.length];
  let next = 0;
  let previous = -2;
  let score = 0;
  for (let index = 0; index < lower.length && next < query.length; index++) {
    if (lower[index] !== query[next]) continue;
    score += (index === previous + 1 ? 4 : 1) + (segmentStart(lower, index) ? 3 : 0);
    previous = index;
    next++;
  }
  if (next < query.length) return;
  return [1, score * 1000 - path.length];
}

/** `@` 選單的模糊比對：檔名開頭 > 檔名包含 > 路徑包含 > 子序列。空查詢依原順序。 */
export function fuzzyMatchFiles(query: string, files: readonly string[], limit = 50): string[] {
  const needle = query.toLowerCase();
  if (!needle) return files.slice(0, limit);
  const scored: { path: string; score: [number, number] }[] = [];
  for (const path of files) {
    const score = fuzzyScore(needle, path);
    if (score) scored.push({ path, score });
  }
  scored.sort((a, b) => b.score[0] - a.score[0] || b.score[1] - a.score[1] || a.path.localeCompare(b.path));
  return scored.slice(0, limit).map(({ path }) => path);
}

// ───────────────────────── 排隊訊息 ─────────────────────────

/** 排隊訊息被保留（不自動送出）的原因。 */
export type QueueHoldReason = "cancelled" | "failed" | "sendFailed";

/** 一輪的結束方式：收到 session/prompt 的回應，或請求本身失敗。 */
export type TurnOutcome = { type: "finished"; stopReason: string } | { type: "failed" };

/**
 * 一輪結束時，排隊的訊息要放行還是保留（只在 prompt-finished／prompt-failed 判斷一次）。
 * - 插話（Ctrl+Enter）本來就是要取消本輪再送，任何 stopReason 都放行；請求失敗時保留。
 * - 一般排隊只在正常結束（end_turn）且使用者沒有要求取消時放行。有些 adapter 收到
 *   cancel 後仍回 end_turn，所以另外看 `cancelRequested`，不能只看 stopReason。
 */
export function queueReleaseAfterTurn(
  interject: boolean,
  outcome: TurnOutcome,
  cancelRequested: boolean,
): { release: true } | { release: false; reason: QueueHoldReason } {
  if (outcome.type === "failed") return { release: false, reason: "failed" };
  if (interject) return { release: true };
  if (cancelRequested || outcome.stopReason === "cancelled") return { release: false, reason: "cancelled" };
  return outcome.stopReason === "end_turn" ? { release: true } : { release: false, reason: "failed" };
}

// ───────────────────────── ! shell 結果 ─────────────────────────

/** 一次本機 shell 執行的結果（Rust 的 ShellResult 加上指令與 cwd）。 */
export interface ShellRun {
  id: string;
  command: string;
  cwd: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
}

/** 下一則訊息最多附幾筆 shell 結果。 */
export const MAX_SHELL_CONTEXTS = 5;
/** 每筆 shell 結果送給 agent 的輸出上限（字元）。 */
export const SHELL_CONTEXT_TEXT_CAP = 32 * 1024;

/** 合併 stdout 與 stderr 供顯示與附件使用（stderr 加上標記）。 */
export function shellOutputText(run: Pick<ShellRun, "stdout" | "stderr">): string {
  const stdout = cleanAcpText(run.stdout).replace(/\s+$/, "");
  const stderr = cleanAcpText(run.stderr).replace(/\s+$/, "");
  return [stdout, stderr && "[stderr]\n" + stderr].filter(Boolean).join("\n");
}

/** 送出時附在訊息裡的 text block：指令、結束碼與輸出。 */
export function shellContextBlock(run: ShellRun, timeoutSeconds = 60): ContentBlock {
  const status = run.timedOut ? `timed out after ${timeoutSeconds}s` : run.exitCode === null ? "terminated" : String(run.exitCode);
  const output = shellOutputText(run);
  const lines = [
    "The user ran this command in a local shell (not run by you). Its output is attached for reference.",
    `$ ${cleanAcpText(run.command)}`,
    `Working directory: ${cleanAcpText(run.cwd)}`,
    `Exit code: ${status}`,
    output ? "Output:\n" + truncateDisplayText(output, SHELL_CONTEXT_TEXT_CAP) : "Output: (none)",
  ];
  if (run.truncated) lines.push("(Output was truncated at 64 KB.)");
  return { type: "text", text: lines.join("\n") };
}

/** 加入一筆附件；超過上限時丟掉最舊的。 */
export function addShellContext(list: readonly ShellRun[], run: ShellRun, max = MAX_SHELL_CONTEXTS): ShellRun[] {
  return [...list, run].slice(-max);
}

/** chip 與對話紀錄標籤上的簡短說明。 */
export function shellRunLabel(run: Pick<ShellRun, "command">): string {
  const command = cleanAcpText(run.command).replace(/\s+/g, " ").trim();
  return "$ " + truncateDisplayText(command, 60);
}

// ───────────────────────── 外部編輯器 ─────────────────────────

/** 編輯器存回的內容：統一換行，去掉編輯器自動補上的最後一個換行。 */
export function normalizeEditedText(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/\n$/, "");
}

// ───────────────────────── 快速切換 ─────────────────────────

/** 在清單中往前或往後移一格（循環）；目前值不在清單時從第一個開始。 */
export function cycleValue(values: readonly string[], current: string | undefined, step = 1): string | undefined {
  if (!values.length) return;
  const index = current === undefined ? -1 : values.indexOf(current);
  if (index < 0) return values[step > 0 ? 0 : values.length - 1];
  return values[(index + step + values.length * Math.abs(step)) % values.length];
}

export const RECENT_MODEL_LIMIT = 5;

/** 最近使用的模型（最新的在前），不重複，最多 `max` 個。 */
export function pushRecent(list: readonly string[], value: string, max = RECENT_MODEL_LIMIT): string[] {
  return [value, ...list.filter((item) => item !== value)].slice(0, max);
}

/**
 * F2 的下一個模型：在「最近使用且目前仍可選」的清單裡循環；不足 2 個時改循環全部模型。
 * 循環時不改動最近清單的順序，否則永遠只在最近兩個之間來回。
 */
export function nextRecentModel(recent: readonly string[], all: readonly string[], current: string | undefined): string | undefined {
  const available = recent.filter((value) => all.includes(value));
  const values = available.length >= 2 ? available : all;
  const next = cycleValue(values, current);
  return next === current ? undefined : next;
}

/** localStorage 內容的驗證：`{ [launcherKey]: string[] }`，壞掉的部分丟掉。 */
export function parseRecentModels(raw: string | null): Record<string, string[]> {
  if (!raw) return {};
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const result: Record<string, string[]> = {};
    for (const [key, list] of Object.entries(value).slice(0, 64)) {
      if (!Array.isArray(list)) continue;
      const models = list.filter((item): item is string => typeof item === "string" && item.length <= 512);
      if (models.length) result[key] = [...new Set(models)].slice(0, RECENT_MODEL_LIMIT);
    }
    return result;
  } catch {
    return {};
  }
}
