import { createContext, isValidElement, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { cleanAcpText } from "../../acp/decode";
import { receiveText, renderInterval } from "../../acp/renderInterval";
import { openExternalUrl } from "../../ipc/opener";
import { useT } from "../../i18n";
import type { CodeToken } from "../DiffViewer/highlightDiff";
import { highlightCode } from "./highlightCode";

/** 串流中的區塊內容一直在變；停下來這麼久才上色。 */
const HIGHLIGHT_DELAY_MS = 250;

/** `pending`：畫面落後於已收到的文字；`shown`：解析中的文字；`flush`：同步追上。 */
const Throttle = createContext({ pending: false, shown: "", flush: () => {} });

function HighlightedCode({ language, source }: { language: string; source: string }) {
  const [done, setDone] = useState<{ source: string; tokens?: CodeToken[] }>();
  const { pending, shown } = useContext(Throttle);
  // 只有結尾的區塊還會變長；已閉合、後面接著其他文字的區塊照常上色。
  // shortcut: 清單或引言內的多行區塊去掉了縮排，比不到結尾；需要時改用節點的原文位置判斷。
  const growing = pending && shown.trimEnd().endsWith(source.trimEnd());
  useEffect(() => {
    if (growing) return;
    const timer = window.setTimeout(() => setDone({ source, tokens: highlightCode(language, source) }), HIGHLIGHT_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [language, source, growing]);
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
  const { flush } = useContext(Throttle);
  const [label, setLabel] = useState("acp.copy");
  useEffect(() => {
    if (label === "acp.copy") return;
    const timer = window.setTimeout(() => setLabel("acp.copy"), 1800);
    return () => window.clearTimeout(timer);
  }, [label]);

  async function copy() {
    // 節流中畫面可能落後，先補上已收到的文字再讀。
    flush();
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

/**
 * 長回覆串流時降低重新解析的頻率。只有接在上次收到的文字後面的增長才延後；
 * 首次掛載與被替換的文字立即顯示，最後一段由計時器補上。
 */
function useThrottledText(text: string, root: RefObject<HTMLElement | null>) {
  const [state, setState] = useState({ received: text, shown: text });
  const next = receiveText(state, text);
  if (next !== state) setState(next);
  const { shown } = next;
  const wait = shown === text ? 0 : renderInterval(text.length);
  const renderedAt = useRef(0);
  // 子 agent 卡片自己捲到底的時機是內容到達時，早於這裡延後的更新，要補捲一次。
  const pinned = useRef<Element | null>(null);

  useLayoutEffect(() => {
    renderedAt.current = performance.now();
    if (pinned.current) pinned.current.scrollTop = pinned.current.scrollHeight;
    pinned.current = null;
  }, [shown]);

  /** 更新前呼叫：卡片原本停在底部才補捲。 */
  const keepPinned = useCallback(() => {
    const body = root.current?.closest(".acp-subagent-body");
    if (body && body.scrollHeight - body.scrollTop - body.clientHeight < 24) pinned.current = body;
  }, [root]);

  useEffect(() => {
    if (!wait) return;
    const timer = window.setTimeout(() => {
      keepPinned();
      setState({ received: text, shown: text });
    }, renderedAt.current + wait - performance.now());
    return () => window.clearTimeout(timer);
  }, [text, wait, keepPinned]);

  const pending = shown !== text;
  const flush = useCallback(() => {
    if (!pending) return;
    keepPinned();
    flushSync(() => setState((old) => ({ ...old, shown: old.received })));
  }, [pending, keepPinned]);
  return { shown, throttle: useMemo(() => ({ pending, shown, flush }), [pending, shown, flush]) };
}

export default function AcpMarkdown({ text, root }: { text: string; root: RefObject<HTMLElement | null> }) {
  const { shown, throttle } = useThrottledText(text, root);
  const markdown = useMemo(() => <Markdown remarkPlugins={[remarkGfm]} components={components}>{shown}</Markdown>, [shown]);
  return <Throttle value={throttle}>{markdown}</Throttle>;
}
