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
import type { ChildrenMode, WaitUntil } from "./protocol.ts";
import type { FirstMessageState } from "./firstMessage.ts";

export interface StateBook {
  seq: number;
  state: AgentState | undefined;
  lastEntered: Partial<Record<AgentState, number>>;
  /**
   * 同上，但以全域遞增的 tick 計：所有 session 共用一條時間軸，`wait --children
   * --since` 才能只用一個數字表示「看到哪裡」，連之後才開的子 session 也適用。
   */
  changedAt: number;
  enteredAt: Partial<Record<AgentState, number>>;
}

/** 第一次看到這個 session。目前若已有狀態，記成「在 seq 0 進入」。 */
export function initialStateBook(state: AgentState | undefined, tick = 0): StateBook {
  return {
    seq: 0,
    state,
    lastEntered: state ? { [state]: 0 } : {},
    changedAt: tick,
    enteredAt: state ? { [state]: tick } : {},
  };
}

/**
 * 狀態改變 → seq +1，並記下進入新狀態的 seq。沒變時回傳同一個參照（呼叫端
 * 在 PTY 輸出頻率上被叫，可以據此短路）。回到 undefined（clearApproval、PTY
 * 結束）也算一次改變，只是沒有 lastEntered 可記。
 */
export function advanceStateBook(book: StateBook, next: AgentState | undefined, tick = 0): StateBook {
  if (book.state === next) return book;
  const seq = book.seq + 1;
  return {
    seq,
    state: next,
    lastEntered: next ? { ...book.lastEntered, [next]: seq } : book.lastEntered,
    changedAt: tick,
    enteredAt: next ? { ...book.enteredAt, [next]: tick } : book.enteredAt,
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
  /** 目前的 error 是程式自己回報的，不是畫面掃描推測（後者會誤判，不能讓 wait 提早失敗）。 */
  failed?: boolean;
  /** `new --prompt` 的第一句狀態；沒有這個工作時為 null。 */
  firstMessage?: FirstMessageState | null;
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
 * - prompted：`new --prompt` 的第一句不再是 pending（已送出或已放棄）；沒有這個
 *   工作的 session 立即成立。與 after 無關。
 *
 * until 有多個時任一成立即可。
 */
export function matchesWait(until: WaitUntil | readonly WaitUntil[], view: WaitView, after?: number): boolean {
  if (typeof until !== "string") return until.some((u) => matchesWait(u, view, after));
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
    case "prompted":
      return view.firstMessage !== "pending";
  }
}

/**
 * 還沒 done，而且這一輪不會 done 了：已出錯或已結束。只適用 `--until done`；給了 after
 * 時，N 之前就有的錯誤是上一輪的，不算。同時等 waiting 或 error 也一樣（出錯或結束後
 * 都不會再發生）；還等著 idle、exit 等其他條件時就不算等不到。
 */
export function cannotFinish(until: WaitUntil | readonly WaitUntil[], view: WaitView, after?: number): boolean {
  const list = [until].flat();
  if (!list.includes("done") || !list.every((u) => u === "done" || u === "waiting" || u === "error")) return false;
  return view.exited || (view.failed === true && (after === undefined || enteredAfter(view, "error", after)));
}

/** 已關閉的 session 是否滿足條件：只有「結束」本身算數。 */
export function goneMatches(until: readonly WaitUntil[]): boolean {
  return until.includes("exit") || until.includes("finished");
}

export interface ChildrenVerdict {
  matched: boolean;
  /** 快照裡符合條件的存活子 session（依快照順序）。 */
  matchedIds: string[];
  /** 快照裡已經關閉的子 session。 */
  goneIds: string[];
  /** 不符合條件、而且已出錯或結束的存活子 session（只在 `done` 時會有）。 */
  failedIds: string[];
  /** 再等也不可能成立（需要的子 session 已經關掉或出錯）→ handler 回 failed 或 gone。 */
  impossible: boolean;
}

/**
 * `wait --children --any|--all` 是否成立（§12.3 ③）。
 *
 * - 子 session 的範圍是第一次輪詢時的快照（CLI 之後帶回的 after 表的鍵），等待
 *   途中才開出來的子 session 不算。
 * - 每個子 session：此刻符合，或在它自己的基準 seq 之後進入過該狀態。後者讓狀態
 *   一閃即逝、或落在兩次長輪詢之間都不會漏；前者讓第一次輪詢時已經 done 的子
 *   session 在之後的輪詢裡仍然算數（--all 才等得完）。
 * - 已關閉的子 session 只滿足 exit / finished；其他條件下，--all 有任一個關了、
 *   --any 全部都關了，就不可能成立。等 done 時，出錯或結束的子 session 同樣處理
 *   （看此刻，不看基準：第一次輪詢前就出錯的也不會自己變成 done）。
 */
export function evaluateChildren(
  until: readonly WaitUntil[],
  mode: ChildrenMode,
  snapshot: readonly string[],
  views: ReadonlyMap<string, WaitView>,
  after: Readonly<Record<string, number>> | undefined,
): ChildrenVerdict {
  const matchedIds: string[] = [];
  const goneIds: string[] = [];
  const failedIds: string[] = [];
  for (const id of snapshot) {
    const view = views.get(id);
    if (!view) {
      goneIds.push(id);
      continue;
    }
    const base = after?.[id];
    if (matchesWait(until, view) || (base !== undefined && matchesWait(until, view, base))) {
      matchedIds.push(id);
    } else if (cannotFinish(until, view)) {
      failedIds.push(id);
    }
  }
  const goneOk = goneMatches(until);
  const satisfied = matchedIds.length + (goneOk ? goneIds.length : 0);
  const matched =
    snapshot.length > 0 && (mode === "any" ? satisfied > 0 : satisfied === snapshot.length);
  const lost = goneIds.length + failedIds.length;
  const impossible =
    !matched && !goneOk && (mode === "all" ? lost > 0 : lost === snapshot.length);
  return { matched, matchedIds, goneIds, failedIds, impossible };
}

export interface ChildNews {
  id: string;
  /** 以 tick 計的狀態（stateSeq = changedAt、lastEntered = enteredAt）；已關閉時為 null。 */
  view: WaitView | null;
  /** 結束的 tick：PTY 結束或 session 關閉，取先發生的；還在執行時為 null。 */
  endedAt: number | null;
}

/**
 * `wait --children --any --since N`：只看 N 之後的變化，任一個有就成立。
 *
 * 範圍不是快照：N 之後才開的子 session 也算。結束只在 endedAt > N 時算一次，所以
 * 先結束、後來才關閉的不會再回報。沒有新消息、而且已沒有子 session 還可能達成條件
 * 時為 impossible，否則呼叫端會永遠等下去。
 */
export function evaluateChildrenSince(
  until: readonly WaitUntil[],
  children: readonly ChildNews[],
  since: number,
): ChildrenVerdict {
  const matchedIds: string[] = [];
  const goneIds: string[] = [];
  const failedIds: string[] = [];
  let hopeful = 0;
  for (const { id, view, endedAt } of children) {
    const justEnded = endedAt !== null && endedAt > since;
    if (!view) {
      if (justEnded) goneIds.push(id);
    } else if (matchesWait(until, { ...view, exited: justEnded }, since)) {
      matchedIds.push(id);
    } else if (cannotFinish(until, view)) {
      failedIds.push(id);
    } else if (!view.exited) {
      hopeful += 1;
    }
  }
  const matched = matchedIds.length > 0 || (goneMatches(until) && goneIds.length > 0);
  return { matched, matchedIds, goneIds, failedIds, impossible: !matched && hopeful === 0 };
}
