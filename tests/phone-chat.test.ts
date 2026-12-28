// 手機對話的判斷與文字（純函式，不需 GUI / Tauri）。
// 執行：node --experimental-strip-types tests/phone-chat.test.ts
import assert from "node:assert";
import { test } from "node:test";
import type { TranscriptEntry } from "../src/acp/transcript.ts";
import { en } from "../src/i18n/translations/en.ts";
import { zhTW } from "../src/i18n/translations/zh-TW.ts";
import { parsePress } from "../src/phone/authorize.ts";
import {
  FULL_PARTS_MAX, REPLY_MAX, RecentMap, choiceData, defaultTarget, duration, finalReply, fullText, isStale, parseChoice,
  parseText, questionExplanation, questionForText, startedAfterStop, refuseChat, resultMessage, sentAfter, sessionPages,
} from "../src/phone/chat.ts";
import { MESSAGE_MAX } from "../src/phone/message.ts";

const dictionary: Record<string, string> = zhTW;
const t = (key: string, vars: Record<string, string | number> = {}) => {
  assert.ok(key in dictionary && key in en, key);
  return dictionary[key].replace(/\{(\w+)\}/g, (_, name) => String(vars[name]));
};
const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

test("文字：斜線開頭一律是指令，認不得的只回說明", () => {
  assert.deepEqual(parseText(" 修正登入 "), { kind: "request", text: "修正登入" });
  for (const text of ["/clear", " /clear ", "/model fast", "/", "/statusx", "/Users/me/a.ts", "/use/x", ""]) {
    assert.deepEqual(parseText(text), { kind: "help" }, text);
  }
  assert.deepEqual(parseText("/status@helm_bot"), { kind: "status" });
  assert.deepEqual(parseText("/STOP"), { kind: "stop" });
  assert.deepEqual(parseText("/use"), { kind: "use" });
  assert.deepEqual(parseText("/use 12"), { kind: "use", pick: 12 });
  assert.deepEqual(parseText("/use abc"), { kind: "use" });
});

test("超過兩分鐘的文字不處理", () => {
  assert.equal(isStale(0, 120_000), false);
  assert.equal(isStale(0, 120_001), true);
});

test("停止指令以 Telegram 的秒級時間比對，只拒絕明確較晚的回合", () => {
  assert.equal(startedAfterStop(9999, 10000), false);
  assert.equal(startedAfterStop(10999, 10000), false);
  assert.equal(startedAfterStop(11000, 10000), true);
});

test("大量跨終端提問只列部分名稱，保留回覆與選擇說明", () => {
  const titles = Array.from({ length: 50 }, (_, i) => `session-${i}-${"😀".repeat(80)}`);
  for (const computer of [false, true]) {
    const text = questionExplanation(titles, "API", computer, t);
    assert.ok(text.length <= MESSAGE_MAX && !LONE.test(text));
    assert.match(text, /session-0-.*另有 45 個終端/);
    assert.ok(text.includes("要送新需求給「API」") && text.includes("回覆"));
  }
  const unselected = questionExplanation(titles, undefined, true, t);
  assert.ok(unselected.length <= MESSAGE_MAX && unselected.includes("/use") && unselected.includes("已選擇"));
});

test("每次操作都重新檢查權限", () => {
  const ok = { operatorConfirmed: true, autoApprove: false };
  const chat = { kind: "acp", phoneAccess: "chat" } as const;
  assert.equal(refuseChat(chat, ok), null);
  assert.equal(refuseChat(undefined, ok), "gone");
  for (const phoneAccess of ["notify", "operate", undefined] as const) assert.equal(refuseChat({ ...chat, phoneAccess }, ok), "access");
  assert.equal(refuseChat({ ...chat, kind: "pty" }, ok), "access");
  assert.equal(refuseChat(chat, { ...ok, operatorConfirmed: false }), "operator");
  assert.equal(refuseChat(chat, { ...ok, autoApprove: true }), "autoApprove");
});

test("對象：只有一個時直接用，多個時不猜測", () => {
  assert.equal(defaultTarget([], "a"), undefined);
  assert.equal(defaultTarget(["a"], undefined), "a");
  assert.equal(defaultTarget(["a", "b"], undefined), undefined);
  assert.equal(defaultTarget(["a", "b"], "b"), "b");
  assert.equal(defaultTarget(["a", "b"], "closed"), undefined);
});

test("直接輸入的文字：只回答選好的終端，不替使用者猜", () => {
  assert.equal(questionForText([], "a"), null);
  assert.equal(questionForText(["b", "a"], "a"), 1);
  assert.equal(questionForText(["a", "a", "b"], "a"), "many");
  assert.equal(questionForText(["b"], "a"), "elsewhere");
  assert.equal(questionForText(["b", "c"], "a"), "elsewhere");
  assert.equal(questionForText(["b"], undefined), 0);
  assert.equal(questionForText(["a", "b"], undefined), "many");
});

test("上一個對象離開後只剩別的終端：不能默默改送", () => {
  assert.equal(defaultTarget(["b"], undefined, "a"), undefined);
  assert.equal(defaultTarget(["a"], undefined, "a"), "a");
  assert.equal(defaultTarget(["a", "b"], undefined, "a"), undefined);
});

test("只有訊息送達之後才輸入的文字，才算看過它", () => {
  assert.equal(sentAfter(6, { messageId: 5 }), true);
  for (const [id, message] of [[5, { messageId: 5 }], [4, { messageId: 5 }], [6, {}], [6, undefined]] as const) {
    assert.equal(sentAfter(id, message), false);
  }
});

test("訊息歸屬有上限，移除最舊的", () => {
  const map = new RecentMap<number, string>(2);
  map.set(1, "a").set(2, "b").set(1, "a2").set(3, "c");
  assert.deepEqual([...map], [[1, "a2"], [3, "c"]]);
});

test("按鈕資料不和審批混淆，且在 64 bytes 內", () => {
  const code = "0123456789abcdef".repeat(2);
  const data = choiceData(code, 999);
  assert.ok(Buffer.byteLength(data) <= 64);
  assert.deepEqual(parseChoice(data), { code, index: 999 });
  assert.equal(parsePress(data), undefined);
  assert.equal(parseChoice(`${code}:a`), undefined);
  assert.equal(parseChoice(`${code}:-1`), undefined);
});

test("終端清單只顯示最後一層資料夾", () => {
  const [{ text }] = sessionPages([{ title: "A\nB", cwd: "/secret/app" }, { title: "C" }], t, "note");
  assert.match(text, /1\. A B · app\n2\. C\n\n/);
  assert.ok(text.endsWith("note") && !text.includes("secret"));
});

test("清單只計入完整顯示的編號，保留待送說明", () => {
  const title = "x".repeat(80);
  const sessions = Array.from({ length: 200 }, () => ({ title, cwd: "/" + title }));
  const pages = sessionPages(sessions, t, "note");
  assert.ok(pages.length > 2);
  let next = 0;
  for (const { text, start, end } of pages) {
    assert.equal(start, next);
    assert.ok(end > start && text.length <= MESSAGE_MAX);
    assert.deepEqual(text.split("\n").slice(2, 2 + end - start),
      sessions.slice(start, end).map((_, i) => `${start + i + 1}. ${title} · ${title}`));
    assert.ok(text.endsWith(`${end}. ${title} · ${title}\n\n${t("phone.chat.pickHint")}\n\nnote`));
    next = end;
  }
  assert.equal(next, sessions.length);
});

const entry = (kind: string, text: string) => ({ kind, text }) as unknown as TranscriptEntry;

test("只取這一輪最後一段回覆", () => {
  assert.equal(finalReply([entry("agent", "old"), entry("user", "go")]), "");
  assert.equal(finalReply([
    entry("user", "go"), entry("agent", "narration"), entry("thought", "secret"), entry("agent", " answer "), entry("thought", "later"),
  ]), "answer");
});

test("耗時", () => {
  assert.deepEqual([0, 59_400, 80_000, 3_600_000, 3_725_000].map(duration), ["0s", "59s", "1m 20s", "1h 0m 0s", "1h 2m 5s"]);
});

test("結果：短回覆完整、長回覆截短且不切開代理對", () => {
  const base = { title: "api", outcome: "done", files: 2, ms: 5000 } as const;
  assert.deepEqual(resultMessage({ ...base, reply: "好了" }, t), { text: "✅ 完成 · api\n\n好了\n\n修改 2 個檔案 · 耗時 5s", clipped: false });
  assert.equal(resultMessage({ ...base, outcome: "cancelled", reply: "", files: 0 }, t).text, "⏹ 已停止 · api\n\n耗時 5s");
  for (const outcome of ["error", "exited"] as const) assert.ok(resultMessage({ ...base, outcome, reply: "" }, t).text.includes("api"));
  for (const pad of ["", "x"]) {
    const long = resultMessage({ ...base, reply: pad + "😀".repeat(REPLY_MAX) }, t);
    assert.ok(long.clipped && long.text.length < REPLY_MAX + 100 && !LONE.test(long.text));
  }
});

test("全文：分成多則、不遺漏、不切開代理對，超過則數時說明", () => {
  const source = "x" + "😀".repeat(5000);
  const parts = fullText("api", source, t);
  assert.ok(parts.length > 1 && parts.every((part) => part.length <= MESSAGE_MAX && !LONE.test(part)));
  assert.equal(parts.map((part) => part.slice(part.indexOf("\n\n") + 2)).join(""), source);
  const cut = fullText("api", "line\n".repeat(20_000), t);
  assert.equal(cut.length, FULL_PARTS_MAX);
  assert.ok(cut.at(-1)!.endsWith(t("phone.chat.fullCut")) && cut.every((part) => part.length <= MESSAGE_MAX));
});
