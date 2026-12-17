// helm-ctl 的執行期記帳：stateSeq / lastEntered、prompt.seq、influencedBy、最近
// 關掉的 session。
//
// 為什麼放在獨立的 module-level map（同 scanState），而不是 Session 的欄位：
// - 這些都是「本次執行」的資料，不能寫進 sessions.json（理由同 agentState 不
//   持久化）。放在 Session 上，每加一個欄位都得記得在 sessionSnapshotSchema 排除；
//   放在這裡，快照在結構上就碰不到它們。
// - 記帳靠訂閱 session store 推導（每次 set 都比對前後的 agentState 與提示），
//   不必在 setAgentState / clearApproval 等每個寫入點各插一行，sessions.ts 也就
//   不用跟著改。zustand 的 listener 在每次 set 後同步呼叫，所以不會漏掉任何一次
//   轉移 —— 包括同一個 tick 內的 waiting → thinking → done。
//
// listener 在 store setter 的呼叫堆疊裡執行：這裡丟出的例外會一路炸回
// setAgentState 的呼叫端（PTY 掃描、hook 事件），所以整段包 try/catch。
import { useSessionStore, type Session } from "../store/sessions";
import {
  advancePromptBook,
  advanceStateBook,
  initialStateBook,
  INITIAL_PROMPT_BOOK,
  type PromptBook,
  type StateBook,
} from "./waitFor";
import { currentPrompt } from "./sessionView";
import {
  withSendInfluence,
  withSpawnInfluence,
  withoutSession,
  type InfluenceMap,
} from "./influence";

const stateBooks = new Map<string, StateBook>();
const promptBooks = new Map<string, PromptBook>();
let influence: InfluenceMap = new Map();
/** 最近關掉的 session（新的在尾端）。只給 wait 判斷「已結束」用，有上限。 */
const closedIds: string[] = [];
const CLOSED_IDS_CAP = 200;
const listeners = new Set<() => void>();
let started = false;

function sync(sessions: readonly Session[]): void {
  const alive = new Set<string>();
  for (const s of sessions) {
    alive.add(s.id);
    const book = stateBooks.get(s.id);
    stateBooks.set(s.id, book ? advanceStateBook(book, s.agentState) : initialStateBook(s.agentState));
    const prompt = promptBooks.get(s.id) ?? INITIAL_PROMPT_BOOK;
    promptBooks.set(s.id, advancePromptBook(prompt, currentPrompt(s)));
  }
  for (const id of [...stateBooks.keys()]) {
    if (alive.has(id)) continue;
    stateBooks.delete(id);
    promptBooks.delete(id);
    influence = withoutSession(influence, id);
    closedIds.push(id);
    if (closedIds.length > CLOSED_IDS_CAP) closedIds.splice(0, closedIds.length - CLOSED_IDS_CAP);
  }
}

/** 開始記帳（冪等）。在 bootstrap 一開始呼叫，越早越不會漏掉第一次轉移。 */
export function startCtlRuntime(): void {
  if (started) return;
  started = true;
  sync(useSessionStore.getState().sessions);
  useSessionStore.subscribe((state, prev) => {
    if (state.sessions === prev.sessions && state.activeId === prev.activeId) return;
    try {
      if (state.sessions !== prev.sessions) sync(state.sessions);
    } catch (e) {
      console.error("[helm-ctl] runtime bookkeeping failed:", e);
    }
    for (const fn of [...listeners]) {
      try {
        fn();
      } catch (e) {
        console.error("[helm-ctl] wait listener failed:", e);
      }
    }
  });
}

/**
 * 記帳更新之後才通知（wait 用這個，而不是直接訂閱 session store）：直接訂閱的話
 * listener 的先後取決於註冊順序，可能讀到還沒加 1 的 stateSeq。
 */
export function onCtlRuntimeChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function stateBookOf(id: string): StateBook {
  return stateBooks.get(id) ?? initialStateBook(undefined);
}

export function promptSeqOf(id: string): number {
  return promptBooks.get(id)?.seq ?? 0;
}

export function currentInfluence(): InfluenceMap {
  return influence;
}

export function recentlyClosedIds(): readonly string[] {
  return closedIds;
}

export function recordSpawnInfluence(caller: string, child: string): void {
  influence = withSpawnInfluence(influence, caller, child);
}

export function recordSendInfluence(caller: string, target: string): void {
  influence = withSendInfluence(influence, caller, target);
}
