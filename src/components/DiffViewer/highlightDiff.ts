import { common, createLowlight } from "lowlight";
import type { RootContent } from "hast";
import type { DiffHunk, DiffLine } from "../../diff/parseUnifiedDiff.ts";

// DiffViewer is lazy-loaded. Use only the common grammars and never guess a
// language by running every parser on a repository file.
const syntax = createLowlight(common);
syntax.registerAlias({ xml: ["vue", "svelte", "svg"], typescript: ["mts", "cts"] });

export interface CodeToken {
  text: string;
  className?: string;
}

/** Split multi-line spans back into individual lines. Only emit text and
 * grammar classes, never interpret source text as markup. */
function tokenize(language: string, lines: DiffLine[]) {
  const tokens: CodeToken[][] = [[]];
  function visit(nodes: RootContent[], className?: string) {
    for (const node of nodes) {
      if (node.type === "element") {
        const classes = node.properties.className;
        visit(node.children, Array.isArray(classes) ? classes.join(" ") : className);
      } else if (node.type === "text") {
        node.value.split("\n").forEach((text, i) => {
          if (i) tokens.push([]);
          if (text) tokens[tokens.length - 1].push({ text, className });
        });
      }
    }
  }
  visit(syntax.highlight(language, lines.map((line) => line.text).join("\n")).children);
  return tokens;
}

/** Each side of a hunk has its own comment/string state. The new side also
 * supplies context highlighting. Large/generated patches stay plain text. */
export function highlightDiff(path: string, hunks: DiffHunk[]) {
  const highlighted = new Map<DiffLine, CodeToken[]>();
  const language = path.split(/[\\/]/).pop()?.split(".").pop()?.toLowerCase();
  if (!language || !syntax.registered(language)) return highlighted;
  let budget = 96 * 1024;
  let remainingLines = 2000;
  for (const { lines } of hunks) {
    remainingLines -= lines.length + 1;
    if (remainingLines < 0) break;
    if (lines.some((line) => line.text.length > 2000)) continue;
    budget -= lines.reduce((sum, line) => sum + line.text.length + 1, 0);
    if (budget < 0) break;
    for (const side of ["del", "add"] as const) {
      if (side === "del" && !lines.some((line) => line.kind === "del")) continue;
      const source = lines.filter((line) => line.kind === side || line.kind === "ctx");
      try {
        const tokens = tokenize(language, source);
        source.forEach((line, i) => {
          if (tokens[i]?.map((token) => token.text).join("") === line.text) {
            highlighted.set(line, tokens[i]);
          }
        });
      } catch {
        // A grammar failing on a partial snippet must not hide the diff.
      }
    }
  }
  return highlighted;
}
