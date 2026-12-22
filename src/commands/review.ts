// 多檔審閱檢視的開關（registry、Ctrl+A v、Git 面板按鈕共用）。
import { focusActiveTerminal } from "../focus/focusUtils";
import { useSessionStore } from "../store/sessions";
import { useSettingsStore } from "../store/settings";
import { useUiStore } from "../store/ui";
import { useWorkspaceStore } from "../store/workspaces";

/**
 * 開啟審閱檢視。沒指定目錄時用 active session 的 cwd，沒有 cwd 再退回
 * workspace 資料夾與預設目錄；Rust 端會從該目錄往上找 repo 根目錄。
 */
export function openReview(baseDir?: string): void {
  const ui = useUiStore.getState();
  if (ui.reviewTarget) return;
  const sessions = useSessionStore.getState();
  const session = sessions.sessions.find((s) => s.id === sessions.activeId);
  const folder = useWorkspaceStore.getState().workspaces.find((w) => w.id === session?.workspaceId)?.folder;
  const focusOrigin = document.activeElement;
  ui.setReviewTarget({
    id: crypto.randomUUID(),
    sessionId: session?.id,
    baseDir: baseDir || session?.cwd || folder || useSettingsStore.getState().defaultCwd || undefined,
    focusOrigin: focusOrigin instanceof HTMLElement ? focusOrigin : undefined,
  });
}

export function closeReview(): void {
  const target = useUiStore.getState().reviewTarget;
  if (!target) return;
  useUiStore.getState().setReviewTarget(null);
  requestAnimationFrame(() => {
    if (target.focusOrigin?.isConnected) {
      target.focusOrigin.focus();
      if (document.activeElement === target.focusOrigin) return;
    }
    focusActiveTerminal();
  });
}

export function toggleReview(): void {
  if (useUiStore.getState().reviewTarget) closeReview();
  else openReview();
}
