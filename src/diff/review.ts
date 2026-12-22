// 多檔審閱檢視的資料模型（純函式，node 可測）：比較範圍、檔案清單、
// 檔案樹、已審閱標記與「上一輪」的 ACP diff。
import type { GitReviewResult } from "../ipc/git.ts";
import type { TranscriptEntry } from "../acp/transcript.ts";
import { unifiedPatch } from "./lineDiff.ts";
import { splitPatch } from "./splitPatch.ts";

export type ReviewRangeId = "lastTurn" | "uncommitted" | "lastCommit" | "base";

/** 顯示與 `d` 循環的順序。 */
export const REVIEW_RANGES: readonly ReviewRangeId[] = ["lastTurn", "uncommitted", "lastCommit", "base"];

export const DEFAULT_REVIEW_RANGE: ReviewRangeId = "uncommitted";

export interface ReviewFile {
  /** repo 相對路徑；「上一輪」在 cwd 外的檔案保留絕對路徑。 */
  path: string;
  added?: number;
  removed?: number;
  /** 這個檔案的 patch；超過總額度而沒載入時為 undefined。 */
  patch?: string;
  /** patch 不完整（被截斷）。 */
  truncated: boolean;
  untracked?: boolean;
}

/** `d` 循環：從目前範圍往後找下一個可用的範圍。 */
export function cycleRange(
  current: ReviewRangeId,
  available: readonly ReviewRangeId[],
  step: 1 | -1 = 1,
): ReviewRangeId {
  const order = REVIEW_RANGES.filter((range) => available.includes(range));
  if (order.length === 0) return current;
  const index = order.indexOf(current);
  if (index < 0) return order[0];
  return order[(index + step + order.length) % order.length];
}

function countLines(patch: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) inHunk = true;
    else if (!inHunk) continue;
    else if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) removed++;
  }
  return { added, removed };
}

/** 把 Rust 回傳的 numstat、合併 patch 與未追蹤檔組成檔案清單（依路徑排序）。 */
export function reviewFilesFromGit(result: Extract<GitReviewResult, { status: "ok" }>): ReviewFile[] {
  const split = splitPatch(result.patch);
  const sections = new Map(split.map((s) => [s.path, s.patch]));
  // 截斷時最後一段可能不完整。
  const lastPath = result.truncated ? split[split.length - 1]?.path : undefined;
  const files: ReviewFile[] = result.files.map((stat) => {
    const patch = sections.get(stat.path);
    return {
      path: stat.path,
      added: stat.added,
      removed: stat.removed,
      patch,
      truncated: patch === undefined ? result.truncated : stat.path === lastPath,
    };
  });
  for (const item of result.untracked) {
    const counts = item.patch === undefined ? undefined : countLines(item.patch);
    files.push({
      path: item.path,
      added: counts?.added,
      removed: counts?.removed,
      patch: item.patch,
      truncated: item.truncated,
      untracked: true,
    });
  }
  return files.sort((a, b) => comparePaths(a.path, b.path));
}

/** 不分大小寫排序（README.md 不會排到所有小寫檔名前面），相同時再比原字串。 */
function comparePaths(a: string, b: string): number {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  if (x !== y) return x < y ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

// ---- 「上一輪」：ACP 對話紀錄裡最後一則使用者訊息之後的工具 diff ----

const TRUNCATED_MARK = "… [truncated]";

function normalizeSlashes(path: string): string {
  return path.replace(/\\/g, "/");
}

/** cwd 底下的檔案改成相對路徑；Windows 路徑比對不分大小寫。 */
export function relativeToCwd(path: string, cwd?: string): string {
  const file = normalizeSlashes(path);
  if (!cwd) return file;
  const base = normalizeSlashes(cwd).replace(/\/+$/, "");
  const windows = /^[A-Za-z]:\//.test(base) || base.startsWith("//");
  const fold = (value: string) => (windows ? value.toLowerCase() : value);
  return fold(file).startsWith(fold(base) + "/") ? file.slice(base.length + 1) : file;
}

/**
 * 取最後一則使用者訊息之後、已完成的工具呼叫所帶的 diff，同一檔案取第一次的
 * oldText 與最後一次的 newText 組成一個 patch。
 */
export function lastTurnFiles(entries: readonly TranscriptEntry[], cwd?: string): ReviewFile[] {
  let start = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].kind === "user") {
      start = i + 1;
      break;
    }
  }
  const byPath = new Map<string, { oldText: string | null; newText: string }>();
  for (const entry of entries.slice(start)) {
    if (entry.kind !== "tool" || entry.tool.status !== "completed") continue;
    for (const item of entry.tool.content ?? []) {
      if (item.type !== "diff") continue;
      // 超過區塊上限的項目只留路徑（兩邊都是空字串），沒有可比較的內容。
      if (item.oldText === "" && item.newText === "") continue;
      const previous = byPath.get(item.path);
      byPath.set(item.path, { oldText: previous ? previous.oldText : item.oldText, newText: item.newText });
    }
  }
  const files: ReviewFile[] = [];
  for (const [abs, { oldText, newText }] of byPath) {
    const path = relativeToCwd(abs, cwd);
    const patch = unifiedPatch(path, oldText, newText);
    if (!patch) continue;
    const { added, removed } = countLines(patch);
    const truncated = newText.endsWith(TRUNCATED_MARK) || !!oldText?.endsWith(TRUNCATED_MARK);
    files.push({ path, added, removed, patch, truncated, ...(oldText === null ? { untracked: true } : {}) });
  }
  return files.sort((a, b) => comparePaths(a.path, b.path));
}

// ---- 檔案樹 ----

export interface TreeDir {
  kind: "dir";
  /** 目錄的完整路徑（作為收合狀態的 key）。 */
  path: string;
  /** 顯示名稱；只有單一子目錄的鏈會合併成 `a/b/c`。 */
  name: string;
  added: number;
  removed: number;
  children: TreeNode[];
}

export interface TreeFile {
  kind: "file";
  path: string;
  name: string;
  file: ReviewFile;
}

export type TreeNode = TreeDir | TreeFile;

/** 依路徑建樹：目錄在前、檔案在後，各自依名稱排序，並彙總增刪行數。 */
export function buildFileTree(files: readonly ReviewFile[]): TreeNode[] {
  const root: TreeDir = { kind: "dir", path: "", name: "", added: 0, removed: 0, children: [] };
  for (const file of files) {
    const parts = file.path.split("/");
    let dir = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const path = parts.slice(0, i + 1).join("/");
      let child = dir.children.find((node): node is TreeDir => node.kind === "dir" && node.path === path);
      if (!child) {
        child = { kind: "dir", path, name: parts[i], added: 0, removed: 0, children: [] };
        dir.children.push(child);
      }
      dir = child;
    }
    dir.children.push({ kind: "file", path: file.path, name: parts[parts.length - 1], file });
  }
  return finish(root).children;
}

function finish(dir: TreeDir): TreeDir {
  dir.children = dir.children.map((node) => {
    if (node.kind === "file") return node;
    let child = finish(node);
    // 合併只有一個子目錄的鏈：src → src/components。
    while (child.children.length === 1 && child.children[0].kind === "dir") {
      const only = child.children[0];
      child = { ...only, name: `${child.name}/${only.name}` };
    }
    return child;
  });
  dir.children.sort((a, b) =>
    a.kind !== b.kind ? (a.kind === "dir" ? -1 : 1) : comparePaths(a.name, b.name),
  );
  dir.added = 0;
  dir.removed = 0;
  for (const node of dir.children) {
    const counts = node.kind === "dir" ? node : node.file;
    dir.added += counts.added ?? 0;
    dir.removed += counts.removed ?? 0;
  }
  return dir;
}

export interface TreeRow {
  node: TreeNode;
  depth: number;
}

/** 依收合狀態展開成可見的列。 */
export function visibleTreeRows(nodes: readonly TreeNode[], collapsed: ReadonlySet<string>, depth = 0): TreeRow[] {
  return nodes.flatMap((node) => [
    { node, depth },
    ...(node.kind === "dir" && !collapsed.has(node.path)
      ? visibleTreeRows(node.children, collapsed, depth + 1)
      : []),
  ]);
}

/** 樹的顯示順序（不管收合），`n`/`p` 依此切換檔案。 */
export function treeFileOrder(nodes: readonly TreeNode[]): string[] {
  return nodes.flatMap((node) => (node.kind === "file" ? [node.path] : treeFileOrder(node.children)));
}

/** 檔案所在的各層目錄 key，用來在切到收合目錄裡的檔案時展開它們。 */
export function treeAncestors(nodes: readonly TreeNode[], path: string): string[] {
  for (const node of nodes) {
    if (node.kind === "file") {
      if (node.path === path) return [];
    } else if (path.startsWith(node.path + "/")) {
      const inner = treeAncestors(node.children, path);
      return [node.path, ...inner];
    }
  }
  return [];
}

/** 在檔案順序中前後移動，頭尾循環；目前檔案不在清單時回第一個。 */
export function stepFile(order: readonly string[], current: string | undefined, step: 1 | -1): string | undefined {
  if (order.length === 0) return undefined;
  const index = current === undefined ? -1 : order.indexOf(current);
  if (index < 0) return order[0];
  return order[(index + step + order.length) % order.length];
}

// ---- 已審閱標記 ----

/** cyrb53：快速、分布均勻的 53-bit 字串雜湊，只用來判斷 patch 是否變了。 */
export function hashText(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

/** 標記用的內容指紋；沒有載入 patch 時退回行數。 */
export function reviewFingerprint(file: ReviewFile): string {
  return hashText(file.patch ?? `stat:${file.added ?? "-"}:${file.removed ?? "-"}`);
}

/** 標記的 key：同一個檔案在不同比較範圍各自獨立。 */
export function reviewMarkKey(scope: string, range: ReviewRangeId, path: string): string {
  return JSON.stringify([scope, range, path]);
}

/**
 * 內容改變的檔案自動取消標記。只檢查目前清單裡的檔案：不在清單裡的標記
 * 保留（例如暫時切到別的範圍）。回傳是否有標記被移除。
 */
export function reconcileReviewed(
  marks: Map<string, string>,
  scope: string,
  range: ReviewRangeId,
  files: readonly ReviewFile[],
): boolean {
  let changed = false;
  for (const file of files) {
    const key = reviewMarkKey(scope, range, file.path);
    const mark = marks.get(key);
    if (mark !== undefined && mark !== reviewFingerprint(file)) {
      marks.delete(key);
      changed = true;
    }
  }
  return changed;
}
