// OSC 7501 回報 → Helm agent 狀態的對應規則（純函式，node 可測）。
//
// 程式自己回報的狀態比任何畫面推測都可靠，所以收到回報後它就是狀態的主導來源，
// 優先序跟 hook 同級：
// - blocked → 直接設 waiting，提示用回報的 msg（"approve Bash: …"、"answer: …"）。
//   在下一則回報之前，畫面掃描既不能清掉它，也不能改它的類型。
// - working → 直接解除 waiting；畫面掃描照樣區分 thinking / tool，但不能判成
//   waiting / done / error（等同標題的 busy 訊號）。
// - done / error → 直接設定；之後畫面掃描只能把它改判成 waiting（例如 agent
//   用純文字問了問題，那是 Helm 自己的提問偵測，協定不涵蓋）。
// - idle → 不直接動狀態（啟動時也會送），畫面掃描以標題 rest 的語意照常推導。
// - clear → 程式結束（Claude Code 在 /exit 時送）；狀態交還給畫面掃描。
//
// 回覆探測後 Claude Code 就不再在標題放 spinner，所以 working / idle 必須代替
// 標題訊號餵給 deriveState（programScanSignal）。
import { PROMPT_MAX } from "./engine.ts";
import type { ProgramState, ProgramStatus } from "../components/Terminal/osc7501";
import type { AgentProfile, AgentState, PromptKind, TitleSignal } from "./types";

/** 目前有效的程式回報（clear 不會被記住）。 */
export interface ActiveProgramStatus {
  state: Exclude<ProgramState, "clear">;
  /** blocked 時的提示類型。 */
  kind?: PromptKind;
  /** idle 時：程式啟動後還沒開始過任何工作。 */
  startup?: boolean;
}

/** 收到 idle 時要記錄的狀態；`previous` 是這個程式上一次的回報（剛啟動時沒有）。 */
export function idleStatus(previous: ActiveProgramStatus | undefined): ActiveProgramStatus {
  return !previous || previous.startup ? { state: "idle", startup: true } : { state: "idle" };
}

/** 一則回報對 store 的直接作用。 */
export type ProgramSignal =
  | { action: "waiting"; kind: PromptKind; prompt?: string }
  | { action: "busy" }
  | { action: "done" }
  | { action: "error" }
  | { action: "idle" }
  | { action: "clear" };

/** 這則回報是不是 profile 所屬的程式送的（子任務回報不採用）。 */
export function matchesProgram(profile: AgentProfile, status: ProgramStatus): boolean {
  const app = profile.programStatus?.app;
  // agents.json 可能給出非字串的 app；那等於沒設定。
  if (typeof app !== "string" || !app) return false;
  if (status.id !== undefined) return false;
  // Claude Code 結束時送的是不帶 app 的 `state=clear`（2.1.351 實測）。依規格
  // 那代表清除所有紀錄，所以接受；其他狀態一定要 app 相符才採用。
  if (status.state === "clear" && status.app === undefined) return true;
  return status.app === app;
}

// 協定的 kind 對到 Helm 的 PromptKind。auth 與未標類型的 blocked 都當成
// question：只有確定是工具審批時才能提供一鍵核准。
function promptKindOf(kind: ProgramStatus["kind"]): PromptKind {
  return kind === "permission" ? "approval" : "question";
}

function ignored(profile: AgentProfile, msg: string): boolean {
  const src = profile.states.ignore;
  if (!src) return false;
  try {
    return new RegExp(src, "i").test(msg);
  } catch {
    return false;
  }
}

/**
 * 回報 → 直接作用。回傳 null 代表這則回報不採用：例如啟動時「信任這個資料夾」
 * 也以 kind=permission 回報，但那個對話框的預設選項是「No, exit」，一鍵核准
 * （Enter）會直接讓 Claude Code 結束，所以要跟畫面掃描一樣用 profile 的 ignore
 * pattern 排除。
 */
export function deriveProgramSignal(
  profile: AgentProfile,
  status: ProgramStatus,
): ProgramSignal | null {
  switch (status.state) {
    case "blocked": {
      if (status.msg && ignored(profile, status.msg)) return null;
      return {
        action: "waiting",
        kind: promptKindOf(status.kind),
        prompt: status.msg?.slice(0, PROMPT_MAX),
      };
    }
    case "working":
      return { action: "busy" };
    case "done":
      return { action: "done" };
    case "error":
      return { action: "error" };
    case "idle":
      return { action: "idle" };
    case "clear":
      return { action: "clear" };
  }
}

/** 程式回報代替標題訊號餵給 deriveState。 */
export function programScanSignal(
  program: ActiveProgramStatus | undefined,
): TitleSignal | undefined {
  switch (program?.state) {
    case "working":
      return "busy";
    case "idle":
    case "done":
    case "error":
      return "rest";
    default:
      return undefined;
  }
}

/**
 * 有程式回報時，畫面掃描的結果能不能套用：
 * - "apply"：照一般流程套用。
 * - "prompt"：只能補上提示文字（blocked 回報沒帶 msg 時）。
 * - "skip"：整個丟掉。
 */
export function programScanVerdict(
  program: ActiveProgramStatus,
  derived: AgentState | undefined,
): "apply" | "prompt" | "skip" {
  const waiting = derived === "waiting";
  switch (program.state) {
    case "blocked":
      return waiting ? "prompt" : "skip";
    case "working":
      return waiting ? "skip" : "apply";
    case "done":
    case "error":
      return waiting ? "apply" : "skip";
    case "idle":
      // 剛啟動就停在輸入框不是「完成」：Codex 啟動時會因此先誤報一次 done。
      return program.startup && derived === "done" ? "skip" : "apply";
  }
}
