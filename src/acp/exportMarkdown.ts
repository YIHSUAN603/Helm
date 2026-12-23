// 整份對話匯出成 Markdown（純函式，node 測試）。文字一律經 cleanAcpText；
// 思考內容不匯出，圖片只留標籤。
import { cleanAcpText } from "./decode.ts";
import type { TranscriptEntry } from "./transcript.ts";
import type { ContentBlock, ToolCallStatus } from "./types.ts";

export interface ExportLabels {
  user: string;
  agent: string;
  exportedAt: string;
  directory: string;
  cappedNote: string;
  archivedNote: string;
  image: string;
  audio: string;
  attachment: string;
  tool: string;
  diff: string;
  shell: string;
  shellExit: (code: number) => string;
  shellRunning: string;
  shellFailed: string;
  shellTimedOut: string;
  shellTerminated: string;
  status: (status: ToolCallStatus) => string;
  subagent: string;
  /** 子 agent 的名稱與狀態；紀錄已被移除時只剩通用文字。 */
  subagentSummary: (childId: string) => string;
  /** session 之間訊息的「誰 → 誰」。 */
  route: (from: string | undefined, to: string | undefined) => string;
  compaction: (status: string) => string;
}

export interface ExportOptions {
  title: string;
  agentName: string;
  cwd?: string;
  exportedAt: number;
  /** 對話紀錄的筆數上限；達到上限代表較早的內容可能已被移除。 */
  entryCap: number;
  labels: ExportLabels;
}

export function formatTime(at: number): string {
  const date = new Date(at);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** 單行文字：標題、路徑等放進清單與標題列前先去掉換行。 */
function oneLine(value: string): string {
  return cleanAcpText(value).replace(/\s+/g, " ").trim();
}

function longestRun(text: string, pattern: RegExp): number {
  return (text.match(pattern) ?? []).reduce((max, run) => Math.max(max, run.length), 0);
}

export function codeSpan(value: string): string {
  const text = oneLine(value);
  const ticks = "`".repeat(longestRun(text, /`+/g) + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return ticks + pad + text + pad + ticks;
}

/** 圍欄長度比內容裡最長的反引號串多一，內容含 ``` 也不會提早結束。 */
export function fenced(text: string, language = ""): string {
  const fence = "`".repeat(Math.max(3, longestRun(text, /`+/g) + 1));
  return `${fence}${language}\n${text.replace(/\n+$/, "")}\n${fence}`;
}

/** 訊息本身是 Markdown，原樣保留；被截斷或寫壞而沒收尾的圍欄補上，免得吃掉後面的內容。 */
export function closeOpenFence(markdown: string): string {
  let open: string | undefined;
  for (const line of markdown.split("\n")) {
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.replace(/\r$/, ""));
    if (!match) continue;
    const [, fence, rest] = match;
    if (!open) {
      if (fence[0] !== "`" || !rest.includes("`")) open = fence;
    } else if (fence[0] === open[0] && fence.length >= open.length && !rest.trim()) open = undefined;
  }
  return open ? `${markdown.replace(/\n+$/, "")}\n${open}` : markdown;
}

function blockLines(block: ContentBlock, labels: ExportLabels): string {
  if (block.type === "image") return `- ${labels.image}`;
  if (block.type === "audio") return `- ${labels.audio}`;
  const name = block.type === "resource_link" ? block.name : block.type === "resource" ? block.resource.uri : "";
  return `- ${labels.attachment}${codeSpan(name)}`;
}

export function exportTranscriptMarkdown(entries: readonly TranscriptEntry[], options: ExportOptions): string {
  const { labels } = options;
  const header = [
    `# ${oneLine(options.title)}`,
    "",
    `- ${labels.agent}${oneLine(options.agentName)}`,
    ...(options.cwd ? [`- ${labels.directory}${codeSpan(options.cwd)}`] : []),
    `- ${labels.exportedAt}${formatTime(options.exportedAt)}`,
  ];
  const notes = [
    ...(entries.length >= options.entryCap ? [labels.cappedNote] : []),
    ...(entries.some((entry) => entry.archived) ? [labels.archivedNote] : []),
  ];
  if (notes.length) header.push("", ...notes.map((note) => `> ${note}`));

  const blocks = [header.join("\n")];
  // 目前的回覆標題；工具呼叫與 agent 文字共用，不重複標。
  let speaker: string | undefined;
  let tools: string[] = [];
  const flush = () => {
    if (tools.length) blocks.push(tools.join("\n"));
    tools = [];
  };
  const speak = (name: string) => {
    if (speaker === name) return;
    flush();
    speaker = name;
    blocks.push(`## ${name}`);
  };
  for (const entry of entries) {
    if (entry.kind === "thought") continue;
    if (entry.kind === "tool") {
      const { tool } = entry;
      speak(oneLine(entry.agent ?? options.agentName));
      tools.push(`- ${labels.tool}${codeSpan(tool.title)} — ${labels.status(tool.status ?? "pending")}`);
      for (const item of tool.content ?? []) {
        if (item.type === "diff") tools.push(`  - ${labels.diff}${codeSpan(item.path)}`);
      }
      continue;
    }
    if (entry.kind === "subagent") {
      speak(oneLine(entry.agent ?? options.agentName));
      tools.push(`- ${labels.subagent}${codeSpan(labels.subagentSummary(entry.childId))}`);
      continue;
    }
    if (entry.kind === "compaction") {
      tools.push(`- ${labels.compaction(entry.stale ? "other" : entry.status)}`);
      continue;
    }
    flush();
    if (entry.kind === "shell") {
      speaker = undefined;
      const status = entry.status === "running" ? labels.shellRunning
        : entry.status === "failed" ? labels.shellFailed
          : entry.timedOut ? labels.shellTimedOut
            : entry.exitCode === null || entry.exitCode === undefined ? labels.shellTerminated
              : labels.shellExit(entry.exitCode);
      blocks.push(`## ${labels.shell} — ${status}`, fenced(cleanAcpText(entry.command), "sh"));
      if (entry.output) blocks.push(fenced(cleanAcpText(entry.output), "text"));
      continue;
    }
    if (entry.kind === "user") {
      speaker = undefined;
      blocks.push(`## ${labels.user}${entry.at === undefined ? "" : ` · ${formatTime(entry.at)}`}`);
    } else if (entry.kind === "sessionMessage") {
      speaker = undefined;
      blocks.push(`## ${oneLine(labels.route(entry.from, entry.to))}`);
    } else speak(oneLine(entry.agent ?? options.agentName));
    const text = cleanAcpText(entry.text);
    if (text) blocks.push(closeOpenFence(text));
    const extras = [
      ...entry.attachments.map((block) => blockLines(block, labels)),
      ...(entry.kind === "sessionMessage" ? [] : entry.fileNames ?? []).map((name) => `- ${labels.attachment}${codeSpan(name)}`),
    ];
    if (extras.length) blocks.push(extras.join("\n"));
  }
  flush();
  return blocks.join("\n\n") + "\n";
}

export function exportFileName(agentName: string, at: number): string {
  const agent = agentName.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "agent";
  return `acp-${agent}-${formatTime(at).replace(/[-:]/g, "").replace(" ", "-")}.md`;
}
