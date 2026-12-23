import { isValidElement, useEffect, useRef, useState, type ReactNode } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { cleanAcpText } from "../../acp/decode";
import { openExternalUrl } from "../../ipc/opener";
import { useT } from "../../i18n";
import type { CodeToken } from "../DiffViewer/highlightDiff";
import { highlightCode } from "./highlightCode";

/** 串流中的區塊內容一直在變；停下來這麼久才上色。 */
const HIGHLIGHT_DELAY_MS = 250;

function HighlightedCode({ language, source }: { language: string; source: string }) {
  const [done, setDone] = useState<{ source: string; tokens?: CodeToken[] }>();
  useEffect(() => {
    const timer = window.setTimeout(() => setDone({ source, tokens: highlightCode(language, source) }), HIGHLIGHT_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [language, source]);
  const tokens = done?.source === source ? done.tokens : undefined;
  return <code className={"language-" + language}>
    {tokens ? tokens.map((token, index) => token.className
      ? <span className={token.className} key={index}>{token.text}</span> : token.text) : source}
  </code>;
}

/** 只處理標了語言的區塊；其餘維持 react-markdown 原本的輸出。 */
function highlighted(children: ReactNode): ReactNode {
  if (!isValidElement<{ className?: string; children?: ReactNode }>(children)) return children;
  const language = /(?:^|\s)language-([\w#+.-]+)/.exec(children.props.className ?? "")?.[1];
  const source = children.props.children;
  return language && typeof source === "string"
    ? <HighlightedCode language={language.toLowerCase()} source={source} />
    : children;
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const t = useT();
  const code = useRef<HTMLPreElement>(null);
  const [label, setLabel] = useState("acp.copy");
  useEffect(() => {
    if (label === "acp.copy") return;
    const timer = window.setTimeout(() => setLabel("acp.copy"), 1800);
    return () => window.clearTimeout(timer);
  }, [label]);

  async function copy() {
    if (!code.current) return;
    try {
      await navigator.clipboard.writeText(code.current.textContent ?? "");
      setLabel("acp.copied");
    } catch {
      setLabel("acp.copyFailed");
    }
  }

  return <div className="acp-code-block">
    <button className="acp-copy" type="button" aria-live="polite" onClick={copy}>{t(label)}</button>
    <pre ref={code}>{highlighted(children)}</pre>
  </div>;
}

// Agent output must not load remote resources or navigate the WebView.
// Keep raw HTML as escaped text and only open web links on explicit clicks.
const components: Components = {
  pre: CodeBlock,
  img: ({ alt }) => <span>{cleanAcpText(alt ?? "")}</span>,
  a: ({ children, href }) => {
    if (!href || !/^https?:\/\//i.test(href)) return <span>{children}</span>;
    const url = cleanAcpText(href);
    return <button type="button" className="acp-link" role="link" title={url}
      onClick={() => void openExternalUrl(url)}>{children}</button>;
  },
};

export default function AcpMarkdown({ text }: { text: string }) {
  return <Markdown remarkPlugins={[remarkGfm]} components={components}>{text}</Markdown>;
}
