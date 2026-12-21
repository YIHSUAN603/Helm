// `new --prompt` 的「送第一句」工作（副作用那一半；判斷規則在 firstMessage.ts）。
//
// 為什麼輪詢而不是訂閱：就緒訊號是 OSC 7501 的 idle，而 idle 只記在 scanState
// （見 App.tsx 的 handleProgramStatus），不會改動 session store，沒有事件可聽。
// 工作的數量等於「還在啟動中的 worker」數，間隔 250ms 的檢查成本可以忽略。
import { useSessionStore } from "../store/sessions";
import { getAcpView, sendAcpPrompt } from "../acp/runtime";
import { getProgramStatus } from "../store/scanState";
import { ptyWrite } from "../ipc/pty";
import { encodeSendData } from "./protocol";
import { isReadyForFirstMessage } from "./firstMessage";
import { sendAuditEntry } from "./auditFormat";
import { recordCtlAudit } from "./audit";
import { recordSendInfluence, setFirstMessage } from "./runtime";

const CHECK_INTERVAL_MS = 250;

/**
 * 掛上工作並立刻把狀態設成 pending。agent 回報 idle 時以 bracketed paste 送出
 * `text` 再按 Enter（和 `send --paste --enter` 同一組位元組）；逾時、PTY 結束或
 * session 被關掉時設成 expired。
 */
export function startFirstMessageJob(
  callerId: string,
  sessionId: string,
  text: string,
  timeoutMs: number,
): void {
  setFirstMessage(sessionId, "pending");
  const deadline = Date.now() + timeoutMs;
  const timer = setInterval(() => {
    try {
      const sess = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
      if (!sess || sess.status === "exited") {
        clearInterval(timer);
        setFirstMessage(sessionId, "expired");
        return;
      }
      const ready = sess.kind === "acp"
        ? getAcpView(sessionId).phase === "ready" && !getAcpView(sessionId).busy
        : isReadyForFirstMessage(getProgramStatus(sessionId));
      if (ready) {
        // 先停掉計時器再 await：寫入期間下一輪檢查不能再送一次。
        clearInterval(timer);
        void send(callerId, sessionId, sess.title, text, sess.kind === "acp");
        return;
      }
      if (Date.now() >= deadline) {
        clearInterval(timer);
        setFirstMessage(sessionId, "expired");
      }
    } catch (e) {
      clearInterval(timer);
      console.error("[helm-ctl] first message job failed:", e);
      setFirstMessage(sessionId, "expired");
    }
  }, CHECK_INTERVAL_MS);
}

async function send(callerId: string, sessionId: string, title: string, text: string, acp: boolean): Promise<void> {
  try {
    // isUserInput = true：和 send 一樣等同使用者打字（§10）。
    if (acp) {
      if (!sendAcpPrompt(sessionId, text).ok) {
        setFirstMessage(sessionId, "expired");
        return;
      }
    } else {
      await ptyWrite(sessionId, encodeSendData(text, true, true), true);
    }
  } catch (e) {
    console.error("[helm-ctl] first message write failed:", e);
    setFirstMessage(sessionId, "expired");
    return;
  }
  // spawn 時已記過 influencedBy；再記一次 send 是冪等的，寫明「送過話」這件事。
  recordSendInfluence(callerId, sessionId);
  // 稽核只記長度，同 send。呼叫者此時可能已不在，退回 id 前 8 碼。
  const caller =
    useSessionStore.getState().sessions.find((s) => s.id === callerId)?.title ?? callerId.slice(0, 8);
  recordCtlAudit(sendAuditEntry({ text, enter: true }, caller, { id: sessionId, title }));
  setFirstMessage(sessionId, "sent");
}
