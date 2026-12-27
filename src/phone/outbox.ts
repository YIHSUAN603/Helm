// 送往 Telegram 的訊息：每則記錄「想要的內容」與「手機上目前的內容」，一次只跑一個
// 請求，完成後再比對一次。提示在送出途中改變時，message ID 回來後會補上修改，按鈕
// 不會留在手機上；離線時只更新想要的內容，所以恢復後只送最新的一版。
// 傳輸由外部傳入，node 測試可直接載入。
import type { TelegramButton } from "../ipc/telegram.ts";

export interface Transport {
  online: () => boolean;
  send: (text: string, buttons: TelegramButton[]) => Promise<number>;
  edit: (messageId: number, text: string, buttons: TelegramButton[]) => Promise<void>;
}

export type OutKind = "prompt" | "event";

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
  /** 內容不會再變；送達後就不必再追蹤。 */
  final: boolean;
  /** 送出途中就已經過期：這次失敗就不再補送。 */
  abandoned: boolean;
  failures: number;
}

/** 重試也不會成功的錯誤（見 TelegramErrorCode）。 */
const PERMANENT = new Set(["rejected", "not_paired", "unauthorized", "invalid_token"]);
const MAX_FAILURES = 4;

const contentOf = ({ text, buttons }: Pick<OutMessage, "text" | "buttons">) => JSON.stringify([text, buttons]);

export class Outbox {
  private readonly messages = new Set<OutMessage>();
  private readonly transport: Transport;
  private readonly retryMs: number;

  constructor(transport: Transport, retryMs = 5_000) {
    this.transport = transport;
    this.retryMs = retryMs;
  }

  /** 還沒送出的同類訊息會被取代：等待與其他事件各只保留最新一則。 */
  open(sessionId: string, kind: OutKind, text: string, buttons: TelegramButton[] = [], body = "", withdrawn = text): OutMessage {
    this.discard(sessionId, kind);
    const message: OutMessage = {
      sessionId, kind, text, buttons, body, shownBody: "", withdrawn, busy: false, held: false, stripped: false, final: kind === "event", abandoned: false, failures: 0,
    };
    this.messages.add(message);
    void this.pump(message);
    return message;
  }

  update(message: OutMessage, text: string, buttons: TelegramButton[], body = message.body): void {
    if (message.final) return;
    message.held = false;
    message.stripped = false;
    message.text = text;
    message.body = body;
    message.buttons = buttons;
    void this.pump(message);
  }

  /** 移除按鈕並換成 text；暫停中的訊息維持暫停，只移除手機上已有的按鈕。 */
  dropButtons(message: OutMessage, text: string): void {
    if (!message.held) {
      this.update(message, text, []);
      return;
    }
    message.buttons = [];
    message.stripped = true;
    void this.pump(message);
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
    if (message.messageId === undefined && !message.busy) this.messages.delete(message);
    else void this.pump(message);
  }

  /**
   * 權限關閉：不再送出任何還沒送達的內容，包括等著重連的修改與結束文字。手機上已有的
   * 提示改成不含內容的文字並移除按鈕。
   */
  withdraw(sessionId: string): void {
    this.discard(sessionId, "event");
    this.discard(sessionId, "prompt");
    for (const message of this.messages) {
      if (message.sessionId !== sessionId || message.kind !== "prompt") continue;
      message.final = true;
      message.held = false;
      message.finish = undefined;
      message.text = message.withdrawn;
      message.buttons = [];
      void this.pump(message);
    }
  }

  /** 丟掉還沒送出的訊息；送出途中的無法收回。 */
  private discard(sessionId: string, kind: OutKind): void {
    for (const message of this.messages) {
      if (message.sessionId !== sessionId || message.kind !== kind || message.messageId !== undefined) continue;
      if (message.busy) message.abandoned = true;
      else this.messages.delete(message);
    }
  }

  /** 恢復連線。 */
  flush(): void {
    for (const message of [...this.messages]) {
      message.failures = 0;
      void this.pump(message);
    }
  }

  /** 換了配對對象或中斷連線：舊的 message ID 都不再有效。 */
  reset(): void {
    this.messages.clear();
  }

  private async pump(message: OutMessage): Promise<void> {
    while (!message.busy && this.messages.has(message) && this.transport.online()) {
      const { held, shown } = message;
      if (held && !(message.stripped && shown)) return;
      if (message.finish) message.text = message.finish(message.shownBody);
      // 結束文字只含已送達的 body，送出後不能把還沒送達的那一版當成已送達。
      const body = message.final || held ? message.shownBody : message.body;
      const wanted = { text: held && shown ? shown.text : message.text, buttons: held ? [] : message.buttons };
      if (shown && contentOf(shown) === contentOf(wanted)) {
        if (message.final) this.messages.delete(message);
        return;
      }
      message.busy = true;
      try {
        if (message.messageId === undefined) {
          message.messageId = await this.transport.send(wanted.text, wanted.buttons);
        } else {
          await this.transport.edit(message.messageId, wanted.text, wanted.buttons);
        }
        message.shown = wanted;
        message.shownBody = body;
        message.failures = 0;
      } catch (error) {
        this.failed(message, error);
        return;
      } finally {
        message.busy = false;
      }
    }
  }

  private failed(message: OutMessage, error: unknown): void {
    if ((message.abandoned && message.messageId === undefined) || PERMANENT.has(String(error))) {
      this.messages.delete(message);
    } else if (++message.failures <= MAX_FAILURES) {
      setTimeout(() => void this.pump(message), this.retryMs);
    }
  }
}
