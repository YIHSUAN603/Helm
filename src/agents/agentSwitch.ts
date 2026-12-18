// 同一個 session 可以先後跑不同的 agent（Claude Code 結束後在同一個 shell 跑
// Codex，反之亦然）。這裡決定一個新的身分訊號能不能取代 session 目前的 agent。
//
// 原本身分一旦偵測就永遠不變，工具列用量、狀態推導與 OSC 7501 的比對全都停在
// 第一個 agent。反過來，身分也不能隨便被改寫：agent 執行中，畫面上、子行程
// hook 裡都可能出現另一個 agent 的字樣或事件（例如 Claude 跑 `codex exec`），
// 那不代表前景程式換了。所以依訊號來源分級：
//
// - program：OSC 7501 的 `app=`。前景程式自己宣告的身分，一律採用。
// - notify：OSC 9 的固定 waiting 前綴（Codex TUI 專屬）。目前 agent 還在以
//   OSC 7501 回報執行中時不採用（巢狀程式送出的通知）。
// - hook：hook 的 source。子行程（agent 執行的指令裡又跑另一個 CLI）會繼承
//   同一組 HELM_SESSION_ID，所以只用來補上尚未偵測的身分，不改寫既有身分。
// - screen：viewport 文字比對，最弱。只在目前 agent 已經結束（送過 OSC 7501
//   clear），或沒有任何活動跡象（沒有 OSC 7501 回報、agentState 已被清掉 =
//   退回 shell）時才換。
//
// agent 結束時刻意不清掉身分：退回 shell 後「接續」（claude --resume）要靠它
// 組指令，直到下一個 agent 出現才換掉。

import type { AgentState } from "./types.ts";

export type AgentSignalSource = "program" | "notify" | "hook" | "screen";

export interface AgentSwitchContext {
  /** session 目前的 agent（null = 尚未偵測）。 */
  current: string | null;
  /** 這個訊號指出的 agent。 */
  incoming: string;
  source: AgentSignalSource;
  /** 目前仍有 OSC 7501 回報（尚未收到 clear）：前景程式還活著。 */
  programActive: boolean;
  agentState: AgentState | undefined;
  /** 目前的 agent 已經以 OSC 7501 clear 宣告結束。 */
  currentEnded: boolean;
}

/** 是否改用 `incoming` 作為 session 的 agent。 */
export function shouldAdoptAgent(ctx: AgentSwitchContext): boolean {
  if (ctx.current === ctx.incoming) return false;
  if (ctx.current === null) return true;
  switch (ctx.source) {
    case "program":
      return true;
    case "notify":
      return !ctx.programActive;
    case "hook":
      return false;
    case "screen":
      return !ctx.programActive && (ctx.currentEnded || ctx.agentState === undefined);
  }
}
