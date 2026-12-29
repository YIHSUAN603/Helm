import { Component, createRef, lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { cleanAcpText } from "../../acp/decode";
import { replySegments, replyText, type ReplySegment } from "../../acp/replyCopy";
import { changedFilesFromTool, isSubagent, type ShellEntry, type ToolEntry as ToolEntryData, type TranscriptEntry } from "../../acp/transcript";
import { groupTranscript, summarizeToolGroup, toolGroupMustOpen, type ToolGroupItem } from "../../acp/toolGroups";
import type { ContentBlock } from "../../acp/types";
import { useT } from "../../i18n";
import { useUiStore } from "../../store/ui";
import { AcpImageView } from "./AcpImageView";
import { CopyMessageButton } from "./CopyMessageButton";
import { CompactionRow, SessionMessageRow } from "./AcpSessionEntries";
import { SubagentCard, SubagentLink } from "./AcpSubagents";
import { AcpTerminal, useTerminalView } from "./AcpTerminal";

const AcpMarkdown = lazy(() => import("./AcpMarkdown"));

// A missing chunk or a malformed, deeply nested reply must not take down the pane.
export class MessageText extends Component<{ text: string }> {
  state = { failed: false };
  root = createRef<HTMLDivElement>();

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    const text = cleanAcpText(this.props.text);
    const plain = <div className="acp-plain">{text}</div>;
    if (this.state.failed) return plain;
    return <div className="acp-markdown" ref={this.root}>
      <Suspense fallback={plain}><AcpMarkdown text={text} root={this.root} /></Suspense>
    </div>;
  }
}

export function blockText(block: ContentBlock): string | undefined {
  if (block.type === "text") return block.text;
  if (block.type === "resource_link") return block.name;
  if (block.type === "resource" && "text" in block.resource) return block.resource.text;
}

function ToolEntry({ entry, stale, sessionId, author }: {
  entry: ToolEntryData;
  /** 所屬的子 agent 已停止或狀態不明，沒結束的工具不能顯示成進行中。 */
  stale?: "cancelled" | "unknown";
  sessionId: string;
  author: string;
}) {
  const t = useT();
  const { tool, children } = entry;
  // 背景 subagent 一啟動就回報 completed，只能說它已經啟動。
  const status = stale ?? (isSubagent(entry) && tool.background && tool.status === "completed"
    ? "background" : tool.status ?? "pending");
  const kind = t("acp.toolKind." + (tool.kind ?? "other"));
  const title = children && tool.title === tool.toolCallId ? t("acp.workers.subagent") : cleanAcpText(tool.title);
  const statusLabel = t("acp.toolStatus." + status);
  const heading = <>
    <span className="acp-tool-mark" aria-hidden="true">
      {status === "completed" ? "✓" : status === "failed" ? "×" : "›"}
    </span>
    <span className="acp-tool-kind">{kind}</span>
    <span className="acp-tool-title" title={title}>{title}</span>
    <span className="acp-tool-status">{statusLabel}</span>
  </>;
  const files = new Map(changedFilesFromTool(tool).map((file) => [file.path, file]));
  // 部分轉接器的讀取／搜尋指令只送輸出、沒有 terminal 內容項，這時以 toolCallId 對應。
  const terminalId = tool.content?.find((item) => item.type === "terminal")?.terminalId;
  const terminal = useTerminalView(sessionId, terminalId ?? tool.toolCallId);
  const hasTerminal = terminalId !== undefined || terminal !== undefined;
  const running = status === "pending" || status === "in_progress";
  // 執行中第一次出現輸出時展開一次；之後由使用者決定開合。
  const card = useRef<HTMLDetailsElement>(null);
  const live = running && !!terminal?.text;
  useEffect(() => {
    if (live && card.current) card.current.open = true;
  }, [live]);
  const output = tool.content?.map((item, index) => {
    if (item.type === "diff") {
      const file = files.get(item.path);
      return <div className="acp-diff" key={index}>
        <code>{cleanAcpText(item.path)}</code>
        {file && <button type="button" aria-label={t("files.openDiff", { path: cleanAcpText(file.path) })}
          onClick={(event) => useUiStore.getState().openDiff({ ...file, sessionId, focusOrigin: event.currentTarget })}>
          {t("acp.reviewDiff")}
        </button>}
        {item.oldText !== null && <>
          <div>{t("acp.before")}</div>
          <pre className="acp-before">{cleanAcpText(item.oldText)}</pre>
        </>}
        <div>{t("acp.after")}</div>
        <pre className="acp-after">{cleanAcpText(item.newText)}</pre>
      </div>;
    }
    if (item.type === "session") return <SubagentLink key={index} paneId={sessionId} childId={item.sessionId} />;
    if (item.type === "content" && item.content.type === "image") return <AcpImageView key={index} block={item.content} />;
    const text = item.type === "content" && blockText(item.content);
    return text && <pre key={index}>{cleanAcpText(text)}</pre>;
  });
  const raw = tool.rawOutput ?? tool.rawInput;
  const hasOutput = output?.some(Boolean);
  const fallback = !hasOutput && !hasTerminal && raw != null
    ? cleanAcpText(typeof raw === "string" ? raw : JSON.stringify(raw))
    : "";
  if (!hasOutput && !hasTerminal && !fallback && !children) {
    return <div className="acp-entry acp-tool" data-status={status} role="group" aria-label={author}>
      <div className="acp-tool-heading">{heading}</div>
    </div>;
  }
  return <details ref={card} className="acp-entry acp-tool" data-status={status}>
    <summary className="acp-tool-heading" aria-label={`${author} · ${kind} ${title} · ${statusLabel}`}>
      {heading}
      <span className="acp-tool-disclosure" aria-hidden="true">▸</span>
    </summary>
    <div className="acp-tool-output">
      {children && <div className="acp-subagent" role="group" aria-label={t("acp.workers.activity")}>
        <TranscriptEntries entries={children} agentName={title} sessionId={sessionId} showThoughts={true} busy={running} />
      </div>}
      {fallback ? <pre>{fallback}</pre> : output}
      {hasTerminal && <AcpTerminal view={terminal} running={running} />}
    </div>
  </details>;
}

/** `!` shell 模式的本機指令：只顯示給使用者，不是 agent 的工具呼叫。 */
function LocalShellEntry({ entry }: { entry: ShellEntry }) {
  const t = useT();
  const command = cleanAcpText(entry.command);
  const status = entry.status === "running" ? t("acp.shellRunning")
    : entry.status === "failed" ? t("acp.shellFailed")
      : entry.timedOut ? t("acp.shellTimedOut")
        : entry.exitCode === null || entry.exitCode === undefined ? t("acp.shellTerminated")
          : t("acp.shellExit", { code: entry.exitCode });
  const state = entry.status === "running" ? "in_progress"
    : entry.status === "done" && entry.exitCode === 0 ? "completed" : "failed";
  const output = cleanAcpText(entry.output ?? "");
  return <details className="acp-entry acp-tool acp-shell" data-status={state} open={entry.status !== "running" || undefined}>
    <summary className="acp-tool-heading" aria-label={`${t("acp.localShell")} · ${command} · ${status}`}>
      <span className="acp-tool-mark" aria-hidden="true">$</span>
      <span className="acp-tool-kind">{t("acp.localShell")}</span>
      <span className="acp-tool-title" title={command}>{command}</span>
      <span className="acp-tool-status">{status}</span>
      <span className="acp-tool-disclosure" aria-hidden="true">▸</span>
    </summary>
    <div className="acp-tool-output">
      <pre>{entry.status === "running" ? t("acp.shellRunning") : output || t("acp.shellNoOutput")}</pre>
      {entry.truncated && <div className="acp-shell-note">{t("acp.shellTruncated")}</div>}
    </div>
  </details>;
}

/**
 * 連續的工具呼叫收成一組，預設收合。組內有還在跑的工具或正在等審批的工具時強制展開，
 * 不讓需要注意的東西藏在收合的組裡。
 */
function ToolGroup({ group, sessionId, agentName, permissionToolCallId, busy, searching }: {
  group: ToolGroupItem;
  sessionId: string;
  agentName: string;
  permissionToolCallId?: string;
  busy: boolean;
  searching?: boolean;
}) {
  const t = useT();
  const [userOpen, setUserOpen] = useState(false);
  const summary = summarizeToolGroup(group.entries);
  const forced = toolGroupMustOpen(group.entries, permissionToolCallId, busy);
  const open = forced || userOpen;
  const stats = [
    summary.completed > 0 && t("acp.toolGroupCompleted", { count: summary.completed }),
    summary.failed > 0 && t("acp.toolGroupFailed", { count: summary.failed }),
    summary.active > 0 && t("acp.toolGroupActive", { count: summary.active }),
  ].filter(Boolean).join(" · ");
  const last = cleanAcpText(summary.last.title);
  const label = t("acp.toolGroup", { count: summary.total });
  return <div className="acp-entry acp-tool-group" data-open={open || undefined}
    data-status={summary.active > 0 ? "in_progress" : summary.failed > 0 ? "failed" : "completed"}>
    <button type="button" className="acp-tool-group-heading" aria-expanded={open}
      aria-label={`${label} · ${stats}`} title={forced ? undefined : last}
      onClick={() => { if (!forced) setUserOpen(!userOpen); }}>
      <span className="acp-tool-mark" aria-hidden="true">{open ? "▾" : "▸"}</span>
      <span className="acp-tool-group-title">{label}</span>
      <span className="acp-tool-group-stats">{stats}</span>
      {!open && <span className="acp-tool-title">{last}</span>}
    </button>
    {(open || searching) && <div className="acp-tool-group-body" hidden={!open}>
      {group.entries.map((entry, offset) => <Entry key={entry.archived ? "archived:" + (group.startIndex + offset) : entry.tool.toolCallId}
        entry={entry} index={group.startIndex + offset} agentName={agentName} startsReply={false} sessionId={sessionId}
        showThoughts={true} />)}
    </div>}
  </div>;
}

// Transcript updates replace only the streaming entry. Keep previous Markdown
// trees intact as chunks arrive or the user types in the composer.
const Entry = memo(function Entry({ entry, index, agentName, startsReply, sessionId, showThoughts, segment, getReply }: {
  entry: TranscriptEntry;
  /** 在 entries 陣列的位置；使用者訊息據此讓時間軸找到捲動目標。 */
  index: number;
  agentName: string;
  startsReply: boolean;
  sessionId: string;
  showThoughts: boolean;
  /** agent 訊息在整則回覆裡的位置，決定複製按鈕的範圍與標籤。 */
  segment?: ReplySegment;
  getReply?: (index: number) => string;
}) {
  const t = useT();
  const author = cleanAcpText(entry.agent ?? agentName);
  if (entry.kind === "subagent") return <SubagentCard paneId={sessionId} childId={entry.childId} />;
  if (entry.kind === "sessionMessage") return <SessionMessageRow entry={entry} paneId={sessionId} />;
  if (entry.kind === "compaction") return <CompactionRow entry={entry} />;
  if (entry.kind === "tool") return <ToolEntry entry={entry} stale={entry.stale} sessionId={sessionId} author={author} />;
  if (entry.kind === "shell") return <LocalShellEntry entry={entry} />;
  if (entry.kind === "thought" && !showThoughts) {
    return <div className="acp-entry acp-thought-hidden" role="note">
      <span aria-hidden="true">…</span> {t("acp.thoughtHidden")}
    </div>;
  }
  if (entry.kind === "thought") {
    return <details className="acp-entry acp-thought">
      <summary aria-label={`${author} · ${t("acp.thought")}`}>{t("acp.thought")}</summary>
      <div className="acp-thought-output"><MessageText text={entry.text} /></div>
    </details>;
  }
  const isUser = entry.kind === "user";
  return <article className={"acp-entry acp-" + entry.kind} data-reply-start={startsReply || undefined}
    data-entry-index={isUser ? index : undefined}
    aria-label={isUser ? t("acp.role.user") : author}>
    <span className="acp-message-mark" aria-hidden="true">{isUser ? "›" : startsReply ? "•" : ""}</span>
    <div className="acp-message-body">
      {startsReply && entry.agent && <div className="acp-message-agent">{author}</div>}
      {isUser ? <div className="acp-plain">{cleanAcpText(entry.text)}</div> : <MessageText text={entry.text} />}
      {entry.fileNames?.map((name, index) => <pre key={"archived-file-" + index}>{name}</pre>)}
      {entry.attachments.map((block, index) => {
        if (block.type === "image") return <AcpImageView key={index} block={block} />;
        const text = blockText(block);
        return text && <pre key={index}>{cleanAcpText(text)}</pre>;
      })}
    </div>
    {entry.text && <div className="acp-message-actions">
      <CopyMessageButton label={segment === "part" || segment === "last" ? "acp.copySegment" : "acp.copyMessage"}
        text={() => entry.text} />
      {segment === "last" && getReply && <CopyMessageButton label="acp.copyReply" text={() => getReply(index)} />}
    </div>}
  </article>;
});

export const TranscriptEntries = memo(function TranscriptEntries({ entries, agentName, sessionId, showThoughts, permissionToolCallId, busy, searching }: {
  entries: readonly TranscriptEntry[];
  agentName: string;
  sessionId: string;
  showThoughts: boolean;
  /** 正在等審批的工具呼叫；它所在的工具組不能收合。 */
  permissionToolCallId?: string;
  /** 本輪是否還在執行：還沒結束的工具只有在這時才強制展開所在的組。 */
  busy: boolean;
  /** 對話內搜尋開啟中：收合的工具組也渲染內容（隱藏），才搜得到。 */
  searching?: boolean;
}) {
  const latest = useRef(entries);
  useLayoutEffect(() => { latest.current = entries; }, [entries]);
  const getReply = useCallback((index: number) => replyText(latest.current, index), []);
  const segments = replySegments(entries);
  let previousReply: TranscriptEntry | undefined;
  return groupTranscript(entries).map((item) => {
    if (item.type === "toolGroup") {
      return <ToolGroup key={"group:" + (item.entries[0].archived ? item.startIndex : item.entries[0].tool.toolCallId)}
        group={item} sessionId={sessionId} agentName={agentName} permissionToolCallId={permissionToolCallId} busy={busy} searching={searching} />;
    }
    const { entry, index } = item;
    // map 在本次 render 內同步執行完，改寫區域變數是安全的。
    // eslint-disable-next-line react-hooks/immutability
    if (entry.kind === "user") previousReply = undefined;
    const startsReply = entry.kind === "agent" && (!previousReply ||
      previousReply.agent !== entry.agent || previousReply.peerKey !== entry.peerKey);
    if (entry.kind === "agent") previousReply = entry;
    const key = entry.kind === "tool" && !entry.archived ? "tool:" + entry.tool.toolCallId
      : entry.kind === "shell" ? "shell:" + entry.shellId
        : entry.kind === "subagent" ? "subagent:" + entry.childId : index;
    return <Entry key={key} index={index}
      entry={entry} agentName={agentName} startsReply={startsReply} sessionId={sessionId} showThoughts={showThoughts}
      segment={segments.get(index)} getReply={getReply} />;
  });
});
