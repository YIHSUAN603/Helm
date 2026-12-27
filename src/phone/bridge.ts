// 手機操作（docs/mobile-chat-design.md）：把開啟手機權限的 session 的事件送到 Telegram，
// 並執行「核准一次／拒絕」。判斷都在純函式（authorize / message / operations），這裡
// 只負責接上 store、畫面與傳輸。
//
// 狀態只在記憶體：重啟後舊按鈕的代碼都不存在，自然全部失效。
import { acpPermissionRequest } from "../acp/runtime";
import { deriveApprovalDialog, promptDialogKey } from "../agents/engine";
import type { HookOperation } from "../agents/hookEvents";
import { getProfile } from "../agents/registry";
import type { PromptKind } from "../agents/types";
import { respondApproval } from "../commands/actions";
import { onCtlRuntimeChange, promptSeqOf, startCtlRuntime, stateBookOf } from "../ctl/runtime";
import { currentPrompt } from "../ctl/sessionView";
import { t } from "../i18n";
import {
  listenTelegramUpdate, telegramAnswer, telegramEdit, telegramSend, type TelegramUpdate,
} from "../ipc/telegram";
import { onAlert } from "../store/alertRoute";
import type { NotifyKind } from "../store/notificationCenter";
import { useNotificationsStore } from "../store/notifications";
import { onPromptScreenWritten, readPromptScreen } from "../store/promptNotifications";
import { getEndedAgent } from "../store/scanState";
import { useSessionStore, type Session } from "../store/sessions";
import { stateLabelKey } from "../store/stateElapsed";
import { allowsOperate } from "./access";
import {
  continuesPrompt, isTerminalReply, justPaired, parsePress, refusePress, sameApproval, textReply,
  type ApprovalIdentity, type Offer, type PromptTrace,
} from "./authorize";
import {
  approvalButtons, canShowInFull, eventMessage, promptMessage, statusMessage, type PhoneSession,
} from "./message";
import {
  clearOperations, forgetOperation, matchOperation, operationMatchesDialog, operationSessions, pendingOperations,
  renderOperation,
} from "./operations";
import { Outbox, type OutMessage } from "./outbox";
import { usePhoneStatus } from "./status";

/** 等對話框畫完再送：hook 與 OSC 會早於選單，立刻送會先收到一則沒有按鈕的訊息。 */
const SETTLE_MS = 500;
/** 同一次完成可能由 hook、OSC 7501 與 OSC 9 各回報一次。 */
const EVENT_REPEAT_MS = 10_000;

interface PromptRecord {
  /** 標題等資訊固定用建立當下的值，agent 改標題時不必一直修改訊息。 */
  session: PhoneSession;
  kind: PromptKind;
  body: string;
  trace: PromptTrace;
  timer?: ReturnType<typeof setTimeout>;
  message?: OutMessage;
  code?: string;
  offerKey?: string;
  /** 手機的回應正在寫入：結束文字要等結果才知道。 */
  sending?: boolean;
}

/** 結束一則提示，或回覆按鈕點擊的文字。 */
type Outcome = "phone.msg.handled" | "phone.msg.sentApprove" | "phone.msg.sentReject" | "phone.msg.answerOnComputer";

interface PromptView {
  kind: PromptKind;
  text: string;
  identity: ApprovalIdentity;
  /** 畫面上的對話框，只用來判斷是不是同一個提示。 */
  screenKey?: string;
  /** 已確認屬於這個審批的完整操作內容。 */
  content?: string;
  approve: boolean;
  reject: boolean;
  optionIds?: Offer["optionIds"];
}

/** 這個對話框已經有人回答：在電腦上按過鍵，或它的工具已執行完成。 */
interface LocalInput {
  /** 沒有值代表當時讀不到畫面，不知道是哪一個對話框。 */
  key?: string;
  /** 當時 session 是否已經是 waiting。 */
  waiting: boolean;
}

const prompts = new Map<string, PromptRecord>();
const offers = new Map<string, Offer>();
/** 上次處理過的 session 物件；參照沒變就不必重算。 */
const seen = new Map<string, Session>();
const lastEvents = new Map<string, { kind: NotifyKind; text?: string; seq: number; at: number }>();
const localInputs = new Map<string, LocalInput>();
let started = false;

const statusNow = () => usePhoneStatus.getState().status;

const outbox = new Outbox({
  online: () => statusNow().phase === "online" && statusNow().paired !== null,
  send: (text, buttons) => telegramSend(statusNow().paired!.id, text, buttons),
  edit: (id, text, buttons) => telegramEdit(statusNow().paired!.id, id, text, buttons),
});

function findSession(id: string): Session | undefined {
  return useSessionStore.getState().sessions.find((s) => s.id === id);
}

/** 行程已結束，或 agent 明確回報結束、畫面上只剩殘留的對話框。 */
function agentGone(s: Session): boolean {
  return s.status === "exited" || (s.kind !== "acp" && s.agentId !== null && getEndedAgent(s.id) === s.agentId);
}

function screenKeyOf(s: Session, screen: string | undefined): string | undefined {
  return screen === undefined ? undefined : promptDialogKey(getProfile(s.agentId), screen);
}

/**
 * 使用者按過鍵之後，畫面要等 TUI 重繪才會變，這段時間不能再提供按鈕。直到 session 離開
 * waiting，或原本的對話框確實不見了才解除。
 */
function settleLocalInput(s: Session): void {
  const input = localInputs.get(s.id);
  if (!input || s.agentState === "waiting") return;
  const screen = readPromptScreen(s.id);
  const shown = screenKeyOf(s, screen);
  // agentState 是 undefined 時可能只是 Helm 送出回應時先清掉，要以畫面為準。
  if ((input.waiting && s.agentState !== undefined) ||
      (screen !== undefined && (input.key === undefined ? shown === undefined : shown !== input.key))) {
    localInputs.delete(s.id);
  }
}

/** 使用者已在電腦上回答目前的對話框（或讀不到畫面，無法排除）。 */
function answeredLocally(id: string, screenKey: string | undefined): boolean {
  const input = localInputs.get(id);
  return input !== undefined && (input.key === undefined || input.key === screenKey);
}

/** 此刻的提示與它的完整內容。每次都重新讀畫面，不使用先前的結果。 */
function readPrompt(s: Session): PromptView | undefined {
  const prompt = currentPrompt(s);
  if (!prompt || agentGone(s)) return;
  const base = { promptSeq: promptSeqOf(s.id), agentId: s.agentId };
  const view = { ...prompt, approve: false, reject: false };
  if (s.kind === "acp") {
    const request = prompt.kind === "approval" ? acpPermissionRequest(s.id) : undefined;
    if (!request) return { ...view, identity: base };
    const tool = [request.title, request.from].filter(Boolean).join(" · ").replace(/\s+/g, " ");
    const { plan, approve, reject } = request.offer;
    return {
      ...view,
      kind: plan ? "plan" : view.kind,
      identity: { ...base, promptId: request.promptId },
      content: request.complete ? renderOperation({ tool, input: request.rawInput }) : undefined,
      approve: approve !== undefined,
      reject: reject !== undefined,
      optionIds: { approve, reject },
    };
  }
  const screen = readPromptScreen(s.id);
  const screenKey = screenKeyOf(s, screen);
  if (prompt.kind !== "approval") return { ...view, screenKey, identity: base };
  const dialog = screen === undefined ? undefined : deriveApprovalDialog(getProfile(s.agentId), screen);
  const operation = dialog && matchOperation(pendingOperations(s.id), dialog, s.agentId);
  const operable = operation !== undefined && s.agentRunning === true && !answeredLocally(s.id, screenKey);
  return {
    ...view,
    screenKey,
    identity: { ...base, dialogKey: dialog?.key, operationKey: operation?.key, invocation: operation?.invocation },
    content: operation && renderOperation(operation, dialog?.note),
    approve: operable,
    reject: operable,
  };
}

function mayOperate(s: Session | undefined): boolean {
  return allowsOperate(s?.phoneAccess) && statusNow().operatorConfirmed;
}

function revoke(record: PromptRecord): void {
  if (record.code) offers.delete(record.code);
  record.code = undefined;
  record.offerKey = undefined;
}

function closePrompt(id: string, record: PromptRecord): void {
  clearTimeout(record.timer);
  revoke(record);
  prompts.delete(id);
  if (!record.sending) finishMessage(record, "phone.msg.handled");
}

function finishMessage({ message, kind, session }: PromptRecord, outcome: Outcome): void {
  if (message) outbox.close(message, (body) => promptMessage(kind, body, session, t, t(outcome)));
}

/** 權限關閉或 session 已關閉：代碼失效，尚未送達的內容全部丟棄。 */
function withdrawSession(id: string): void {
  const record = prompts.get(id);
  if (record) {
    clearTimeout(record.timer);
    revoke(record);
    prompts.delete(id);
  }
  outbox.withdraw(id);
}

function publish(s: Session, record: PromptRecord, view: PromptView): void {
  record.body = view.content ?? view.text;
  const offered = mayOperate(s) && (view.approve || view.reject) &&
    view.content !== undefined && canShowInFull(view.content, record.session, t);
  const offerKey = offered ? JSON.stringify([view.identity, view.approve, view.reject]) : undefined;
  if (record.offerKey !== offerKey) {
    revoke(record);
    if (offered) {
      const code = crypto.randomUUID().replace(/-/g, "");
      offers.set(code, { sessionId: s.id, identity: view.identity, approve: view.approve, reject: view.reject, optionIds: view.optionIds });
      record.code = code;
      record.offerKey = offerKey;
    }
  }
  const note = offered ? undefined : t(
    view.kind !== "approval" || answeredLocally(s.id, view.screenKey) ? "phone.msg.answerOnComputer"
      : mayOperate(s) ? "phone.msg.incomplete" : "phone.msg.notifyOnly");
  const text = promptMessage(view.kind, record.body, record.session, t, note);
  const buttons = record.code ? approvalButtons(record.code, view, t) : [];
  if (record.message) outbox.update(record.message, text, buttons, record.body);
  else {
    record.message = outbox.open(s.id, "prompt", text, buttons, record.body,
      eventMessage(view.kind, record.session, t, t("phone.msg.accessRemoved")));
  }
}

function syncSession(id: string, immediate = false): void {
  const s = findSession(id);
  let record = prompts.get(id);
  if (s) settleLocalInput(s);
  const over = !s || s.agentState !== "waiting" || agentGone(s);
  if (over) clearOperations(id);
  // 先看權限：關閉後連結束文字都不能帶出還沒送達的內容。
  if (!s?.phoneAccess) {
    withdrawSession(id);
    return;
  }
  if (over) {
    if (record) closePrompt(id, record);
    return;
  }
  if (record && !mayOperate(s)) revoke(record);
  const view = readPrompt(s);
  // 只有標題說在等待時還沒有提示文字，等通知或畫面補上；xterm 還在處理輸出時，之後一定
  // 會再掃描。先不修改訊息，但尚未送達的內容可能已經過期，也不能送。
  if (!view || (record?.message && s.kind !== "acp" && readPromptScreen(id) === undefined)) {
    if (record?.message) outbox.hold(record.message);
    if (record && view?.identity.promptSeq !== record.trace.promptSeq) revoke(record);
    return;
  }

  const trace: PromptTrace = {
    kind: view.kind, text: view.text, promptSeq: view.identity.promptSeq,
    promptId: view.identity.promptId, invocation: view.identity.invocation, dialogKey: view.screenKey,
  };
  if (record && !continuesPrompt(record.trace, trace)) {
    if (record.message) {
      closePrompt(id, record);
      record = undefined;
    } else {
      // 還沒送出，直接改成最新的提示。
      record.kind = view.kind;
      record.trace = trace;
    }
  }
  if (!record) {
    const opened: PromptRecord = {
      session: { title: s.title, cwd: s.cwd, agentLabel: s.agentLabel }, kind: view.kind, body: view.text, trace,
    };
    record = opened;
    prompts.set(id, opened);
    if (!immediate) {
      opened.timer = setTimeout(() => {
        // 先清掉：這時可能還讀不到提示，之後的掃描才能接著送出。
        opened.timer = undefined;
        refreshPhonePrompt(id, true);
      }, SETTLE_MS);
      return;
    }
  } else {
    record.trace = {
      ...trace,
      invocation: trace.invocation ?? record.trace.invocation,
      dialogKey: trace.dialogKey ?? record.trace.dialogKey,
    };
  }
  if (record.timer !== undefined) {
    if (!immediate) return;
    clearTimeout(record.timer);
    record.timer = undefined;
  }
  publish(s, record, view);
}

/** 畫面重繪或 hook 內容送達後重新判斷；丟出的例外不能影響掃描。 */
export function refreshPhonePrompt(id: string, immediate = false): void {
  if (!started || (!prompts.has(id) && !localInputs.has(id) && !findSession(id)?.phoneAccess)) return;
  try {
    syncSession(id, immediate);
  } catch (e) {
    console.error("[helm] phone prompt update failed:", e);
  }
}

function syncAll(force = false): void {
  const { sessions } = useSessionStore.getState();
  const alive = new Map(sessions.map((s) => [s.id, s]));
  for (const id of operationSessions()) {
    const s = alive.get(id);
    if (s?.agentState !== "waiting" || agentGone(s)) clearOperations(id);
  }
  for (const id of new Set([...seen.keys(), ...prompts.keys()])) {
    if (alive.get(id)?.phoneAccess) continue;
    seen.delete(id);
    lastEvents.delete(id);
    withdrawSession(id);
  }
  // 沒開手機權限的 session 也要解除，否則之後才開啟時會擋到新的審批。
  for (const id of [...localInputs.keys()]) {
    const s = alive.get(id);
    if (s) settleLocalInput(s);
    else localInputs.delete(id);
  }
  for (const s of sessions) {
    if (!s.phoneAccess) continue;
    const previous = seen.get(s.id);
    if (previous === s && !force) continue;
    seen.set(s.id, s);
    // 等待中才開啟權限：提示早就在畫面上，立即補送。
    refreshPhonePrompt(s.id, previous === undefined);
  }
}

/**
 * 有人（或腳本）寫入 PTY：同步讓按鈕失效。電腦先回答時，TUI 重繪之前的畫面、操作與序號
 * 都還相符，手機的按鍵會落到下一個對話框。沒開手機權限時也要記，使用者可能接著就開啟。
 */
function handlePtyWrite(id: string, data: string): void {
  if (isTerminalReply(data)) return;
  const s = findSession(id);
  if (!s || s.kind === "acp") return;
  const waiting = s.agentState === "waiting";
  const record = prompts.get(id);
  if (record) revoke(record);
  if (!waiting && !s.agentRunning && pendingOperations(id).length === 0) return;
  const screen = readPromptScreen(id);
  const key = screenKeyOf(s, screen);
  // 沒在等待，畫面上也沒有對話框：一般輸入。
  if (!waiting && screen !== undefined && key === undefined) return;
  localInputs.set(id, { key, waiting });
  if (record?.message) {
    outbox.dropButtons(record.message,
      promptMessage(record.kind, record.body, record.session, t, t("phone.msg.answerOnComputer")));
  }
}

/**
 * 工具執行完成。它的對話框已經有人回答，按鈕立刻失效；畫面可能還沒重繪，內容相同的
 * 下一次呼叫不能沿用這個畫面，所以和本機輸入一樣擋到狀態或對話框改變。
 */
export function completePhoneOperation(id: string, operation: HookOperation): void {
  try {
    completeOperation(id, operation);
  } catch (e) {
    console.error("[helm] phone prompt update failed:", e);
  }
}

function completeOperation(id: string, operation: HookOperation): void {
  const removed = forgetOperation(id, operation);
  const s = findSession(id);
  if (removed.length === 0 || !s) return;
  const record = prompts.get(id);
  const offer = record?.code ? offers.get(record.code) : undefined;
  if (record && removed.some(({ invocation }) => invocation === offer?.identity.invocation)) revoke(record);
  if (s.agentState !== "waiting") return;
  const screen = readPromptScreen(id);
  const dialog = screen === undefined ? undefined : deriveApprovalDialog(getProfile(s.agentId), screen);
  const remaining = pendingOperations(id);
  // 讀不到畫面時，只有還留著內容相同的呼叫才需要擋，不影響其他操作。
  const displayed = removed.some((item) => dialog ? operationMatchesDialog(item, dialog)
    : screen === undefined && remaining.some(({ key }) => key === item.key));
  if (displayed) localInputs.set(id, { key: screenKeyOf(s, screen), waiting: true });
  refreshPhonePrompt(id);
}

function handleAlert(sess: Session, kind: NotifyKind, text: string | undefined): void {
  const s = findSession(sess.id);
  if (!s?.phoneAccess) return;
  // 非同步提問不會讓 session 進入 waiting，也走這裡；只有它要附上內容。
  const question = kind === "question" ? text : undefined;
  const { seq } = stateBookOf(s.id);
  const last = lastEvents.get(s.id);
  const at = Date.now();
  if (last?.kind === kind && last.text === question && last.seq === seq && at - last.at < EVENT_REPEAT_MS) return;
  lastEvents.set(s.id, { kind, text: question, seq, at });
  outbox.open(s.id, "event", question
    ? promptMessage(kind, question, s, t, t("phone.msg.answerOnComputer"))
    : eventMessage(kind, s, t));
}

/** 檢查到發起寫入都是同步的；只有「是否真的寫入」要等結果。回傳要顯示在手機上的文字。 */
async function handlePress(update: Extract<TelegramUpdate, { kind: "callback" }>): Promise<Outcome | "phone.msg.stale"> {
  const press = parsePress(update.data);
  const offer = press && offers.get(press.code);
  const session = offer && findSession(offer.sessionId);
  const record = offer && prompts.get(offer.sessionId);
  if (!press) return "phone.msg.stale";
  const current = (id: string) => {
    const live = findSession(id);
    return live && readPrompt(live)?.identity;
  };
  const refusal = refusePress({
    offer, session, action: press.action, messageId: update.messageId,
    offerMessageId: record?.message?.messageId,
    operatorConfirmed: statusNow().operatorConfirmed,
    current: () => offer && current(offer.sessionId),
  });
  if (refusal || !offer || !session || !record) {
    if (refusal === "changed" && offer) refreshPhonePrompt(offer.sessionId);
    return "phone.msg.stale";
  }
  // 先讓代碼失效，連按兩次只會執行一次。
  revoke(record);
  const approve = press.action === "approve";
  record.sending = true;
  let onWritten = (_ok: boolean): void => {};
  const written = new Promise<boolean>((resolve) => { onWritten = resolve; });
  const sent = respondApproval(session.id, session.agentId, approve, undefined, {
    promptId: offer.identity.promptId,
    optionId: offer.optionIds?.[press.action],
    stillValid: () => mayOperate(findSession(session.id)) && sameApproval(offer.identity, current(session.id)),
    onWritten,
  });
  if (!sent) {
    record.sending = false;
    refreshPhonePrompt(session.id);
    return "phone.msg.stale";
  }
  const ok = await written;
  const outcome: Outcome = !ok ? "phone.msg.answerOnComputer" : approve ? "phone.msg.sentApprove" : "phone.msg.sentReject";
  if (prompts.get(session.id) === record) prompts.delete(session.id);
  finishMessage(record, outcome);
  if (!ok) return outcome;
  // 稽核紀錄不含指令內容，也不發桌面通知。
  useNotificationsStore.getState().push({
    kind: "phone", sessionId: session.id, sessionTitle: session.title,
    text: t(approve ? "phone.audit.approved" : "phone.audit.rejected", { title: session.title }),
  });
  return outcome;
}

function handleUpdate(update: TelegramUpdate): void {
  const peer = statusNow().paired;
  if (!peer) return;
  if (update.kind === "callback") {
    void handlePress(update).catch((e) => {
      console.error("[helm] phone action failed:", e);
      return "phone.msg.stale" as const;
    }).then((text) => telegramAnswer(peer.id, update.callbackId, t(text))).catch(() => {});
    return;
  }
  const reply = textReply(update.text, update.sentAt, Date.now());
  if (!reply) return;
  const text = reply === "commands" ? t("phone.msg.commands") : statusMessage(
    useSessionStore.getState().sessions.filter((s) => s.phoneAccess)
      .map((s) => ({ title: s.title, state: t(stateLabelKey(s)) })), t);
  telegramSend(peer.id, text).catch(() => {});
}

/** 冪等。沒有 Tauri（純瀏覽器）時收不到連線狀態，不會送出任何東西。 */
export function startPhoneBridge(): void {
  if (started) return;
  started = true;
  startCtlRuntime();
  onCtlRuntimeChange(() => syncAll());
  onAlert(handleAlert);
  onPromptScreenWritten((id, data) => {
    try {
      handlePtyWrite(id, data);
    } catch (e) {
      console.error("[helm] phone prompt update failed:", e);
    }
  });
  usePhoneStatus.subscribe(({ status }, { status: previous }) => {
    if (status === previous) return;
    if (status.paired?.id !== previous.paired?.id) {
      // 換了聊天對象：舊的 message ID 與代碼都不能沿用，權限已由 status.ts 在發布狀態前撤銷。
      for (const record of prompts.values()) clearTimeout(record.timer);
      prompts.clear();
      offers.clear();
      seen.clear();
      outbox.reset();
      if (justPaired(previous, status)) outbox.open("", "event", t("phone.msg.connected"));
    }
    syncAll(true);
    if (status.phase === "online" && previous.phase !== "online") outbox.flush();
  });
  listenTelegramUpdate(handleUpdate).catch(() => {});
  syncAll();
}
