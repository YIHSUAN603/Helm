// 送往 Telegram 的訊息：每則記錄「想要的內容」與「手機上目前的內容」，全部訊息一次只跑
// 一個請求，完成後再比對一次。提示在送出途中改變時，message ID 回來後會補上修改，按鈕
// 不會留在手機上；離線時只更新想要的內容，所以恢復後只送最新的一版。
// 傳輸由外部傳入，node 測試可直接載入。
import type { TelegramButton } from "../ipc/telegram.ts";

export interface Transport {
  online: () => boolean;
  send: (text: string, buttons: TelegramButton[]) => Promise<number>;
  edit: (messageId: number, text: string, buttons: TelegramButton[]) => Promise<void>;
  /** 每一則新訊息送出前的最後檢查；false 就丟棄。 */
  allowed?: (message: OutMessage) => boolean;
  /** 第一次送達、有了 message ID。 */
  sent?: (message: OutMessage) => void;
}

/**
 * prompt／event：每個 session 只補送最新的一則。question（非同步提問）、chat（可修改的
 * 對話訊息）與 note（送出就結束）每一則都不同，不會互相取代。
 */
export type OutKind = "prompt" | "event" | "question" | "chat" | "note";

export interface OutMessage {
  readonly sessionId: string;
  readonly kind: OutKind;
  text: string;
  buttons: TelegramButton[];
  /** 權限關閉時用來取代內容的文字；不能含有操作或提示內容。 */
  readonly withdrawn: string;
  /** text 裡的操作或提示內容，不含標題與說明。 */
  body: string;
  /** 已確認送達手機的 body。 */
  shownBody: string;
  /** 提示結束後的文字，只能用已送達的 body 組成。 */
  finish?: (shownBody: string) => string;
  messageId?: number;
  /** 手機上目前的內容。 */
  shown?: Pick<OutMessage, "text" | "buttons">;
  busy: boolean;
  /** 內容可能已經過期，下一次 update／close／withdraw 之前都不送。 */
  held: boolean;
  /** 暫停中仍要移除手機上的按鈕；文字維持已送達的那一版。 */
  stripped: boolean;
  /** 對話結果已確定：權限關閉時，已送達的文字可以留在手機上。 */
  settled: boolean;
  /** 內容不會再變；送達後就不必再追蹤。 */
  final: boolean;
  /** 送出途中就已經過期：這次失敗就不再補送。 */
  abandoned: boolean;
  failures: number;
  /** 新訊息可能送達但回應遺失。重試拿到的 ID 只能編輯新副本，不能消除此紀錄。 */
  uncertainSend?: boolean;
  /** 只有最後一版確定送達才會是 true。 */
  confirmed?: boolean;
  onFinished?: () => void;
  /** 最後的內容已送達，或確定送不出去的時間；在這之前手機上可能還是舊的內容。 */
  doneAt?: number;
  /** 上次失敗，等重試時間或下一次改變才再送。 */
  retryTimer?: ReturnType<typeof setTimeout>;
}

interface Delivery {
  message: OutMessage;
  wanted: Pick<OutMessage, "text" | "buttons">;
  body: string;
}

/** 重試也不會成功的錯誤（見 TelegramErrorCode）。 */
const PERMANENT = new Set(["rejected", "not_paired", "unauthorized", "invalid_token"]);
const FAST_RETRIES = 4;

const contentOf = ({ text, buttons }: Pick<OutMessage, "text" | "buttons">) => JSON.stringify([text, buttons]);

export class Outbox {
  private readonly messages = new Set<OutMessage>();
  private readonly transport: Transport;
  private readonly retryMs: number;
  private running = false;
  /** reset 後遞增；舊的請求回來時據此忽略。 */
  private epoch = 0;

  constructor(transport: Transport, retryMs = 5_000) {
    this.transport = transport;
    this.retryMs = retryMs;
  }

  /** 還沒送出的同類訊息會被取代：等待與其他事件各只保留最新一則。 */
  open(sessionId: string, kind: OutKind, text: string, buttons: TelegramButton[] = [], body = "", withdrawn = text): OutMessage {
    if (kind === "prompt" || kind === "event") this.discard(sessionId, kind);
    const message: OutMessage = {
      sessionId, kind, text, buttons, body, shownBody: "", withdrawn, busy: false, held: false, stripped: false, settled: false, final: kind === "event" || kind === "note", abandoned: false, failures: 0,
    };
    this.messages.add(message);
    this.pump(message);
    return message;
  }

  update(message: OutMessage, text: string, buttons: TelegramButton[], body = message.body): void {
    if (message.final) return;
    message.held = false;
    message.stripped = false;
    message.text = text;
    message.body = body;
    message.buttons = buttons;
    this.pump(message);
  }

  /** 對話結果：換成最後的文字；沒有按鈕就不會再變。 */
  settle(message: OutMessage, text: string, buttons: TelegramButton[] = []): void {
    if (message.final) return;
    message.settled = true;
    this.update(message, text, buttons, text);
    message.final = buttons.length === 0;
  }

  /** 移除按鈕並換成 text；暫停中的訊息維持暫停，只移除手機上已有的按鈕。 */
  dropButtons(message: OutMessage, text: string): void {
    if (!message.held) {
      this.update(message, text, []);
      return;
    }
    message.buttons = [];
    message.stripped = true;
    this.pump(message);
  }

  /** 暫時無法確認內容是否仍然有效：先不送，包括重連時的補送。 */
  hold(message: OutMessage): void {
    if (!message.final) message.held = true;
  }

  /**
   * 提示結束：移除按鈕並換成最後的文字；還沒送出的直接丟掉。結束前還沒送達的內容不再
   * 補送，所以文字等到真的要送時才以已送達的 body 組成。
   */
  close(message: OutMessage, finish: (shownBody: string) => string): void {
    if (message.final) return;
    message.final = true;
    message.held = false;
    message.finish = finish;
    message.buttons = [];
    message.abandoned = true;
    if (message.messageId === undefined && !message.busy) this.finished(message);
    else this.pump(message);
  }

  /**
   * 權限關閉：不再送出任何還沒送達的內容，包括等著重連的修改與結束文字。手機上已有的
   * 提示改成不含內容的文字並移除按鈕。`kinds`：只收回對話訊息時使用。
   */
  withdraw(sessionId: string, kinds: readonly OutKind[] = ["event", "prompt", "question", "chat", "note"]): void {
    for (const kind of kinds) this.discard(sessionId, kind);
    for (const message of this.messages) {
      if (message.sessionId !== sessionId || !kinds.includes(message.kind)) continue;
      if (message.kind !== "prompt" && message.kind !== "question" && message.kind !== "chat") continue;
      message.final = true;
      message.held = false;
      message.finish = undefined;
      const delivered = message.settled && message.shown?.text === message.text;
      if (!delivered) message.text = message.withdrawn;
      message.buttons = [];
      this.pump(message);
    }
  }

  /** 丟掉還沒送出的訊息；送出途中的無法收回。 */
  private discard(sessionId: string, kind: OutKind): void {
    for (const message of this.messages) {
      if (message.sessionId !== sessionId || message.kind !== kind || message.messageId !== undefined) continue;
      if (message.busy) message.abandoned = true;
      else this.finished(message);
    }
  }

  /** 說明可能提及其他終端。撤權當下即取消，不能等到重試時才看是否已重新授權。 */
  discardRevokedNotes(): void {
    for (const message of this.messages) {
      if (message.kind !== "note" || message.messageId !== undefined || this.transport.allowed?.(message) !== false) continue;
      if (message.busy) message.abandoned = true;
      else this.finished(message);
    }
  }

  /** 恢復連線。 */
  flush(): void {
    for (const message of [...this.messages]) {
      message.failures = 0;
      this.pump(message);
    }
  }

  /** 換了配對對象或中斷連線：舊的 message ID 都不再有效。 */
  reset(): void {
    for (const message of this.messages) clearTimeout(message.retryTimer);
    this.messages.clear();
    this.epoch += 1;
    this.running = false;
  }

  private pump(message: OutMessage): void {
    clearTimeout(message.retryTimer);
    message.retryTimer = undefined;
    void this.run();
  }

  /**
   * 全部訊息一次只跑一個請求，等送達後才挑下一則。交給 Rust 的就收不回來，所以每一則都要到
   * 真正要送的那一刻才決定內容，途中收回的權限對後面的訊息（例如全文的其他分段）才有效。
   */
  private async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const { epoch } = this;
    try {
      let next: Delivery | undefined;
      // reset 之後由新的迴圈接手，這一個不再挑下一則。
      while (epoch === this.epoch && (next = this.next())) await this.deliver(next, epoch);
    } finally {
      if (epoch === this.epoch) this.running = false;
    }
  }

  /** 下一則內容和手機上不同的訊息。 */
  private next(): Delivery | undefined {
    // 結束回呼可能排入新通知，同一輪也要看得到。
    for (const message of this.messages) {
      if (!this.transport.online()) return;
      const { held, shown } = message;
      if (message.retryTimer !== undefined || (held && !(message.stripped && shown))) continue;
      if (message.messageId === undefined && this.transport.allowed?.(message) === false) {
        this.finished(message);
        continue;
      }
      if (message.finish) message.text = message.finish(message.shownBody);
      // 結束文字只含已送達的 body，送出後不能把還沒送達的那一版當成已送達。
      const body = message.final || held ? message.shownBody : message.body;
      const wanted = { text: held && shown ? shown.text : message.text, buttons: held ? [] : message.buttons };
      if (!shown || contentOf(shown) !== contentOf(wanted)) return { message, wanted, body };
      if (message.final) this.finished(message, true);
    }
  }

  private finished(message: OutMessage, confirmed = false): void {
    clearTimeout(message.retryTimer);
    message.retryTimer = undefined;
    message.doneAt = Date.now();
    message.confirmed = confirmed;
    this.messages.delete(message);
    const notify = message.onFinished;
    message.onFinished = undefined;
    notify?.();
  }

  private async deliver({ message, wanted, body }: Delivery, epoch: number): Promise<void> {
    message.busy = true;
    try {
      if (message.messageId === undefined) {
        const id = await this.transport.send(wanted.text, wanted.buttons);
        // reset 之後才回來的 ID 屬於先前的聊天，不能留下任何紀錄。
        if (epoch !== this.epoch) return;
        message.messageId = id;
        this.transport.sent?.(message);
      } else {
        await this.transport.edit(message.messageId, wanted.text, wanted.buttons);
      }
      message.shown = wanted;
      message.shownBody = body;
      message.failures = 0;
    } catch (error) {
      if (epoch === this.epoch) this.failed(message, error);
    } finally {
      message.busy = false;
    }
  }

  private failed(message: OutMessage, error: unknown): void {
    const permanent = PERMANENT.has(String(error));
    if (message.messageId === undefined && !permanent) message.uncertainSend = true;
    if ((message.abandoned && message.messageId === undefined) || permanent) {
      this.finished(message);
      return;
    }
    // 限流時連線可能一直在線。前四次照常重試，之後逐次加倍到一分鐘，仍由佇列重新檢查權限。
    const backoff = Math.min(4, Math.max(0, ++message.failures - FAST_RETRIES));
    const delay = Math.min(60_000, this.retryMs * 2 ** backoff);
    message.retryTimer = setTimeout(() => this.pump(message), delay);
  }
}
