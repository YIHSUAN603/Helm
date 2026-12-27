// Agent 狀態推導（純函式，方便單元測試）。
// 輸入是「近期已渲染的終端文字」（由 Terminal 從 xterm buffer 取，對 TUI 重繪較穩）。
import type {
  AgentProfile,
  AgentState,
  AgentStatePatterns,
  PromptKind,
  TitleSignal,
} from "./types";

export interface DerivedState {
  state?: AgentState;
  /** waiting 時擷取到的提示行，供審批面板/通知顯示。 */
  prompt?: string;
  /** waiting 時的提示類型；無 menuOption/planMode 的 profile 一律 "approval"。 */
  kind?: PromptKind;
}

// 移除 ANSI escape / OSC / 其他控制字元，保留可讀文字（含換行）。
// OSC: ESC ] ... (BEL 或 ESC \) 結尾
const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
// CSI / 其他 ESC 序列
const CSI = /\x1b[[\]()#;?]*[0-9;]*[0-9A-Za-z@=><]/g;
// 保留 \n \t，其餘 C0/DEL 控制字元移除
const CTRL = /[\x00-\x08\x0b-\x1f\x7f]/g;
// stripAnsi fast path: OSC/CSI both start with ESC (inside this class), so a
// text with no control chars needs none of the three replaces. Viewport text
// from translateToString() and most stream lines take this branch.
const HAS_CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/;

export function stripAnsi(text: string): string {
  if (!HAS_CONTROL.test(text)) return text;
  return text.replace(OSC, "").replace(CSI, "").replace(CTRL, "");
}

// Cache key includes flags: the same source may compile case-sensitive
// (waiting) and case-insensitive (other states).
const cache = new Map<string, RegExp>();
function rx(src: string, flags: string): RegExp | null {
  const key = `${flags}\x00${src}`;
  let re = cache.get(key);
  if (!re) {
    try {
      re = new RegExp(src, flags);
      cache.set(key, re);
    } catch {
      return null;
    }
  }
  return re;
}

// Patterns are matched line by line, never against the joined screen text:
// \s in a pattern must not silently match across newlines (a "❯" at the end
// of one line plus a numbered list on a later line is not an approval menu).
function testAnyLine(src: string | undefined, lines: string[], flags: string): boolean {
  if (!src) return false;
  const re = rx(src, flags);
  if (!re) return false;
  return lines.some((l) => re.test(l));
}

// 由後往前找最後一個命中的行 index；無 pattern 或無命中回 -1。
function lastMatchIndex(src: string | undefined, lines: string[], flags: string): number {
  if (!src) return -1;
  const re = rx(src, flags);
  if (!re) return -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (re.test(lines[i])) return i;
  }
  return -1;
}

// composer 閒置時，由下往上找輸入框上方第一條「內容行」（略過輸入框列與純框線/
// 空行），只判斷該行是否命中 profile 的 question pattern（行尾問號）。命中代表
// agent 用純文字問了問題並停在輸入框等回覆，回傳該行當通知內容；無 question
// pattern 或最後一條內容行非問句則回 undefined（維持 done）。
function detectRestQuestion(s: AgentStatePatterns, rawLines: string[]): string | undefined {
  if (!s.question) return undefined;
  const re = rx(s.question, "");
  if (!re) return undefined;
  const inputRe = s.inputBox ? rx(s.inputBox, "") : null;
  const composerIndex = lastMatchIndex(s.inputBox, rawLines, "");
  for (let i = composerIndex - 1; i >= 0; i--) {
    const raw = rawLines[i];
    if (inputRe && inputRe.test(raw)) continue; // 輸入框列 / "? for shortcuts"
    const line = raw.replace(BOX_EDGES, "");
    if (!line) continue; // 空行 / 純框線
    // 只看最後一條內容行——那是 agent 最後訊息的結尾；非問句就不算提問。
    return re.test(line) ? line.slice(0, 200) : undefined;
  }
  return undefined;
}

/**
 * 從終端標題推導 waiting / busy / rest 訊號。waiting 先試（明確需要操作），
 * 再試 spinner busy 與 rest；都不中回 undefined。
 */
export function deriveTitleSignal(
  profile: AgentProfile,
  title: string,
): TitleSignal | undefined {
  const t = profile.title;
  if (!t) return undefined;
  if (t.waiting && rx(t.waiting, "")?.test(title)) return "waiting";
  if (t.busy && rx(t.busy, "")?.test(title)) return "busy";
  if (t.rest && rx(t.rest, "")?.test(title)) return "rest";
  return undefined;
}

/** OSC 9 通知可能只需要提醒使用者，無須改變 agent 狀態。 */
/** hook／OSC 提示的保留長度；達到這個長度就視為可能被截短（見 isCompletePrompt）。 */
export const PROMPT_MAX = 200;

export type NotifySignal =
  | { state: "waiting"; prompt: string; kind: PromptKind }
  | { state: "attention"; prompt: string }
  | { state: "done" };

export function deriveNotifySignal(
  profile: AgentProfile,
  message: string,
): NotifySignal | undefined {
  const { waiting, plan, question, asyncQuestion } = profile.notify ?? {};
  if (!waiting && !plan && !question && !asyncQuestion) return undefined;
  const prompt = message.slice(0, PROMPT_MAX);
  if (asyncQuestion && rx(asyncQuestion, "")?.test(message)) {
    return { state: "attention", prompt };
  }
  if (plan && rx(plan, "")?.test(message)) {
    return { state: "waiting", prompt, kind: "plan" };
  }
  if (question && rx(question, "")?.test(message)) {
    return { state: "waiting", prompt, kind: "question" };
  }
  if (waiting && rx(waiting, "")?.test(message)) {
    return { state: "waiting", prompt, kind: "approval" };
  }
  return { state: "done" };
}

/**
 * 依 profile pattern 從近期文字推導狀態。
 * 優先序：waiting > error > tool > thinking > done。
 * waiting 大小寫敏感（選單關鍵字為固定大小寫，避免散文誤判）；其餘狀態不分大小寫。
 * titleSignal（終端標題推導，見 deriveTitleSignal）只做「重分類」：
 * 明確 waiting title 次於 viewport prompt；busy 否決 done/error 誤判並預設 thinking；
 * rest 否決殘留的 thinking/tool 文字。
 */
export function deriveState(
  profile: AgentProfile,
  text: string,
  titleSignal?: TitleSignal,
): DerivedState {
  const lines = stripAnsi(text).split("\n");
  const s = profile.states;

  // Stale-menu veto: an ACTIVE approval dialog replaces the agent's input box
  // (composer), so an inputBox row BELOW the last menu match means the menu is
  // a leftover of an already-answered prompt still visible in the viewport —
  // not an approval. Only lines below count: a stale composer frame above an
  // active dialog must not suppress a real approval.
  const approvalIndex = lastMatchIndex(s.waiting, lines, "");
  const questionIndex = lastQuestionMenuIndex(s.menuOption, lines);
  const menuIndex = Math.max(approvalIndex, questionIndex);
  if (
    menuIndex >= 0 &&
    !testAnyLine(s.ignore, lines, "i") &&
    !testAnyLine(s.inputBox, lines.slice(menuIndex + 1), "")
  ) {
    // plan 選單的「❯ 1. Yes, ...」也命中 waiting pattern，故 planMode 標記
    // 優先；核准列同時也是 menuOption 列（同一行，index 相等）時視為 approval。
    const kind: PromptKind = testAnyLine(s.planMode, lines, "i")
      ? "plan"
      : approvalIndex >= questionIndex
        ? "approval"
        : "question";
    const promptSource = approvalIndex >= questionIndex ? s.waiting! : s.menuOption!;
    return { state: "waiting", kind, prompt: extractPromptLine(lines, promptSource) };
  }
  // Current Codex titles explicitly advertise a blocked state as
  // "[ ! ] Action Required". This is stronger than stale viewport prose, but
  // the title does not reveal whether the user must approve or answer, so keep
  // the prompt empty and avoid exposing an unsafe one-click approval action.
  if (titleSignal === "waiting") return { state: "waiting", kind: "question" };
  // Title signal (OSC title set by the CLI itself, immune to TUI text drift):
  // busy vetoes the at-rest/done/error branches (streaming keeps the composer
  // visible; stale "failed"/done prose must not repaint the light) and falls
  // back to thinking when no pattern matches; rest vetoes leftover
  // thinking/tool transcript text so the at-rest/done branches can apply.
  const busy = titleSignal === "busy";
  const rest = titleSignal === "rest";
  // Composer at rest: input box visible with no activity spinner means the
  // agent finished and is waiting for input. Checked before error/tool so
  // stale transcript lines (⏺ tool calls, "failed" prose) still visible in
  // the viewport cannot pin the light; while working (incl. tool calls) the
  // spinner/"esc to interrupt" line matches `thinking` and vetoes this rule.
  if (
    !busy &&
    s.inputBox &&
    testAnyLine(s.inputBox, lines, "") &&
    (rest || !testAnyLine(s.thinking, lines, "i"))
  ) {
    // Free-text question: the agent asked something in prose and parked at the
    // composer (no menu). Its last message line above the input box ends with a
    // question mark → surface as a question prompt so the user still gets a
    // desktop notification; otherwise the turn simply finished.
    const q = detectRestQuestion(s, lines);
    if (q) return { state: "waiting", kind: "question", prompt: q };
    return { state: "done" };
  }
  if (!busy && testAnyLine(s.error, lines, "i")) return { state: "error" };
  if (!rest && testAnyLine(s.tool, lines, "i")) return { state: "tool" };
  if (!rest && testAnyLine(s.thinking, lines, "i")) return { state: "thinking" };
  if (!busy && testAnyLine(s.done, lines, "i")) return { state: "done" };
  if (busy) return { state: "thinking" };
  return {};
}

// 選項列（"❯ 1. Yes" / "› 1. Yes" / "  2. No"）當提示沒有資訊量，且每個審批
// 長得一樣，會讓面板上連續不同的審批看起來像同一筆在重複；改抓選單上方的問題行。
const OPTION_ROW = /^[❯›]?\s*\d+\.\s/;
// 對話框的邊框/分隔字元（Claude Code 的審批框），連同前後空白一起修掉。
const BOX_EDGES = /^[│┃|╭╰╮╯─\s]+|[│┃|╭╰╮╯─\s]+$/g;

// 取最後一條符合 waiting pattern 的非空行當作提示（與 waiting 判定同 flags）；
// 若那行是選單選項列，改用上方的問題行（可辨識是「哪一個」審批）。
function extractPromptLine(rawLines: string[], waitingSrc: string): string {
  const re = rx(waitingSrc, "");
  const lines = rawLines.map((l) => l.replace(BOX_EDGES, ""));
  if (re) {
    for (let i = lines.length - 1; i >= 0; i--) {
      if (!lines[i] || !re.test(lines[i])) continue;
      const question = OPTION_ROW.test(lines[i]) ? findQuestionAbove(lines, i) : undefined;
      return (question ?? lines[i]).slice(0, 200);
    }
  }
  const nonEmpty = lines.filter(Boolean);
  return nonEmpty[nonEmpty.length - 1]?.slice(0, 200) ?? "等待審批";
}

// menuOption 選單（任意選項文字，如 AskUserQuestion）最後一個「上方找得到
// 問題行」的選項列 index；在去邊後的行上比對（pattern 行首錨定，邊框字元會
// 擋住）。無 pattern 或無命中回 -1。要求問題行是為了避免散文編號清單誤判。
function lastQuestionMenuIndex(src: string | undefined, rawLines: string[]): number {
  if (!src) return -1;
  const re = rx(src, "");
  if (!re) return -1;
  const lines = rawLines.map((l) => l.replace(BOX_EDGES, ""));
  for (let i = lines.length - 1; i >= 0; i--) {
    if (re.test(lines[i]) && findQuestionAbove(lines, i) !== undefined) {
      return i;
    }
  }
  return -1;
}

// 選單上方最近的問題行（含全半形問號 "?" / "？"）；跳過其他選項列，只往上看
// 少量內容行，避免抓到無關的舊輸出。找不到就回 undefined（沿用選項列本身）。
function findQuestionAbove(lines: string[], menuIndex: number): string | undefined {
  let inspected = 0;
  for (let i = menuIndex - 1; i >= 0 && inspected < 8; i--) {
    const line = lines[i];
    if (!line || OPTION_ROW.test(line)) continue;
    inspected++;
    if (line.includes("?") || line.includes("？")) return line;
  }
  return undefined;
}

export interface PromptMenu {
  body: string;
  choices: { label: string; input: string }[];
  approvalDetails?: string;
}

/** 這個 agent 的審批對話框能否解析出完整內容（其他 agent 只有提示行可用）。 */
export function readsApprovalDialog(profileId: string | null): boolean {
  return profileId === "codex" || profileId === "claude-code";
}

/** Show the command from a complete approval dialog, with its boilerplate removed. */
export function deriveApprovalDetails(profile: AgentProfile, text: string): string | undefined {
  return derivePromptMenu(profile, text)?.approvalDetails;
}

/**
 * 提示是否帶有完整的操作內容。指令太長時，Claude Code 只會送出
 * "permission prompt"，也有 CLI 自行縮短並以刪節號結尾。
 */
function isCompletePrompt(prompt: string): boolean {
  return prompt.length < PROMPT_MAX && !/^(?:permission prompt|approval requested)$|(?:…|\.\.\.)$/i.test(prompt.trim());
}

/**
 * Card text for an approval. The parsed dialog wins; otherwise the
 * authoritative hook / OSC 7501 prompt is used, but only while the screen
 * still shows an approval menu, so a button never answers a dialog that is gone.
 * A shortened prompt or dialog is never used: approving needs the whole command.
 */
export function approvalDetailsFor(
  profile: AgentProfile,
  text: string,
  fallback?: string,
): string | undefined {
  const parsed = deriveApprovalDetails(profile, text);
  if (parsed || !fallback || !isCompletePrompt(fallback)) return parsed;
  const derived = deriveState(profile, text);
  if (derived.state !== "waiting" || derived.kind !== "approval") return;
  const lines = stripAnsi(text).split("\n").map((line) => line.replace(BOX_EDGES, ""));
  if (lines.some((line) => TRUNCATED_DIALOG.test(line))) return;
  const selected = NUMBERED_CHOICE.exec(lines[lastMatchIndex("^[❯›]\\s*\\d+\\.\\s+", lines, "")] ?? "");
  return approvesOnce(profile, Number(selected?.[2])) ? fallback : undefined;
}

/**
 * 核准鍵是 Enter 的 CLI（Claude Code）會選中目前反白的選項，所以只有第一項
 * （單次允許）反白時才能一鍵核准；第二項起可能是「永遠允許」或切換自動模式。
 */
function approvesOnce(profile: AgentProfile, selectedNumber: number): boolean {
  return profile.approve !== "\r" || selectedNumber === 1;
}

// The rule line opening Claude's permission dialog, searched a bounded distance
// above the question so an unrelated rule far up the screen is never taken.
const DIALOG_TOP = /^\s*(?:╭[─━]{2,}|[─━]{3,}\s*$)/;
const DIALOG_TOP_SEARCH_LINES = 30;
function findDialogTop(rawLines: string[], question: number): number {
  for (let i = question - 1; i >= 0 && question - i <= DIALOG_TOP_SEARCH_LINES; i--) {
    if (DIALOG_TOP.test(rawLines[i])) return i;
  }
  return -1;
}

// 對話框自己標示內容沒有完整顯示：Codex 摺疊長指令（"[… 78 lines] ⌃a view all"），
// Claude Code 裁掉超出畫面的部分（"↑ 46 more lines"）。
const TRUNCATED_DIALOG = /^\s*(?:\[…\s*\+?\d+ lines?\]|[↑↓]\s*\d+ more lines?\b)/;

const NUMBERED_CHOICE = /^([❯›])?\s*(\d+)\.\s+(.+)$/;
const CODEX_APPROVAL = /^(?:Would you like to .+\?|Do you want to approve network access to .+\?)$/;

/** Match the visible controls of supported single-choice dialogs. */
export function derivePromptMenu(
  profile: AgentProfile,
  text: string,
  applicationCursorKeys = false,
): PromptMenu | undefined {
  const codex = profile.id === "codex";
  if (!readsApprovalDialog(profile.id)) return;
  const derived = deriveState(profile, text);
  if (derived.state !== "waiting") return;

  const rawLines = stripAnsi(text).split("\n");
  const lines = rawLines.map((line) => line.replace(BOX_EDGES, ""));
  const selected = lastMatchIndex("^[❯›]\\s*\\d+\\.\\s+", lines, "");
  if (selected === -1) return;
  const above = lines.slice(0, selected);
  const below = lines.slice(selected + 1);
  const codexConfirm = /^(?:press )?enter to confirm\b/i;
  const codexSingleChoice = /^tab to add notes\s*[|·]\s*enter to submit answer\b/i;
  const footer = below.findIndex((line) => codex
    ? codexConfirm.test(line) || codexSingleChoice.test(line)
    // Claude Code 2.1.358 把順序改成 "tab to amend · esc to cancel"。
    : /^(?:Enter to select\b|↑\/↓ to select\b)|(?:^|·\s*)Esc to cancel\b/i.test(line));
  if (footer === -1) return;
  const approval = codex && codexConfirm.test(below[footer]);
  const heading = approval
    ? CODEX_APPROVAL
    : codex ? /^Question 1\/1\b/ : /^(?!\d+\.\s|[❯›]).+[?？]$/;
  const start = lastMatchIndex(heading.source, above, "");
  if (start === -1) return;

  const rows = lines.slice(start + 1, selected + 1 + footer);
  const options = rows.flatMap((line, row) => {
    const match = NUMBERED_CHOICE.exec(line);
    return match ? [{ selected: !!match[1], number: Number(match[2]), label: match[3], row }] : [];
  });
  const current = options.findIndex((option) => option.selected);
  if (
    options.length < 2 ||
    current === -1 ||
    options.some((option, i) => option.number !== i + 1 || (option.selected && i !== current))
  ) return;

  const firstOption = start + 1 + options[0].row;
  let bodyStart = codex && !approval ? start + 1 : start;
  // 不看 derived.kind：游標移到「No」時，審批選單會被判成 question。
  if (!codex && /^Do you want to proceed\?$/i.test(lines[start])) {
    // Claude puts the command above this generic question. Shell tools carry a
    // heading (possibly with a suffix such as "(unsandboxed)"); other tools,
    // MCP ones included, are found from the rule that opens the dialog.
    const toolHeading = lastMatchIndex("^(?:Bash|PowerShell) command\\b", lines.slice(0, start), "i");
    const dialogTop = toolHeading === -1 ? findDialogTop(rawLines, start) : -1;
    if (toolHeading === -1 && dialogTop === -1) return;
    bodyStart = toolHeading === -1 ? dialogTop + 1 : toolHeading;
  }
  // 看不到完整內容就不提供按鈕，通知與卡片都改為請使用者開啟終端機。
  // Claude 的標記可能在 bodyStart 之前（檔案編輯從問題行開始取），所以看整個畫面。
  if (lines.slice(codex ? bodyStart : 0).some((line) => TRUNCATED_DIALOG.test(line))) return;
  // 只去掉框線字元，保留指令行首尾的 shell 管線（BOX_EDGES 會連 ASCII 的 | 一起去掉）。
  const body = rawLines.slice(bodyStart, firstOption)
    .map((line) => line.replace(/^[\s╭╰─━│┃]+|[\s╮╯─━│┃]+$/g, "")).filter(Boolean).join("\n");
  if (!body) return;
  if (approval && body === lines[start] && /^Would you like\b/.test(body)) return;

  // These entries open another UI for writing a response.
  const opensEditor = /^(?:Type something\b|Chat about this\b|None of the above\b)/i;
  const keyPrefix = applicationCursorKeys ? "\x1bO" : "\x1b[";
  const choices = options.flatMap(({ label, row }, i) => {
    if (opensEditor.test(label)) return [];
    if (approval) {
      const continuation = rows.slice(row + 1, options[i + 1]?.row).filter(Boolean);
      const fullLabel = [label, ...continuation].join(" ");
      const shortcut = /\s+\(([a-z]|esc)\)$/i.exec(fullLabel);
      if (!shortcut) return [];
      return [{
        label: fullLabel.slice(0, shortcut.index),
        input: shortcut[1].toLowerCase() === "esc" ? "\x1b" : shortcut[1],
      }];
    }
    const distance = i - current;
    const arrow = distance < 0 ? "A" : "B";
    return [{ label, input: (keyPrefix + arrow).repeat(Math.abs(distance)) + "\r" }];
  });
  // Duplicate shortcut bindings leave the terminal's destination ambiguous.
  if (choices.length && new Set(choices.map(({ input }) => input)).size === choices.length) {
    const canShowApproval = derived.kind === "approval" && approvesOnce(profile, current + 1) && (!codex || (
      approval &&
      choices.some((choice) => choice.input === profile.approve) &&
      choices.some((choice) => choice.input === profile.reject)
    ));
    if (!canShowApproval) return { body, choices };
    const commandStart = codex && /^Would you like to run the following command\?$/i.test(lines[start])
      ? start + 1
      : bodyStart;
    // Keep shell pipes and indentation in the displayed command. BOX_EDGES
    // also strips pipes and is only appropriate for matching dialogue rows.
    const details = rawLines.slice(commandStart, firstOption)
      .map((line) => codex ? line.trimEnd() : line.replace(/^[╭╰─│┃]|[│┃╮╯─]\s*$/g, ""))
      .join("\n").trim();
    return { body, choices, approvalDetails: details || undefined };
  }
}
