// `wait` 的條件判斷與它依賴的執行期記帳（docs/scripting-design.md §4.2）。純函式。
//
// 競態問題：`send` 之後接 `wait --until done`，送出當下 session 可能還停在上一輪
// 的 done，只看「此刻的狀態」會立刻返回。所以每個 session 記一個 stateSeq
// （agentState 每變一次 +1）和 lastEntered[state]（最近一次進入該狀態時的 seq），
// `--after N` 比的是「N 之後有沒有發生過進入這個狀態的邊緣」，狀態一閃即逝、或落
// 在兩次長輪詢之間都不會漏。
//
// prompt.seq 也在這裡：每出現一個新的提示 +1，讓 approve --seq 能偵測「看到 A、
// 核准了 B」。
//
// 這些全是執行期資料，不寫進快照，理由同 agentState 不持久化。
import type { AgentState, PromptKind } from "../agents/types";
import { isBusyState } from "../store/notificationRouter.ts";
import type { WaitUntil } from "./protocol.ts";

export interface StateBook {
  seq: number;
  state: AgentState | undefined;
  lastEntered: Partial<Record<AgentState, number>>;
}

/** 第一次看到這個 session。目前若已有狀態，記成「在 seq 0 進入」。 */
export function initialStateBook(state: AgentState | undefined): StateBook {
  return { seq: 0, state, lastEntered: state ? { [state]: 0 } : {} };
}

/**
 * 狀態改變 → seq +1，並記下進入新狀態的 seq。沒變時回傳同一個參照（呼叫端
 * 在 PTY 輸出頻率上被叫，可以據此短路）。回到 undefined（clearApproval、PTY
 * 結束）也算一次改變，只是沒有 lastEntered 可記。
 */
export function advanceStateBook(book: StateBook, next: AgentState | undefined): StateBook {
  if (book.state === next) return book;
  const seq = book.seq + 1;
  return {
    seq,
    state: next,
    lastEntered: next ? { ...book.lastEntered, [next]: seq } : book.lastEntered,
  };
}

export interface PromptBook {
  seq: number;
  /** 目前提示的比對鍵；null = 沒有提示。 */
  key: string | null;
}

export const INITIAL_PROMPT_BOOK: PromptBook = { seq: 0, key: null };

/**
 * 提示換了（且新的不是「沒有」）→ seq +1。比對 kind + 文字：同一個 dialog 的
 * 提示文字若被換成更精確的版本（hook 補上 scan 抓到的那一行），也算新提示 ——
 * 這會讓帶舊 seq 的 approve 回 stale，是刻意偏保守的那一邊：寧可讓腳本重讀一次，
 * 也不要核准一個它沒看過的文字。
 */
export function advancePromptBook(
  book: PromptBook,
  prompt: { kind: PromptKind; text: string } | null,
): PromptBook {
  const key = prompt ? `${prompt.kind}\u0000${prompt.text}` : null;
  if (key === book.key) return book;
  return { seq: key === null ? book.seq : book.seq + 1, key };
}

export interface WaitView {
  state: AgentState | undefined;
  stateSeq: number;
  lastEntered: Partial<Record<AgentState, number>>;
  /** PTY 是否已結束（Session.status === "exited"，一旦結束就不會回頭）。 */
  exited: boolean;
}

function enteredAfter(view: WaitView, state: AgentState, after: number): boolean {
  const at = view.lastEntered[state];
  return at !== undefined && at > after;
}

/**
 * `wait --until <until> [--after N]` 是否成立。
 *
 * - 沒給 after：只看目前狀態。
 * - 給了 after：done / error / waiting 要求 N 之後進入過該狀態（看邊緣不看現況）。
 * - finished：done、error 任一成立，或 PTY 已結束。
 * - idle：目前不在 busy（isBusyState，與通知管線同一個定義）。給了 after 時另外
 *   要求 N 之後狀態有變過 —— 否則 `send` 完立刻 `wait --until idle` 會在 agent
 *   還沒開始想之前就返回。代價：沒有 agent 的純 shell 狀態永遠不變，帶 after 的
 *   idle 只會等到 CLI 的 --timeout。
 * - exit：PTY 已結束。結束是終態，與 after 無關。
 */
export function matchesWait(until: WaitUntil, view: WaitView, after?: number): boolean {
  const edge = after !== undefined;
  switch (until) {
    case "exit":
      return view.exited;
    case "done":
    case "error":
    case "waiting":
      return edge ? enteredAfter(view, until, after) : view.state === until;
    case "finished":
      if (view.exited) return true;
      return edge
        ? enteredAfter(view, "done", after) || enteredAfter(view, "error", after)
        : view.state === "done" || view.state === "error";
    case "idle":
      if (isBusyState(view.state)) return false;
      return edge ? view.exited || view.stateSeq > after : true;
  }
}
