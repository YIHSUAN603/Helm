// 一個 ACP 行程目前等使用者回答的提問（elicitation），以及已同意開啟、還在外部進行的網址。
// 與 React／store 無關；每次變動呼叫 onChange，由 runtime.ts 發佈到畫面與 session store。
import { elicitationUrlParts, type ElicitationRequest, type ElicitationResponse } from "./elicitation.ts";
import { truncateDisplayText } from "./decode.ts";

/** 同時顯示的「已在瀏覽器開啟」項目上限；更舊的完成通知會被當成未知 id 忽略。 */
const MAX_OPENED = 4;

export interface ElicitationView {
  id: string;
  request: ElicitationRequest;
  /** 提問的子 agent（顯示用文字）；主 session 的提問沒有。 */
  from?: string;
}

export interface OpenedElicitation {
  elicitationId: string;
  host: string;
  completed: boolean;
}

interface Pending {
  view: ElicitationView;
  /** 在回合進行中收到：回合結束時 agent 已不再等它。回合之外收到的不受回合結束影響。 */
  inTurn: boolean;
  finish(response: ElicitationResponse): void;
}

/** session 進入 waiting 時的提示文字（通知、側欄、提醒卡共用）。 */
export function elicitationPrompt(request: ElicitationRequest, from?: string): string {
  const first = request.mode === "url" ? elicitationUrlParts(request.url).host : request.fields[0]?.title;
  return truncateDisplayText([from, request.message.trim() || first || "?"].filter(Boolean).join("\n"), 480);
}

export class ElicitationQueue {
  views: readonly ElicitationView[] = [];
  opened: readonly OpenedElicitation[] = [];
  private pending: Pending[] = [];
  private readonly onChange: () => void;

  constructor(onChange: () => void) {
    this.onChange = onChange;
  }

  /** 最早的阻塞型提問；有的話 session 就在等使用者。 */
  get blocking(): ElicitationView | undefined {
    return this.views.find(({ request }) => request.blocking);
  }

  ask(request: ElicitationRequest, signal: AbortSignal, inTurn: boolean, from?: string): Promise<ElicitationResponse> {
    if (signal.aborted) return Promise.resolve({ action: "cancel" });
    return new Promise((resolve) => {
      const abort = () => pending.finish({ action: "cancel" });
      const pending: Pending = {
        view: { id: crypto.randomUUID(), request, ...(from && { from }) },
        inTurn,
        finish: (response) => {
          signal.removeEventListener("abort", abort);
          this.pending = this.pending.filter((item) => item !== pending);
          resolve(response);
          this.changed();
        },
      };
      signal.addEventListener("abort", abort, { once: true });
      this.pending.push(pending);
      this.changed();
    });
  }

  /** 使用者的回答；請求已經不在（被取消、行程結束）時回 false。 */
  respond(id: string, response: ElicitationResponse): boolean {
    const pending = this.pending.find(({ view }) => view.id === id);
    if (!pending) return false;
    const { request } = pending.view;
    if (request.mode === "url" && response.action === "accept") {
      this.opened = [...this.opened, {
        elicitationId: request.elicitationId, host: elicitationUrlParts(request.url).host, completed: false,
      }].slice(-MAX_OPENED);
    }
    pending.finish(response);
    return true;
  }

  /** `elicitation/complete`：未知或已完成的 id 依規格忽略。 */
  complete(elicitationId: string): void {
    if (!this.opened.some((item) => item.elicitationId === elicitationId && !item.completed)) return;
    this.opened = this.opened.map((item) => item.elicitationId === elicitationId ? { ...item, completed: true } : item);
    this.changed();
  }

  dismissOpened(elicitationId?: string): void {
    const next = elicitationId === undefined ? [] : this.opened.filter((item) => item.elicitationId !== elicitationId);
    if (next.length === this.opened.length) return;
    this.opened = next;
    this.changed();
  }

  /** 回合結束：取消這個回合裡的阻塞型提問；非同步提問（Codex）仍可作答。 */
  endTurn(): void {
    this.cancelWhere((item) => item.inTurn && item.view.request.blocking);
    this.dismissOpened();
  }

  /** 工作階段確定（啟動完成、/clear）後，只留下屬於它的提問。 */
  keepSession(sessionId: string): void {
    this.cancelWhere(({ view }) => view.request.sessionId !== undefined && view.request.sessionId !== sessionId);
    this.dismissOpened();
  }

  private cancelWhere(match: (item: Pending) => boolean): void {
    for (const item of this.pending.filter(match)) item.finish({ action: "cancel" });
  }

  private changed(): void {
    this.views = this.pending.map(({ view }) => view);
    this.onChange();
  }
}
