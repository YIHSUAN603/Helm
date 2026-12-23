// 從 agent 端的對話清單接續一段對話（對話框見 components/AcpHistory）。
import { currentLauncherKey, requireAcpReconnect } from "../acp/runtime";
import { findOpenConversation, sessionFromHistory, type AcpSessionInfo } from "../acp/sessionList";
import { dirExists } from "../ipc/paths";
import { useSessionStore } from "../store/sessions";
import { activateSession } from "./actions";

export type OpenHistoryResult = "opened" | "focused" | "folderMissing" | "sourceGone";

/**
 * 在新的 Helm session 接續 `item`，不動來源窗格的對話；已經開著時只切過去。
 * 工作目錄不在時不開：agent 會在錯誤的目錄動手，或找不到對話。
 */
export async function openAcpHistory(sourceId: string, item: AcpSessionInfo): Promise<OpenHistoryResult> {
  const folderExists = await dirExists(item.cwd);
  // 等待期間清單可能已變，所以在這之後才讀 store；從這裡到加入 session 之間沒有 await，不會開成兩份。
  const store = useSessionStore.getState();
  const source = store.sessions.find((session) => session.id === sourceId);
  if (!source?.acp) return "sourceGone";
  const key = currentLauncherKey(source);
  const open = findOpenConversation(store.sessions, key, item.sessionId, currentLauncherKey);
  if (open) {
    activateSession(open);
    return "focused";
  }
  if (!folderExists) return "folderMissing";
  const session = sessionFromHistory(source, key, item, crypto.randomUUID(), Date.now());
  if (!session) return "sourceGone";
  requireAcpReconnect(session.id, item.sessionId);
  store.appendSession(session);
  activateSession(session.id);
  return "opened";
}
