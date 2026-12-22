import { memo } from "react";
import type { DiffLine } from "../../diff/parseUnifiedDiff";
import type { DiffRow } from "./layoutRows";
import type { CodeToken } from "./highlightDiff";

interface RowsProps {
  rows: DiffRow[];
  highlighted: Map<DiffLine, CodeToken[]>;
}

export const DiffRows = memo(function DiffRows({ rows, highlighted }: RowsProps) {
  const cell = (line?: DiffLine, side?: "left" | "right") => {
    if (!line) return <div className="diff-cell diff-empty" aria-hidden="true" />;
    const tokens = highlighted.get(line);
    return (
      <div className={`diff-cell kind-${line.kind}`}>
        {side !== "right" && <span className="diff-gutter">{line.oldNo}</span>}
        {side !== "left" && <span className="diff-gutter">{line.newNo}</span>}
        <span className="diff-text">
          <span className="diff-sign">{line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}</span>
          {tokens ? tokens.map(({ text, className }, i) => className
            ? <span className={className} key={i}>{text}</span>
            : text) : line.text}
        </span>
      </div>
    );
  };
  return rows.map((row, index) => {
    if ("header" in row) return <div className="diff-hunk" key={index}>{row.header}</div>;
    return (
      <div className="diff-row" key={index}>
        {"line" in row ? cell(row.line) : <>{cell(row.left, "left")}{cell(row.right, "right")}</>}
      </div>
    );
  });
});
