import assert from "node:assert/strict";
import { test } from "node:test";
import { closeOpenFence, codeSpan, exportFileName, exportTranscriptMarkdown, fenced, type ExportLabels } from "../src/acp/exportMarkdown.ts";
import { replySegments, replyText } from "../src/acp/replyCopy.ts";
import { findMatches, foldCase } from "../src/acp/search.ts";
import type { TranscriptEntry } from "../src/acp/transcript.ts";
import { highlightCode, HIGHLIGHT_CHAR_CAP } from "../src/components/AcpView/highlightCode.ts";

const labels: ExportLabels = {
  user: "你", agent: "代理：", exportedAt: "匯出：", directory: "目錄：", cappedNote: "CAPPED", archivedNote: "ARCHIVED",
  image: "[圖片]", audio: "[音訊]", attachment: "附件：", tool: "工具：", diff: "差異：", shell: "本機指令",
  shellExit: (code) => `結束 ${code}`, shellRunning: "執行中", shellFailed: "失敗", shellTimedOut: "逾時", shellTerminated: "中止",
  status: (status) => "狀態-" + status,
  subagent: "子代理：", subagentSummary: (id) => "名稱-" + id, route: (from, to) => `${from} → ${to}`,
  compaction: (status) => "壓縮-" + status,
};
const options = { title: "標題\n第二行", agentName: "Claude", exportedAt: 0, entryCap: 200, labels };
const user = (text: string, extra: object = {}): TranscriptEntry => ({ kind: "user", text, attachments: [], ...extra });
const agent = (text: string, extra: object = {}): TranscriptEntry => ({ kind: "agent", text, attachments: [], ...extra });
const tool: TranscriptEntry = {
  kind: "tool",
  tool: { toolCallId: "t", title: "Edit `a`", status: "completed", content: [{ type: "diff", path: "/a.ts", oldText: "SECRET-OLD", newText: "SECRET-NEW" }] },
};

test("匯出：角色、時間、工具摘要、圖片標籤；不含思考與 diff 內容", () => {
  const out = exportTranscriptMarkdown([
    user("問題", { at: new Date(2026, 0, 2, 3, 4).getTime(), attachments: [{ type: "image", data: "QUJD", mimeType: "image/png" }] }),
    { kind: "thought", text: "內心話", attachments: [] },
    tool,
    agent("回答\u0007"),
    { kind: "shell", shellId: "s", command: "echo ```", cwd: "/", status: "done", exitCode: 0, output: "a\n````\nb" },
    user("再問"),
  ], options);
  assert.ok(out.startsWith("# 標題 第二行\n"));
  assert.ok(out.includes("## 你 · 2026-01-02 03:04\n\n問題\n\n- [圖片]"));
  assert.ok(out.includes("## Claude\n\n- 工具：`` Edit `a` `` — 狀態-completed\n  - 差異：`/a.ts`\n\n回答\n"));
  assert.equal(out.match(/## Claude/g)?.length, 1);
  assert.ok(out.includes("````sh\necho ```\n````"));
  assert.ok(out.includes("`````text\na\n````\nb\n`````"));
  assert.ok(out.endsWith("## 你\n\n再問\n"));
  for (const hidden of ["內心話", "SECRET", "QUJD", "CAPPED", "ARCHIVED", "\u0007"]) assert.ok(!out.includes(hidden), hidden);
});

test("匯出：子 agent、session 之間的訊息與壓縮", () => {
  const out = exportTranscriptMarkdown([
    agent("交辦"),
    { kind: "subagent", childId: "c1" },
    { kind: "compaction", compactionId: "k", status: "in_progress", stale: true, text: "摘要", attachments: [] },
    { kind: "sessionMessage", messageId: "m", from: "c1", to: "root", text: "回報", attachments: [] },
    agent("結論"),
  ], options);
  assert.ok(out.includes("## Claude\n\n交辦\n\n- 子代理：`名稱-c1`\n- 壓縮-other\n\n## c1 → root\n\n回報\n\n## Claude\n\n結論\n"), out);
});

test("匯出：不完整的對話在檔頭註明", () => {
  const out = exportTranscriptMarkdown([user("a", { archived: true }), agent("b")], { ...options, entryCap: 2 });
  assert.ok(out.indexOf("> CAPPED") < out.indexOf("## 你"));
  assert.ok(out.includes("> ARCHIVED"));
});

test("圍欄：內容含反引號不破版，沒收尾的圍欄補上", () => {
  assert.equal(fenced("a ``` b"), "````\na ``` b\n````");
  assert.equal(codeSpan("a`b"), "``a`b``");
  assert.equal(closeOpenFence("x\n```js\ncode"), "x\n```js\ncode\n```");
  assert.equal(closeOpenFence("````\n```\nstill"), "````\n```\nstill\n````");
  assert.equal(closeOpenFence("~~~\na\n~~~"), "~~~\na\n~~~");
  assert.equal(closeOpenFence("``` not`a fence"), "``` not`a fence");
  assert.match(exportFileName("Claude Code/../x", 0), /^acp-Claude-Code-x-\d{8}-\d{4}\.md$/);
});

test("回覆分段與整則複製範圍", () => {
  const entries = [user("q"), agent("一"), tool, agent("二"), user("q2"), agent("三"), agent("", { messageId: "empty" }),
    agent("甲", { agent: "Other" })];
  assert.deepEqual([...replySegments(entries)], [[1, "part"], [3, "last"], [5, "single"], [7, "single"]]);
  assert.equal(replyText(entries, 3), "一\n\n二");
  assert.equal(replyText(entries, 5), "三");
});

test("搜尋：不分大小寫、跨文字節點、上限", () => {
  assert.deepEqual(findMatches([["Hello ", "Wor", "ld world"]], "world"), [
    { block: 0, startNode: 1, startOffset: 0, endNode: 2, endOffset: 2 },
    { block: 0, startNode: 2, startOffset: 3, endNode: 2, endOffset: 8 },
  ]);
  assert.deepEqual(findMatches([["ab"], ["ab"]], "AB").map((m) => m.block), [0, 1]);
  assert.equal(findMatches([["aaaa"]], "a", 3).length, 3);
  assert.equal(findMatches([["a"]], "").length, 0);
  assert.equal(foldCase("İX").length, 2);
});

test("語法上色：只認標示的語言，內容一字不差，超過上限維持純文字", () => {
  const source = "const a = `x`; // 註解\n";
  const tokens = highlightCode("ts", source);
  assert.equal(tokens?.map((token) => token.text).join(""), source);
  assert.ok(tokens?.some((token) => token.className === "hljs-keyword"));
  assert.equal(highlightCode("nope", source), undefined);
  assert.equal(highlightCode("ts", "x\n".repeat(HIGHLIGHT_CHAR_CAP)), undefined);
});
