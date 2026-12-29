// helm-ctl wait 條件與 stateSeq / lastEntered / prompt.seq 記帳（§4.2）的純函式測試。
// 執行：node --experimental-strip-types tests/ctl-wait-for.test.ts
import assert from "node:assert";
import {
  INITIAL_PROMPT_BOOK,
  advancePromptBook,
  advanceStateBook,
  cannotFinish,
  evaluateChildren,
  evaluateChildrenSince,
  initialStateBook,
  matchesWait,
  type StateBook,
  type ChildNews,
  type WaitView,
} from "../src/ctl/waitFor.ts";
import type { AgentState } from "../src/agents/types.ts";

let passed = 0;
function check(name: string, cond: boolean) {
  assert.ok(cond, `FAIL: ${name}`);
  passed++;
  console.log(`  ok - ${name}`);
}

function run(states: (AgentState | undefined)[], start?: AgentState): StateBook {
  let book = initialStateBook(start);
  for (const s of states) book = advanceStateBook(book, s);
  return book;
}

function view(book: StateBook, exited = false): WaitView {
  return { state: book.state, stateSeq: book.seq, lastEntered: book.lastEntered, exited };
}

// 記帳
check("初始 seq 0", initialStateBook(undefined).seq === 0);
check("初始已有狀態 → lastEntered 記在 0", initialStateBook("done").lastEntered.done === 0);
const b0 = initialStateBook(undefined);
check("狀態沒變 → 同一個參照", advanceStateBook(b0, undefined) === b0);
const b1 = run(["thinking", "tool", "thinking", "done"]);
check("每次改變 +1", b1.seq === 4);
check("lastEntered 記最近一次進入", b1.lastEntered.thinking === 3 && b1.lastEntered.tool === 2 && b1.lastEntered.done === 4);
const b2 = advanceStateBook(b1, undefined);
check("回到 undefined 也算改變", b2.seq === 5 && b2.state === undefined);
check("undefined 不寫 lastEntered", b2.lastEntered.done === 4);

// 競態：送出時還停在上一輪的 done
const prevDone = run(["thinking", "done"]); // seq 2，目前 done
const sentAt = prevDone.seq;
check("沒給 after：目前 done 就成立", matchesWait("done", view(prevDone)));
check("給了 after：上一輪的 done 不算", !matchesWait("done", view(prevDone), sentAt));
const afterThinking = advanceStateBook(prevDone, "thinking");
check("新一輪 thinking 中仍不成立", !matchesWait("done", view(afterThinking), sentAt));
const afterDone = advanceStateBook(afterThinking, "done");
check("新一輪 done → 成立", matchesWait("done", view(afterDone), sentAt));
// 一閃即逝：done 之後馬上又 thinking，長輪詢錯過了那一刻
const flashed = advanceStateBook(afterDone, "thinking");
check("done 一閃即逝也不會漏（比的是邊緣不是現況）", matchesWait("done", view(flashed), sentAt));

// error / waiting
const toErr = run(["thinking", "error"]);
check("error 邊緣", matchesWait("error", view(toErr), 0));
check("error 不滿足 done", !matchesWait("done", view(toErr), 0));
const toWait = run(["thinking", "waiting"]);
check("waiting 邊緣", matchesWait("waiting", view(toWait), 0));
check("waiting 現況", matchesWait("waiting", view(toWait)));

// finished
check("finished：done 或 error", matchesWait("finished", view(toErr), 0) && matchesWait("finished", view(afterDone), sentAt));
check("finished：thinking 中不成立", !matchesWait("finished", view(afterThinking), sentAt));
check("finished：PTY 結束算成立（不論 after）", matchesWait("finished", view(afterThinking, true), 999));

// idle
check("idle：thinking / tool / waiting 都算 busy", ["thinking", "tool", "waiting"].every(
  (s) => !matchesWait("idle", view(run([s as AgentState]))),
));
check("idle：沒 agent 狀態 → 成立", matchesWait("idle", view(initialStateBook(undefined))));
check("idle 給 after：狀態沒動過不成立（送出前還沒開始想）", !matchesWait("idle", view(prevDone), sentAt));
check("idle 給 after：之後回到非 busy → 成立", matchesWait("idle", view(afterDone), sentAt));
check("idle 給 after：PTY 結束 → 成立", matchesWait("idle", view(prevDone, true), sentAt));

// exit
check("exit：PTY 還在 → 不成立", !matchesWait("exit", view(afterDone)));
check("exit：結束是終態，與 after 無關", matchesWait("exit", view(afterDone, true), 12345));

// prompt.seq
const p1 = advancePromptBook(INITIAL_PROMPT_BOOK, { kind: "approval", text: "Bash: ls" });
check("新提示 +1", p1.seq === 1);
check("同一個提示不變（同參照）", advancePromptBook(p1, { kind: "approval", text: "Bash: ls" }) === p1);
const p2 = advancePromptBook(p1, { kind: "approval", text: "Bash: rm" });
check("提示換了 +1（看到 A、核准 B 會被擋）", p2.seq === 2);
const p3 = advancePromptBook(p2, null);
check("提示消失不 +1", p3.seq === 2 && p3.key === null);
const p4 = advancePromptBook(p3, { kind: "approval", text: "Bash: rm" });
check("同樣文字的提示再次出現也算新提示", p4.seq === 3);
const p5 = advancePromptBook(p4, { kind: "question", text: "Bash: rm" });
check("kind 不同也算新提示", p5.seq === 4);

// prompted（§12.3 ②）
const promptBase = view(run([]));
check("prompted：沒有第一句工作 → 成立", matchesWait("prompted", { ...promptBase, firstMessage: null }));
check("prompted：pending → 不成立", !matchesWait("prompted", { ...promptBase, firstMessage: "pending" }));
check(
  "prompted：sent / expired → 成立",
  matchesWait("prompted", { ...promptBase, firstMessage: "sent" }) &&
    matchesWait("prompted", { ...promptBase, firstMessage: "expired" }),
);

// wait --children（§12.3 ③）
const busyChild = run(["thinking"]); // seq 1，thinking
const doneChild = run(["thinking", "done"]); // seq 2，done
const flashChild = run(["thinking", "done", "thinking"]); // seq 3，在 seq 2 進入過 done
const views = new Map<string, WaitView>([
  ["a", view(busyChild)],
  ["b", view(doneChild)],
  ["c", view(flashChild)],
]);
const ev = (
  until: Parameters<typeof evaluateChildren>[0][number],
  mode: "any" | "all",
  snap: string[],
  after?: Record<string, number>,
) => evaluateChildren([until], mode, snap, views, after);

check("any：有一個此刻 done → 成立，只列符合的", (() => {
  const v = ev("done", "any", ["a", "b"]);
  return v.matched && JSON.stringify(v.matchedIds) === '["b"]';
})());
check("all：有一個還在忙 → 不成立", !ev("done", "all", ["a", "b"]).matched);
check("all：第一次就 done 的在之後的輪詢仍算數", ev("done", "all", ["b"], { b: 2 }).matched);
check("基準之後一閃而過的 done 也算", ev("done", "any", ["c"], { c: 1 }).matched);
check("基準之前的 done 不算", !ev("done", "any", ["c"], { c: 2 }).matched);
check("已關閉的子 session 滿足 finished", (() => {
  const v = ev("finished", "all", ["b", "gone"]);
  return v.matched && JSON.stringify(v.goneIds) === '["gone"]';
})());
check("all + done：有一個關了 → 不可能", (() => {
  const v = ev("done", "all", ["a", "gone"]);
  return !v.matched && v.impossible;
})());
check("any + done：還有存活的就繼續等", (() => {
  const v = ev("done", "any", ["a", "gone"]);
  return !v.matched && !v.impossible;
})());
check("any + done：全部都關了 → 不可能", ev("done", "any", ["gone", "gone2"]).impossible);
check("空快照不成立", !ev("finished", "any", []).matched);

// 等 done 時 worker 已出錯或結束（額度用盡等）：提早失敗，不要等到逾時
const failed = { ...view(toErr), failed: true };
check("done：出錯就不可能了", cannotFinish("done", failed) && cannotFinish("done", failed, 0));
check("done：N 之前的錯誤是上一輪的，繼續等", !cannotFinish("done", failed, toErr.seq));
check("done：畫面掃描推測的 error 不算", !cannotFinish("done", view(toErr)));
check("done：已結束就不可能了", cannotFinish("done", view(afterThinking, true), 999));
check("其他條件不受影響", !cannotFinish("waiting", failed) && !cannotFinish("finished", failed));
views.set("bad", failed);
check("all + done：有一個出錯 → 立刻不可能", (() => {
  const v = ev("done", "all", ["a", "bad"]);
  return v.impossible && JSON.stringify(v.failedIds) === '["bad"]';
})());
check("any + done：還有人在忙就繼續等", !ev("done", "any", ["a", "bad"]).impossible);
check("any + done：其他都關了或出錯 → 不可能（含基準之前的錯誤）", ev("done", "any", ["bad", "gone"], { bad: toErr.seq, gone: 0 }).impossible);
check("finished 照樣算數", ev("finished", "all", ["b", "bad"]).matched);

// 多個條件：任一成立
const either = ["finished", "waiting"] as const;
check("finished,waiting：跳審批會返回", matchesWait(either, view(toWait), 0));
check("finished,waiting：完成也會返回", matchesWait(either, view(afterDone), sentAt));
check("finished,waiting：還在忙就不成立", !matchesWait(either, view(afterThinking), sentAt));
check("done,waiting：出錯後兩個都等不到", cannotFinish(["done", "waiting"], failed));
check("done,idle：出錯後仍可能 idle，不提早失敗", !cannotFinish(["done", "idle"], failed));

// --since：以全域 tick 計，只看游標之後的變化
const news = (id: string, states: [AgentState | undefined, number][], endedAt: number | null = null, closed = false): ChildNews => {
  let book = initialStateBook(undefined, states[0]?.[1] ?? 0);
  for (const [state, at] of states) book = advanceStateBook(book, state, at);
  return {
    id,
    endedAt,
    view: closed
      ? null
      : { state: book.state, stateSeq: book.changedAt, lastEntered: book.enteredAt, exited: endedAt !== null },
  };
};
const since = (until: ("done" | "finished" | "waiting" | "idle")[], kids: ChildNews[], at: number) => {
  const v = evaluateChildrenSince(until, kids, at);
  return v.matched ? [...v.matchedIds, ...v.goneIds].join() : v.impossible ? "impossible" : "wait";
};
const reviewed = news("a", [["thinking", 10], ["done", 11]]);
const working = news("b", [["thinking", 12]]);
check("since：看過的 done 不再返回", since(["finished"], [reviewed, working], 12) === "wait");
check("since：游標之後的 done 才返回，而且只列它", since(["finished"], [reviewed, news("b", [["thinking", 12], ["done", 13]])], 12) === "b");
check("since：再做一輪又 done 會再返回", since(["finished"], [news("a", [["done", 11], ["thinking", 13], ["done", 14]])], 12) === "a");
check("since：一閃而過的 waiting 不漏", since(["finished", "waiting"], [news("a", [["waiting", 13], ["thinking", 14]])], 12) === "a");
check("since：結束只回報一次", since(["finished"], [news("a", [], 13), working], 12) === "a" && since(["finished"], [news("a", [], 13), working], 13) === "wait");
check("since：先結束、後來才關閉的不再回報", since(["finished"], [news("a", [], 13, true), working], 13) === "wait");
check("since：關閉不滿足 done，還有別人就繼續等", since(["done"], [news("a", [], 13, true), working], 12) === "wait");
check("since：閒置但還活著的可以再派工，繼續等", since(["finished"], [reviewed], 12) === "wait");
check("since：沒有還在執行的子 session → 不可能", since(["finished"], [news("a", [], 11), news("c", [], 12, true)], 12) === "impossible");

console.log(`ctl-wait-for: ${passed} checks passed`);
