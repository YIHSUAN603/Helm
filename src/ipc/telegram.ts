// Telegram 連線的 Rust ↔ 前端介面（docs/mobile-chat-design.md §2.1）。
// token 只在 Rust 端；前端也不能指定 chat ID，訊息一律傳給已配對的聊天。
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

/** off = 沒有 token；offline = 斷線重試中；error = 已停止，需要使用者處理。 */
export type TelegramPhase = "off" | "connecting" | "online" | "offline" | "error";

export type TelegramErrorCode =
  | "invalid_token" // 格式不對或 getMe 不接受
  | "unauthorized" // 執行中 token 失效（401）
  | "conflict" // 另一個程式正在使用同一個 bot（409）
  | "network"
  | "storage"
  | "not_paired"
  | "pairing_expired"
  | "pairing_mismatch"
  | "rejected" // Telegram 拒絕這次請求（例如訊息已刪除）
  | "internal";

export interface TelegramUser {
  id: number;
  name: string;
  username: string | null;
}

export interface TelegramStatus {
  phase: TelegramPhase;
  error: TelegramErrorCode | null;
  bot: { name: string; username: string } | null;
  paired: TelegramUser | null;
  /** 已開啟配對連結、等使用者在電腦上確認的人。 */
  candidate: TelegramUser | null;
  /**
   * 使用者本次執行已在電腦上確認過配對對象。從檔案載入的配對一律為 false：
   * 檔案可能被同一個使用者執行的 agent 改寫。false 時不可核准。
   */
  operatorConfirmed: boolean;
}

export interface TelegramPairing {
  link: string;
  /** Unix 毫秒。 */
  expiresAt: number;
}

export interface TelegramButton {
  label: string;
  /** 1–64 bytes。 */
  data: string;
}

/** 已確認來自配對使用者的私人聊天。 */
export type TelegramUpdate =
  | { kind: "callback"; callbackId: string; messageId: number; data: string }
  /** sentAt：Unix 毫秒。replyTo：使用者回覆的訊息 ID，沒有回覆時省略。 */
  | { kind: "text"; messageId: number; text: string; sentAt: number; replyTo?: number };

/** 以下指令失敗時一律以 TelegramErrorCode 字串 reject。 */
export function telegramConnect(token: string): Promise<TelegramStatus> {
  return invoke("telegram_connect", { token });
}

export function telegramBeginPairing(): Promise<TelegramPairing> {
  return invoke("telegram_begin_pairing");
}

/** userId 是畫面上顯示的 candidate；期間換人時以 pairing_mismatch 失敗。 */
export function telegramConfirmPairing(userId: number): Promise<TelegramStatus> {
  return invoke("telegram_confirm_pairing", { userId });
}

export function telegramRejectPairing(): Promise<TelegramStatus> {
  return invoke("telegram_reject_pairing");
}

/** 使用者看過已配對的名稱與 ID 後確認，本次執行才允許操作。 */
export function telegramConfirmOperator(userId: number): Promise<TelegramStatus> {
  return invoke("telegram_confirm_operator", { userId });
}

export function telegramStatus(): Promise<TelegramStatus> {
  return invoke("telegram_status");
}

/** 停止輪詢並刪除 token 與配對。 */
export function telegramDisconnect(): Promise<TelegramStatus> {
  return invoke("telegram_disconnect");
}

/** 回傳 message ID。依序排隊並遵守傳送頻率；離線時立即失敗，不在 Rust 端保留。 */
export function telegramSend(expectedUserId: number, text: string, buttons: TelegramButton[] = []): Promise<number> {
  return invoke("telegram_send", { expectedUserId, text, buttons });
}

/** buttons 為空陣列時移除按鈕。 */
export function telegramEdit(expectedUserId: number, messageId: number, text: string, buttons: TelegramButton[] = []): Promise<void> {
  return invoke("telegram_edit", { expectedUserId, messageId, text, buttons });
}

export function telegramAnswer(expectedUserId: number, callbackId: string, text: string): Promise<void> {
  return invoke("telegram_answer", { expectedUserId, callbackId, text });
}

export function listenTelegramUpdate(callback: (update: TelegramUpdate) => void): Promise<UnlistenFn> {
  return listen<TelegramUpdate>("telegram://update", (e) => callback(e.payload));
}

export function listenTelegramStatus(callback: (status: TelegramStatus) => void): Promise<UnlistenFn> {
  return listen<TelegramStatus>("telegram://status", (e) => callback(e.payload));
}
