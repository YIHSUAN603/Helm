// 從手機回答 agent 的提問（docs/mobile-chat-design.md §7.4；純函式，node 測試）。
// 一次問一題，全部答完才經 validateElicitation 一起送出。schema 的 pattern 不可信，只顯示。
import {
  validateElicitation, type ElicitationField, type ElicitationRequest, type FieldInput,
} from "../acp/elicitation.ts";
import { BUTTON_MAX } from "./chat.ts";
import { MESSAGE_MAX, eventMessage, hasHiddenText, type PhoneSession, type Translate } from "./message.ts";

export type FormRequest = Extract<ElicitationRequest, { mode: "form" }>;

export interface Step {
  /** 欄位索引。 */
  index: number;
  /** 「自己填答案」的文字欄位（AskUserQuestion），和單選一起問。 */
  custom?: number;
}

export interface Answer {
  index: number;
  input: FieldInput;
  /** 顯示在手機上的回答。 */
  shown: string;
}

/** 留給錯誤說明與回答後的結尾。 */
const RESERVED = 400;

export function questionSteps(fields: readonly ElicitationField[]): Step[] {
  const steps: Step[] = [];
  for (let index = 0; index < fields.length; index++) {
    const [item, next] = [fields[index], fields[index + 1]];
    const paired = item.type === "select" && !item.required && next?.type === "string" && !next.required &&
      next.key === `${item.key}_custom`;
    steps.push({ index, ...(paired && { custom: index + 1 }) });
    if (paired) index++;
  }
  return steps;
}

function options(item: ElicitationField, t: Translate): { input: FieldInput; title: string; description?: string }[] {
  if (item.type === "boolean") {
    return [{ input: true, title: t("acp.elicitation.yes") }, { input: false, title: t("acp.elicitation.no") }];
  }
  return item.type === "select"
    ? item.options.map(({ value, title, description }) => ({ input: value, title: title || value, description })) : [];
}

function showChoices(item: ElicitationField): boolean {
  if (item.type !== "select") return true;
  return item.options.length + Number(!item.required) + Number(item.default !== undefined) <= BUTTON_MAX;
}

function selectHint(item: ElicitationField, custom?: number): string {
  if (!showChoices(item)) return custom === undefined ? "phone.chat.hintSelectText" : "phone.chat.hintSelectTextCustom";
  return custom === undefined ? "phone.chat.hintSelect" : "phone.chat.hintSelectCustom";
}

/** 按鈕與它代表的回答。單選用編號，完整的選項列在訊息裡，不受按鈕寬度限制。 */
export function stepButtons(fields: readonly ElicitationField[], step: Step, t: Translate): { label: string; answer: Answer }[] {
  const { index } = step;
  const item = fields[index];
  const extras: { label: string; answer: Answer }[] = [];
  if (item.default !== undefined && item.type !== "multi") {
    const input = typeof item.default === "number" ? String(item.default) : item.default;
    extras.push({ label: t("phone.chat.useDefault"), answer: { index, input, shown: t("phone.chat.useDefault") } });
  }
  if (!item.required) extras.push({ label: t("phone.chat.skip"), answer: { index, input: undefined, shown: t("phone.chat.skip") } });
  const choices = options(item, t).map(({ input, title }, i) => ({
    label: item.type === "boolean" ? title : String(i + 1), answer: { index, input, shown: title },
  }));
  // 放不下時全部改用輸入編號，不只給前幾個。
  return showChoices(item) ? [...choices, ...extras] : extras;
}

function defaultLine(item: ElicitationField, t: Translate): string[] {
  if (item.default === undefined || item.type === "multi") return [];
  const value = options(item, t).find(({ input }) => input === item.default)?.title ?? String(item.default);
  return [t("phone.chat.default", { value })];
}

/** 這一題要怎麼回答；輸入不合時也用同一句說明。 */
export function stepHint(fields: readonly ElicitationField[], step: Step, t: Translate): string {
  const item = fields[step.index];
  if (item.type === "boolean") return t("phone.chat.hintBoolean");
  if (item.type === "select") return t(selectHint(item, step.custom));
  return t(item.type === "string" ? "phone.chat.hintText" : "phone.chat.hintNumber");
}

export function stepMessage(
  request: FormRequest, from: string | undefined, step: Step, session: PhoneSession, t: Translate, error?: string,
): string {
  const { fields } = request;
  const item = fields[step.index];
  const steps = questionSteps(fields);
  const position = steps.findIndex(({ index }) => index === step.index) + 1;
  const pattern = (f: ElicitationField) => f.type === "string" && f.pattern ? [t("acp.elicitation.pattern", { pattern: f.pattern })] : [];
  const custom = step.custom === undefined ? undefined : fields[step.custom];
  const intro = [from, request.message, request.title, request.description].filter((text) => text?.trim());
  const question = [
    ...(steps.length > 1 ? [t("phone.chat.position", { n: position, total: steps.length })] : []),
    item.title,
    ...(item.description ? [item.description] : []),
    ...(item.type === "select" ? options(item, t).map(({ title, description }, i) =>
      `${i + 1}. ${title}${description ? ` — ${description}` : ""}`) : []),
    ...pattern(item), ...defaultLine(item, t),
    // 合併的自填欄位也要完整顯示，說明可能影響使用者怎麼回答。
    ...(custom ? ["", custom.title, ...(custom.description ? [custom.description] : []), ...pattern(custom), ...defaultLine(custom, t)] : []),
  ];
  return eventMessage("question", session, t,
    [...intro, question.join("\n"), stepHint(fields, step, t), ...(error ? [`⚠️ ${error}`] : [])].join("\n\n"));
}

/** 能不能從手機回答：每一題都要完整顯示，而且沒有看不見、被清掉或截短的文字。選項實際送出的 value 也要檢查。否則只通知。 */
export function answerable(
  request: ElicitationRequest, from: string | undefined, session: PhoneSession, t: Translate,
): request is FormRequest {
  if (request.mode !== "form" || request.altered || request.fields.length === 0) return false;
  const { fields } = request;
  if (fields.some((item) => item.type === "multi" || item.secret)) return false;
  const texts = [from, request.message, request.title, request.description, ...fields.flatMap((item) => [
    item.title, item.description, item.type === "string" ? item.pattern : undefined,
    item.default === undefined ? undefined : String(item.default),
    ...(item.type === "select" ? item.options.flatMap(({ title, value, description }) => [title, value, description]) : []),
  ])];
  return texts.every((text) => text === undefined || !hasHiddenText(text)) &&
    questionSteps(fields).every((step) => stepMessage(request, from, step, session, t).length <= MESSAGE_MAX - RESERVED);
}

export type AnswerError = { key: string; params?: Record<string, string | number> };

function check(fields: readonly ElicitationField[], answer: Answer): Answer | { error: AnswerError } {
  const error = validateElicitation([fields[answer.index]], [answer.input]).errors?.[0];
  return error ? { error } : answer;
}

/** 單選可輸入編號或完整名稱；兩者指向不同選項時，要求用 #編號 明確指定。 */
export function typedAnswer(
  fields: readonly ElicitationField[], step: Step, text: string, t: Translate,
): Answer | { error: AnswerError } {
  const { index, custom } = step;
  const item = fields[index];
  if (item.type !== "select" && item.type !== "boolean") return check(fields, { index, input: text, shown: text });
  const choices = options(item, t);
  const wanted = text.trim().toLowerCase();
  const named = choices.filter(({ title }) => title.trim().toLowerCase() === wanted);
  let choice = named.length === 1 ? named[0] : undefined;
  const numeric = item.type === "select" && /^(#*)(\d{1,3})$/.exec(wanted);
  if (numeric) {
    const numbered = choices[Number(numeric[2]) - 1];
    if (named.length > 1 || (numbered && choice && numbered !== choice)) {
      // 找一種所有選項名稱都沒用的前綴，即使沒有按鈕也能指定任一編號。
      const prefixes = new Set(choices.map(({ title }) => /^(#+)\d+$/.exec(title.trim())?.[1]));
      let prefix = "#";
      while (prefixes.has(prefix)) prefix += "#";
      return { error: { key: "phone.chat.ambiguousNumber", params: { prefix } } };
    }
    if (numeric[1] && !numbered && !choice) return { error: { key: selectHint(item) } };
    choice = numbered ?? choice;
  }
  if (choice) return { index, input: choice.input, shown: choice.title };
  if (custom !== undefined) return check(fields, { index: custom, input: text, shown: text });
  return { error: { key: item.type === "boolean" ? "phone.chat.hintBoolean" : selectHint(item) } };
}

/** 記下回答；同一題的另一個欄位（選項或自填）清掉。 */
export function applyAnswer(inputs: readonly FieldInput[], step: Step, answer: Answer): FieldInput[] {
  return inputs.map((input, i) => i === answer.index ? answer.input : i === step.index || i === step.custom ? undefined : input);
}
