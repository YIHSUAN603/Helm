// 手機訊息內容與按鈕檢查（純函式，不需 GUI / Tauri）。
// 執行：node --experimental-strip-types tests/phone-message.test.ts
import assert from "node:assert";
import { zhTW } from "../src/i18n/translations/zh-TW.ts";
import type { TelegramStatus } from "../src/ipc/telegram.ts";
import {
  MESSAGE_MAX, approvalButtons, canShowInFull, eventMessage, folderName, hasHiddenText, promptMessage, statusMessage,
} from "../src/phone/message.ts";
import {
  TEXT_MAX_AGE_MS, continuesPrompt, isTerminalReply, justPaired, parsePress, refusePress, sameApproval, textReply,
  type ApprovalIdentity, type PressContext, type PromptTrace,
} from "../src/phone/authorize.ts";

let passed = 0;
function check(name: string, cond: boolean) {
  assert.ok(cond, `FAIL: ${name}`);
  passed++;
  console.log(`  ok - ${name}`);
}

const dictionary: Record<string, string> = zhTW;
const t = (key: string, vars: Record<string, string | number> = {}) =>
  dictionary[key].replace(/\{(\w+)\}/g, (_, name) => String(vars[name]));
const session = { title: "api 重構", cwd: "/Users/me/secret/my-project", agentLabel: "Codex" };

// ---- 內容 ----
assert.equal(
  promptMessage("approval", "Bash\n\nnpm test", session, t),
  "🔐 等待核准 · api 重構\n資料夾：my-project\nAgent：Codex\n\nBash\n\nnpm test",
);
check("審批訊息只顯示最後一層資料夾", true);
check("Windows 與結尾斜線的路徑", folderName("C:\\repo\\app") === "app" && folderName("/a/b/") === "b");
check("沒有資料夾時省略", folderName(undefined) === undefined && folderName("/") === undefined);
check("其他事件只有名稱、資料夾與 agent", eventMessage("done", session, t) === "✅ 回合完成 · api 重構\n資料夾：my-project\nAgent：Codex");
check("標題不能換行或夾帶方向控制字元", eventMessage("done", { title: "a\n\u202Eb\u200Bc" }, t) === "✅ 回合完成 · a bc");
check("過長的標題縮短", eventMessage("done", { title: "x".repeat(500) }, t).length < 120);

// ---- 能不能完整顯示 ----
check("一般內容可以", canShowInFull("Bash\n\nnpm\ttest 中文 🎉", session, t));
for (const [name, char] of [
  ["方向覆寫", "\u202E"], ["方向隔離", "\u2066"], ["零寬空白", "\u200B"], ["零寬連接", "\u200D"], ["BOM", "\uFEFF"],
  ["歸位字元", "\r"], ["跳脫字元", "\x1b"], ["C1 控制字元", "\x9b"], ["隱形標籤", "\u{E0041}"], ["韓文填充", "\u3164"],
  ["行分隔", "\u2028"], ["不成對的代理", "\ud800"],
]) check(`含${name}時不行`, hasHiddenText(`a${char}b`) && !canShowInFull(`a${char}b`, session, t));
{
  const room = MESSAGE_MAX - promptMessage("approval", "", session, t).length;
  check("剛好放得下", canShowInFull("x".repeat(room), session, t));
  check("多一個字就不行", !canShowInFull("x".repeat(room + 1), session, t));
  const cut = promptMessage("approval", "🎉".repeat(5000), session, t, t("phone.msg.incomplete"));
  check("過長時縮短並註明，結尾說明保留", cut.length <= MESSAGE_MAX && cut.includes("（內容已縮短）") && cut.endsWith(t("phone.msg.incomplete")));
  check("縮短時不切開表情符號", !hasHiddenText(cut));
  check("完整內容加上結果後仍放得下", promptMessage("approval", "x".repeat(room), session, t, t("phone.msg.sentApprove")).length <= MESSAGE_MAX);
}

// ---- 按鈕 ----
const code = "0123456789abcdef0123456789abcdef";
{
  const both = approvalButtons(code, { approve: true, reject: true }, t);
  check("核准與拒絕", both.map((b) => b.label).join() === "核准一次,拒絕");
  check("callback_data 不超過 64 bytes", both.every((b) => Buffer.byteLength(b.data) <= 64));
  check("按鈕資料可以解回來", parsePress(both[0].data)?.action === "approve" && parsePress(both[1].data)?.code === code);
  check("只有拒絕時只給拒絕", approvalButtons(code, { approve: false, reject: true }, t).length === 1);
  check("格式不對", ["", "a", `${code}:x`, `${code}:a:r`, `${code}`, ":a"].every((data) => parsePress(data) === undefined));
}

// ---- 按下後的檢查 ----
const pty: ApprovalIdentity = { promptSeq: 3, operationKey: "op", dialogKey: "dialog", invocation: "hook:1" };
const press = (patch: Partial<PressContext> = {}): PressContext => ({
  offer: { sessionId: "s", identity: pty, approve: true, reject: true }, offerMessageId: 7, messageId: 7, action: "approve",
  session: { phoneAccess: "operate" }, operatorConfirmed: true, current: () => ({ ...pty }), ...patch,
});
check("全部符合", refusePress(press()) === null);
check("代碼已使用或不存在", refusePress(press({ offer: undefined })) === "unknown");
check("不是那一則訊息", refusePress(press({ messageId: 8 })) === "message");
check("訊息 ID 還沒回來", refusePress(press({ offerMessageId: undefined })) === "message");
check("session 已關閉", refusePress(press({ session: undefined })) === "access");
check("權限降為只通知", refusePress(press({ session: { phoneAccess: "notify" } })) === "access");
check("權限已關閉", refusePress(press({ session: {} })) === "access");
check("配對對象未在電腦上確認", refusePress(press({ operatorConfirmed: false })) === "operator");
check("提示已消失", refusePress(press({ current: () => undefined })) === "changed");
check("相同指令但不是同一次提示", refusePress(press({ current: () => ({ ...pty, promptSeq: 4 }) })) === "changed");
check("操作內容不同", refusePress(press({ current: () => ({ ...pty, operationKey: "x" }) })) === "changed");
check("內容相同的另一次工具呼叫", refusePress(press({ current: () => ({ ...pty, invocation: "hook:2" }) })) === "changed");
check("不知道是哪一次工具呼叫", !sameApproval({ ...pty, invocation: undefined }, { ...pty, invocation: undefined }));
check("畫面內容不同", refusePress(press({ current: () => ({ ...pty, dialogKey: "x" }) })) === "changed");
check("沒有提供的動作", refusePress(press({ offer: { sessionId: "s", identity: pty, approve: false, reject: true } })) === "unavailable");
check("ACP 比對 promptId", sameApproval({ promptSeq: 1, promptId: "a" }, { promptSeq: 1, promptId: "a" }) &&
  !sameApproval({ promptSeq: 1, promptId: "a" }, { promptSeq: 1, promptId: "b" }));
check("只有序號相同不算同一個審批", !sameApproval({ promptSeq: 1 }, { promptSeq: 1 }));

check("同一個終端換了 agent", refusePress(press({ current: () => ({ ...pty, agentId: "codex" }) })) === "changed");

// ---- 本機輸入 ----
for (const reply of ["\x1b[I", "\x1b[O", "\x1b[?1;2c", "\x1b[>0;276;0c", "\x1b[12;5R", "\x1b[0n", "\x1b[?2004;1$y", "\x1b]7501;?\x1b\\", "\x1b]11;rgb:0000/0000/0000\x07", "\x1b[12;5R\x1b[O",
  "\x1b[<35;8;38M", "\x1b[<39;8;38M", "\x1b[<35;8;38M\x1b[<35;9;38M"]) {
  check(`終端機自動回覆不算輸入 ${JSON.stringify(reply)}`, isTerminalReply(reply));
}
for (const input of ["y", "\r", "\x1b", "\x1b[A", "\x1b[B\r", "\x1bOB", "\x1b[200~x\x1b[201~", "\x1b[<0;3;4M", "\x1b[<0;3;4m", "\x1b[<32;3;4M", "\x1b[<64;3;4M", "\x1b[<65;3;4M", "\x1b[<35;8;38M\r", "\x1b[Oy", ""]) {
  check(`視為本機輸入 ${JSON.stringify(input)}`, !isTerminalReply(input));
}

// ---- 配對成功的訊息 ----
{
  const off: TelegramStatus = { phase: "off", error: null, bot: null, paired: null, candidate: null, operatorConfirmed: false };
  const me = { id: 1, name: "Me", username: null };
  const bot = { name: "Bot", username: "bot" };
  const waiting: TelegramStatus = { ...off, phase: "online", bot, candidate: me };
  const paired: TelegramStatus = { ...waiting, candidate: null, paired: me, operatorConfirmed: true };
  check("在電腦上確認配對", justPaired(waiting, paired));
  check("啟動時載入的配對不算", !justPaired(off, { ...paired, operatorConfirmed: false }) && !justPaired(off, paired));
  check("只是確認既有的配對對象不算", !justPaired({ ...paired, operatorConfirmed: false }, paired));
  check("解除配對不算", !justPaired(paired, waiting));
}

// ---- 提問與計畫 ----
check("提問附上提示文字", promptMessage("question", "用哪個資料庫？", session, t, t("phone.msg.answerOnComputer")) ===
  "❓ 有問題想問你 · api 重構\n資料夾：my-project\nAgent：Codex\n\n用哪個資料庫？\n\n請回到電腦上回答。");
check("過長的計畫縮短", promptMessage("plan", "x".repeat(9000), session, t).length <= MESSAGE_MAX);

// ---- 同一則訊息或另送一則 ----
let seq = 0;
/** 預設每次都是新的提示序號，也就是提示文字或種類改變過。 */
const trace = (patch: Partial<PromptTrace> = {}): PromptTrace => ({ kind: "approval", text: "a", promptSeq: ++seq, ...patch });
check("hook 與 OSC 7501 回報同一個對話框", continuesPrompt(trace({ text: "approve Bash: ls", dialogKey: "d" }), trace({ text: "Bash: ls", dialogKey: "d", invocation: "o" })));
check("對話框還沒畫出來，提示沒變", continuesPrompt(trace({ promptSeq: 1 }), trace({ promptSeq: 1, dialogKey: "d" })));
for (const [a, b] of [
  ["approve Bash: npm test", "Bash: npm test"], ["Approval requested: npm test", "Bash: npm test"],
  ["Bash: npm test", "Bash: npm test"], [`approve Bash: ${"x".repeat(30)}…`, `Bash: ${"x".repeat(90)}`],
]) check(`不同來源的同一個審批：${a}`, continuesPrompt(trace({ text: a }), trace({ text: b })));
for (const [a, b] of [
  ["Bash: npm test", "Bash: npm run build"], ["Bash: npm test", "Bash: npm test -- --watch"], ["Edit: a.ts", "Write: a.ts"],
  ["Bash: npm test", "permission prompt"], ["permission prompt", "permission prompt"],
]) check(`連續兩個審批，沒有同一件事的佐證：${a} → ${b}`, !continuesPrompt(trace({ text: a }), trace({ text: b })));
check("通用提示補上晚到的完整 hook", continuesPrompt(trace({ text: "permission prompt" }), trace({ text: "Bash: npm test", dialogKey: "d", invocation: "o" })));
check("通用提示已有另一個對話框的線索", !continuesPrompt(trace({ text: "permission prompt", dialogKey: "d" }), trace({ text: "Bash: npm test", dialogKey: "e" })) &&
  !continuesPrompt(trace({ text: "permission prompt", dialogKey: "d" }), trace({ text: "Bash: npm test" })));
for (const kind of ["question", "plan"]) {
  check(`連續兩個不同的 ${kind}`, !continuesPrompt(trace({ kind, text: "用哪個資料庫？" }), trace({ kind, text: "要不要加測試？" })));
  check(`相同的 ${kind} 重送`, continuesPrompt(trace({ kind, text: "用哪個資料庫？" }), trace({ kind, text: "用哪個資料庫？" })));
}
check("文字相同但選單不同的提問", !continuesPrompt(trace({ kind: "question", promptSeq: 1, dialogKey: "d" }), trace({ kind: "question", promptSeq: 1, dialogKey: "e" })));
check("換成另一次工具呼叫", !continuesPrompt(trace({ invocation: "o" }), trace({ invocation: "p" })));
check("換成另一個對話框", !continuesPrompt(trace({ invocation: "o", dialogKey: "d" }), trace({ dialogKey: "e" })));
check("審批換成提問", !continuesPrompt(trace(), trace({ kind: "question" })));
check("另一個 ACP 請求", !continuesPrompt(trace({ promptId: "a" }), trace({ promptId: "b" })));

// ---- 文字 ----
check("/status", textReply(" /status ", 1000, 1000) === "status" && textReply("/status@helm_bot", 0, 0) === "status");
check("其他文字只回說明", textReply("rm -rf /", 0, 0) === "commands" && textReply("/statusx", 0, 0) === "commands");
check("超過兩分鐘不處理", textReply("/status", 0, TEXT_MAX_AGE_MS + 1) === null);
check("狀態清單", statusMessage([{ title: "api\n重構", state: "完成" }], t) === "已連到手機的終端\n• api 重構 · 完成");
check("沒有連線的終端", statusMessage([], t) === "目前沒有連到手機的終端。");

console.log(`\nphone-message: ${passed} checks passed`);
