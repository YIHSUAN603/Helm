import { useMemo, useSyncExternalStore } from "react";
import type { Transcript } from "../../acp/transcript";
import { GROUP_ORDER, sessionWorkers, turnSubagents, type SessionWorker, type WaitingTool, type WorkerGroup } from "../../acp/workers";
import { currentSpawnedBy, nameOf, onCtlRuntimeChange } from "../../ctl/runtime";
import { useT } from "../../i18n";
import { useSessionStore } from "../../store/sessions";
import { formatElapsed, useVisibleNow } from "./elapsed";

const SUMMARY_GROUPS: WorkerGroup[] = ["running", "waiting", "failed", "other"];
const MARKS = { waiting: "!", running: "›", background: "›", completed: "✓", failed: "×" } as const;

/** 快照用字串比對：store 每次更新都會通知，內容沒變就不重新渲染。 */
function useSessionWorkers(id: string): SessionWorker[] {
  const snapshot = useSyncExternalStore(onCtlRuntimeChange, () =>
    JSON.stringify(sessionWorkers(useSessionStore.getState().sessions, currentSpawnedBy(), id, nameOf)));
  return useMemo(() => JSON.parse(snapshot) as SessionWorker[], [snapshot]);
}

export function AcpWorkers({ id, busy, transcript, waitingTools }: {
  id: string;
  busy: boolean;
  transcript: Transcript;
  waitingTools?: readonly WaitingTool[];
}) {
  const t = useT();
  // 回合結束、取消或行程結束後 busy 都是 false，不會留下還在執行的 subagent。
  const subagents = useMemo(() => busy ? turnSubagents(transcript, waitingTools) : [], [busy, transcript, waitingTools]);
  const sessions = useSessionWorkers(id);
  const workers = [...subagents, ...sessions];
  const [now, visibleRef] = useVisibleNow();
  if (!workers.length) return null;

  const summary = SUMMARY_GROUPS.flatMap((group) => {
    const count = workers.filter((worker) => worker.group === group).length;
    return count ? [t("acp.workers." + group, { count })] : [];
  }).join(t("acp.workers.separator"));
  const elapsed = (from?: number, to = now) => from !== undefined &&
    <span className="acp-worker-time">{formatElapsed(t, from, to)}</span>;

  const subagentRows = subagents.map((worker) => ({
    group: worker.group,
    row: <li key={"tool:" + worker.id} className="acp-worker" data-status={worker.status}>
      <span className="acp-worker-mark" aria-hidden="true">{MARKS[worker.status]}</span>
      <span className="acp-worker-title" title={worker.title}>{worker.title ?? t("acp.workers.subagent")}</span>
      <span className="acp-worker-status">{t("acp.workers.status." + worker.status)}</span>
      {elapsed(worker.startedAt, worker.endedAt)}
      {worker.activity && <span className="acp-worker-detail" title={worker.activity}>{worker.activity}</span>}
    </li>,
  }));
  const sessionRows = sessions.map((worker) => ({
    group: worker.group,
    row: <li key={"session:" + worker.id}>
      <button type="button" className="acp-worker" onClick={() => useSessionStore.getState().setActive(worker.id)}>
        <span className="acp-worker-mark" aria-hidden="true"><span className={"status-dot " + worker.dotClass} /></span>
        <span className="acp-worker-title" title={worker.title}>{worker.title}</span>
        <span className="acp-worker-status">{t(worker.group === "waiting"
          ? "acp.workers.status.waiting" : "sidebar.state." + worker.dotClass.replace("agent-", ""))}</span>
        {elapsed(worker.since)}
        {worker.prompt && <span className="acp-worker-detail" title={worker.prompt}>{worker.prompt}</span>}
      </button>
    </li>,
  }));
  // 兩種來源各自排序過，這裡只要依分組合併。
  const rows = [...subagentRows, ...sessionRows];
  return <details className="acp-workers" open ref={visibleRef}>
    <summary>{t("acp.workers.summary", { summary })}</summary>
    <ul>
      {GROUP_ORDER.flatMap((group) =>
        rows.filter((item) => item.group === group).map((item) => item.row))}
    </ul>
  </details>;
}
