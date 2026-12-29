// 腳本把文字打進 PTY（`send` 與 `new --prompt` 共用）。
//
// 文字與 Enter 分兩次寫入：Codex 在 Windows 收到的貼上是一連串按鍵，緊接在後面的 Enter
// 會被當成貼上內容的換行，訊息就停在輸入框。讀完整段的時間隨長度與機器負載變動（數千字要
// 好幾秒），但期間會一直重繪（2026-12-29 以 Codex 0.180 實測，間隔都在 0.1 秒內），所以等
// 終端機安靜下來才按 Enter。
import { ptyWrite } from "../ipc/pty";
import { useSessionStore } from "../store/sessions";
import { encodeSendData, enterMaxWaitMs } from "./protocol";
import { promptSeqOf } from "./runtime";
import { lastOutputAt } from "./terminalOutput";

/** 這麼久沒有輸出就算讀完了。 */
const QUIET_MS = 400;

/** Enter 沒按下去的原因：等待期間跳出新的提示，或 session 已結束。 */
export type TypeResult = "ok" | "prompted" | "exited";

async function untilQuiet(id: string, maxMs: number): Promise<void> {
  const start = Date.now();
  for (;;) {
    const now = Date.now();
    const until = Math.min(Math.max(start, lastOutputAt(id)) + QUIET_MS, start + maxMs);
    if (now >= until) return;
    await new Promise((resolve) => setTimeout(resolve, until - now));
  }
}

const queues = new Map<string, Promise<unknown>>();

/**
 * 同一個 session 依序執行，否則兩個呼叫者的文字會在第一個 Enter 之前黏在一起。
 * 按 Enter 前重新檢查：授權是在寫入文字前判斷的，這段時間跳出的審批不能被它按掉。
 */
export function typeText(id: string, text: string, paste: boolean, enter: boolean): Promise<TypeResult> {
  const run = async (): Promise<TypeResult> => {
    const promptSeq = promptSeqOf(id);
    if (text) await ptyWrite(id, encodeSendData(text, paste), true);
    if (!enter) return "ok";
    if (text) await untilQuiet(id, enterMaxWaitMs(text));
    const sess = useSessionStore.getState().sessions.find((s) => s.id === id);
    if (!sess || sess.status === "exited") return "exited";
    if (sess.agentState === "waiting" && promptSeqOf(id) !== promptSeq) return "prompted";
    await ptyWrite(id, "\r", true);
    return "ok";
  };
  const result = (queues.get(id) ?? Promise.resolve()).then(run, run);
  queues.set(id, result);
  const done = () => {
    if (queues.get(id) === result) queues.delete(id);
  };
  void result.then(done, done);
  return result;
}
