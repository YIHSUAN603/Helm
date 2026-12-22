// 由新舊全文產生 unified diff（純函式，node 可測）。
// 給「上一輪」範圍使用：ACP 工具呼叫只提供 oldText／newText，不經過 git，
// 產出的格式與 git 相同，好讓 parseUnifiedDiff 與 DiffRows 沿用同一條路徑。

type Op = { kind: "ctx" | "del" | "add"; text: string; oldIdx: number; newIdx: number };

/** 超過這個行數或編輯距離就不做逐行比對，改成整段刪除再整段新增。 */
const MAX_LINES = 20_000;
const MAX_EDIT_DISTANCE = 2_000;

function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  // 結尾換行只是最後一行的終止符號，不是新的一行。
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Myers O(ND) 差異演算法，回傳中段的編輯序列；超過上限時回 undefined。
 * a、b 是已去掉共同前後綴的中段。
 */
function myers(a: string[], b: string[]): Array<"ctx" | "del" | "add"> | undefined {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, MAX_EDIT_DISTANCE);
  const offset = max + 1;
  let v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    const next = v.slice();
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])
        ? v[offset + k + 1]
        : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      next[offset + k] = x;
      if (x >= n && y >= m) {
        return backtrack(trace, offset, n, m, d);
      }
    }
    v = next;
  }
  return undefined;
}

function backtrack(
  trace: Int32Array[],
  offset: number,
  n: number,
  m: number,
  depth: number,
): Array<"ctx" | "del" | "add"> {
  const ops: Array<"ctx" | "del" | "add"> = [];
  let x = n;
  let y = m;
  for (let d = depth; d > 0; d--) {
    const v = trace[d];
    const k = x - y;
    const down = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]);
    const prevK = down ? k + 1 : k - 1;
    const prevX = v[offset + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push("ctx");
      x--;
      y--;
    }
    ops.push(down ? "add" : "del");
    if (down) y--;
    else x--;
  }
  while (x > 0 && y > 0) {
    ops.push("ctx");
    x--;
    y--;
  }
  return ops.reverse();
}

function diffOps(a: string[], b: string[]): Op[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const middle = midA.length + midB.length > MAX_LINES ? undefined : myers(midA, midB);
  const kinds = middle ?? [
    ...midA.map(() => "del" as const),
    ...midB.map(() => "add" as const),
  ];

  const ops: Op[] = [];
  for (let i = 0; i < start; i++) ops.push({ kind: "ctx", text: a[i], oldIdx: i, newIdx: i });
  let oi = start;
  let ni = start;
  for (const kind of kinds) {
    if (kind === "ctx") ops.push({ kind, text: a[oi], oldIdx: oi++, newIdx: ni++ });
    else if (kind === "del") ops.push({ kind, text: a[oi], oldIdx: oi++, newIdx: ni });
    else ops.push({ kind, text: b[ni], oldIdx: oi, newIdx: ni++ });
  }
  for (let i = endA, j = endB; i < a.length; i++, j++) {
    ops.push({ kind: "ctx", text: a[i], oldIdx: i, newIdx: j });
  }
  return ops;
}

function hunkRange(start: number, count: number): string {
  // 與 git 相同：空範圍的起點是前一行。
  const first = count === 0 ? start : start + 1;
  return count === 1 ? `${first}` : `${first},${count}`;
}

/**
 * 產生單一檔案的 unified diff。oldText 為 null 表示新檔。
 * 沒有差異時回空字串。
 */
export function unifiedPatch(path: string, oldText: string | null, newText: string, context = 3): string {
  const ops = diffOps(splitLines(oldText ?? ""), splitLines(newText));
  const changed = ops.flatMap((op, i) => (op.kind === "ctx" ? [] : [i]));
  if (changed.length === 0) return "";

  const header = `--- ${oldText === null ? "/dev/null" : `a/${path}`}\n+++ b/${path}\n`;
  let out = header;
  let i = 0;
  while (i < changed.length) {
    const from = Math.max(0, changed[i] - context);
    let to = changed[i];
    // 兩段變更之間的共同行不超過 2*context 時併成同一個 hunk。
    while (i + 1 < changed.length && changed[i + 1] - to <= 2 * context + 1) to = changed[++i];
    to = Math.min(ops.length - 1, to + context);
    i++;
    const slice = ops.slice(from, to + 1);
    const oldCount = slice.filter((op) => op.kind !== "add").length;
    const newCount = slice.filter((op) => op.kind !== "del").length;
    out += `@@ -${hunkRange(slice[0].oldIdx, oldCount)} +${hunkRange(slice[0].newIdx, newCount)} @@\n`;
    for (const op of slice) {
      out += (op.kind === "add" ? "+" : op.kind === "del" ? "-" : " ") + op.text + "\n";
    }
  }
  return out;
}
