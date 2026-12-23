// AcpClient 裡待回覆的 elicitation 請求：每個請求剛好回覆一次，並在各種收尾情況下不留孤兒。
import {
  decodeCancelledRequestId, decodeElicitationRequest, type ElicitationRequest, type ElicitationResponse,
} from "./elicitation.ts";
import type { RpcId } from "./decode.ts";

/** 同時等待使用者回答的上限；超過的直接回錯誤，避免失控的 agent 洗版。 */
const MAX_PENDING = 16;

export type ElicitationHandler = (request: ElicitationRequest, signal: AbortSignal) => Promise<ElicitationResponse>;

interface Pending {
  request: ElicitationRequest;
  controller: AbortController;
}

export class ElicitationRequests {
  private readonly reply: (message: object) => void;
  private readonly handler: ElicitationHandler | undefined;
  private readonly pending = new Map<RpcId, Pending>();

  constructor(reply: (message: object) => void, handler: ElicitationHandler | undefined) {
    this.reply = reply;
    this.handler = handler;
  }

  /** 要宣告的 client 能力；沒有 handler 時不宣告。 */
  get capability() {
    return this.handler ? { elicitation: { form: {}, url: {} } } : {};
  }

  has(id: RpcId): boolean {
    return this.pending.has(id);
  }

  start(id: RpcId, params: unknown): void {
    const { handler } = this;
    if (!handler) {
      this.reply({ id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    const request = decodeElicitationRequest(params);
    const duplicate = request?.mode === "url" && [...this.pending.values()].some(({ request: other }) =>
      other.mode === "url" && other.elicitationId === request.elicitationId);
    if (!request || duplicate) {
      this.reply({ id, error: { code: -32602, message: "Invalid elicitation request" } });
      return;
    }
    if (this.pending.size >= MAX_PENDING) {
      this.reply({ id, error: { code: -32603, message: "Too many pending elicitations" } });
      return;
    }
    const pending = { request, controller: new AbortController() };
    this.pending.set(id, pending);
    void (async () => {
      let response: ElicitationResponse = { action: "cancel" };
      try {
        response = await handler(request, pending.controller.signal);
      } catch {
        // UI 端失敗也必須放行 agent 的請求。
      }
      this.finish(id, pending, { result: response });
    })();
  }

  /** `$/cancel_request`：agent 不再需要答案（例如 Codex 提問逾時）。 */
  cancelRequest(params: unknown): void {
    const id = decodeCancelledRequestId(params);
    const pending = id === null ? undefined : this.pending.get(id);
    if (id === null || !pending) return;
    this.finish(id, pending, { error: { code: -32800, message: "Request cancelled" } });
    pending.controller.abort();
  }

  /** `session/cancel`：取消這個 session 的阻塞型提問；非同步提問不屬於回合，保留。 */
  cancelSession(sessionId: string): void {
    this.cancelWhere((request) => request.blocking && request.sessionId === sessionId);
  }

  /** 我們送出的請求已有結果：綁在它上面的提問（例如登入期間）不會再有人等。 */
  settleRequest(requestId: RpcId): void {
    this.cancelWhere((request) => request.requestId === requestId);
  }

  dispose(): void {
    const all = [...this.pending.values()];
    this.pending.clear();
    for (const { controller } of all) controller.abort();
  }

  private cancelWhere(match: (request: ElicitationRequest) => boolean): void {
    for (const [id, pending] of [...this.pending]) {
      if (!match(pending.request)) continue;
      this.finish(id, pending, { result: { action: "cancel" } });
      pending.controller.abort();
    }
  }

  private finish(id: RpcId, pending: Pending, message: { result: object } | { error: object }): void {
    // 已回覆的 id 可能已被 agent 重用，所以比對的是同一筆請求。
    if (this.pending.get(id) !== pending) return;
    this.pending.delete(id);
    this.reply({ id, ...message });
  }
}
