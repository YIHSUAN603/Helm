// Telegram 連線狀態（設定頁、session 選單與 bridge 共用）。只反映 Rust 的狀態，不持久化。
import { create } from "zustand";
import { useSessionStore } from "../store/sessions";
import { listenTelegramStatus, telegramStatus, type TelegramStatus } from "../ipc/telegram";

export const TELEGRAM_OFF: TelegramStatus = {
  phase: "off", error: null, bot: null, paired: null, candidate: null, operatorConfirmed: false,
};

interface PhoneStatusState {
  status: TelegramStatus;
  setStatus: (status: TelegramStatus) => void;
}

export const usePhoneStatus = create<PhoneStatusState>((set, get) => ({
  status: TELEGRAM_OFF,
  setStatus: (status) => {
    const previous = get().status;
    // 先一次撤掉所有權限，避免 bridge 在換人時把其他終端的待辦送給新帳號。
    // 啟動時第一次讀到已儲存的配對，則保留快照還原的「只通知」。
    if (previous !== TELEGRAM_OFF && previous.paired?.id !== status.paired?.id) {
      useSessionStore.setState(({ sessions }) => ({
        sessions: sessions.map((s) => s.phoneAccess ? { ...s, phoneAccess: undefined } : s),
      }));
    }
    set({ status });
  },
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
