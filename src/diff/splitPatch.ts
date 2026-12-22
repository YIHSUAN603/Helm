// 把 `git diff` 的多檔合併輸出切成逐檔的 patch（純函式，node 可測）。
// 審閱檢視只用 --no-renames 的輸出，所以每段的新舊路徑相同（新增／刪除時
// 有一邊是 /dev/null）。

/** 切出的一段：檔案路徑（repo 相對）與該檔完整的 patch 文字。 */
export interface PatchSection {
  path: string;
  patch: string;
}

const ESCAPES: Record<string, number> = {
  a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92,
};

/**
 * 解開 git 的 C 風格引號（`"a/tab\there"`、八進位 `\303\251`）。
 * 沒有引號就原樣回傳；格式不對回 undefined。
 */
export function unquoteGitPath(raw: string): string | undefined {
  if (!raw.startsWith('"')) return raw;
  if (raw.length < 2 || !raw.endsWith('"')) return undefined;
  const body = raw.slice(1, -1);
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch !== "\\") {
      // 一次取完整的 code point，避免把代理對拆開。
      const cp = body.codePointAt(i)!;
      const text = String.fromCodePoint(cp);
      bytes.push(...encoder.encode(text));
      i += text.length - 1;
      continue;
    }
    const next = body[++i];
    if (next === undefined) return undefined;
    if (next in ESCAPES) {
      bytes.push(ESCAPES[next]);
    } else if (/[0-7]/.test(next)) {
      const oct = body.slice(i, i + 3);
      if (!/^[0-7]{3}$/.test(oct)) return undefined;
      bytes.push(parseInt(oct, 8));
      i += 2;
    } else {
      return undefined;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** `--- a/x` / `+++ b/x` 的路徑；/dev/null 回 null。git 在含空白的檔名後面會補一個 tab。 */
function markerPath(line: string): string | null | undefined {
  let raw = line.slice(4);
  if (raw.endsWith("\t")) raw = raw.slice(0, -1);
  if (raw === "/dev/null") return null;
  const path = unquoteGitPath(raw);
  if (path === undefined || !/^[ab]\//.test(path)) return undefined;
  return path.slice(2);
}

/** `diff --git a/X b/X`：未加引號時兩邊相同，從中間切開。 */
function headerPath(line: string): string | undefined {
  const rest = line.slice("diff --git ".length);
  if (rest.startsWith('"')) {
    // 第一個引號字串的結尾：下一個未被跳脫的 `"`。
    let end = 1;
    while (end < rest.length && rest[end] !== '"') end += rest[end] === "\\" ? 2 : 1;
    const first = unquoteGitPath(rest.slice(0, end + 1));
    return first?.startsWith("a/") ? first.slice(2) : undefined;
  }
  if ((rest.length - 1) % 2 !== 0) return undefined;
  const half = (rest.length - 1) / 2;
  const a = rest.slice(0, half);
  const b = rest.slice(half + 1);
  if (!a.startsWith("a/") || !b.startsWith("b/") || a.slice(2) !== b.slice(2)) return undefined;
  return a.slice(2);
}

function sectionPath(lines: string[]): string | undefined {
  let minus: string | null | undefined;
  let plus: string | null | undefined;
  for (const line of lines) {
    if (line.startsWith("@@")) break;
    if (line.startsWith("--- ")) minus = markerPath(line);
    else if (line.startsWith("+++ ")) plus = markerPath(line);
  }
  return plus ?? minus ?? headerPath(lines[0]) ?? undefined;
}

/**
 * 依 `diff --git ` 標頭切段。被截斷的最後一段照樣回傳（內容不完整由呼叫端
 * 依截斷旗標提示）；找不到路徑的段落略過。
 */
export function splitPatch(patch: string): PatchSection[] {
  if (!patch) return [];
  const lines = patch.replace(/\r\n/g, "\n").split("\n");
  const sections: PatchSection[] = [];
  let current: string[] | undefined;
  const flush = () => {
    if (!current) return;
    const path = sectionPath(current);
    if (path !== undefined) sections.push({ path, patch: current.join("\n") + "\n" });
  };
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      flush();
      current = [line];
    } else if (current) {
      current.push(line);
    }
  }
  // 最後一段的尾端換行會多出一個空字串。
  if (current && current[current.length - 1] === "") current.pop();
  flush();
  return sections;
}
