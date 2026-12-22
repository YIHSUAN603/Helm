import { Component, lazy, memo, Suspense } from "react";
import { cleanAcpText } from "../../acp/decode";
import { changedFilesFromTool, type ShellEntry, type TranscriptEntry } from "../../acp/transcript";
import type { ContentBlock, ToolCall } from "../../acp/types";
import { useT } from "../../i18n";
import { useUiStore } from "../../store/ui";

const AcpMarkdown = lazy(() => import("./AcpMarkdown"));

// A missing chunk or a malformed, deeply nested reply must not take down the pane.
class MessageText extends Component<{ text: string }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    const text = cleanAcpText(this.props.text);
    const plain = <div className="acp-plain">{text}</div>;
    if (this.state.failed) return plain;
    return <div className="acp-markdown">
      <Suspense fallback={plain}><AcpMarkdown text={text} /></Suspense>
    </div>;
  }
}

function blockText(block: ContentBlock): string | undefined {
  if (block.type === "text") return block.text;
  if (block.type === "resource_link") return block.name;
  if (block.type === "resource" && "text" in block.resource) return block.resource.text;
}

function ToolEntry({ tool, sessionId, author }: { tool: Readonly<ToolCall>; sessionId: string; author: string }) {
  const t = useT();
  const status = tool.status ?? "pending";
  const kind = t("acp.toolKind." + (tool.kind ?? "other"));
  const title = cleanAcpText(tool.title);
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
    const text = item.type === "content" && blockText(item.content);
    return text && <pre key={index}>{cleanAcpText(text)}</pre>;
  });
  const raw = tool.rawOutput ?? tool.rawInput;
  const hasOutput = output?.some(Boolean);
  const fallback = !hasOutput && raw != null
    ? cleanAcpText(typeof raw === "string" ? raw : JSON.stringify(raw))
    : "";
  if (!hasOutput && !fallback) {
    return <div className="acp-entry acp-tool" data-status={status} role="group" aria-label={author}>
      <div className="acp-tool-heading">{heading}</div>
    </div>;
  }
  return <details className="acp-entry acp-tool" data-status={status}>
    <summary className="acp-tool-heading" aria-label={`${author} · ${kind} ${title} · ${statusLabel}`}>
      {heading}
      <span className="acp-tool-disclosure" aria-hidden="true">▸</span>
    </summary>
    <div className="acp-tool-output">{fallback ? <pre>{fallback}</pre> : output}</div>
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

// Transcript updates replace only the streaming entry. Keep previous Markdown
// trees intact as chunks arrive or the user types in the composer.
const Entry = memo(function Entry({ entry, agentName, startsReply, sessionId }: {
  entry: TranscriptEntry;
  agentName: string;
  startsReply: boolean;
  sessionId: string;
}) {
  const t = useT();
  const author = cleanAcpText(entry.agent ?? agentName);
  if (entry.kind === "tool") return <ToolEntry tool={entry.tool} sessionId={sessionId} author={author} />;
  if (entry.kind === "shell") return <LocalShellEntry entry={entry} />;
  if (entry.kind === "thought") {
    return <details className="acp-entry acp-thought">
      <summary aria-label={`${author} · ${t("acp.thought")}`}>{t("acp.thought")}</summary>
      <div className="acp-thought-output"><MessageText text={entry.text} /></div>
    </details>;
  }
  const isUser = entry.kind === "user";
  return <article className={"acp-entry acp-" + entry.kind} data-reply-start={startsReply || undefined}
    aria-label={isUser ? t("acp.role.user") : author}>
    <span className="acp-message-mark" aria-hidden="true">{isUser ? "›" : startsReply ? "•" : ""}</span>
    <div className="acp-message-body">
      {startsReply && entry.agent && <div className="acp-message-agent">{author}</div>}
      {isUser ? <div className="acp-plain">{cleanAcpText(entry.text)}</div> : <MessageText text={entry.text} />}
      {entry.fileNames?.map((name, index) => <pre key={"archived-file-" + index}>{name}</pre>)}
      {entry.attachments.map((block, index) => {
        const text = blockText(block);
        return text && <pre key={index}>{cleanAcpText(text)}</pre>;
      })}
    </div>
  </article>;
});

export const TranscriptEntries = memo(function TranscriptEntries({ entries, agentName, sessionId }: {
  entries: readonly TranscriptEntry[];
  agentName: string;
  sessionId: string;
}) {
  let previousReply: TranscriptEntry | undefined;
  return entries.map((entry, index) => {
    if (entry.kind === "user") previousReply = undefined;
    const startsReply = entry.kind === "agent" && (!previousReply ||
      previousReply.agent !== entry.agent || previousReply.peerKey !== entry.peerKey);
    if (entry.kind === "agent") previousReply = entry;
    const key = entry.kind === "tool" && !entry.archived ? "tool:" + entry.tool.toolCallId
      : entry.kind === "shell" ? "shell:" + entry.shellId : index;
    return <Entry key={key}
      entry={entry} agentName={agentName} startsReply={startsReply} sessionId={sessionId} />;
  });
});
