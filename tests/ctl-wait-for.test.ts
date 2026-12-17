// helm-ctl wait 條件與 stateSeq / lastEntered / prompt.seq 記帳（§4.2）的純函式測試。
// 執行：node --experimental-strip-types tests/ctl-wait-for.test.ts
import assert from "node:assert";
import {
  INITIAL_PROMPT_BOOK,
  advancePromptBook,
  advanceStateBook,
  initialStateBook,
  matchesWait,
  type StateBook,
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

console.log(`ctl-wait-for: ${passed} checks passed`);
