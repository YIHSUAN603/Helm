import {
  decodeAuthenticateResult, decodeConfigResult, decodeInitializeResult, decodeLine, decodeModeResult,
  decodeNewSessionResult, decodeReconnectResult, decodePermissionRequest, decodePromptResult, decodeSessionUpdate,
} from "./decode.ts";
import { decodeCancelledRequestId, decodeElicitationComplete } from "./elicitation.ts";
import { ElicitationRequests, type ElicitationHandler } from "./elicitationRequests.ts";
import type { AcpMcpServer } from "./mcp.ts";
import { decodeQuotaStatus } from "./quota.ts";
import { decodeSessionListResult } from "./sessionList.ts";
import type { RpcId } from "./decode.ts";
import type { PlanUsage } from "../agents/hookEvents.ts";
import type {
  ContentBlock, PermissionOutcome, PermissionRequest, SessionUpdate,
} from "./types.ts";

interface Handlers {
  onSessionUpdate(sessionId: string, update: SessionUpdate): void;
  onPermissionRequest(request: PermissionRequest, context: PermissionContext): Promise<PermissionOutcome>;
  onElicitation?: ElicitationHandler;
  onElicitationComplete?(elicitationId: string): void;
  /** 帳號的方案額度（`quota/status` 的回應或 `quota/status_update` 推送）。 */
  onPlanUsage?(usage: PlanUsage): void;
  onProtocolError?(reason: string): void;
}

export interface PermissionContext {
  readonly id: RpcId;
  readonly signal: AbortSignal;
}

interface PendingPermission {
  request: PermissionRequest;
  controller: AbortController;
}

interface ClientInfo {
  name: string;
  version: string;
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

export class AcpRequestError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "AcpRequestError";
    this.code = code;
    this.data = data;
  }
}

const CANCELLED: PermissionOutcome = { outcome: "cancelled" };
const CONFIG_TIMEOUT_MS = 30_000;

export class AcpClient {
  private readonly send: (line: string) => void;
  private readonly handlers: Handlers;
  private readonly clientInfo: ClientInfo;
  private readonly outgoing = new Map<RpcId, PendingRequest>();
  private readonly permissions = new Map<RpcId, PendingPermission>();
  private readonly elicitations: ElicitationRequests;
  private nextId = 1;
  private disposed?: Error;

  constructor(send: (line: string) => void, handlers: Handlers, options?: { clientInfo?: ClientInfo }) {
    this.send = send;
    this.handlers = handlers;
    this.elicitations = new ElicitationRequests((message) => this.sendReply(message), handlers.onElicitation);
    this.clientInfo = options?.clientInfo ?? { name: "helm", version: "0.0.0" };
  }

  async initialize(options?: { promptSuggestions?: boolean }) {
    const result = await this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        session: {
          configOptions: { boolean: {} }, compaction: {}, notices: {},
          // ACP unstable。`{}` 代表只接受 text 與 resource_link 區塊。
          ...(options?.promptSuggestions && { promptSuggestions: {} }),
        },
        ...this.elicitations.capability,
        // 只是「顯示」轉接器回報的指令輸出，Helm 仍不提供 terminal 能力。兩個鍵同時宣告時，
        // claude-agent-acp 與 codex-acp 都以 delta 附加，terminal_output 只用來整段取代。
        _meta: { terminal_output: true, terminal_output_delta: true },
        // 刻意不宣告 subagents 能力：adapter 因此會讓回合開著直到背景子代理結束，busy 與審批才正確。
      },
      clientInfo: this.clientInfo,
    }, decodeInitializeResult);
    if (result.protocolVersion !== 1) {
      throw new Error(`Unsupported ACP protocol version: ${result.protocolVersion}`);
    }
    return result;
  }

  authenticate(methodId: string) {
    return this.request("authenticate", { methodId }, decodeAuthenticateResult);
  }

  newSession(cwd: string, mcpServers: readonly AcpMcpServer[] = []) {
    return this.request("session/new", { cwd, mcpServers }, decodeNewSessionResult);
  }

  async reconnectSession(
    method: "session/load" | "session/resume",
    sessionId: string,
    cwd: string,
    mcpServers: readonly AcpMcpServer[],
    /** 收到成功回應的當下同步呼叫：session/load 以回應為界，之前的更新是歷史、之後才是現況。 */
    onResponse?: () => void,
  ) {
    const result = await this.request(method, { sessionId, cwd, mcpServers }, decodeReconnectResult, undefined, onResponse);
    return { ...result, sessionId };
  }

  /** 只能在 agent 宣告 sessionCapabilities.list 時呼叫。cursor 原樣送回。 */
  listSessions(params: { cwd?: string; cursor?: string }) {
    return this.request("session/list", params, decodeSessionListResult, CONFIG_TIMEOUT_MS);
  }

  /**
   * 只能在 agent 宣告 quota 能力時呼叫；結果交給 onPlanUsage，之後的變化由 agent 推送。
   * 額度只供顯示，查詢失敗就等下一次推送。
   */
  requestQuotaStatus(): void {
    this.request("quota/status", {}, (value) => ({ usage: decodeQuotaStatus(value) }), CONFIG_TIMEOUT_MS)
      .then(({ usage }) => { if (usage && !this.disposed) this.handlers.onPlanUsage?.(usage); })
      .catch(() => {});
  }

  prompt(sessionId: string, blocks: readonly ContentBlock[]) {
    return this.request("session/prompt", { sessionId, prompt: blocks }, decodePromptResult);
  }

  setConfigOption(sessionId: string, configId: string, value: string | boolean) {
    // 規格要求 boolean 值要帶 type；select 維持原本的格式。
    const params = { sessionId, configId, ...(typeof value === "boolean" && { type: "boolean" }), value };
    return this.request("session/set_config_option", params, decodeConfigResult, CONFIG_TIMEOUT_MS);
  }

  setMode(sessionId: string, modeId: string) {
    return this.request("session/set_mode", { sessionId, modeId }, decodeModeResult, CONFIG_TIMEOUT_MS);
  }

  cancel(sessionId: string): void {
    if (this.disposed) return;
    this.sendReply({ method: "session/cancel", params: { sessionId } });
    this.withdraw(sessionId);
  }

  /** 以「已取消」回覆這個 session 待處理的請求，不送 session/cancel（工作已經停了）。 */
  withdraw(sessionId: string): void {
    for (const [id, pending] of [...this.permissions]) {
      if (pending.request.sessionId !== sessionId) continue;
      this.finishPermission(id, pending, CANCELLED);
      pending.controller.abort();
    }
    this.elicitations.cancelSession(sessionId);
  }

  receive(line: string): void {
    if (this.disposed) return;
    const message = decodeLine(line);
    if (!message) return;
    if (!("kind" in message)) {
      if (message.responseId !== undefined) {
        this.takeOutgoing(message.responseId)?.reject(new Error("Invalid ACP response"));
      } else if (message.requestId !== undefined) {
        this.sendReply({ id: message.requestId, error: { code: -32600, message: "Invalid Request" } });
      }
      this.report(message.error);
      return;
    }

    switch (message.kind) {
      case "result":
      case "error": {
        const pending = this.takeOutgoing(message.id);
        if (!pending) {
          this.report("Unexpected ACP response ID");
          return;
        }
        if (message.kind === "result") pending.resolve(message.result);
        else pending.reject(new AcpRequestError(message.error.code, message.error.message, message.error.data));
        return;
      }
      case "notification": {
        if (message.method === "elicitation/complete") {
          const elicitationId = decodeElicitationComplete(message.params);
          if (elicitationId !== null) this.handlers.onElicitationComplete?.(elicitationId);
          return;
        }
        if (message.method === "$/cancel_request") {
          this.elicitations.cancelRequest(message.params);
          this.cancelPermission(message.params);
          return;
        }
        if (message.method === "quota/status_update") {
          const usage = decodeQuotaStatus(message.params);
          if (usage) this.handlers.onPlanUsage?.(usage);
          return;
        }
        if (message.method !== "session/update") return;
        const decoded = decodeSessionUpdate(message.params);
        if (decoded) {
          try {
            this.handlers.onSessionUpdate(decoded.sessionId, decoded.update);
          } catch {
            this.report("ACP session update handler failed");
          }
        }
        return;
      }
      case "request":
        if (this.permissions.has(message.id)) {
          this.report("Duplicate ACP permission request ID");
        } else if (this.elicitations.has(message.id)) {
          this.report("Duplicate ACP elicitation request ID");
        } else if (message.method === "elicitation/create") {
          this.elicitations.start(message.id, message.params);
        } else if (message.method !== "session/request_permission") {
          this.sendReply({ id: message.id, error: { code: -32601, message: "Method not found" } });
        } else {
          const request = decodePermissionRequest(message.params);
          if (request) {
            const pending = { request, controller: new AbortController() };
            this.permissions.set(message.id, pending);
            void this.handlePermission(message.id, pending);
          } else {
            this.sendReply({ id: message.id, error: { code: -32602, message: "Invalid permission request" } });
          }
        }
    }
  }

  dispose(reason: string | Error = "ACP client disposed"): void {
    if (this.disposed) return;
    this.disposed = typeof reason === "string" ? new Error(reason) : reason;
    for (const pending of this.outgoing.values()) pending.reject(this.disposed);
    this.outgoing.clear();
    for (const [id, pending] of this.permissions) {
      this.permissions.delete(id);
      pending.controller.abort();
    }
    this.elicitations.dispose();
  }

  private takeOutgoing(id: RpcId | null): PendingRequest | undefined {
    if (id === null) return undefined;
    this.elicitations.settleRequest(id);
    const pending = this.outgoing.get(id);
    this.outgoing.delete(id);
    return pending;
  }

  private async request<T>(
    method: string, params: object, decode: (value: unknown) => T | null, timeoutMs?: number,
    onResponse?: () => void,
  ): Promise<T> {
    if (this.disposed) throw this.disposed;
    const id = this.nextId++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await new Promise<unknown>((resolve, reject) => {
      this.outgoing.set(id, { resolve: (value) => { onResponse?.(); resolve(value); }, reject });
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => this.takeOutgoing(id)?.reject(new Error(`${method} timed out`)), timeoutMs);
      }
      try {
        this.write({ id, method, params });
      } catch (error) {
        this.outgoing.delete(id);
        reject(error);
      }
    }).finally(() => clearTimeout(timer));
    const decoded = decode(result);
    if (decoded === null) throw new Error(`Invalid ACP result for ${method}`);
    return decoded;
  }

  private async handlePermission(id: RpcId, pending: PendingPermission): Promise<void> {
    const { request, controller } = pending;
    let outcome = CANCELLED;
    const optionIds = new Set(request.options.map((option) => option.optionId));
    try {
      const choice = await this.handlers.onPermissionRequest(request, { id, signal: controller.signal });
      if (choice.outcome === "selected" && optionIds.has(choice.optionId)) {
        outcome = { outcome: "selected", optionId: choice.optionId };
      }
    } catch {
      // A handler failure must release the agent's pending request.
    }
    this.finishPermission(id, pending, outcome);
  }

  /** agent 撤回審批請求（例如子 agent 已停止）。 */
  private cancelPermission(params: unknown): void {
    const id = decodeCancelledRequestId(params);
    const pending = id === null ? undefined : this.permissions.get(id);
    if (id === null || !pending) return;
    this.finishPermission(id, pending, CANCELLED);
    pending.controller.abort();
  }

  private finishPermission(id: RpcId, pending: PendingPermission, outcome: PermissionOutcome): void {
    // A completed request ID may already have been reused by the agent.
    if (this.permissions.get(id) !== pending) return;
    this.permissions.delete(id);
    this.sendReply({ id, result: { outcome } });
  }

  private write(message: object): void {
    const line = JSON.stringify({ jsonrpc: "2.0", ...message });
    if (line.includes("\n")) throw new Error("ACP messages must fit on one line");
    this.send(line);
  }

  private sendReply(message: object): void {
    try {
      this.write(message);
    } catch {
      this.report("ACP transport write failed");
    }
  }

  private report(reason: string): void {
    try {
      this.handlers.onProtocolError?.(reason);
    } catch {
      // Diagnostic callbacks must not interrupt protocol handling.
    }
  }
}
