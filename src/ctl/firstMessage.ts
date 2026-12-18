// `new --command` / `--prompt` 的純邏輯（docs/scripting-design.md §12.3 ②）。node 測試。
//
// `--prompt` 不在 `new` 請求裡等：Rust 給一般指令的回覆期限只有 5 秒，而 agent
// 啟動到可以輸入常常更久。所以 `new` 立刻回傳，前端另外掛一個「送第一句」的工作，
// 狀態放在 PublicSession.firstMessage，CLI 用 `wait --until prompted` 長輪詢
// 等它塵埃落定（決策見設計稿 §12.3 ②）。
import type { AgentLauncher } from "../agents/types";
import type { ActiveProgramStatus } from "../agents/programStatus";

/** pending：等 agent 就緒中；sent：已送出；expired：逾時或 session 結束，沒送。 */
export type FirstMessageState = "pending" | "sent" | "expired";

/** promptTimeoutMs 缺省值與上限。工作在前端跑、不占 Rust 的等待名額，所以上限可以放寬。 */
export const PROMPT_TIMEOUT_DEFAULT_MS = 120_000;
export const PROMPT_TIMEOUT_MAX_MS = 30 * 60_000;

/**
 * agent 是否已經可以接受第一句任務。
 *
 * 目前只認 OSC 7501 的 `state=idle`（Claude Code 啟動完成時就會送）：畫面掃描
 * 判斷不出「輸入框已經能打字」，太早送出的文字會被 TUI 的啟動畫面吃掉。
 * blocked（例如「trust this folder」對話框）不算就緒 —— 那時送出的 Enter 會替
 * 使用者選掉對話框的預設選項。沒有 7501 的 agent（Codex）會等到逾時變成
 * expired，由腳本決定怎麼辦。
 */
export function isReadyForFirstMessage(status: ActiveProgramStatus | undefined): boolean {
  return status?.state === "idle";
}

/**
 * `--command` 對應的臨時 launcher：走和 launcher 同一條寫入路徑。label 會成為
 * 初始標題，取指令的第一個字（agent 啟動後通常會用 OSC 標題蓋掉它）。
 * profileId 為 null：身分交給一般的偵測流程（OSC 7501 的 app、畫面掃描）。
 */
export function launcherForCommand(command: string): AgentLauncher {
  const first = command.trim().split(/\s+/)[0] ?? "";
  const label = first.slice(0, 40) || "command";
  return { label, command, profileId: null };
}
