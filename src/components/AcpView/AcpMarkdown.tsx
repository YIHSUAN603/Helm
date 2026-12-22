import { useEffect, useRef, useState, type ReactNode } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { cleanAcpText } from "../../acp/decode";
import { openExternalUrl } from "../../ipc/opener";
import { useT } from "../../i18n";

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
    <pre ref={code}>{children}</pre>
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
