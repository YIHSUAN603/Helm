// 送往手機的訊息佇列：離線合併、送出途中改變、失敗處理（不需 GUI / Tauri）。
// 執行：node --experimental-strip-types tests/phone-outbox.test.ts
import assert from "node:assert";
import { Outbox } from "../src/phone/outbox.ts";
import type { TelegramButton } from "../src/ipc/telegram.ts";

let passed = 0;
function check(name: string, cond: boolean) {
  assert.ok(cond, `FAIL: ${name}`);
  passed++;
  console.log(`  ok - ${name}`);
}

const buttons: TelegramButton[] = [{ label: "ok", data: "code:a" }];
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

function setup(online = true) {
  const log: string[] = [];
  const state = { online, fail: undefined as string | undefined, hold: undefined as Promise<void> | undefined, id: 0 };
  const record = async (entry: string) => {
    log.push(entry);
    await state.hold;
    if (state.fail) throw state.fail;
  };
  const outbox = new Outbox({
    online: () => state.online,
    send: async (text, b) => { await record(`send ${text} ${b.length}`); return ++state.id; },
    edit: (id, text, b) => record(`edit ${id} ${text} ${b.length}`),
  }, 10);
  return { log, state, outbox };
}

{
  const { log, outbox } = setup();
  const message = outbox.open("s", "prompt", "a", []);
  await settle();
  outbox.update(message, "a", buttons);
  await settle();
  outbox.update(message, "a", buttons);
  outbox.close(message, () => "done");
  await settle();
  check("同一則訊息先補按鈕再移除", log.join("|") === "send a 0|edit 1 a 1|edit 1 done 0");
  outbox.update(message, "late", buttons);
  await settle();
  check("結束後不會再加回按鈕", log.length === 3);
}
{
  const { log, state, outbox } = setup();
  let release = () => {};
  state.hold = new Promise((resolve) => { release = resolve; });
  const message = outbox.open("s", "prompt", "a", buttons);
  outbox.close(message, () => "handled");
  state.hold = undefined;
  release();
  await settle();
  check("送出途中提示結束，ID 回來後移除按鈕", log.join("|") === "send a 1|edit 1 handled 0");
}
{
  const { log, state, outbox } = setup(false);
  outbox.close(outbox.open("s", "prompt", "old", buttons), () => "handled");
  const current = outbox.open("s", "prompt", "new", []);
  outbox.update(current, "new", buttons);
  outbox.open("s", "event", "done 1");
  outbox.open("s", "event", "done 2");
  outbox.open("other", "event", "other");
  outbox.open("off", "event", "removed");
  outbox.open("off", "prompt", "secret", buttons, "", "off");
  outbox.withdraw("off");
  await settle();
  check("離線時不送", log.length === 0);
  state.online = true;
  outbox.flush();
  await settle();
  check("恢復後各只送最新的一則", log.join("|") === "send new 1|send done 2 0|send other 0");
}
{
  const { log, state, outbox } = setup();
  state.fail = "network";
  const message = outbox.open("s", "prompt", "a", buttons);
  await settle();
  state.fail = undefined;
  await new Promise((resolve) => setTimeout(resolve, 30));
  check("暫時失敗會重試", log.join("|") === "send a 1|send a 1" && message.messageId === 1);

  state.fail = "rejected";
  outbox.update(message, "b", []);
  await new Promise((resolve) => setTimeout(resolve, 40));
  check("Telegram 拒絕後不再重試", log.length === 3);
}
{
  let attempts = 0;
  const outbox = new Outbox({
    online: () => true,
    send: async () => 1,
    edit: async () => {
      if (++attempts <= 6) throw "network";
    },
  }, 1);
  const question = outbox.open("s", "chat", "question");
  await settle();
  outbox.close(question, () => "handled");
  for (let i = 0; i < 100 && question.doneAt === undefined; i++) await settle();
  check("一直在線，結束提示連續六次失敗後仍能送達",
    attempts === 7 && question.doneAt !== undefined && question.shown?.text === "handled");
}
{
  let allowed = true;
  let attempts = 0;
  const outbox = new Outbox({
    online: () => true,
    allowed: () => allowed,
    send: async () => {
      if (++attempts === 5) allowed = false;
      throw "network";
    },
    edit: async () => {},
  }, 1);
  const message = outbox.open("s", "chat", "question");
  for (let i = 0; i < 100 && message.doneAt === undefined; i++) await settle();
  outbox.reset();
  check("延長重試間隔後仍會檢查權限，撤權後不送", attempts === 5 && message.doneAt !== undefined && message.messageId === undefined);
}
{
  const { log, state, outbox } = setup();
  state.fail = "network";
  const message = outbox.open("s", "prompt", "a", buttons);
  outbox.close(message, () => "handled");
  outbox.open("s", "event", "x");
  outbox.withdraw("s");
  await settle();
  state.fail = undefined;
  await new Promise((resolve) => setTimeout(resolve, 30));
  check("過期的訊息送出失敗後不補送", log.join("|") === "send a 1");
}
{
  const { log, state, outbox } = setup();
  const message = outbox.open("s", "prompt", "[summary]", buttons, "summary");
  await settle();
  state.online = false;
  outbox.update(message, "[full command]", buttons, "full command");
  outbox.close(message, (body) => `${body} handled`);
  state.online = true;
  outbox.flush();
  await settle();
  check("離線期間結束：只用已送達的內容更新結果", log.join("|") === "send [summary] 1|edit 1 summary handled 0");
}
{
  const { log, state, outbox } = setup();
  const message = outbox.open("s", "prompt", "[summary]", [], "summary");
  await settle();
  let release = () => {};
  state.hold = new Promise((resolve) => { release = resolve; });
  outbox.update(message, "[full]", buttons, "full");
  outbox.close(message, (body) => `${body} handled`);
  state.hold = undefined;
  release();
  await settle();
  check("修改途中結束：以實際送達的內容更新結果", log.at(-1) === "edit 1 full handled 0");
}
// 關閉權限：離線期間取得的完整內容不能在重連後送出，不論提示是否已經結束。
for (const closedFirst of [false, true]) {
  const { log, state, outbox } = setup();
  const message = outbox.open("s", "prompt", "summary", buttons, "summary", "off");
  await settle();
  state.online = false;
  outbox.update(message, "full command", buttons, "full command");
  if (closedFirst) outbox.close(message, (body) => `${body} handled`);
  outbox.withdraw("s");
  state.online = true;
  outbox.flush();
  await settle();
  check(`關閉權限後只移除按鈕${closedFirst ? "（提示已先結束）" : ""}`, log.join("|") === "send summary 1|edit 1 off 0");
}
{
  const { log, state, outbox } = setup();
  let release = () => {};
  state.hold = new Promise((resolve) => { release = resolve; });
  outbox.open("s", "prompt", "a", buttons, "", "off");
  outbox.withdraw("s");
  state.hold = undefined;
  release();
  await settle();
  check("送出途中關閉權限，ID 回來後換掉內容", log.join("|") === "send a 1|edit 1 off 0");
}
{
  const { log, state, outbox } = setup(false);
  const message = outbox.open("s", "prompt", "old", buttons);
  outbox.hold(message);
  state.online = true;
  outbox.flush();
  await settle();
  check("暫停的內容重連時不送", log.length === 0);
  outbox.update(message, "new", []);
  await settle();
  check("重新確認後只送最新內容", log.join("|") === "send new 0");
  outbox.hold(message);
  outbox.close(message, () => "handled");
  await settle();
  check("暫停期間結束仍會更新結果", log.at(-1) === "edit 1 handled 0");
}
{
  const { log, state, outbox } = setup(false);
  const message = outbox.open("s", "prompt", "old", buttons);
  outbox.hold(message);
  outbox.dropButtons(message, "old, answered");
  state.online = true;
  outbox.flush();
  await settle();
  check("暫停中按鍵：未送出的內容仍不送", log.length === 0);
  outbox.update(message, "new", []);
  await settle();
  check("之後照常送出最新內容", log.join("|") === "send new 0");
}
{
  const { log, state, outbox } = setup();
  const message = outbox.open("s", "prompt", "shown", buttons, "shown");
  await settle();
  state.online = false;
  outbox.update(message, "old", buttons, "old");
  outbox.hold(message);
  outbox.dropButtons(message, "old, answered");
  state.online = true;
  outbox.flush();
  await settle();
  check("暫停中按鍵：只移除手機上的按鈕，文字不變", log.join("|") === "send shown 1|edit 1 shown 0" && message.held);
  outbox.close(message, (body) => `${body} handled`);
  await settle();
  check("暫停中的內容不算已送達", log.at(-1) === "edit 1 shown handled 0");
}
{
  const { log, outbox } = setup();
  const message = outbox.open("s", "prompt", "a", buttons);
  await settle();
  outbox.dropButtons(message, "a, answered");
  await settle();
  check("沒有暫停時直接換成說明", log.at(-1) === "edit 1 a, answered 0");
}
{
  const { log, state, outbox } = setup(false);
  outbox.open("s", "event", "x");
  outbox.reset();
  state.online = true;
  outbox.flush();
  await settle();
  check("換了配對對象時全部丟棄", log.length === 0);
}

{
  const { log, state, outbox } = setup(false);
  const first = outbox.open("s", "chat", "working 1", [], "working 1", "removed");
  outbox.open("s", "chat", "working 2", [], "working 2", "removed");
  outbox.open("s", "note", "part 1");
  outbox.open("s", "note", "part 2");
  outbox.settle(first, "result 1");
  state.online = true;
  outbox.flush();
  await settle();
  check("對話訊息不互相取代，離線時只送最後的結果",
    log.join("|") === "send result 1 0|send working 2 0|send part 1 0|send part 2 0");
}
{
  const { log, state, outbox } = setup();
  const delivered = outbox.open("s", "chat", "working", [], "working", "removed");
  const running = outbox.open("s", "chat", "running", [], "running", "removed");
  const undelivered = outbox.open("s", "chat", "third", [], "third", "removed");
  await settle();
  outbox.settle(delivered, "result", buttons);
  await settle();
  state.online = false;
  outbox.settle(undelivered, "SECRET");
  outbox.open("s", "note", "SECRET part");
  outbox.update(running, "SECRET running", [], "SECRET running");
  outbox.withdraw("s", ["chat", "note"]);
  state.online = true;
  log.length = 0;
  outbox.flush();
  await settle();
  check("收回對話：已送達的結果只移除按鈕，其餘不送出內容",
    log.sort().join("|") === "edit 1 result 0|edit 2 removed 0|edit 3 removed 0");
}
{
  const { log, outbox } = setup();
  outbox.open("s", "prompt", "approval", buttons, "approval", "removed");
  await settle();
  outbox.withdraw("s", ["chat", "note"]);
  await settle();
  check("只收回對話時，審批訊息不受影響", log.length === 1);
}
{
  const { log, state, outbox } = setup(false);
  for (const title of ["one", "two"]) outbox.open("s", "question", title, [], title, "removed");
  state.online = true;
  outbox.flush();
  await settle();
  check("非同步提問不互相取代", log.join("|") === "send one 0|send two 0");
  outbox.withdraw("s");
  await settle();
  check("撤權時所有已送達的非同步提問都換成撤權說明", log.slice(2).join("|") === "edit 1 removed 0|edit 2 removed 0");
}

{
  const { log, state, outbox } = setup();
  let release = () => {};
  state.hold = new Promise((resolve) => { release = resolve; });
  for (const part of ["1", "2", "3"]) outbox.open("s", "note", part);
  await settle();
  check("前一則送達之前不交出下一則", log.join("|") === "send 1 0");
  outbox.withdraw("s", ["note"]);
  outbox.open("other", "note", "x");
  state.hold = undefined;
  release();
  await settle();
  check("途中收回權限：其餘分段不送，其他終端不受影響", log.join("|") === "send 1 0|send x 0");
}
{
  const log: string[] = [];
  const revoked = new Set<string>();
  const outbox = new Outbox({
    online: () => true,
    send: async (text) => log.push(text),
    edit: async () => {},
    allowed: ({ sessionId }) => !revoked.has(sessionId),
  });
  outbox.open("a", "note", "1");
  outbox.open("b", "note", "2");
  outbox.open("a", "note", "3");
  revoked.add("a");
  await settle();
  check("每一則送出前都重新檢查", log.join("|") === "1|2");
}
// 換帳號之前的請求：不論成功或失敗，回來後都不能留下歸屬、修改或重試。
for (const fails of [false, true]) {
  const log: string[] = [];
  const pending: { resolve: (id: number) => void; reject: (e: unknown) => void }[] = [];
  const outbox = new Outbox({
    online: () => true,
    send: (text) => { log.push(`send ${text}`); return new Promise((resolve, reject) => { pending.push({ resolve, reject }); }); },
    edit: async (id, text) => { log.push(`edit ${id} ${text}`); },
    sent: ({ text }) => { log.push(`sent ${text}`); },
  }, 1);
  const old = outbox.open("s", "chat", "old", buttons);
  outbox.reset();
  outbox.open("s", "chat", "new");
  if (fails) pending[0].reject("network");
  else pending[0].resolve(7);
  await settle();
  outbox.close(old, () => "late");
  await settle();
  check(`換帳號前的請求${fails ? "失敗" : "成功"}後不留下任何狀態`, log.join("|") === "send old|send new" && old.messageId === undefined);
  pending[1].resolve(8);
  await settle();
  check("新帳號的訊息照常送達", log.at(-1) === "sent new");
}

{
  const { outbox, state, log } = setup();
  state.fail = "network";
  const message = outbox.open("s", "question", "question");
  await settle();
  state.fail = undefined;
  outbox.flush();
  await settle();
  message.onFinished = () => { outbox.open("", "note", "notice"); };
  outbox.close(message, () => "done");
  await settle();
  check("重試成功與編輯成功不會抹去先前結果不明的副本", !!message.uncertainSend && !!message.confirmed);
  check("結束回呼排入的通知立即送出", log.at(-1) === "send notice 0");
}
{
  const { outbox, state } = setup();
  let release = () => {};
  state.hold = new Promise((resolve) => { release = resolve; });
  const message = outbox.open("s", "question", "question");
  outbox.close(message, () => "done");
  state.fail = "network";
  release();
  await settle();
  check("關閉後才逾時仍然結果不明", !!message.uncertainSend && message.confirmed === false);
  state.online = false;
  const unseen = outbox.open("s", "question", "unsent");
  outbox.close(unseen, () => "done");
  check("從未送出與結果不明有別", !unseen.uncertainSend && unseen.confirmed === false);
}

console.log(`\nphone-outbox: ${passed} checks passed`);
