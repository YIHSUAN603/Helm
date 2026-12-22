import type { DiffHunk, DiffLine } from "../../diff/parseUnifiedDiff.ts";

export type DiffRow = { header: string } | { line: DiffLine } | { left?: DiffLine; right?: DiffLine };

/** Pair a run of deletions with the following insertions, never crossing a
 * context line or hunk. An excess line on either side gets an empty cell. */
export function layoutRows(hunks: DiffHunk[], split: boolean, limit: number) {
  const rows: DiffRow[] = [];
  let count = 0;
  for (const hunk of hunks) {
    if (count === limit) return { rows, capped: true };
    count++;
    rows.push({ header: hunk.header });
    let nextRight = rows.length;
    let previous: DiffLine | undefined;
    for (const line of hunk.lines) {
      if (count === limit) return { rows, capped: true };
      count++;
      if (!split) {
        rows.push({ line });
      } else if (line.kind === "ctx") {
        rows.push({ left: line, right: line });
        nextRight = rows.length;
      } else if (line.kind === "del") {
        if (previous?.kind !== "del") nextRight = rows.length;
        rows.push({ left: line });
      } else {
        rows[nextRight] = { ...rows[nextRight], right: line };
        nextRight++;
      }
      previous = line;
    }
  }
  return { rows, capped: false };
}
