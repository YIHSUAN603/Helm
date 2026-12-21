import { Component, lazy, memo, Suspense } from "react";
import { cleanAcpText } from "../../acp/decode";
import type { TranscriptEntry } from "../../acp/transcript";
import type { ContentBlock, ToolCall } from "../../acp/types";
import { useT } from "../../i18n";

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

function ToolEntry({ tool }: { tool: Readonly<ToolCall> }) {
  const t = useT();
  const status = tool.status ?? "pending";
  const title = cleanAcpText(tool.title);
  const heading = <>
    <span className="acp-tool-mark" aria-hidden="true">
      {status === "completed" ? "✓" : status === "failed" ? "×" : "›"}
    </span>
    <span className="acp-tool-kind">{t("acp.toolKind." + (tool.kind ?? "other"))}</span>
    <span className="acp-tool-title" title={title}>{title}</span>
    <span className="acp-tool-status">{t("acp.toolStatus." + status)}</span>
  </>;
  const output = tool.content?.map((item, index) => {
    if (item.type === "diff") {
      return <div className="acp-diff" key={index}>
        <code>{cleanAcpText(item.path)}</code>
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
  const fallback = !output?.some(Boolean) && raw != null
    ? cleanAcpText(typeof raw === "string" ? raw : JSON.stringify(raw))
    : "";
  if (!output?.some(Boolean) && !fallback) {
    return <div className="acp-entry acp-tool" data-status={status}>
      <div className="acp-tool-heading">{heading}</div>
    </div>;
  }
  return <details className="acp-entry acp-tool" data-status={status}>
    <summary className="acp-tool-heading">{heading}</summary>
    <div className="acp-tool-output">{fallback ? <pre>{fallback}</pre> : output}</div>
  </details>;
}

// Transcript updates replace only the streaming entry. Keep previous Markdown
// trees intact as chunks arrive or the user types in the composer.
const Entry = memo(function Entry({ entry, agentName, startsReply }: {
  entry: TranscriptEntry;
  agentName: string;
  startsReply: boolean;
}) {
  const t = useT();
  if (entry.kind === "tool") return <ToolEntry tool={entry.tool} />;
  if (entry.kind === "thought") {
    return <details className="acp-entry acp-thought">
      <summary>{t("acp.thought")}</summary>
      <MessageText text={entry.text} />
    </details>;
  }
  const isUser = entry.kind === "user";
  return <article className={"acp-entry acp-" + entry.kind} aria-label={isUser ? t("acp.role.user") : agentName}>
    <span className="acp-message-mark" aria-hidden="true">{isUser ? "›" : startsReply ? "•" : ""}</span>
    <div className="acp-message-body">
      {isUser ? <div className="acp-plain">{cleanAcpText(entry.text)}</div> : <MessageText text={entry.text} />}
      {entry.attachments.map((block, index) => {
        const text = blockText(block);
        return text && <pre key={index}>{cleanAcpText(text)}</pre>;
      })}
    </div>
  </article>;
});

export const TranscriptEntries = memo(function TranscriptEntries({ entries, agentName }: {
  entries: readonly TranscriptEntry[];
  agentName: string;
}) {
  let replied = false;
  return entries.map((entry, index) => {
    if (entry.kind === "user") replied = false;
    const startsReply = entry.kind === "agent" && !replied;
    if (startsReply) replied = true;
    return <Entry key={entry.kind === "tool" ? "tool:" + entry.tool.toolCallId : index}
      entry={entry} agentName={agentName} startsReply={startsReply} />;
  });
});
