// 「匯出對話為 Markdown」：命令面板與 ACP 標頭選單共用。
import { restoreAcpHistory } from "../acp/conversation";
import { cleanAcpText } from "../acp/decode";
import { exportFileName, exportTranscriptMarkdown } from "../acp/exportMarkdown";
import { getAcpView } from "../acp/runtime";
import { subagentStatus, subagentTitle } from "../acp/subagents";
import { TRANSCRIPT_ENTRY_CAP } from "../acp/transcript";
import { getProfile } from "../agents/registry";
import { t } from "../i18n";
import { saveTextFile } from "../ipc/saveText";
import { useSessionStore } from "../store/sessions";

export type AcpExportResult = { ok: true; path: string } | { ok: false; error?: string };

const listeners = new Map<string, (result: AcpExportResult) => void>();

/** AcpView 訂閱結果以顯示回饋；取消儲存不通知。 */
export function onAcpExport(id: string, listener: (result: AcpExportResult) => void): () => void {
  listeners.set(id, listener);
  return () => { if (listeners.get(id) === listener) listeners.delete(id); };
}

export function acpExportDocument(id: string): { name: string; text: string } | undefined {
  const session = useSessionStore.getState().sessions.find((item) => item.id === id);
  if (session?.kind !== "acp") return;
  const view = getAcpView(id);
  const entries = view.phase === "idle"
    ? restoreAcpHistory(session.acpConversation?.history ?? [])
    : view.transcript.entries;
  if (!entries.length) return;
  const profile = getProfile(session.agentId);
  const agentName = cleanAcpText(session.agentLabel || profile.label);
  const now = Date.now();
  const subagentName = (sessionId: string | undefined) => {
    const child = sessionId === undefined ? undefined : view.subagents?.children.get(sessionId);
    if (child) return subagentTitle(child) ?? t("acp.subagent.untitled");
    return t(sessionId !== undefined && sessionId === view.subagents?.rootId ? "acp.subagent.main" : "acp.subagent.otherSession");
  };
  return {
    name: exportFileName(agentName, now),
    text: exportTranscriptMarkdown(entries, {
      title: view.transcript.title || session.title,
      agentName,
      cwd: view.cwd ?? session.cwd,
      exportedAt: now,
      entryCap: TRANSCRIPT_ENTRY_CAP,
      labels: {
        user: t("acp.role.user"),
        agent: t("acp.export.agent"),
        exportedAt: t("acp.export.exportedAt"),
        directory: t("acp.export.directory"),
        cappedNote: t("acp.export.capped", { count: TRANSCRIPT_ENTRY_CAP }),
        archivedNote: t("acp.export.archived"),
        image: t("acp.export.image"),
        audio: t("acp.export.audio"),
        attachment: t("acp.export.attachment"),
        tool: t("acp.export.tool"),
        diff: t("acp.export.diff"),
        shell: t("acp.localShell"),
        shellExit: (code) => t("acp.shellExit", { code }),
        shellRunning: t("acp.shellRunning"),
        shellFailed: t("acp.shellFailed"),
        shellTimedOut: t("acp.shellTimedOut"),
        shellTerminated: t("acp.shellTerminated"),
        status: (status) => t("acp.toolStatus." + status),
        subagent: t("acp.export.subagent"),
        subagentSummary: (childId) => {
          const child = view.subagents?.children.get(childId);
          return child ? `${subagentName(childId)} — ${t("acp.subagent.status." + subagentStatus(child))}` : t("acp.subagent.removed");
        },
        route: (from, to) => `${subagentName(from)} → ${subagentName(to)}`,
        compaction: (status) => t("acp.compaction." +
          (["completed", "failed", "cancelled", "in_progress"].includes(status) ? status : "other")),
      },
    }),
  };
}

export async function exportAcpConversation(id: string): Promise<void> {
  const document = acpExportDocument(id);
  if (!document) {
    listeners.get(id)?.({ ok: false });
    return;
  }
  try {
    const path = await saveTextFile(document.name, document.text);
    if (path !== null) listeners.get(id)?.({ ok: true, path });
  } catch (error) {
    listeners.get(id)?.({ ok: false, error: String(error) });
  }
}
