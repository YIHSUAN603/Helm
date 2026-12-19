// 應用程式自動更新封裝。純瀏覽器環境（無 Tauri）呼叫會 reject，忽略即可。
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";

export type UpdateStatus =
  | { phase: "idle" }
  | { phase: "checking" }
  | { phase: "up-to-date" }
  | { phase: "downloading" }
  | { phase: "relaunching" }
  | { phase: "error" };

/** 檢查是否有新版本，無更新或檢查失敗時回傳 null。 */
export async function checkForUpdate(): Promise<Update | null> {
  try {
    return await check();
  } catch {
    return null;
  }
}

/** Windows 安裝程式可能直接結束 Helm，因此存檔必須在下載完成、安裝開始前執行。 */
export async function downloadAndInstallUpdate(
  update: Update,
  beforeInstall: () => Promise<void>,
): Promise<void> {
  await update.download();
  await beforeInstall();
  await update.install();
}

/**
 * 重啟應用程式以套用更新。需要 Rust 端註冊 tauri-plugin-process 與 capability
 * `process:allow-restart`：macOS 的 updater 只換掉 .app，不會自己結束舊行程
 * （Windows 的 NSIS 安裝程式則會），少了這步使用者得手動 ⌘Q 才裝得上。
 */
export async function relaunchApp(): Promise<void> {
  await relaunch();
}
