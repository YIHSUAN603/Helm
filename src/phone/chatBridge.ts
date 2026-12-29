// 手機對話的接線（docs/mobile-chat-design.md §7）：文字 → ACP 提示、回合 → 結果、提問 → 作答。
// 判斷在 chat.ts 與 questions.ts；審批仍由 bridge.ts 處理。狀態只在記憶體。
import { validateElicitation, type FieldInput } from "../acp/elicitation";
import { elicitationPrompt, type ElicitationView } from "../acp/elicitationQueue";
import {
  cancelAcpTurn, clearAcpQueue, getAcpTurnEntries, getAcpView, queueAcpPrompt, respondAcpElicitation, sendAcpPrompt,
  subscribeAcp, type AcpTurnEvent,
} from "../acp/runtime";
import { lastTurnFiles } from "../diff/review";
import { t } from "../i18n";
import type { TelegramButton, TelegramUpdate } from "../ipc/telegram";
import { isAcpAutoApprove, useAcpAutoApprove } from "../store/acpAutoApprove";
import { useSessionStore, type Session } from "../store/sessions";
import {
  BUTTON_MAX, NOTICE_AFTER_MS, choiceData, defaultTarget, finalReply, fullText, isStale, parseChoice, questionForText, refuseChat,
  questionExplanation, resultMessage, sentAfter, sessionPages, startedAfterStop, type ChatRefusal, type PhoneText, type TurnOutcome,
} from "./chat";
import { eventMessage, label, promptMessage } from "./message";
import type { OutMessage } from "./outbox";
import {
  answerable, applyAnswer, questionSteps, stepButtons, stepMessage, typedAnswer, type Answer, type FormRequest, type Step,
} from "./questions";
import {
  audit, findSession, mayChat, mentionedPrompts, mentionedSessions, messageOwners, outbox, questionMessages, statusNow,
} from "./transport";

type TextUpdate = Extract<TelegramUpdate, { kind: "text" }>;

/** 一次性按鈕；`press` 回傳要顯示在手機上的文字，全程同步。 */
interface ButtonSet {
  message: OutMessage;
  /** 選擇終端的清單不屬於任何 session，由 press 自己檢查。 */
  sessionId?: string;
  press: (index: number) => string;
}

/** 從手機送出的一則需求，跟著它自己的回合走。 */
interface Request {
  sessionId: string;
  title: string;
  state: "queued" | "held" | "running";
  startedAt: number;
  message?: OutMessage;
  onTurn: (event: AcpTurnEvent) => void;
}

interface Question {
  sessionId: string;
  view: ElicitationView;
  /** 沒有值：只能在電腦上回答，仍要追蹤才能攔下打在手機上的答案。 */
  request?: FormRequest;
  inputs: FieldInput[];
  /** 還沒回答的題目，第一個就是目前這一題。 */
  steps: Step[];
  message?: OutMessage;
  code?: string;
}

interface Pending {
  text: string;
  sentAt: number;
  messageId: number;
}

/** 選擇終端的清單是為了什麼而問；只有 send 會送出文字。 */
type Purpose = "send" | "switch" | { stopSentAt: number };

interface ListSnapshot {
  purpose: Purpose;
  ids: readonly string[];
  /** 列出清單當時各終端的回合；停止時不能套用到之後才開始的回合。 */
  turns: readonly (number | undefined)[];
  pages: ReturnType<typeof sessionPages>;
  pending?: Pending;
}

interface Choice extends ListSnapshot {
  message: OutMessage;
  code: string;
}

/** 保留「看全文」按鈕（與全文）的結果數。 */
const FULL_MAX = 20;

const buttonSets = new Map<string, ButtonSet>();
const requests = new Set<Request>();
const questions = new Map<string, Question>();
const stops = new Map<string, { code: string; turn: number }>();
const fullCodes: string[] = [];
const watched = new Map<string, { chat: boolean; unsubscribe: () => void; seen?: readonly unknown[] }>();
/** 同一個手機聊天共用一道時間限制。結束訊息可能重試、亂序送達，不能只看最後關閉的那題。 */
const closingQuestions = new Set<OutMessage>();
let lastClosedAt = 0;
let lastNoticeId = 0;
let needsNotice = false;
const computerPrompts = new Set<OutMessage>();

/** PTY 的提問由提示掃描器管理，與 ACP 提問共用直接輸入的保護。 */
export function trackComputerPrompt(message: OutMessage): void {
  questionMessages.add(message);
  computerPrompts.add(message);
}

/** 撤權或關閉時，傳送中的提問也可能稍後才到手機。 */
export function trackClosingQuestion(message: OutMessage | undefined): void {
  if (!message) return;
  computerPrompts.delete(message);
  if (message.messageId === undefined && !message.busy && !message.uncertainSend) return;
  if (closingQuestions.has(message)) return;
  closingQuestions.add(message);
  const completed = () => {
    closingQuestions.delete(message);
    // 已知副本編輯成功也不能代表其他副本已關閉。獨立通知不可含終端名稱或提問內容。
    if (message.uncertainSend || !message.confirmed) return sendClosureNotice();
    lastClosedAt = Math.max(lastClosedAt, message.doneAt!);
  };
  if (message.doneAt !== undefined) completed();
  else message.onFinished = completed;
}

/** 確定送達後才恢復直接輸入。若通知被拒絕，下一次輸入會重送通知，不會送出該次文字。 */
function sendClosureNotice(): void {
  needsNotice = false;
  const notice = outbox.open("", "note", t("phone.chat.closedNotice"));
  closingQuestions.add(notice);
  notice.onFinished = () => {
    closingQuestions.delete(notice);
    if (!notice.confirmed || notice.messageId === undefined) {
      needsNotice = true;
      return;
    }
    lastNoticeId = Math.max(lastNoticeId, notice.messageId);
    lastClosedAt = Math.max(lastClosedAt, notice.doneAt!);
  };
}

let target: string | undefined;
/** 上一則直接輸入的需求送去的終端。 */
let lastTarget: string | undefined;
let choice: Choice | undefined;
/** 上一份清單的順序，供 `/use 編號` 使用。 */
let listed: { ids: readonly string[]; start: number; end: number; message: OutMessage } | undefined;

function refusalOf(id: string): ChatRefusal | null {
  return refuseChat(findSession(id), { operatorConfirmed: statusNow().operatorConfirmed, autoApprove: isAcpAutoApprove(id) });
}

function chatSessions(): Session[] {
  return useSessionStore.getState().sessions.filter(mayChat);
}

/** 文字因為權限而沒有送出。 */
function sayRefused(refusal: ChatRefusal): void {
  say(`${t(`phone.chat.refuse.${refusal}`)}\n${t("phone.chat.notSent")}`);
}

/** 一則不再修改的回覆。 */
function say(text: string, sessionId = ""): void {
  outbox.open(sessionId, "note", text);
}

function openChat(s: Pick<Session, "id" | "title">, text: string, buttons: TelegramButton[] = []): OutMessage {
  return outbox.open(s.id, "chat", text, buttons, text, `${label(s.title)} · ${t("phone.msg.accessRemoved")}`);
}

function newCode(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

/** 結束訊息：保留已送達的內容，移除按鈕並附上結果。 */
function finish(message: OutMessage | undefined, note: string): void {
  if (message) outbox.close(message, (shown) => [shown, note].filter(Boolean).join("\n\n"));
}

// ───────────────────────── 需求與結果 ─────────────────────────

function requestText({ title, state }: Request): string {
  return t(`phone.chat.${state}`, { title: label(title) });
}

function showRequest(request: Request): void {
  const text = requestText(request);
  if (request.message) outbox.update(request.message, text, [], text);
}

function submit(id: string, { text, messageId }: Pending): void {
  const refusal = refusalOf(id);
  const s = findSession(id);
  if (refusal || !s) return sayRefused(refusal ?? "gone");
  const title = label(s.title);
  messageOwners.set(messageId, { sessionId: id });
  // 有提問只能在電腦上回答時，文字很可能就是答案（甚至是密碼），不能變成新的需求。
  if (getAcpView(id).elicitations?.some((view) => !questions.get(view.id)?.request)) {
    return say(t("phone.chat.computerQuestion", { title }), id);
  }
  const request: Request = {
    sessionId: id, title: s.title, state: "queued", startedAt: 0, onTurn: (event) => turnChanged(request, event),
  };
  requests.add(request);
  if (!sendAcpPrompt(id, text, { onTurn: request.onTurn }).ok) {
    const view = getAcpView(id);
    const problem = view.phase !== "ready" ? "unavailable" : view.queued ? "queueFull"
      : queueAcpPrompt(id, { text, files: [], context: [], labels: [], onTurn: request.onTurn }) ? undefined : "unavailable";
    if (problem) {
      requests.delete(request);
      return say(t(`phone.chat.${problem}`, { title }), id);
    }
  }
  request.message = openChat(s, requestText(request));
  audit(s, "requested");
}

function turnChanged(request: Request, event: AcpTurnEvent): void {
  if (!requests.has(request)) return;
  if (event.type === "started") {
    request.state = "running";
    request.startedAt = Date.now();
    showRequest(request);
    return;
  }
  requests.delete(request);
  const { outcome } = event;
  if (request.message) showResult(request, request.message, outcome);
  const s = findSession(request.sessionId);
  if (mayChat(s) && Date.now() - request.startedAt >= NOTICE_AFTER_MS) {
    say(outcome === "cancelled" ? t("phone.chat.cancelled", { title: label(request.title) })
      : eventMessage(outcome === "exited" ? "interrupted" : outcome, s, t), s.id);
  }
}

function showResult({ sessionId, title, startedAt }: Request, message: OutMessage, outcome: TurnOutcome): void {
  const { transcript, cwd } = getAcpView(sessionId);
  const reply = finalReply(transcript.entries);
  const { text, clipped } = resultMessage({
    title, outcome, reply, files: lastTurnFiles(getAcpTurnEntries(sessionId), cwd).length, ms: Date.now() - startedAt,
  }, t);
  if (!clipped) return outbox.settle(message, text);
  const code = newCode();
  buttonSets.set(code, {
    message, sessionId,
    press: () => {
      outbox.settle(message, text);
      for (const part of fullText(title, reply, t)) say(part, sessionId);
      return t("phone.chat.fullSent");
    },
  });
  outbox.settle(message, text, [{ label: t("phone.chat.full"), data: choiceData(code, 0) }]);
  fullCodes.push(code);
  if (fullCodes.length > FULL_MAX) {
    const oldest = fullCodes.shift()!;
    const set = buttonSets.get(oldest);
    if (set && buttonSets.delete(oldest)) outbox.settle(set.message, set.message.text);
  }
}

/** 排隊的需求沒有送出：不在佇列裡了，或不能再從手機送。 */
function dropQueued(request: Request, note: string): void {
  requests.delete(request);
  if (getAcpView(request.sessionId).queued?.onTurn === request.onTurn) clearAcpQueue(request.sessionId);
  if (request.message) outbox.settle(request.message, `${label(request.title)} · ${note}`);
}

/** 手機回合由 onTurn 依最終結果通知，避免取消後仍收到完成通知。 */
export function skipsEndNotice(id: string): boolean {
  return [...requests].some((r) => r.sessionId === id && r.state === "running");
}

// ───────────────────────── 提問 ─────────────────────────

/** 這個提問由對話處理，不必另送「請回電腦回答」。`text` 是它在 session 上的提示文字。 */
export function asksInChat(id: string, text: string | undefined): boolean {
  return [...questions.values()].some(({ sessionId, view }) =>
    sessionId === id && elicitationPrompt(view.request, view.from) === text);
}

function askStep(question: Question, s: Session, error?: string): void {
  const { request, view, steps: [step] } = question;
  if (!request) {
    const text = promptMessage("question", elicitationPrompt(view.request, view.from), s, t, t("phone.msg.answerOnComputer"));
    question.message = mayChat(s) ? openChat(s, text)
      : outbox.open(question.sessionId, "question", text, [], text, t("phone.msg.accessRemoved"));
    questionMessages.add(question.message);
    return;
  }
  const buttons = stepButtons(request.fields, step, t);
  const code = newCode();
  const message = openChat(s, stepMessage(request, view.from, step, s, t, error),
    buttons.map((button, i) => ({ label: button.label, data: choiceData(code, i) })));
  questionMessages.add(message);
  question.message = message;
  question.code = code;
  buttonSets.set(code, {
    message, sessionId: s.id,
    press: (index) => buttons[index] ? answer(question, s, buttons[index].answer) : t("phone.msg.stale"),
  });
}

function closeStep(question: Question, note: string): void {
  if (question.code) buttonSets.delete(question.code);
  trackClosingQuestion(question.message);
  finish(question.message, note);
  question.message = undefined;
}

/** 記下一題；全部答完才一起送出。 */
function answer(question: Question, s: Session, given: Answer): string {
  const { request, view } = question;
  if (!request) return t("phone.msg.answerOnComputer");
  const [step, ...rest] = question.steps;
  question.inputs = applyAnswer(question.inputs, step, given);
  const noted = t("phone.chat.answered", { value: label(given.shown) });
  closeStep(question, noted);
  if (rest.length > 0) {
    question.steps = rest;
    askStep(question, s);
    return noted;
  }
  const result = validateElicitation(request.fields, question.inputs);
  if (!result.content) {
    question.steps = questionSteps(request.fields).filter(({ index, custom }) =>
      result.errors[index] || (custom !== undefined && result.errors[custom]));
    const [{ index, custom }] = question.steps;
    const error = result.errors[index] ?? result.errors[custom ?? index]!;
    askStep(question, s, t(error.key, error.params));
    return t(error.key, error.params);
  }
  questions.delete(view.id);
  if (!respondAcpElicitation(s.id, view, { action: "accept", content: result.content })) return t("phone.msg.stale");
  audit(s, "answered");
  return t("phone.chat.answerSent", { title: label(s.title) });
}

/** `replied`：使用者直接回覆那則題目；否則要確認輸入時已經看到這一題。 */
function answerByText(question: Question, { text, messageId }: Pending, replied = false): void {
  const { sessionId, request, steps: [step] } = question;
  const refusal = refusalOf(sessionId);
  const s = findSession(sessionId);
  if (refusal || !s) return sayRefused(refusal ?? "gone");
  if (!request) return say(t("phone.chat.computerQuestion", { title: label(s.title) }), sessionId);
  if (!replied && !sentAfter(messageId, question.message)) return say(t("phone.chat.notSeen", { title: label(s.title) }), sessionId);
  messageOwners.set(messageId, { sessionId });
  const given = typedAnswer(request.fields, step, text, t);
  if ("error" in given) {
    closeStep(question, t("phone.chat.askedAgain"));
    return askStep(question, s, t(given.error.key, given.error.params));
  }
  const outcome = answer(question, s, given);
  // 還有下一題時，新的題目訊息就是回應。
  if (!questions.has(question.view.id)) say(outcome, sessionId);
}

// ───────────────────────── 選擇終端與停止 ─────────────────────────

/** 名稱不留在清單上：編輯可能延後送達，那時終端也許已經離開「對話」。 */
function closeChoice(note: string): Choice | undefined {
  const closed = choice;
  if (!closed) return;
  choice = undefined;
  buttonSets.delete(closed.code);
  outbox.close(closed.message, () => note);
  return closed;
}

function askTarget(purpose: Purpose, pending?: Pending): void {
  const sessions = chatSessions();
  const older = closeChoice(t("phone.chat.newList"))?.pending;
  const note = pending ? older ? "phone.chat.pendingReplaced" : "phone.chat.pendingNote" : older ? "phone.chat.pendingDropped" : undefined;
  const ids = sessions.map(({ id }) => id);
  const turns = ids.map((id) => getAcpView(id).turnStartedAt);
  const pages = sessionPages(sessions, t, note && t(note), typeof purpose === "object" ? "phone.chat.pickStop" : undefined);
  showPage({ purpose, ids, turns, pages, pending }, 0);
}

function showPage(snapshot: ListSnapshot, page: number): void {
  const { ids, pages } = snapshot;
  const { start, end, text } = pages[page];
  const code = newCode();
  const navigation: { label: string; page: number }[] = [];
  if (page > 0) navigation.push({ label: t("phone.chat.previous"), page: page - 1 });
  if (page + 1 < pages.length) navigation.push({ label: t("phone.chat.next"), page: page + 1 });
  const count = Math.min(end - start, BUTTON_MAX - navigation.length);
  const labels = Array.from({ length: count }, (_, i) => String(start + i + 1));
  labels.push(...navigation.map((item) => item.label));
  const buttons = labels.map((label, i) => ({ label, data: choiceData(code, i) }));
  const message = outbox.open("", "chat", text, buttons, text);
  mentionedSessions.set(message, ids);
  listed = { ids, start, end, message };
  choice = { ...snapshot, message, code };
  buttonSets.set(code, {
    message,
    press: (index) => {
      if (index < count) return pickTarget(start + index);
      const next = navigation[index - count];
      closeChoice(t("phone.chat.newList"));
      showPage(snapshot, next.page);
      return next.label;
    },
  });
}

/** 選了清單上的一個終端，依清單的用途執行；清單已關閉時（`/use 編號`）就是切換。 */
function pickTarget(index: number): string {
  if (!listed || index < listed.start || index >= listed.end) return t("phone.msg.stale");
  const id = listed.ids[index];
  const refusal = refusalOf(id);
  if (refusal) {
    const text = t(`phone.chat.refuse.${refusal}`);
    if (closeChoice(text)?.pending) say(t("phone.chat.pendingDropped"));
    return text;
  }
  const closed = closeChoice(t("phone.chat.pickedList"));
  const text = t("phone.chat.picked", { title: label(findSession(id)!.title) });
  if (typeof closed?.purpose === "object") {
    askStop(id, closed.purpose.stopSentAt, { turn: closed.turns[index] });
    return t("phone.chat.pickedList");
  }
  target = lastTarget = id;
  if (!closed?.pending) say(text, id);
  else if (isStale(closed.pending.sentAt, Date.now())) say(t("phone.chat.stale"), id);
  else submit(id, closed.pending);
  return text;
}

function dropStop(id: string, note: string): void {
  const stop = stops.get(id);
  if (!stop) return;
  stops.delete(id);
  const set = buttonSets.get(stop.code);
  buttonSets.delete(stop.code);
  finish(set?.message, note);
}

/** `expected`：使用者在清單上選擇時看到的回合。 */
function askStop(id: string, sentAt: number, expected?: { turn: number | undefined }): void {
  const refusal = refusalOf(id);
  const s = findSession(id);
  if (refusal || !s) return say(t(`phone.chat.refuse.${refusal ?? "gone"}`));
  const title = label(s.title);
  const turn = getAcpView(id).turnStartedAt;
  if (!getAcpView(id).busy || turn === undefined) return say(t("phone.chat.notBusy", { title }), id);
  if (startedAfterStop(turn, sentAt) || (expected && expected.turn !== turn)) return say(t("phone.chat.stopGone"), id);
  dropStop(id, t("phone.chat.newList"));
  const code = newCode();
  const message = openChat(s, t("phone.chat.stopAsk", { title }), [{ label: t("phone.chat.stopYes"), data: choiceData(code, 0) }]);
  stops.set(id, { code, turn });
  buttonSets.set(code, {
    message, sessionId: id,
    press: () => {
      const view = getAcpView(id);
      stops.delete(id);
      const same = view.busy && view.turnStartedAt === turn;
      const text = t(same ? "phone.chat.stopSent" : "phone.chat.stopGone");
      finish(message, text);
      if (same) {
        cancelAcpTurn(id);
        audit(s, "stopped");
      }
      return text;
    },
  });
}

// ───────────────────────── 手機傳來的操作 ─────────────────────────

/** 回 false：沒有「對話」終端，由呼叫端回一般說明。 */
export function handleChatText(update: TextUpdate, parsed: Exclude<PhoneText, { kind: "status" }>): boolean {
  // 回覆某則訊息時先看那則訊息的終端：即使已經沒有「對話」終端，也要說明為什麼沒有執行。
  const targeted = update.replyTo !== undefined && (parsed.kind === "request" || parsed.kind === "stop");
  if (!targeted && !useSessionStore.getState().sessions.some((s) => s.phoneAccess === "chat")) {
    if (parsed.kind !== "use" && parsed.kind !== "stop") return false;
    say(t("phone.chat.none"));
    return true;
  }
  if (isStale(update.sentAt, Date.now())) {
    // 過期的指令沒有害處，不必說明；需求沒有送出則要讓使用者知道。
    if (parsed.kind === "request") say(t("phone.chat.stale"));
  } else if (parsed.kind === "help") say(t("phone.chat.help"));
  else if (!targeted && !statusNow().operatorConfirmed) sayRefused("operator");
  else if (parsed.kind === "use") {
    if (parsed.pick === undefined) askTarget("switch");
    else if (update.replyTo !== undefined && update.replyTo !== choice?.message.messageId) say(t("phone.chat.oldList"));
    else if (!listed || parsed.pick <= listed.start || parsed.pick > listed.end) say(t("phone.chat.noSuchNumber"));
    else if (update.replyTo === undefined && !sentAfter(update.messageId, listed.message)) say(t("phone.chat.oldList"));
    else if (refusalOf(listed.ids[parsed.pick - 1])) say(pickTarget(parsed.pick - 1));
    else pickTarget(parsed.pick - 1);
  } else route(update, parsed);
  return true;
}

function route(update: TextUpdate, parsed: Extract<PhoneText, { kind: "stop" | "help" | "status" | "request" }>): void {
  // 先攔下可能是其他終端或其他題目的延遲答案，不能用它作答、建立待送清單或送出需求。
  if (parsed.kind === "request" && update.replyTo === undefined) {
    if (needsNotice) return sendClosureNotice();
    // Telegram 的發送時間與本機完成時間來自不同時鐘，判斷依賴兩者同步。
    if (closingQuestions.size || update.sentAt < lastClosedAt || update.messageId <= lastNoticeId) {
      return say(t("phone.chat.questionOver"));
    }
  }
  const owner = update.replyTo === undefined ? undefined : messageOwners.get(update.replyTo);
  if (update.replyTo !== undefined && !owner) return say(t("phone.chat.unknownReply"));
  const refusal = owner && refusalOf(owner.sessionId);
  if (refusal) return parsed.kind === "request" ? sayRefused(refusal) : say(t(`phone.chat.refuse.${refusal}`));
  const to = owner?.sessionId ?? defaultTarget(chatSessions().map(({ id }) => id), target, lastTarget);
  if (parsed.kind !== "request") return to === undefined ? askTarget({ stopSentAt: update.sentAt }) : askStop(to, update.sentAt);

  const pending: Pending = { text: parsed.text, sentAt: update.sentAt, messageId: update.messageId };
  const open = [...questions.values()];
  if (owner) {
    const replied = open.find(({ message }) => message !== undefined && message === owner.message);
    if (replied) return answerByText(replied, pending, true);
    if (owner.message && questionMessages.has(owner.message)) return say(t("phone.chat.questionOver"), owner.sessionId);
    return submitNew(owner.sessionId, pending);
  }
  // 只通知／可操作的提問也可能在索取機密。只有明確回覆才能指定另一個對象。
  const computerIds = new Set([...computerPrompts].map((message) => message.sessionId));
  for (const s of useSessionStore.getState().sessions) {
    if (s.kind !== "acp" && s.phoneAccess && s.agentState === "waiting" && s.pendingPrompt?.kind === "question") {
      computerIds.add(s.id);
    }
  }
  for (const { sessionId } of open) if (!watched.get(sessionId)?.chat) computerIds.add(sessionId);
  if ((computerIds.size || open.some((q) => !q.request)) && open.some((q) => q.request)) {
    return say(t("phone.chat.mixedQuestions"));
  }
  if (computerIds.size) return explainQuestions([...computerIds], to, true);
  // 選好的終端有提問在等時，文字就是答案，不是新的需求。
  const asked = questionForText(open.map(({ sessionId }) => sessionId), to);
  if (typeof asked === "number") return answerByText(open[asked], pending);
  if (asked === "many") {
    const mine = open.filter(({ sessionId }) => to === undefined || sessionId === to);
    return mine.some(({ request }) => request) ? say(t("phone.chat.manyQuestions")) : answerByText(mine[0], pending);
  }
  if (asked === "elsewhere" && to !== undefined) {
    const ids = [...new Set(open.map(({ sessionId }) => sessionId))];
    return explainQuestions(ids, to, !open.some(({ request }) => request));
  }
  if (to === undefined) return askTarget("send", pending);
  lastTarget = to;
  submitNew(to, pending);
}

/** 說明歸選定的終端，回覆這一則即可明確指定新需求。未選定時先引導使用 /use。 */
function explainQuestions(ids: string[], to: string | undefined, computer: boolean): void {
  const titles = ids.map((id) => findSession(id)?.title ?? "");
  const text = questionExplanation(titles, to === undefined ? undefined : findSession(to)?.title, computer, t);
  const message = outbox.open(to ?? "", "note", text);
  mentionedSessions.set(message, ids.filter((id) => mayChat(findSession(id))));
  mentionedPrompts.set(message, ids);
}

/** 新的需求已有明確對象：還在等選擇終端的舊文字不能之後又被送出。 */
function submitNew(id: string, pending: Pending): void {
  if (choice?.pending) {
    closeChoice(t("phone.chat.newList"));
    say(t("phone.chat.pendingCleared"));
  }
  submit(id, pending);
}

/** 不是對話的按鈕時回 undefined。 */
export function pressChat(update: Extract<TelegramUpdate, { kind: "callback" }>): string | undefined {
  const press = parseChoice(update.data);
  if (!press) return;
  const set = buttonSets.get(press.code);
  if (!set || set.message.messageId !== update.messageId ||
      !set.message.shown?.buttons.some(({ data }) => data === update.data) ||
      !set.message.buttons.some(({ data }) => data === update.data)) return t("phone.msg.stale");
  const refusal = set.sessionId === undefined ? null : refusalOf(set.sessionId);
  if (refusal) return t(`phone.chat.refuse.${refusal}`);
  if (set.sessionId === undefined && !statusNow().operatorConfirmed) return t("phone.chat.refuse.operator");
  // 先失效再執行，連按兩次只有一次有效。
  buttonSets.delete(press.code);
  return set.press(press.index);
}

// ───────────────────────── 與電腦端同步 ─────────────────────────

/** 串流時每個 chunk 都會呼叫，相關欄位沒變就立刻返回。 */
function syncView(id: string, downgraded = false): void {
  const entry = watched.get(id);
  const s = findSession(id);
  if (!entry || !s?.phoneAccess || entry.chat !== mayChat(s)) return;
  const { elicitations = [], queued, phase, turnStartedAt } = getAcpView(id);
  const now = [elicitations.length ? elicitations : 0, queued, phase, turnStartedAt];
  if (entry.seen?.every((value, i) => value === now[i])) return;
  entry.seen = now;

  for (const question of [...questions.values()]) {
    if (question.sessionId !== id || elicitations.some((view) => view.id === question.view.id)) continue;
    questions.delete(question.view.id);
    if (!question.message) lastClosedAt = Math.max(lastClosedAt, Date.now());
    closeStep(question, t("phone.msg.handled"));
  }
  for (const view of elicitations) {
    if (questions.has(view.id)) continue;
    const request = entry.chat && answerable(view.request, view.from, s, t) ? view.request : undefined;
    const fields = request?.fields ?? [];
    const question: Question = {
      sessionId: id, view, request, inputs: fields.map(() => undefined), steps: questionSteps(fields),
    };
    questions.set(view.id, question);
    // 降權後只保留攔截狀態，不能把剛收回的提問換成通知再送一次。
    if (!downgraded) askStep(question, s);
  }

  for (const request of [...requests]) {
    // 還沒有訊息：submit 正在送出，稍後自己處理。
    if (request.sessionId !== id || request.state === "running" || !request.message) continue;
    if (queued?.onTurn !== request.onTurn) {
      dropQueued(request, t(phase !== "ready" ? "phone.chat.queueExited" : queued ? "phone.chat.queueReplaced" : "phone.chat.queueRemoved"));
      continue;
    }
    const state = queued.held ? "held" : "queued";
    if (state === request.state) continue;
    request.state = state;
    showRequest(request);
  }

  const stop = stops.get(id);
  if (stop && stop.turn !== turnStartedAt) dropStop(id, t("phone.chat.stopGone"));
}

/** 離開「對話」或 session 已關閉：尚未送達的內容全部丟棄，排隊中的需求也不再送出。 */
function drop(id: string, upgrading = false): void {
  watched.get(id)?.unsubscribe();
  watched.delete(id);
  if (target === id) target = undefined;
  stops.delete(id);
  for (const [key, question] of questions) {
    if (question.sessionId !== id) continue;
    trackClosingQuestion(question.message);
    if (upgrading && question.message) outbox.close(question.message, () => t("phone.chat.newList"));
    questions.delete(key);
  }
  for (const [code, { sessionId }] of buttonSets) if (sessionId === id) buttonSets.delete(code);
  for (const request of requests) {
    if (request.sessionId !== id) continue;
    requests.delete(request);
    if (getAcpView(id).queued?.onTurn === request.onTurn) clearAcpQueue(id);
  }
  if (!upgrading) outbox.withdraw(id, ["chat", "note", "question"]);
}

/** session 或連線狀態改變時呼叫，要在 bridge 處理提示之前。 */
export function syncChats(): void {
  outbox.discardRevokedNotes();
  // 非同步 ACP 提問不會進入 waiting；即使只有通知權限，也要跟到提問結束。
  const sessions = useSessionStore.getState().sessions.filter((s) => s.kind === "acp" && s.phoneAccess && statusNow().paired);
  const modes = new Map(sessions.map((s) => [s.id, mayChat(s)]));
  const downgraded = new Set<string>();
  for (const [id, entry] of watched) {
    if (modes.get(id) === entry.chat) continue;
    if (entry.chat && modes.get(id) === false) downgraded.add(id);
    drop(id, modes.get(id) === true);
  }
  for (const [id, chat] of modes) {
    if (watched.has(id)) continue;
    watched.set(id, {
      chat,
      unsubscribe: subscribeAcp(id, () => {
        // 手機端的錯誤不能影響 ACP 回合。
        try {
          syncView(id);
        } catch (e) {
          console.error("[helm] phone chat update failed:", e);
        }
      }),
    });
    syncView(id, downgraded.has(id));
  }
  // 清單上的終端變了：編號與名稱都不能再用，等著選擇的文字也不送出。
  const idsNow = chatSessions().map(({ id }) => id);
  if (!listed || (listed.ids.length === idsNow.length && listed.ids.every((id) => idsNow.includes(id)))) return;
  listed = undefined;
  if (closeChoice(t("phone.chat.listChanged"))?.pending) say(t("phone.chat.pendingDropped"));
}

/** 換了配對對象：舊的 message ID、代碼與選擇都不能沿用。 */
export function resetChats(): void {
  for (const id of [...watched.keys()]) drop(id);
  buttonSets.clear();
  messageOwners.clear();
  computerPrompts.clear();
  closingQuestions.clear();
  lastClosedAt = lastNoticeId = 0;
  needsNotice = false;
  fullCodes.length = 0;
  choice = undefined;
  target = lastTarget = undefined;
  listed = undefined;
}

export function startChatBridge(): void {
  // 開啟自動核准後，還沒送出的手機需求不能再送，否則等於免審批執行。
  useAcpAutoApprove.subscribe(() => {
    for (const request of [...requests]) {
      if (request.state !== "running" && isAcpAutoApprove(request.sessionId)) dropQueued(request, t("phone.chat.refuse.autoApprove"));
    }
  });
}
