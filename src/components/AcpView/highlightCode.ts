// Markdown 程式碼區塊的語法上色。只認區塊自己標的語言，不猜；超過上限維持純文字。
import { common, createLowlight } from "lowlight";
import type { RootContent } from "hast";
import type { CodeToken } from "../DiffViewer/highlightDiff";

export const HIGHLIGHT_CHAR_CAP = 32 * 1024;
const LINE_CAP = 2000;

const syntax = createLowlight(common);
syntax.registerAlias({ xml: ["vue", "svelte", "svg"], typescript: ["mts", "cts"] });

export function highlightCode(language: string, source: string): CodeToken[] | undefined {
  if (!syntax.registered(language) || source.length > HIGHLIGHT_CHAR_CAP ||
      source.split("\n").some((line) => line.length > LINE_CAP)) return;
  const tokens: CodeToken[] = [];
  function visit(nodes: RootContent[], className?: string) {
    for (const node of nodes) {
      if (node.type === "element") {
        const classes = node.properties.className;
        visit(node.children, Array.isArray(classes) ? classes.join(" ") : className);
      } else if (node.type === "text") tokens.push({ text: node.value, className });
    }
  }
  try {
    visit(syntax.highlight(language, source).children);
  } catch {
    return;
  }
  // 複製與搜尋靠畫面文字，上色後的內容必須和原文一字不差。
  return tokens.map((token) => token.text).join("") === source ? tokens : undefined;
}
