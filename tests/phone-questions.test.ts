// 從手機回答提問：能不能回答、按鈕、輸入的解讀（純函式，不需 GUI / Tauri）。
// 執行：node --experimental-strip-types tests/phone-questions.test.ts
import assert from "node:assert";
import { test } from "node:test";
import { decodeElicitationRequest, validateElicitation, type FieldInput } from "../src/acp/elicitation.ts";
import { zhTW } from "../src/i18n/translations/zh-TW.ts";
import { BUTTON_MAX } from "../src/phone/chat.ts";
import { MESSAGE_MAX } from "../src/phone/message.ts";
import {
  answerable, applyAnswer, questionSteps, stepButtons, stepHint, stepMessage, typedAnswer, type FormRequest,
} from "../src/phone/questions.ts";

const dictionary: Record<string, string> = zhTW;
const t = (key: string, vars: Record<string, string | number> = {}) => {
  assert.ok(key in dictionary, key);
  return dictionary[key].replace(/\{(\w+)\}/g, (_, name) => String(vars[name]));
};
const session = { title: "api", cwd: "/secret/app" };

function form(properties: object, required: string[] = [], message = "Which?"): FormRequest {
  const request = decodeElicitationRequest({ sessionId: "s", mode: "form", message, requestedSchema: { properties, required } });
  assert.ok(request?.mode === "form");
  return request;
}
const ok = (request: FormRequest) => answerable(request, undefined, session, t);
const text = { type: "string", title: "Name" };
const plan = { type: "string", title: "Plan", oneOf: [
  { const: "fast", title: "Fast", description: "Skip the tests" }, { const: "safe", title: "Safe" }] };

test("不能從手機回答的表單只通知", () => {
  assert.ok(ok(form({ a: text, b: plan, c: { type: "integer" }, d: { type: "boolean" } })));
  assert.ok(!ok(form({})), "沒有題目");
  assert.ok(!ok(form({ a: text, b: { type: "array", items: { type: "string", enum: ["x"] } } })), "複選");
  assert.ok(!ok(form({ a: { ...text, _meta: { codex: { isSecret: true } } } })), "密碼");
  const secret = { _meta: { codex: { isSecret: true } } };
  for (const field of [{ type: "integer", default: 1234 }, { type: "boolean" }, { type: "string", enum: ["x"] }]) {
    assert.ok(ok(form({ a: field })) && !ok(form({ a: { ...field, ...secret } })), `機密 ${field.type}`);
  }
  const url = decodeElicitationRequest({ sessionId: "s", mode: "url", message: "Sign in", elicitationId: "e", url: "https://example.com" });
  assert.ok(url && !answerable(url, undefined, session, t), "網址");
  assert.ok(!ok(form({ a: { type: "string", enum: ["safe", "sa\u200bfe"] } })), "選項有看不見的字元");
  assert.ok(!ok(form({ a: text }, [], "x\u200b")), "訊息有看不見的字元");
  assert.ok(!answerable(form({ a: text }), "agent\u200b", session, t), "來源有看不見的字元");
  assert.ok(!ok(form({ a: text }, [], "x".repeat(MESSAGE_MAX))), "放不下");
  assert.ok(!ok(form({ a: { type: "string", oneOf: [{ const: "x", title: "y".repeat(3000) }] } })), "選項被截短");
});

test("選項的名稱、實際值與說明分別檢查；解碼時清掉或截短的文字也不能回答", () => {
  const option = (patch: object) => form({ a: { type: "string", oneOf: [{ const: "x", title: "X", description: "d", ...patch }] } });
  assert.ok(ok(option({})));
  for (const hidden of ["\u200b", "\u202e", "\x07"]) {
    for (const name of ["const", "title", "description"]) assert.ok(!ok(option({ [name]: `sa${hidden}fe` })), `${name} ${JSON.stringify(hidden)}`);
  }
  assert.ok(!ok(form({ a: { type: "string", enum: ["sa\u202efe", "safe"] } })), "清掉後看起來相同");
  assert.ok(!ok(form({ a: text }, [], "x\u202e")), "訊息");
  assert.ok(!ok(form({ a: { ...text, title: "\u202eName" } })), "欄位名稱");
});

test("單選：選項完整列在訊息裡，按鈕只有編號", () => {
  const request = form({ plan }, ["plan"]);
  const [step] = questionSteps(request.fields);
  const message = stepMessage(request, "子 agent", step, session, t, "錯誤");
  for (const part of ["Which?", "子 agent", "1. Fast — Skip the tests", "2. Safe", "⚠️ 錯誤"]) assert.ok(message.includes(part), part);
  assert.ok(!message.includes("secret"));
  assert.deepEqual(stepButtons(request.fields, step, t).map(({ label, answer }) => [label, answer.input]), [["1", "fast"], ["2", "safe"]]);
});

test("選填可以略過，預設值要明確選用", () => {
  const request = form({ plan: { ...plan, default: "safe" }, count: { type: "integer", default: 2 }, ship: { type: "boolean" } });
  const [select, count, ship] = questionSteps(request.fields);
  const inputs = (step: typeof select) => stepButtons(request.fields, step, t).map(({ answer }) => answer.input);
  assert.deepEqual(inputs(select), ["fast", "safe", "safe", undefined]);
  assert.deepEqual(inputs(count), ["2", undefined]);
  assert.deepEqual(inputs(ship), [true, false, undefined]);
  assert.ok(stepMessage(request, undefined, select, session, t).includes("預設值：Safe"));
  assert.ok(stepMessage(request, undefined, ship, session, t).includes("第 3／3 題"));
});

test("選項放不下一列按鈕時改用輸入編號", () => {
  const options = Array.from({ length: BUTTON_MAX }, (_, i) => `o${i}`);
  const optional = form({ a: { type: "string", enum: options } });
  assert.deepEqual(stepButtons(optional.fields, { index: 0 }, t).map(({ label }) => label), ["略過"]);
  assert.deepEqual(typedAnswer(optional.fields, { index: 0 }, "8", t), { index: 0, input: "o7", shown: "o7" });
  assert.equal(stepHint(optional.fields, { index: 0 }, t), "請輸入選項的編號。");
  const required = form({ a: { type: "string", enum: options } }, ["a"]);
  assert.equal(stepButtons(required.fields, { index: 0 }, t).length, BUTTON_MAX);
});

test("超過八個選項的題目與錯誤說明不提示按鈕", () => {
  const { fields } = form({ a: { type: "string", enum: Array.from({ length: 9 }, (_, i) => "v" + i) } }, ["a"]);
  const step = { index: 0 };
  assert.deepEqual(stepButtons(fields, step, t), []);
  assert.equal(stepHint(fields, step, t), "請輸入選項的編號。");
  assert.deepEqual(typedAnswer(fields, step, "10", t), { error: { key: "phone.chat.hintSelectText" } });
  assert.deepEqual(typedAnswer(fields, step, "9", t), { index: 0, input: "v8", shown: "v8" });
});

test("輸入文字：編號、名稱、錯誤", () => {
  const { fields } = form({ plan, ship: { type: "boolean" }, count: { type: "integer", minimum: 1 }, name: text }, ["plan", "name"]);
  const typed = (index: number, value: string) => typedAnswer(fields, { index }, value, t);
  assert.deepEqual(typed(0, " 2 "), { index: 0, input: "safe", shown: "Safe" });
  assert.deepEqual(typed(0, "FAST"), { index: 0, input: "fast", shown: "Fast" });
  for (const value of ["0", "3", "other"]) assert.deepEqual(typed(0, value), { error: { key: "phone.chat.hintSelect" } });
  assert.deepEqual(typed(1, "否"), { index: 1, input: false, shown: "否" });
  assert.deepEqual(typed(1, "1"), { error: { key: "phone.chat.hintBoolean" } });
  assert.deepEqual(typed(2, "0"), { error: { key: "acp.elicitation.error.minimum", params: { value: 1 } } });
  assert.deepEqual(typed(2, "abc"), { error: { key: "acp.elicitation.error.number", params: undefined } });
  assert.deepEqual(typed(3, "Ann"), { index: 3, input: "Ann", shown: "Ann" });
});

test("數字名稱與編號衝突時不猜答案，沒有按鈕也能用 # 指定編號", () => {
  const values = ["3", "2", "1", "99", "a", "b", "c", "d", "e"];
  const { fields } = form({ count: { type: "string", enum: values }, count_custom: text });
  const [step] = questionSteps(fields);
  const typed = (value: string) => typedAnswer(fields, step, value, t);
  assert.deepEqual(stepButtons(fields, step, t).map(({ label }) => label), ["略過"]);
  assert.deepEqual(typed("3"), { error: { key: "phone.chat.ambiguousNumber", params: { prefix: "#" } } });
  assert.deepEqual(typed(" #3 "), { index: 0, input: "1", shown: "1" });
  assert.deepEqual(typed("#1"), { index: 0, input: "3", shown: "3" });
  assert.deepEqual(typed("2"), { index: 0, input: "2", shown: "2" });
  assert.deepEqual(typed("99"), { index: 0, input: "99", shown: "99" });
  assert.deepEqual(typed("#99"), { error: { key: "phone.chat.hintSelectText" } });
  assert.equal(stepHint(fields, step, t), "請輸入選項的編號，也可以直接輸入自己的答案。");
  assert.doesNotMatch(t("phone.chat.ambiguousNumber", { prefix: "#" }), /按鈕/);
});

test("#數字也是名稱：衝突時保留題目，沒有按鈕也能明確選到每一項", () => {
  const values = ["#3", "#2", "#1", "#12", "#34", "##1", "a", "b", "c"];
  const { fields } = form({ issue: { type: "string", enum: values }, issue_custom: text });
  const [step] = questionSteps(fields);
  assert.deepEqual(stepButtons(fields, step, t).map(({ label }) => label), ["略過"]);
  const typed = (value: string) => typedAnswer(fields, step, value, t);
  for (const value of ["#3", "#1", "##1"]) {
    assert.deepEqual(typed(value), { error: { key: "phone.chat.ambiguousNumber", params: { prefix: "###" } } });
  }
  for (const value of ["#2", "#12", "#34"]) {
    assert.deepEqual(typed(value), { index: 0, input: value, shown: value });
  }
  values.forEach((value, i) => assert.deepEqual(typed(`###${i + 1}`), { index: 0, input: value, shown: value }));
});

test("名稱相同的選項不能用名稱選", () => {
  const { fields } = form({ a: { type: "string", oneOf: [{ const: "x", title: "Same" }, { const: "y", title: "Same" }] } });
  assert.ok("error" in typedAnswer(fields, { index: 0 }, "Same", t));
  assert.deepEqual(typedAnswer(fields, { index: 0 }, "2", t), { index: 0, input: "y", shown: "Same" });
});

test("自填答案和單選一起問，兩者只送一個", () => {
  const { fields } = form({ plan, plan_custom: { ...text, title: "Other" }, name: text });
  const steps = questionSteps(fields);
  assert.deepEqual(steps, [{ index: 0, custom: 1 }, { index: 2 }]);
  const answer = typedAnswer(fields, steps[0], "my own", t);
  assert.ok(!("error" in answer));
  let inputs: FieldInput[] = applyAnswer([undefined, undefined, undefined], steps[0], answer);
  assert.deepEqual(validateElicitation(fields, inputs).content, { plan_custom: "my own" });
  inputs = applyAnswer(inputs, steps[0], { index: 0, input: "safe", shown: "Safe" });
  assert.deepEqual(validateElicitation(fields, inputs).content, { plan: "safe" });
  // 必填的單選不能只填自訂文字，所以分開問。
  assert.equal(questionSteps(form({ plan, plan_custom: text }, ["plan"]).fields).length, 2);
});

test("合併的自填欄位也完整顯示，放不下就不能從手機回答", () => {
  const custom = { type: "string", title: "Other plan", description: "This answer will be public", default: "none", pattern: "^x" };
  const request = form({ plan: { ...plan, default: "safe" }, plan_custom: custom });
  const [step] = questionSteps(request.fields);
  assert.deepEqual(step, { index: 0, custom: 1 });
  const message = stepMessage(request, undefined, step, session, t);
  for (const part of ["預設值：Safe", "Other plan\nThis answer will be public\n", "^x", "預設值：none"]) assert.ok(message.includes(part), part);
  assert.ok(ok(request));
  const long = form({ plan, a_custom: text, plan_custom: { ...custom, description: "字".repeat(1900) }, b: { ...text, description: "字".repeat(1900) } });
  assert.ok(ok(long), "分開時放得下");
  const merged = form({ plan: { ...plan, description: "字".repeat(1900) }, plan_custom: { ...custom, description: "字".repeat(1900) } });
  assert.ok(!ok(merged), "合併後放不下");
});

test("pattern 只顯示，不執行", () => {
  const request = form({ a: { ...text, pattern: "^(a+)+$" } });
  assert.ok(stepMessage(request, undefined, { index: 0 }, session, t).includes("^(a+)+$"));
  assert.ok(!("error" in typedAnswer(request.fields, { index: 0 }, "a".repeat(40) + "!", t)));
});
