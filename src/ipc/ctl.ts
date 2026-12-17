// helm-ctl 的 Rust ↔ 前端橋接（docs/scripting-design.md §2.3、§11.3）。
//
// session 狀態只在前端的 Zustand 裡，Rust 不知道，所以每個 /ctl 請求都由 Rust
// 驗完 token、查出呼叫者後 emit 過來，前端處理完再用 ctl_reply 回去。
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { CtlResponse } from "../ctl/protocol";

/** Rust emit 的 `ctl://request` payload。`caller` 是 token 對應的 session id。 */
export interface CtlRequestEvent {
  reqId: string;
  caller: string;
  cmd: string;
  args: unknown;
}

export function listenCtlRequest(callback: (event: CtlRequestEvent) => void): Promise<UnlistenFn> {
  return listen<CtlRequestEvent>("ctl://request", (e) => callback(e.payload));
}

/**
 * 回覆一個請求。`response` 原樣成為 HTTP body；reqId 已逾時時 Rust 靜默忽略。
 * 參數名 reqId 是 camelCase，Tauri 會轉成 Rust 端的 req_id。
 */
export function ctlReply(reqId: string, response: CtlResponse): Promise<void> {
  return invoke("ctl_reply", { reqId, response });
}
