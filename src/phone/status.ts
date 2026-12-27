// Telegram 連線狀態（設定頁、session 選單與 bridge 共用）。只反映 Rust 的狀態，不持久化。
import { create } from "zustand";
import { listenTelegramStatus, telegramStatus, type TelegramStatus } from "../ipc/telegram";

export const TELEGRAM_OFF: TelegramStatus = {
  phase: "off", error: null, bot: null, paired: null, candidate: null, operatorConfirmed: false,
};

interface PhoneStatusState {
  status: TelegramStatus;
  setStatus: (status: TelegramStatus) => void;
}

export const usePhoneStatus = create<PhoneStatusState>((set) => ({
  status: TELEGRAM_OFF,
  setStatus: (status) => set({ status }),
}));

let started = false;

/** 冪等；訂閱失敗時下次呼叫會重試。先訂閱再讀一次現況。 */
export async function startPhoneStatus(): Promise<void> {
  if (started) return;
  started = true;
  let received = false;
  try {
    await listenTelegramStatus((status) => {
      received = true;
      usePhoneStatus.getState().setStatus(status);
    });
  } catch {
    started = false; // 純瀏覽器環境沒有 Tauri，維持 off。
    return;
  }
  try {
    const status = await telegramStatus();
    // 讀取期間收到的事件比較新，不能被舊值蓋掉。
    if (!received) usePhoneStatus.getState().setStatus(status);
  } catch {
    // 已訂閱，下一次狀態改變時就會更新。
  }
}
