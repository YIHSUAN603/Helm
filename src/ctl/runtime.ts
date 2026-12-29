// helm-ctl 的執行期記帳：stateSeq / lastEntered、prompt.seq、influencedBy、名稱、
// spawnedBy、最近關掉的 session。
//
// 為什麼放在獨立的 module-level map（同 scanState），而不是 Session 的欄位：
// - 只有 spawnedBy 會另外寫進快照（§12.6）。其他資料只在本次執行有效，放在
//   Session 外就不用在 sessionSnapshotSchema 逐一排除。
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
import { nameIndex } from "./names";
import type { FirstMessageState } from "./firstMessage";
import {
  withSendInfluence,
  withSpawnInfluence,
  withoutSession,
  type InfluenceMap,
} from "./influence";

const stateBooks = new Map<string, StateBook>();
const promptBooks = new Map<string, PromptBook>();
let influence: InfluenceMap = new Map();
/** id → 名稱（§12.3 ①）。session 關閉即釋放，名稱可以給下一個 session 用。 */
const names = new Map<string, string>();
/**
 * id → 直接建立者的 id（§12.3 ③）。session 關閉後它自己的那一筆也保留：A 開 B、
 * B 開 C、B 先關掉，close A --tree 仍要經由 B 找到 C（見 lineage.ts）。id 不會
 * 重用，一筆只有兩個字串，隨本次執行建立過的 session 數成長，可以忽略。
 */
let spawnedBy = new Map<string, string>();
/** `new --prompt` 的第一句狀態（§12.3 ②）；session 關閉時刪除。 */
const firstMessages = new Map<string, FirstMessageState>();
/** `new --shared` 開出的 session；關閉時刪除，不持久化。 */
const shared = new Set<string>();
/** PTY 的結束碼（不明時為 null）；session 關閉時刪除。 */
const exitCodes = new Map<string, number | null>();
/**
 * 所有 session 共用的遞增時間軸（`wait --children --since` 的 cursor）。從現在的毫秒數
 * 起跳，Helm 重啟後舊的 cursor 才不會比新的事件還大。
 */
let tick = Date.now();
/** 結束的 tick：PTY 結束或 session 關閉，取先發生的。關閉後保留到 closedIds 淘汰。 */
const endedAt = new Map<string, number>();
/** 最近關掉的 session（新的在尾端）。只給 wait 判斷「已結束」用，有上限。 */
const closedIds: string[] = [];
/** 最近關掉的 session 的名稱 → id，與 closedIds 同步裁切。 */
const closedNames = new Map<string, string>();
const CLOSED_IDS_CAP = 200;
const listeners = new Set<() => void>();
let started = false;

function sync(sessions: readonly Session[]): void {
  const alive = new Set<string>();
  for (const s of sessions) {
    alive.add(s.id);
    const book = stateBooks.get(s.id);
    const next = book
      ? advanceStateBook(book, s.agentState, tick + 1)
      : initialStateBook(s.agentState, tick + 1);
    if (next !== book) tick += 1;
    stateBooks.set(s.id, next);
    if (s.status === "exited" && !endedAt.has(s.id)) endedAt.set(s.id, ++tick);
    const prompt = promptBooks.get(s.id) ?? INITIAL_PROMPT_BOOK;
    promptBooks.set(s.id, advancePromptBook(prompt, currentPrompt(s)));
  }
  for (const id of [...stateBooks.keys()]) {
    if (alive.has(id)) continue;
    stateBooks.delete(id);
    promptBooks.delete(id);
    influence = withoutSession(influence, id);
    const name = names.get(id);
    if (name !== undefined) {
      // 先刪再設：同一個名稱被重複使用過時，對到的是最近關掉的那一個。
      closedNames.delete(name);
      closedNames.set(name, id);
      names.delete(id);
    }
    firstMessages.delete(id);
    shared.delete(id);
    exitCodes.delete(id);
    if (!endedAt.has(id)) endedAt.set(id, ++tick);
    closedIds.push(id);
    if (closedIds.length > CLOSED_IDS_CAP) {
      for (const dropped of closedIds.splice(0, closedIds.length - CLOSED_IDS_CAP)) {
        endedAt.delete(dropped);
        for (const [n, nid] of closedNames) if (nid === dropped) closedNames.delete(n);
      }
    }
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
    emitChange();
  });
}

function emitChange(): void {
  for (const fn of [...listeners]) {
    try {
      fn();
    } catch (e) {
      console.error("[helm-ctl] wait listener failed:", e);
    }
  }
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

export function currentTick(): number {
  return tick;
}

export function endedAtOf(id: string): number | null {
  return endedAt.get(id) ?? null;
}

export function sharedIds(): ReadonlySet<string> {
  return shared;
}

/** 在 setStatus("exited") 之前呼叫：等待中的 wait 會在那一刻讀結束碼。 */
export function recordExitCode(id: string, code: number | null): void {
  if (stateBooks.has(id)) exitCodes.set(id, code);
}

export function exitCodeOf(id: string): number | null {
  return exitCodes.get(id) ?? null;
}

export function nameOf(id: string): string | null {
  return names.get(id) ?? null;
}

export function spawnedByOf(id: string): string | null {
  return spawnedBy.get(id) ?? null;
}

/** 存活 session 的名稱 → id。 */
export function currentNames(): ReadonlyMap<string, string> {
  return nameIndex(names);
}

export function recentlyClosedNames(): ReadonlyMap<string, string> {
  return closedNames;
}

export function currentSpawnedBy(): ReadonlyMap<string, string> {
  return spawnedBy;
}

/** 啟動期間已記下的建立關係優先。 */
export function restoreSpawnedBy(saved: ReadonlyMap<string, string>): void {
  const merged = new Map([...saved, ...spawnedBy]);
  if (merged.size === spawnedBy.size) return;
  spawnedBy = merged;
  emitChange();
}

export function firstMessageOf(id: string): FirstMessageState | null {
  return firstMessages.get(id) ?? null;
}

/**
 * 更新第一句的狀態並通知 wait（`wait --until prompted` 等的就是這個）。
 * session 已經關掉時不記：sync 已經清過它的資料，記了就永遠不會被刪。
 */
export function setFirstMessage(id: string, state: FirstMessageState): void {
  if (!stateBooks.has(id)) return;
  firstMessages.set(id, state);
  emitChange();
}

/**
 * new／split 開出子 session：記 influencedBy、spawnedBy 與名稱。
 *
 * 呼叫端負責在「同一個同步區段」裡先確認名稱沒被占用再建立 session —— JS 是
 * 單執行緒，檢查與這裡之間沒有 await 就不會有兩個請求搶到同一個名稱。
 */
export function recordSpawn(caller: string, child: string, name: string | undefined, isShared = false): void {
  influence = withSpawnInfluence(influence, caller, child);
  if (spawnedBy.get(child) !== caller) spawnedBy = new Map(spawnedBy).set(child, caller);
  if (name !== undefined) names.set(child, name);
  if (isShared) shared.add(child);
  // 建立 session 時的通知早於這筆紀錄，補一次，ACP 的 worker 列才看得到它。
  emitChange();
}

export function recordSendInfluence(caller: string, target: string): void {
  influence = withSendInfluence(influence, caller, target);
}
