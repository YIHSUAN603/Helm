// ACP 窗格的對話內搜尋列。比對畫面上實際的文字節點（計數與突顯一致），突顯用
// CSS Custom Highlight API，不改動 Markdown 的 DOM；不支援時只標示所在的段落。
// 收合中的工具組在搜尋期間照樣渲染（hidden），目前命中的那一項才展開。
import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import { findMatches, SEARCH_MATCH_CAP } from "../../acp/search";
import { handleDismissKey } from "../../focus/focusUtils";
import { useT } from "../../i18n";

const QUERY_DELAY_MS = 150;
/** 串流中最多這麼久重算一次，不跟著每個 chunk 掃整份對話。 */
const RESCAN_DELAY_MS = 400;
const ROOTS = ".acp-user .acp-message-body, .acp-agent .acp-message-body, .acp-thought-output, .acp-tool-title, .acp-tool-output";
const SKIP = ".acp-copy, .acp-message-copy, .acp-tool-group-heading, .acp-message-agent, .acp-diff > button";
const BLOCKS = "p, li, pre, td, th, h1, h2, h3, h4, h5, h6, blockquote, code, div, span.acp-tool-title";
const HIT = "acp-search";
const CURRENT = "acp-search-current";

/** 讓指令面板與 Ctrl+F 在搜尋列已開啟時把焦點帶回輸入框。 */
export function focusAcpSearch(pane: ParentNode | null | undefined): void {
  const input = pane?.querySelector<HTMLInputElement>(".acp-search input");
  input?.focus();
  input?.select();
}

function blockOf(node: Text): Element {
  const parent = node.parentElement!;
  // 行內的 code／語法上色 span 併回外層段落，跨節點的字串才找得到。
  const block = parent.closest(BLOCKS)!;
  return block.tagName === "CODE" ? block.parentElement!.closest(BLOCKS)! : block;
}

function collect(root: HTMLElement) {
  const blocks: { element: Element; nodes: Text[] }[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const parent = node.parentElement;
    if (!node.data || !parent?.closest(ROOTS) || parent.closest(SKIP)) continue;
    const element = blockOf(node);
    const last = blocks[blocks.length - 1];
    if (last?.element === element) last.nodes.push(node);
    else blocks.push({ element, nodes: [node] });
  }
  return blocks;
}

/** 收合中的內容沒有版面位置，用最近的可見祖先代表。 */
function visibleBottom(element: Element): number {
  let node: Element | null = element;
  while (node && !node.getClientRects().length) node = node.parentElement;
  return node?.getBoundingClientRect().bottom ?? 0;
}

interface Hit {
  range: Range;
  element: Element;
}

function scan(root: HTMLElement, query: string): Hit[] {
  const blocks = collect(root);
  return findMatches(blocks.map((block) => block.nodes.map((node) => node.data)), query).map((match) => {
    const { element, nodes } = blocks[match.block];
    const range = document.createRange();
    range.setStart(nodes[match.startNode], match.startOffset);
    range.setEnd(nodes[match.endNode], match.endOffset);
    return { range, element };
  });
}

export function AcpSearch({ scroll, content, onReveal, onClose }: {
  scroll: RefObject<HTMLDivElement | null>;
  content: RefObject<HTMLDivElement | null>;
  /** 捲動到命中前呼叫：停止跟隨最新訊息。 */
  onReveal: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [result, setResult] = useState({ index: -1, count: 0 });
  const hits = useRef<Hit[]>([]);
  const current = useRef(-1);
  const applied = useRef("");
  const pending = useRef<number | undefined>(undefined);
  // 為了目前命中而展開的元素；換下一個或關閉時收回。
  const revealed = useRef<(() => void)[]>([]);

  const highlights = typeof Highlight === "function" ? CSS.highlights : undefined;

  function unmark() {
    highlights?.delete(HIT);
    highlights?.delete(CURRENT);
    content.current?.querySelectorAll("[data-search-hit], [data-search-current]").forEach((element) => {
      element.removeAttribute("data-search-hit");
      element.removeAttribute("data-search-current");
    });
  }

  function collapse() {
    revealed.current.splice(0).forEach((undo) => undo());
  }

  function reveal(element: Element) {
    for (let node: Element | null = element; node && node !== content.current; node = node.parentElement) {
      const target = node;
      if (target instanceof HTMLDetailsElement && !target.open) {
        target.open = true;
        revealed.current.push(() => { target.open = false; });
      } else if (target.matches(".acp-tool-group:not([data-open])")) {
        target.setAttribute("data-search-reveal", "");
        revealed.current.push(() => target.removeAttribute("data-search-reveal"));
      }
    }
  }

  function scrollTo(hit: Hit) {
    const outer = scroll.current;
    if (!outer) return;
    // 只捲對話區與它裡面的捲動區塊（長輸出、寬程式碼），不動窗格與版面。
    for (let node: Element | null = hit.element; node; node = node === outer ? null : node.parentElement) {
      const rect = hit.range.getBoundingClientRect();
      const box = node.getBoundingClientRect();
      if (node.scrollHeight > node.clientHeight && (rect.top < box.top || rect.bottom > box.bottom)) {
        node.scrollTop += rect.top - box.top - node.clientHeight / 2;
      }
      if (node.scrollWidth > node.clientWidth && (rect.left < box.left || rect.right > box.right)) {
        node.scrollLeft += rect.left - box.left - node.clientWidth / 2;
      }
    }
  }

  function show(index: number, move: boolean) {
    unmark();
    current.current = index;
    const hit = hits.current[index];
    setResult({ index, count: hits.current.length });
    if (move) collapse();
    if (!hit) return;
    if (highlights) {
      highlights.set(HIT, new Highlight(...hits.current.map((item) => item.range)));
      const active = new Highlight(hit.range);
      active.priority = 1;
      highlights.set(CURRENT, active);
    } else {
      hits.current.forEach((item) => item.element.setAttribute("data-search-hit", ""));
    }
    hit.element.setAttribute("data-search-current", "");
    if (!move) return;
    onReveal();
    reveal(hit.element);
    scrollTo(hit);
  }

  /** `restart`：換了查詢字串，從目前畫面往下找第一個；否則只更新清單、不捲動。 */
  function search(text: string, restart: boolean) {
    window.clearTimeout(pending.current);
    pending.current = undefined;
    const root = content.current;
    if (!root) return;
    const previous = hits.current[current.current];
    hits.current = text ? scan(root, text) : [];
    applied.current = text;
    const count = hits.current.length;
    if (!count) {
      collapse();
      show(-1, false);
      return;
    }
    if (restart) {
      const top = scroll.current?.getBoundingClientRect().top ?? 0;
      const next = hits.current.findIndex((hit) => visibleBottom(hit.element) > top);
      show(next < 0 ? count - 1 : next, true);
      return;
    }
    const same = previous ? hits.current.findIndex(({ range }) =>
      range.startContainer === previous.range.startContainer && range.startOffset === previous.range.startOffset) : -1;
    show(same >= 0 ? same : Math.min(Math.max(current.current, 0), count - 1), false);
  }

  function step(back: boolean) {
    if (input.current && input.current.value !== applied.current) {
      search(input.current.value, true);
      return;
    }
    const count = hits.current.length;
    if (count) show((current.current + (back ? count - 1 : 1)) % count, true);
  }

  useEffect(() => {
    input.current?.focus();
    return () => {
      window.clearTimeout(pending.current);
      unmark();
      collapse();
    };
    // 只在掛載／卸載時執行；用到的函式只讀 ref 與 state setter。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (query === applied.current) return;
    const timer = window.setTimeout(() => search(query, true), query ? QUERY_DELAY_MS : 0);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query]);

  useEffect(() => {
    const root = content.current;
    if (!root) return;
    const observer = new MutationObserver(() => {
      if (!applied.current || pending.current !== undefined) return;
      pending.current = window.setTimeout(() => search(applied.current, false), RESCAN_DELAY_MS);
    });
    observer.observe(root, { childList: true, characterData: true, subtree: true });
    return () => observer.disconnect();
    // 只在掛載／卸載時執行；用到的函式只讀 ref 與 state setter。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    // 搜尋列的按鍵不往窗格傳：Ctrl+C、Esc 不可取消執行中的回合。
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (handleDismissKey(event, onClose)) return;
    if (event.key === "Enter" && event.target === input.current) {
      event.preventDefault();
      step(event.shiftKey);
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
      event.preventDefault();
      input.current?.select();
    }
    event.stopPropagation();
  }

  const count = result.count >= SEARCH_MATCH_CAP ? SEARCH_MATCH_CAP + "+" : String(result.count);
  return <div className="acp-search" role="search" onKeyDown={onKeyDown}>
    <input ref={input} type="search" value={query} placeholder={t("acp.search.placeholder")}
      aria-label={t("acp.search.placeholder")} onChange={(event) => setQuery(event.target.value)} />
    <span className="acp-search-count" role="status">
      {!query ? "" : result.count ? `${result.index + 1}/${count}` : t("terminal.search.noResults")}
    </span>
    <button type="button" aria-label={t("acp.search.previous")} title={t("acp.search.previous")}
      disabled={!result.count} onClick={() => step(true)}>↑</button>
    <button type="button" aria-label={t("acp.search.next")} title={t("acp.search.next")}
      disabled={!result.count} onClick={() => step(false)}>↓</button>
    <button type="button" aria-label={t("terminal.search.close")} title={t("terminal.search.close")} onClick={onClose}>×</button>
  </div>;
}
